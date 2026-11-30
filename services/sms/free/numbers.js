// services/sms/free/numbers.js — Getting a number: ranking, liveness probing, session creation, retry/release/cancel
// Mixed into FreeProvider.prototype by services/sms/FreeProvider.js (bodies unchanged: `this` is the FreeProvider instance).
import logger from '../../../utils/logger.js';
import { assessInbox, shouldFailOpen, selectWorkingNumber } from '../freeNumberProbe.js';
import { SITE_CONFIGS, DEFAULT_COUNTRIES } from './config.js';

export const numbersMethods = {
    // ═══════════════════════════════════════════════════════════════════════
    //  NUMBER ACQUISITION — PARALLEL multi-site scraper with health awareness
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Get numbers from all healthy enabled sites, filtered by country preference
     * CREDIT-SAFE: Only deduct after number is validated
     */
    
async getNumber(country = null, service = 'Any', userId = null) {
        const sessionId = `free_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const startTime = Date.now();

        // Ad credit pre-auth (only when ads are enabled)
        let creditDeductionId = null;
        if (userId && this.adSystem) {
            const creditCheck = await this.adSystem.canRequestNumber(userId);
            if (!creditCheck.allowed) {
                const error = new Error(`${creditCheck.reason}: ${creditCheck.message}`);
                error.code = creditCheck.reason;
                error.creditInfo = creditCheck;
                if (creditCheck.reason === 'INSUFFICIENT_CREDITS') { error.needsAd = true; error.shortfall = creditCheck.shortfall; }
                throw error;
            }
            creditDeductionId = await this.adSystem.holdCredits(userId);
        }

        const fail = async (code, message) => {
            if (creditDeductionId) await this.adSystem.releaseHold(creditDeductionId);
            const error = new Error(`${code}: ${message}`);
            error.code = code;
            error.suggestAd = this.adsEnabled;
            error.providerHealth = this.getProviderHealth();
            throw error;
        };

        // Fast path: cached list (still PROBED before use)
        const cacheKey = `numbers_${country || 'all'}`;
        const cached = this._getCached(cacheKey);
        if (cached && cached.length > 0) {
            const hit = await this._assignWorking(sessionId, this._rankNumbers(cached), service, country, startTime, creditDeductionId);
            if (hit) return hit;
        }

        // Scrape all healthy sites in parallel
        const targetCountries = country ? [country] : DEFAULT_COUNTRIES;
        const allNumbers = await this._scrapeAllSitesParallel(targetCountries);
        if (allNumbers.length === 0) return fail('NO_FREE_NUMBERS', 'No numbers available from any provider.');
        this._setCached(cacheKey, allNumbers);

        const hit = await this._assignWorking(sessionId, this._rankNumbers(allNumbers), service, country, startTime, creditDeductionId);
        if (hit) return hit;
        return fail('NO_VALID_NUMBERS', 'No working number found right now (inboxes empty, abandoned, or already used for this service). Try again shortly.');
    },

    /**
     * Probe the best-ranked candidates (small parallel batches) and assign the first one whose public inbox is
     * alive, recently active and NOT already used by the requested service.
     */
    
async _assignWorking(sessionId, ranked, service, country, startTime, creditDeductionId) {
        const picked = await selectWorkingNumber({
            ranked,
            probe: (c) => this._probeNumber(c, service),
            isTaken: (c) => this.assignedNumbers.has(c.number) || this.blacklist.has(c.number)
        });
        if (!picked) return null;
        if (creditDeductionId) await this.adSystem.commitHold(creditDeductionId); // only charge once a WORKING number is found
        return this._createSession(sessionId, picked.candidate, service, country, startTime);
    },

    /** Fetch the number's public inbox and judge it (real liveness check, replaces the old HEAD-and-ignore-errors check). */
    
async _probeNumber(numberData, service) {
        if (this.blacklist.has(numberData.number) || this.assignedNumbers.has(numberData.number)) return { ok: false, reason: 'UNAVAILABLE' };
        const site = SITE_CONFIGS.find(s => s.id === numberData.site);
        if (!site) return { ok: false, reason: 'UNKNOWN_SITE' };
        site.probe = site.probe || { ok: 0, empty: 0 };
        let messages;
        try { messages = await this._fetchMessagesFromSite(site, numberData.number); }
        catch (e) {
            logger.debug('Probe: inbox unreachable', { number: this.maskPhone(numberData.number), site: site.id, error: e.message });
            return { ok: false, reason: 'UNREACHABLE' };
        }
        const verdict = assessInbox(messages, { service });
        if (verdict.reason === 'EMPTY_INBOX') {
            site.probe.empty++;
            if (shouldFailOpen(site.probe)) { logger.warn('Probe: parser never saw messages on this site; allowing unverified', { site: site.id }); return { ok: true, unverified: true }; }
            return verdict;
        }
        site.probe.ok++; site.probe.empty = 0;
        if (verdict.ok) {
            const st = this.numberStats.get(numberData.number) || { success: 0, failure: 0, lastUsed: 0, lastSMSReceived: 0, assignedCount: 0 };
            st.lastSMSReceived = verdict.lastMessageAt.getTime();
            this.numberStats.set(numberData.number, st);
        } else if (verdict.reason === 'STALE') {
            this.blacklist.set(numberData.number, { reason: 'STALE_INBOX', timestamp: Date.now(), permanent: false });
        }
        return verdict;
    },

    /**
     * Rank and select best number with comprehensive scoring
     */
    
_rankNumbers(candidates) {
        return candidates
            .filter(c => !this.blacklist.has(c.number))
            .filter(c => !this.assignedNumbers.has(c.number))
            .map(c => {
                const stats = this.numberStats.get(c.number) || { 
                    success: 0, failure: 0, lastUsed: 0, lastSMSReceived: 0, assignedCount: 0 
                };
                
                const totalAttempts = stats.success + stats.failure;
                const successRate = totalAttempts > 0 ? stats.success / totalAttempts : 0.5;
                
                // Time since last use (hours)
                const hoursSinceUse = (Date.now() - stats.lastUsed) / (1000 * 60 * 60);
                const recencyBonus = Math.min(hoursSinceUse / 24, 1);
                
                // Time since last SMS received ( freshness indicator )
                const hoursSinceSMS = stats.lastSMSReceived 
                    ? (Date.now() - stats.lastSMSReceived) / (1000 * 60 * 60) 
                    : 48; // Default to 48h if never received
                
                // Freshness score: numbers that recently received SMS are preferred
                const freshnessScore = Math.max(0, 1 - (hoursSinceSMS / 24));

                // Penalize overused numbers
                const usagePenalty = Math.min(stats.assignedCount / 10, 0.5);

                const score = (
                    (c.priority * 10) * 
                    (successRate + 0.2) * 
                    (1 + recencyBonus) * 
                    (1 + freshnessScore) * 
                    (1 - usagePenalty)
                );

                return { ...c, score, successRate, stats };
            })
            .sort((a, b) => b.score - a.score);
    },

    _selectBestNumber(candidates) {
        const ranked = this._rankNumbers(candidates);
        return ranked[0] || null;
    },

    /**
     * Create a session for the selected number
     */
    
_createSession(sessionId, numberData, service, country, startTime) {
        this.activeSessions.set(sessionId, {
            sessionId,
            number: numberData.number,
            siteId: numberData.site,
            siteName: numberData.siteName,
            assignedAt: Date.now(),
            service,
            country: country || numberData.country,
            status: 'ACTIVE',
            messages: [],
            seenMessageIds: new Set(), // Track by content hash to prevent duplicates
            retryCount: 0,
            otpCode: null,
            fullText: null,
            lastPollAt: 0,
            pollCount: 0
        });

        this.assignedNumbers.set(numberData.number, {
            sessionId,
            assignedAt: Date.now()
        });

        // Update stats
        const stats = this.numberStats.get(numberData.number) || { 
            success: 0, failure: 0, lastUsed: 0, lastSMSReceived: 0, assignedCount: 0 
        };
        stats.lastUsed = Date.now();
        stats.assignedCount++;
        this.numberStats.set(numberData.number, stats);

        logger.info('Free number assigned', {
            sessionId,
            site: numberData.siteName,
            number: this.maskPhone(numberData.number),
            country: numberData.country,
            duration: Date.now() - startTime,
            score: numberData.score?.toFixed(2) || 'N/A'
        });

        return {
            phoneNumber: numberData.number,
            provider: this.name,
            providerNumberId: sessionId,
            country: numberData.country,
            service,
            cost: 0,
            isPublic: true,
            source: numberData.siteName,
            sessionId,
            warning: 'FREE TIER: Public/shared number. Anyone can see SMS. Not for sensitive accounts.'
        };
    },

            // ═══════════════════════════════════════════════════════════════════════
    //  RETRY SYSTEM v2 — Smart retry with provider rotation
    // ═══════════════════════════════════════════════════════════════════════

    
async retryWithNewNumber(sessionId, country = null, service = 'Any', userId = null) {
        const oldSession = this.activeSessions.get(sessionId);
        if (!oldSession) throw new Error('SESSION_NOT_FOUND');

        if (oldSession.retryCount >= this.POLL_CONFIG.maxRetries) {
            return {
                success: false,
                status: 'MAX_RETRIES',
                error: 'Maximum retries reached. Please try again later or upgrade to premium.',
                suggestUpgrade: true
            };
        }

        // Blacklist the failed number (temporary)
        this.blacklist.set(oldSession.number, {
            reason: 'RETRY_AFTER_TIMEOUT',
            timestamp: Date.now(),
            permanent: false
        });

        // Release old session
        await this.releaseSession(sessionId);
        await this.delay(2000);

        // Try to get new number (will check credits again if userId provided)
        oldSession.retryCount++;
        
        try {
            // Force cache refresh to get fresh numbers
            this.cache.delete(`numbers_${country || oldSession.country || 'all'}`);
            
            const newNum = await this.getNumber(country || oldSession.country, service, userId);
            return {
                success: true,
                newSessionId: newNum.sessionId,
                newNumber: newNum.phoneNumber,
                retryCount: oldSession.retryCount,
                maxRetries: this.POLL_CONFIG.maxRetries
            };
        } catch (error) {
            return {
                success: false,
                status: 'RETRY_FAILED',
                error: error.message,
                code: error.code || 'UNKNOWN',
                suggestAd: error.code === 'INSUFFICIENT_CREDITS' || error.code === 'NO_FREE_NUMBERS'
            };
        }
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  CANCEL / RELEASE v2
    // ═══════════════════════════════════════════════════════════════════════

    
async cancelNumber(sessionId) {
        return this.releaseSession(sessionId);
    },

    async finishNumber(sessionId) {
        return this.releaseSession(sessionId);
    },

    releaseSession(sessionId) {
        const session = this.activeSessions.get(sessionId);
        if (!session) return { success: true, status: 'ALREADY_RELEASED' };

        this.assignedNumbers.delete(session.number);
        this.activeSessions.delete(sessionId);

        logger.info('Free session released', {
            sessionId,
            number: this.maskPhone(session.number),
            duration: Date.now() - session.assignedAt,
            polls: session.pollCount,
            messages: session.messages.length
        });

        return { success: true, status: 'RELEASED' };
    }
};

export default numbersMethods;
