// services/sms/free/health.js — Number cache, cache warming, provider health checks, stale-session cleanup, statistics
// Mixed into FreeProvider.prototype by services/sms/FreeProvider.js (bodies unchanged: `this` is the FreeProvider instance).
import logger from '../../../utils/logger.js';
import { SITE_CONFIGS, COUNTRY_CODES, DEFAULT_COUNTRIES, HEALTH_CONFIG } from './config.js';

export const healthMethods = {
    // ═══════════════════════════════════════════════════════════════════════
    //  CACHE MANAGEMENT v2
    // ═══════════════════════════════════════════════════════════════════════

    
_getCached(key, type = 'numbers') {
        const entry = this.cache.get(key);
        if (!entry) return null;

        const ttl = type === 'messages' ? this.MESSAGE_CACHE_TTL : this.CACHE_TTL;
        if (Date.now() - entry.timestamp > ttl) {
            this.cache.delete(key);
            return null;
        }

        return entry.data;
    },

    _setCached(key, data, type = 'numbers') {
        this.cache.set(key, {
            data,
            timestamp: Date.now(),
            type
        });
    },

    _clearStaleCache() {
        const now = Date.now();
        for (const [key, entry] of this.cache) {
            const ttl = entry.type === 'messages' ? this.MESSAGE_CACHE_TTL : this.CACHE_TTL;
            if (now - entry.timestamp > ttl) {
                this.cache.delete(key);
            }
        }
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  BACKGROUND CACHE WARMING
    // ═══════════════════════════════════════════════════════════════════════

    
startCacheWarming() {
        this.warmInterval = setInterval(async () => {
            try {
                await this._warmCache();
            } catch (e) {
                // Silent fail — cache warming is best-effort
            }
        }, 20000); // Every 20 seconds
    },

    stopCacheWarming() {
        if (this.warmInterval) {
            clearInterval(this.warmInterval);
            this.warmInterval = null;
        }
    },

    async _warmCache() {
        const cacheKey = 'numbers_all';
        const cached = this._getCached(cacheKey);
        if (cached && cached.length > 3) return; // Cache is healthy

        // Fire-and-forget parallel scrape
        this._scrapeAllSitesParallel(DEFAULT_COUNTRIES).then(numbers => {
            if (numbers.length > 0) {
                this._setCached(cacheKey, numbers);
                logger.debug('Cache warmed', { count: numbers.length });
            }
        }).catch(() => {});
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  PROVIDER HEALTH MONITORING (NEW)
    // ═══════════════════════════════════════════════════════════════════════

    
startHealthChecks() {
        this.healthCheckInterval = setInterval(() => {
            this._evaluateProviderHealth();
        }, 60000); // Every minute
    },

    stopHealthChecks() {
        if (this.healthCheckInterval) {
            clearInterval(this.healthCheckInterval);
            this.healthCheckInterval = null;
        }
    },

    _evaluateProviderHealth() {
        const now = Date.now();
        for (const site of SITE_CONFIGS) {
            // Auto-disable if health too low
            if (site.healthScore < HEALTH_CONFIG.MIN_HEALTH_SCORE && site.enabled) {
                site.enabled = false;
                site.disabledUntil = now + HEALTH_CONFIG.DISABLE_DURATION_MS;
                logger.warn(`Provider auto-disabled`, { 
                    site: site.name, 
                    health: site.healthScore,
                    disabledFor: '5m'
                });
            }

            // Re-enable after cooldown
            if (!site.enabled && now > site.disabledUntil) {
                site.enabled = true;
                site.consecutiveFails = 0;
                site.healthScore = Math.min(site.healthScore + 20, 100);
                logger.info(`Provider re-enabled`, { site: site.name });
            }
        }
    },

    _recordProviderSuccess(siteId) {
        const site = SITE_CONFIGS.find(s => s.id === siteId);
        if (!site) return;

        site.lastSuccess = Date.now();
        site.successCount++;
        site.consecutiveFails = 0;
        site.healthScore = Math.min(site.healthScore + HEALTH_CONFIG.HEALTH_RECOVERY_RATE, 100);
    },

    _recordProviderFailure(siteId, error) {
        const site = SITE_CONFIGS.find(s => s.id === siteId);
        if (!site) return;

        site.failCount++;
        site.consecutiveFails++;
        site.healthScore = Math.max(site.healthScore - HEALTH_CONFIG.HEALTH_PENALTY_FAIL, 0);

        // Auto-disable if too many consecutive failures
        if (site.consecutiveFails >= HEALTH_CONFIG.DISABLE_AFTER_CONSECUTIVE_FAILS) {
            site.enabled = false;
            site.disabledUntil = Date.now() + HEALTH_CONFIG.DISABLE_DURATION_MS;
            logger.error(`Provider disabled due to consecutive failures`, {
                site: site.name,
                fails: site.consecutiveFails,
                error: error?.message || 'Unknown'
            });
        }
    },

    // ═══════════════════════════════════════════════════════════════════════
    //  LIFECYCLE
    // ═══════════════════════════════════════════════════════════════════════

    

    
stopCleanupJob() {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
            this.cleanupInterval = null;
        }
        this.stopCacheWarming();
        this.stopHealthChecks();
    },

    cleanupStaleSessions() {
        const now = Date.now();
        const staleThreshold = 10 * 60 * 1000; // 10 minutes
        let cleaned = 0;

        for (const [sessionId, session] of this.activeSessions) {
            if (now - session.assignedAt > staleThreshold && session.status !== 'ACTIVE') {
                this.releaseSession(sessionId);
                cleaned++;
            }
        }

        // Clean leaked assignedNumbers entries
        for (const [number, data] of this.assignedNumbers) {
            if (!this.activeSessions.has(data.sessionId)) {
                this.assignedNumbers.delete(number);
            }
        }

        if (cleaned > 0) {
            logger.info('Cleaned stale free sessions', { cleaned });
        }
    },

// In FreeProvider.js — startCleanupJob
startCleanupJob() {
    if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    this.cleanupInterval = setInterval(async () => {
        this.cleanupStaleSessions();
        this._clearStaleCache();
        
        // Fix: await the async cleanup
        if (this.adSystem?.cleanupOldVerifications) {
            try {
                await this.adSystem.cleanupOldVerifications();
            } catch (e) {
                logger.debug('Ad cleanup failed', { error: e.message });
            }
        }
    }, 120000);
},

    // ═══════════════════════════════════════════════════════════════════════
    //  STATS & HEALTH v2 — Comprehensive monitoring
    // ═══════════════════════════════════════════════════════════════════════

    
getProviderHealth() {
        return SITE_CONFIGS.map(s => ({
            id: s.id,
            name: s.name,
            enabled: s.enabled,
            disabledUntil: s.disabledUntil > Date.now() ? new Date(s.disabledUntil).toISOString() : null,
            priority: s.priority,
            healthScore: s.healthScore,
            consecutiveFails: s.consecutiveFails,
            successCount: s.successCount,
            failCount: s.failCount,
            lastSuccess: s.lastSuccess ? new Date(s.lastSuccess).toISOString() : null,
            status: s.enabled ? (s.healthScore > 70 ? 'HEALTHY' : s.healthScore > 30 ? 'DEGRADED' : 'UNHEALTHY') : 'DISABLED'
        }));
    },

    getActiveSessions() {
        return Array.from(this.activeSessions.entries()).map(([id, s]) => ({
            sessionId: id,
            number: this.maskPhone(s.number),
            status: s.status,
            service: s.service,
            site: s.siteName,
            messages: s.messages.length,
            polls: s.pollCount,
            elapsed: Math.floor((Date.now() - s.assignedAt) / 1000),
            hasOTP: !!s.otpCode
        }));
    },

    getStats() {
        const stats = {
            name: this.name,
            isActive: this.isActive,
            activeSessions: this.activeSessions.size,
            blacklistedNumbers: this.blacklist.size,
            cachedEntries: this.cache.size,
            sites: SITE_CONFIGS.length,
            timestamp: new Date().toISOString()
        };

        stats.providerHealth = this.getProviderHealth();

        stats.numberStats = Array.from(this.numberStats.entries())
            .map(([num, data]) => ({
                number: this.maskPhone(num),
                success: data.success,
                failure: data.failure,
                assignedCount: data.assignedCount,
                lastSMSReceived: data.lastSMSReceived ? new Date(data.lastSMSReceived).toISOString() : null,
                rate: data.success + data.failure > 0
                    ? (data.success / (data.success + data.failure) * 100).toFixed(1) + '%'
                    : 'N/A',
                blacklisted: this.blacklist.has(num) ? this.blacklist.get(num).reason : false
            }))
            .sort((a, b) => {
                const rateA = parseFloat(a.rate) || 0;
                const rateB = parseFloat(b.rate) || 0;
                return rateB - rateA;
            });

        // Session summary
        const sessions = Array.from(this.activeSessions.values());
        stats.sessionSummary = {
            active: sessions.filter(s => s.status === 'ACTIVE').length,
            timeout: sessions.filter(s => s.status === 'TIMEOUT').length,
            withOTP: sessions.filter(s => !!s.otpCode).length,
            totalMessages: sessions.reduce((sum, s) => sum + s.messages.length, 0)
        };

        return stats;
    },

    getNumbersByCountry(countryCode) {
        const allNumbers = [];
        for (const [num, data] of this.numberStats) {
            if (this._detectCountry(num) === countryCode) {
                allNumbers.push({
                    number: num,
                    ...data,
                    blacklisted: this.blacklist.has(num) ? this.blacklist.get(num) : false,
                    currentlyAssigned: this.assignedNumbers.has(num)
                });
            }
        }
        return allNumbers.sort((a, b) => (b.lastSMSReceived || 0) - (a.lastSMSReceived || 0));
    },

    /**
     * Force refresh provider status (manual recovery)
     */
    
resetProviderHealth(siteId) {
        const site = SITE_CONFIGS.find(s => s.id === siteId);
        if (!site) return false;
        
        site.enabled = true;
        site.healthScore = 100;
        site.consecutiveFails = 0;
        site.disabledUntil = 0;
        site.failCount = 0;
        
        logger.info('Provider health manually reset', { site: site.name });
        return true;
    },

    /**
     * Get recommended countries based on current provider availability
     */
    
getRecommendedCountries() {
        const availableCountries = new Set();
        
        for (const [num, stats] of this.numberStats) {
            if (this.blacklist.has(num)) continue;
            const country = this._detectCountry(num);
            if (country !== 'UNKNOWN') {
                availableCountries.add(country);
            }
        }

        return Array.from(availableCountries).map(code => ({
            code,
            ...COUNTRY_CODES[code],
            numbersAvailable: this.getNumbersByCountry(code).filter(n => !n.blacklisted).length
        })).sort((a, b) => b.numbersAvailable - a.numbersAvailable);
    }
};

export default healthMethods;
