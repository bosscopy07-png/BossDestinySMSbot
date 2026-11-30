// services/sms/free/sms.js — Reading the public inboxes: polling, message parsing, timestamps and OTP extraction
// Mixed into FreeProvider.prototype by services/sms/FreeProvider.js (bodies unchanged: `this` is the FreeProvider instance).
import axios from 'axios';
import * as cheerio from 'cheerio';
import logger from '../../../utils/logger.js';
import { SITE_CONFIGS } from './config.js';

export const smsMethods = {
        // ═══════════════════════════════════════════════════════════════════════
    //  SMS RETRIEVAL v2 — Real inbox checking with deduplication and validation
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Check SMS for a session
     * Returns real SMS data ONLY — no simulation
     */
    
async checkSMS(sessionId) {
        const session = this.activeSessions.get(sessionId);
        if (!session) {
            return { success: false, status: 'NOT_FOUND', message: 'Session not found or expired' };
        }

        session.lastPollAt = Date.now();
        session.pollCount++;

        // Return cached OTP if already found
        if (session.otpCode) {
            return {
                success: true,
                status: 'RECEIVED',
                otp: session.otpCode,
                fullText: session.fullText,
                number: session.number,
                sender: session.lastSender || 'Unknown',
                foundAt: session.otpFoundAt
            };
        }

        // Check cache for recent messages (fast path)
        const cacheKey = `messages_${session.number}_${session.siteId}`;
        const cachedMessages = this._getCached(cacheKey, 'messages');

        if (cachedMessages && cachedMessages.length > 0) {
            const newMessage = this._findNewMessage(session, cachedMessages);
            if (newMessage) {
                return this._processMessage(session, newMessage);
            }
        }

        // Fetch fresh messages from site
        try {
            const site = SITE_CONFIGS.find(s => s.id === session.siteId);
            if (!site) {
                return { success: false, status: 'ERROR', message: 'Site configuration not found' };
            }

            // Verify site is still healthy
            if (!site.enabled || Date.now() < site.disabledUntil) {
                return { 
                    success: false, 
                    status: 'PROVIDER_DOWN', 
                    message: `Provider ${site.name} temporarily unavailable` 
                };
            }

            const messages = await this._fetchMessagesFromSite(site, session.number);

            // Cache results
            this._setCached(cacheKey, messages, 'messages');

            const newMessage = this._findNewMessage(session, messages);
            if (newMessage) {
                return this._processMessage(session, newMessage);
            }

            // No new messages — log polling attempt for debugging
            logger.debug('SMS poll: no new messages', {
                sessionId,
                site: session.siteId,
                pollCount: session.pollCount,
                elapsed: Math.floor((Date.now() - session.assignedAt) / 1000)
            });

        } catch (error) {
            logger.warn('SMS fetch failed', {
                sessionId,
                error: error.message,
                site: session.siteId,
                pollCount: session.pollCount
            });
            
            // If consistent failures, mark provider unhealthy
            if (session.pollCount > 3) {
                this._recordProviderFailure(session.siteId, error);
            }
        }

        return {
            success: false,
            status: 'POLLING',
            message: 'Waiting for SMS...',
            number: session.number,
            elapsed: Math.floor((Date.now() - session.assignedAt) / 1000),
            pollCount: session.pollCount
        };
    },

    /**
     * Fetch messages from a specific site's inbox page — ROBUST parsing
     */
    
async _fetchMessagesFromSite(site, number) {
        const url = `${site.baseUrl}${site.inboxPath(number)}`;

        const response = await axios.get(url, {
            timeout: site.timeout,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
                'Accept-Encoding': 'gzip, deflate, br'
            },
            validateStatus: () => true,
            maxRedirects: 5
        });

        if (response.status !== 200) {
            throw new Error(`HTTP ${response.status}`);
        }

        const $ = cheerio.load(response.data);
        const messages = [];

        // Try site-specific selectors first
        const siteSelectors = this._getMessageSelectorsForSite(site.id);
        
        for (const selector of siteSelectors) {
            $(selector).each((_, el) => {
                const $el = $(el);
                const msg = this._extractMessageFromElement($, $el, site.id);
                if (msg && msg.text.length > 3) {
                    messages.push(msg);
                }
            });
            
            // If we found messages, don't try other selectors (prevent duplicates)
            if (messages.length > 0) break;
        }

        // Fallback: Generic table row scanning
        if (messages.length === 0) {
            $('tr, .message, .sms, [class*="sms"], [class*="message"]').each((_, el) => {
                const $el = $(el);
                const text = $el.text().trim();
                
                // Must contain digits (likely OTP) and be reasonable length
                if (text.length > 10 && text.length < 500 && /\d{3,}/.test(text)) {
                    const msg = this._extractMessageFromElement($, $el, 'generic');
                    if (msg) messages.push(msg);
                }
            });
        }

        // Deduplicate by content hash
        const seen = new Set();
        const unique = messages.filter(m => {
            const hash = this._hashMessage(m);
            if (seen.has(hash)) return false;
            seen.add(hash);
            return true;
        });

        // Sort by time (newest first), limit to 15
        return unique
            .sort((a, b) => new Date(b.time) - new Date(a.time))
            .slice(0, 15);
    },

    /**
     * Get message selectors for specific sites
     */
    
