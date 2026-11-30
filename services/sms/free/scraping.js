// services/sms/free/scraping.js — Scraping the public free-SMS sites: number lists, parsing, country detection
// Mixed into FreeProvider.prototype by services/sms/FreeProvider.js (bodies unchanged: `this` is the FreeProvider instance).
import axios from 'axios';
import * as cheerio from 'cheerio';
import logger from '../../../utils/logger.js';
import { SITE_CONFIGS, COUNTRY_CODES } from './config.js';

export const scrapingMethods = {
    /**
     * PARALLEL scrape all healthy sites
     */
    
async _scrapeAllSitesParallel(targetCountries) {
        const sites = SITE_CONFIGS
            .filter(s => s.enabled && Date.now() > s.disabledUntil)
            .sort((a, b) => b.priority - a.priority);

        if (sites.length === 0) {
            logger.error('No healthy providers available');
            return [];
        }

        // Launch all requests in parallel with individual timeouts
        const promises = sites.map(site =>
            this._scrapeSiteWithTimeout(site, targetCountries)
                .then(numbers => {
                    this._recordProviderSuccess(site.id);
                    return { site: site.id, numbers, success: true };
                })
                .catch(error => {
                    this._recordProviderFailure(site.id, error);
                    logger.debug(`Site ${site.name} failed`, { 
                        error: error.message,
                        health: site.healthScore 
                    });
                    return { site: site.id, numbers: [], success: false, error: error.message };
                })
        );

        const results = await Promise.allSettled(promises);

        // Aggregate all successful results
        const allNumbers = [];
        const successSites = [];
        
        for (const result of results) {
            if (result.status === 'fulfilled' && result.value.success) {
                allNumbers.push(...result.value.numbers);
                successSites.push(result.value.site);
            }
        }

        logger.info('Parallel scrape complete', { 
            attempted: sites.length, 
            succeeded: successSites.length,
            numbersFound: allNumbers.length 
        });

        // Deduplicate across sites (keep highest priority instance)
        const seen = new Map();
        for (const n of allNumbers) {
            if (!seen.has(n.number) || n.priority > seen.get(n.number).priority) {
                seen.set(n.number, n);
            }
        }

        return Array.from(seen.values());
    },

    /**
     * Scrape a single site with timeout wrapper and retry
     */
    
async _scrapeSiteWithTimeout(site, targetCountries) {
        let lastError = null;
        
        for (let attempt = 0; attempt <= site.retries; attempt++) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), site.timeout);

            try {
                const numbers = await this._scrapeSiteNumbers(site, targetCountries, controller.signal);
                clearTimeout(timeout);
                return numbers;
            } catch (error) {
                clearTimeout(timeout);
                lastError = error;
                if (attempt < site.retries) {
                    await this.delay(1000 * (attempt + 1)); // Exponential backoff
                }
            }
        }

        throw lastError || new Error('All retries failed');
    },

    /**
     * Scrape numbers from a single site — ROBUST parser with multiple fallback strategies
     */
    
async _scrapeSiteNumbers(site, targetCountries, signal) {
        const url = `${site.baseUrl}${site.numbersPath}`;
        const numbers = [];

        const response = await axios.get(url, {
            timeout: site.timeout,
            signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
                'Accept-Encoding': 'gzip, deflate, br',
                'DNT': '1',
                'Connection': 'keep-alive'
            },
            validateStatus: () => true,
            maxRedirects: 5
        });

        if (response.status !== 200) {
            throw new Error(`HTTP ${response.status}`);
        }

        const $ = cheerio.load(response.data);
        const pageText = $('body').text();

        // Strategy 1: Site-specific structured parsing
        const structuredNumbers = this._parseStructured($, site, targetCountries);
        numbers.push(...structuredNumbers);

        // Strategy 2: If structured parsing yields few results, scan all text
        if (numbers.length < 3) {
            const textNumbers = this._parseFromText(pageText, site, targetCountries);
            numbers.push(...textNumbers);
        }

        // Strategy 3: Look for tel: links and specific patterns
        const linkNumbers = this._parseFromLinks($, site, targetCountries);
        numbers.push(...linkNumbers);

        logger.debug(`Scraped ${site.name}`, { 
            structured: structuredNumbers.length,
            text: numbers.length - structuredNumbers.length - linkNumbers.length,
            links: linkNumbers.length,
            total: numbers.length 
        });

        return numbers;
    },

    /**
     * Strategy 1: Structured DOM parsing
     */
    
_parseStructured($, site, targetCountries) {
        const numbers = [];
        const selectors = this._getSelectorsForSite(site.id);

        for (const selector of selectors) {
            $(selector).each((_, el) => {
                const $el = $(el);
                
                // Try data attributes first
                let num = $el.attr('data-number') || 
                         $el.attr('data-phone') || 
                         $el.attr('href')?.replace('tel:', '');

                // Then try text content
                if (!num) {
                    num = this._extractNumber($el.text());
                }

                if (num) {
                    const country = this._detectCountry(num);
                    if (targetCountries.includes(country)) {
                        numbers.push({
                            number: num,
                            country,
                            site: site.id,
                            siteName: site.name,
                            priority: site.priority
                        });
                    }
                }
            });
        }

        return numbers;
    },

    /**
     * Strategy 2: Parse from raw text (fallback)
     */
    