_getMessageSelectorsForSite(siteId) {
        const selectorMap = {
            'receive_a_sms': [
                '.message-item', '.sms-item', 'tr', 
                '.msg', '.sms', '[class*="message"]'
            ],
            'smsreceivefree': [
                '.message', '.sms', '.msg-item',
                '[class*="sms"]', 'tr'
            ],
            'sms_online_co': [
                '.message-row', '.sms-item', '.msg',
                '[class*="message"]', 'tr'
            ],
            'sellaite': [
                '.msg', '.message', '.sms',
                'tr', 'div[class*="msg"]'
            ],
            'receive_sms_online': [
                '.smsListItem', '.message-item', '.msg',
                'tr', '[class*="sms"]'
            ],
            'receivesmsonline': [
                '.smsListItem', '.message-item', '.sms',
                'tr', '[class*="message"]'
            ],
            'smslisten': [
                '.message-card', '.sms-item', '.msg',
                '[class*="message"]', 'tr'
            ]
        };

        return selectorMap[siteId] || ['.message', '.sms', 'tr', '[class*="message"]', '[class*="sms"]'];
    },

    /**
     * Extract structured message from DOM element
     */
    
_extractMessageFromElement($, $el, siteId) {
        const text = $el.text().trim();
        if (!text || text.length < 5) return null;

        // Try to find sender
        let from = 'Unknown';
        const fromSelectors = ['.sender', '.from', '.source', '.number', 'td:first-child', '.from-number'];
        for (const sel of fromSelectors) {
            const found = $el.find(sel).text().trim();
            if (found && found !== text) {
                from = found;
                break;
            }
        }

        // Try to find time
        let time = new Date().toISOString();
        const timeSelectors = ['.time', '.date', '.timestamp', 'td:last-child', '.received'];
        for (const sel of timeSelectors) {
            const found = $el.find(sel).text().trim();
            if (found && found !== text && found !== from) {
                time = this._parseTime(found);
                break;
            }
        }

        // If no specific time found, try to parse from text
        if (time === new Date().toISOString()) {
            // Look for time patterns in the text itself
            const timeMatch = text.match(/\d{1,2}[:\/]\d{2}[:\/]\d{2}/);
            if (timeMatch) {
                time = this._parseTime(timeMatch[0]);
            }
        }

        return { from, text, time, siteId };
    },

    /**
     * Hash message for deduplication
     */
    
_hashMessage(msg) {
        const normalized = msg.text.replace(/\s+/g, ' ').trim().toLowerCase();
        return `${msg.from}_${normalized.substring(0, 50)}`;
    },

    /**
     * Find messages received AFTER session started with deduplication
     */
    
_findNewMessage(session, messages) {
        const sessionStart = session.assignedAt;

        for (const msg of messages) {
            const msgTime = new Date(msg.time).getTime();
            const msgHash = this._hashMessage(msg);
            
            // Message arrived after session started (with 5s buffer) and not seen before
            if (msgTime >= sessionStart - 5000 && !session.seenMessageIds.has(msgHash)) {
                session.seenMessageIds.add(msgHash);
                return msg;
            }
        }

        return null;
    },

    /**
     * Process a found message — extract OTP with confidence scoring
     */
    
_processMessage(session, message) {
        const otpResult = this.extractOTP(message.text);
        
        session.messages.push(message);
        session.lastSender = message.from;

        // Update number stats — SMS received successfully
        const stats = this.numberStats.get(session.number) || { 
            success: 0, failure: 0, lastUsed: 0, lastSMSReceived: 0, assignedCount: 0 
        };
        stats.lastSMSReceived = Date.now();
        this.numberStats.set(session.number, stats);

        if (otpResult && otpResult.confidence > 0.5) {
            session.otpCode = otpResult.code;
            session.fullText = message.text;
            session.otpFoundAt = Date.now();

            // Update success stats
            stats.success++;
            this.numberStats.set(session.number, stats);

            logger.info('OTP found in free session', {
                sessionId: session.sessionId,
                number: this.maskPhone(session.number),
                otpLength: otpResult.code.length,
                confidence: otpResult.confidence,
                sender: message.from,
                deliveryTime: Date.now() - session.assignedAt
            });

            return {
                success: true,
                status: 'RECEIVED',
                otp: otpResult.code,
                fullText: message.text,
                sender: message.from,
                number: session.number,
                deliveryTime: Date.now() - session.assignedAt,
                confidence: otpResult.confidence
            };
        }

        // Message found but no high-confidence OTP — still return for transparency
        return {
            success: false,
            status: 'MESSAGE_NO_OTP',
            message: 'SMS received but no clear OTP detected',
            rawText: message.text,
            sender: message.from,
            number: session.number,
            detectedCodes: otpResult ? [otpResult.code] : [],
            confidence: otpResult?.confidence || 0
        };
    },

    _parseTime(timeStr) {
        if (!timeStr) return new Date().toISOString();

        // Try standard ISO/UTC formats first
        const isoDate = new Date(timeStr);
        if (!isNaN(isoDate.getTime())) {
            return isoDate.toISOString();
        }

        const now = new Date();
        const lower = timeStr.toLowerCase().trim();

        // Relative time parsing
        if (lower.includes('just now') || lower === 'now') {
            return now.toISOString();
        }
        
        const minMatch = lower.match(/(\d+)\s*min/i);
        if (minMatch) {
            const mins = parseInt(minMatch[1]);
            now.setMinutes(now.getMinutes() - mins);
            return now.toISOString();
        }

        const hourMatch = lower.match(/(\d+)\s*hour/i);
        if (hourMatch) {
            const hours = parseInt(hourMatch[1]);
            now.setHours(now.getHours() - hours);
            return now.toISOString();
        }

        const secMatch = lower.match(/(\d+)\s*sec/i);
        if (secMatch) {
            const secs = parseInt(secMatch[1]);
            now.setSeconds(now.getSeconds() - secs);
            return now.toISOString();
        }

        // Try common formats: "MM/DD/YYYY HH:MM", "DD-MM-YYYY HH:MM", etc.
        const formats = [
            /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\s+(\d{1,2}):(\d{2})/,
            /(\d{1,2}):(\d{2}):(\d{2})/,
            /(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})/i
        ];

        for (const fmt of formats) {
            const match = timeStr.match(fmt);
            if (match) {
                const parsed = new Date(timeStr);
                if (!isNaN(parsed.getTime())) {
                    return parsed.toISOString();
                }
            }
        }

        return now.toISOString();
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  POLLING ENGINE v2 — Live poll with real-time status and timeout handling
    // ═══════════════════════════════════════════════════════════════════════

    