_parseFromText(text, site, targetCountries) {
        const numbers = [];
        const extracted = this._extractAllNumbers(text);
        
        for (const num of extracted) {
            const country = this._detectCountry(num);
            if (targetCountries.includes(country)) {
                numbers.push({
                    number: num,
                    country,
                    site: site.id,
                    siteName: site.name,
                    priority: site.priority
                });
            }
        }

        return numbers;
    },

    /**
     * Strategy 3: Parse from tel: links and anchors
     */
    
_parseFromLinks($, site, targetCountries) {
        const numbers = [];
        
        $('a[href^="tel:"], a[href^="sms:"]').each((_, el) => {
            const href = $(el).attr('href') || '';
            const num = href.replace(/^(tel:|sms:)/, '').replace(/[^+\d]/g, '');
            
            if (num.startsWith('+')) {
                const country = this._detectCountry(num);
                if (targetCountries.includes(country)) {
                    numbers.push({
                        number: num,
                        country,
                        site: site.id,
                        siteName: site.name,
                        priority: site.priority
                    });
                }
            }
        });

        return numbers;
    },

    /**
     * Get CSS selectors for specific sites (extensible)
     */
    
_getSelectorsForSite(siteId) {
        const selectorMap = {
            'receive_a_sms': [
                '.number-box', '.phone-item', '[class*="number"]', 
                '.num-box', '.phone', 'tr td:first-child'
            ],
            'smsreceivefree': [
                '.number', '.phone', '[data-number]', '.num-item',
                '.phone-number', 'h3, h4' // Often numbers are in headers
            ],
            'sms_online_co': [
                '.phone-number', '.number-item', '.num-card',
                '[class*="phone"]', '[class*="number"]'
            ],
            'sellaite': [
                'a[href^="/sms/"]', '.number-list li', '.num',
                'table tr td', '.phone-entry'
            ],
            'receive_sms_online': [
                '.number-box', '.phone-item', 'tr', '.sms-number',
                '.number-card', '[class*="phone"]'
            ],
            'receivesmsonline': [
                '.number-box', '.phone-item', 'tr', '.num-entry',
                '.phone-card'
            ],
            'smslisten': [
                '.number-card', '.phone-number', '.sms-item',
                '[class*="number"]', 'tr'
            ]
        };

        return selectorMap[siteId] || ['[class*="number"]', '[class*="phone"]', 'tr', 'td', 'li'];
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  NUMBER EXTRACTION HELPERS v2 — FIXED REGEX
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Extract single number from text
     */
    
_extractNumber(text) {
        if (!text) return null;
        const cleaned = text.replace(/[^\d+\s\-]/g, '');
        const matches = this._extractAllNumbers(cleaned);
        return matches.length > 0 ? matches[0] : null;
    },

    /**
     * Extract all valid international numbers from text
     */
    
_extractAllNumbers(text) {
        if (!text) return [];
        
        const numbers = new Set();
        
        // Pattern 1: Explicit international format with +
        const intlPattern = /\+[\d\s\-]{7,15}\d/g;
        let match;
        while ((match = intlPattern.exec(text)) !== null) {
            const cleaned = match[0].replace(/[\s\-]/g, '');
            if (this._isValidLength(cleaned)) {
                numbers.add(cleaned);
            }
        }

        // Pattern 2: Numbers starting with country code digits (no +, but context suggests international)
        // e.g., "Number: 12025551234" for US
        const contextPattern = /(?:number|phone|tel|mobile)[:\s]+(\d{10,14})/gi;
        while ((match = contextPattern.exec(text)) !== null) {
            const num = match[1];
            const country = this._detectCountryByLength(num);
            if (country) {
                const fullNum = COUNTRY_CODES[country].regex.source.replace('^', '').replace('\\d', '') + num;
                numbers.add(fullNum);
            }
        }

        return Array.from(numbers);
    },

    _isValidLength(number) {
        if (!number) return false;
        const digitsOnly = number.replace('+', '');
        return digitsOnly.length >= 10 && digitsOnly.length <= 15;
    },

    /**
     * Detect country by full number with collision resolution
     */
    
_detectCountry(phoneNumber) {
        if (!phoneNumber) return 'UNKNOWN';

        // Direct regex matching
        for (const [code, data] of Object.entries(COUNTRY_CODES)) {
            if (data.regex.test(phoneNumber)) {
                // Special handling for +1 (US/CA)
                if (code === 'US' || code === 'CA') {
                    return this._resolveUSCA(phoneNumber);
                }
                return code;
            }
        }

        return 'UNKNOWN';
    },

    /**
     * Resolve US vs Canada for +1 numbers using area code analysis
     */
    
_resolveUSCA(phoneNumber) {
        // Canadian area codes (partial list of most common)
        const canadianAreaCodes = new Set([
            '204', '226', '236', '249', '250', '289', '306', '343', '365', '403',
            '416', '418', '431', '437', '438', '450', '506', '514', '519', '579',
            '581', '587', '604', '613', '639', '647', '672', '705', '709', '778',
            '780', '807', '819', '867', '873', '902', '905'
        ]);

        const digits = phoneNumber.replace('+', '');
        const areaCode = digits.substring(1, 4);

        return canadianAreaCodes.has(areaCode) ? 'CA' : 'US';
    },

    /**
     * Fallback country detection by length when no + prefix
     */
    
_detectCountryByLength(number) {
        const len = number.length;
        if (len === 10) return 'US'; // Assume US for 10 digits
        if (len === 11 && number.startsWith('1')) return 'US';
        return null;
    },

    _getFlag(code) {
        return COUNTRY_CODES[code]?.flag || '🌍';
            }
};

export default scrapingMethods;