async pollForSMS(sessionId, onStatusUpdate = null) {
        const session = this.activeSessions.get(sessionId);
        if (!session) {
            throw new Error('SESSION_NOT_FOUND');
        }

        const startTime = Date.now();
        const timeoutAt = startTime + this.POLL_CONFIG.timeout;
        let polls = 0;

        return new Promise((resolve) => {
            const check = async () => {
                polls++;
                const now = Date.now();

                // Timeout reached
                if (now > timeoutAt) {
                    await this._handleTimeout(session, sessionId, polls, startTime, onStatusUpdate, resolve);
                    return;
                }

                // Status update callback
                if (onStatusUpdate) {
                    try {
                        await onStatusUpdate({
                            status: 'POLLING',
                            message: `Checking inbox... (poll ${polls}, ${Math.round((now - startTime) / 1000)}s)`,
                            polls,
                            elapsed: Math.round((now - startTime) / 1000),
                            number: session.number
                        });
                    } catch (e) {
                        // Callback error shouldn't stop polling
                    }
                }

                // Check for SMS
                const result = await this.checkSMS(sessionId);

                if (result.success) {
                    const successResult = {
                        success: true,
                        status: 'RECEIVED',
                        otp: result.otp,
                        fullText: result.fullText,
                        number: result.number,
                        sender: result.sender,
                        deliveryTime: now - startTime,
                        polls,
                        confidence: result.confidence
                    };

                    if (onStatusUpdate) {
                        try { await onStatusUpdate(successResult); } catch (e) {}
                    }
                    resolve(successResult);
                    return;
                }

                // If we got a MESSAGE_NO_OTP, still notify but continue polling
                // (user might want to see the message even without OTP)
                if (result.status === 'MESSAGE_NO_OTP' && onStatusUpdate) {
                    try { 
                        await onStatusUpdate({
                            status: 'MESSAGE_NO_OTP',
                            rawText: result.rawText,
                            sender: result.sender,
                            message: 'SMS received but no OTP detected. Continuing to poll...'
                        }); 
                    } catch (e) {}
                }

                // Schedule next check
                setTimeout(check, this.POLL_CONFIG.interval);
            };

            check();
        });
    },

    async _handleTimeout(session, sessionId, polls, startTime, onStatusUpdate, resolve) {
        session.status = 'TIMEOUT';

        // Update failure stats
        const stats = this.numberStats.get(session.number) || { 
            success: 0, failure: 0, lastUsed: 0, lastSMSReceived: 0, assignedCount: 0 
        };
        stats.failure++;
        this.numberStats.set(session.number, stats);

        // Smart blacklisting: only blacklist if never received SMS and multiple failures
        const totalAttempts = stats.success + stats.failure;
        const neverReceivedSMS = !stats.lastSMSReceived || stats.lastSMSReceived < session.assignedAt - 86400000;
        
        if (stats.failure >= 3 && (stats.success === 0 || neverReceivedSMS)) {
            this.blacklist.set(session.number, {
                reason: 'TIMEOUT_NO_SMS',
                timestamp: Date.now(),
                permanent: false // Can be retried after cooldown
            });
            logger.info('Number blacklisted', { 
                number: this.maskPhone(session.number), 
                failures: stats.failure,
                reason: 'Consistent timeout without SMS'
            });
        }

        const result = {
            success: false,
            status: 'TIMEOUT',
            error: 'No SMS received within timeout period',
            sessionId,
            number: session.number,
            polls,
            duration: Date.now() - startTime,
            suggestRetry: stats.failure < 3,
            providerHealth: this.getProviderHealth()
        };

        if (onStatusUpdate) {
            try { await onStatusUpdate(result); } catch (e) {}
        }
        resolve(result);
    },

    async getSMS(sessionId) {
        return this.checkSMS(sessionId);
            },

    delay(ms) {
        return new Promise(r => setTimeout(r, ms));
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  OTP EXTRACTION v2 — Confidence-scored multi-pattern extraction
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Extract OTP with confidence scoring
     * Returns: { code: string, confidence: number (0-1) } or null
     */
    

extractOTP(text) {
        if (!text) return null;

        const candidates = [];
        const lowerText = text.toLowerCase();

        // Pattern definitions with weights
        const patterns = [
            // High confidence: explicit OTP/code keywords with colon/space
            { 
                pattern: /(?:your|the|verification|auth|security)[\s]+(?:code|otp|pin|token)[\s]*[:：is\s]+(\d{4,8})/i,
                weight: 1.0,
                name: 'explicit_code'
            },
            // High confidence: "code is 123456"
            { 
                pattern: /(?:code|otp|pin|token)[\s]+(?:is|：|:)[\s]*(\d{4,8})/i,
                weight: 0.95,
                name: 'code_is'
            },
            // High confidence: Chinese format
            { 
                pattern: /验证码[为是：\s]+(\d{4,8})/,
                weight: 0.95,
                name: 'chinese_verification'
            },
            // High confidence: Russian format
            { 
                pattern: /код[:\s]+(\d{4,8})/i,
                weight: 0.9,
                name: 'russian_code'
            },
            // Medium confidence: "is 123456" near code words
            { 
                pattern: /(?:is|：)[\s]*(\d{4,8})[\s]*(?:is your|your code|code is)/i,
                weight: 0.85,
                name: 'is_your_code'
            },
            // Medium confidence: standalone in context
            { 
                pattern: /(?:confirm|verify|authentication|access)[^\d]{0,20}(\d{4,8})/i,
                weight: 0.7,
                name: 'context_verify'
            },
            // Medium confidence: after "use code" or similar
            { 
                pattern: /(?:use|enter|input|type)[^\d]{0,15}(\d{4,8})/i,
                weight: 0.65,
                name: 'use_code'
            },
            // Lower confidence: just digits in message (but filter out phone numbers)
            { 
                pattern: /\b(\d{4,8})\b/g,
                weight: 0.4,
                name: 'standalone_digits',
                global: true
            }
        ];

        for (const def of patterns) {
            if (def.global) {
                // Handle global patterns (multiple matches)
                let match;
                while ((match = def.pattern.exec(text)) !== null) {
                    const code = match[1];
                    if (this._isValidOTP(code, text, match.index)) {
                        candidates.push({ code, confidence: def.weight, name: def.name, index: match.index });
                    }
                }
            } else {
                const match = text.match(def.pattern);
                if (match) {
                    const code = match[1];
                    if (this._isValidOTP(code, text, match.index)) {
                        candidates.push({ code, confidence: def.weight, name: def.name, index: match.index });
                    }
                }
            }
        }

        if (candidates.length === 0) return null;

        // Sort by confidence, then prefer codes near keywords
        candidates.sort((a, b) => {
            if (b.confidence !== a.confidence) return b.confidence - a.confidence;
            // Prefer earlier in text (usually main code, not phone numbers at end)
            return a.index - b.index;
        });

        const best = candidates[0];
        
        // Boost confidence if multiple patterns agree on same code
        const agreeing = candidates.filter(c => c.code === best.code);
        if (agreeing.length > 1) {
            best.confidence = Math.min(best.confidence + 0.15, 1.0);
        }

        return { code: best.code, confidence: best.confidence };
    },

    /**
     * Validate that extracted digits are likely an OTP, not a phone number or date
     */
    
_isValidOTP(code, fullText, position) {
        if (!/^\d{4,8}$/.test(code)) return false;
        
        // Reject if it's part of a phone number pattern in the text
        const surrounding = fullText.substring(Math.max(0, position - 20), position + code.length + 20);
        
        // If surrounded by other digits with dashes/spaces, likely a phone number
        if (/\d[\s\-]\d{3}[\s\-]\d{4}/.test(surrounding)) return false;
        
        // Reject obvious dates (2024, 1990, etc)
        if (/^(19|20)\d{2}$/.test(code) && code.length === 4) {
            // Unless explicitly called a code
            const before = fullText.substring(Math.max(0, position - 30), position).toLowerCase();
            if (!/(code|otp|pin|verify|验证码|код)/.test(before)) return false;
        }

        return true;
    }
};

export default smsMethods;
