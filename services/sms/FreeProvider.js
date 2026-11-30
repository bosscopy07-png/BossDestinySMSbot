// ═══════════════════════════════════════════════════════════════════════════════
// FreeProvider.js — Part 1/3: Core Engine, Health-Aware Scraping, Ad Credits
// ═══════════════════════════════════════════════════════════════════════════════

import logger from '../../utils/logger.js';
import AdCreditSystem from './AdCreditSystem.js';
import { SITE_CONFIGS } from './free/config.js';
import { healthMethods } from './free/health.js';
import { scrapingMethods } from './free/scraping.js';
import { numbersMethods } from './free/numbers.js';
import { smsMethods } from './free/sms.js';
import { adsMethods } from './free/ads.js';

class FreeProvider {
    constructor() {
        this.name = 'FREE_PUBLIC';
        this.tier = 'FREE';
        this.isActive = true;

        // Ad credit system
        // Ads are ON by default (watch an ad = credits for Free mode). ADS_ENABLED=false switches them off.
        this.adsEnabled = String(process.env.ADS_ENABLED ?? 'true').toLowerCase() !== 'false';
        this.adSystem = this.adsEnabled ? new AdCreditSystem() : null;

        // Active sessions tracking
        this.activeSessions = new Map();
        this.assignedNumbers = new Map();

        // Success rate tracking per number
        this.numberStats = new Map(); // number -> { success, failure, lastUsed, lastSMSReceived, assignedCount }

        // Blacklist for failed numbers (with reason and timestamp)
        this.blacklist = new Map(); // number -> { reason, timestamp, permanent }

        // In-memory cache
        this.cache = new Map();
        this.CACHE_TTL = 30000;       // 30s for numbers (aggressive refresh for accuracy)
        this.MESSAGE_CACHE_TTL = 8000; // 8s for messages (very fresh)

        // Poll configuration
        this.POLL_CONFIG = {
            interval: 2500,      // 2.5s between polls
            timeout: 120000,     // 2 minutes total timeout
            maxRetries: 2        // Two retries with new number
        };

        // Background jobs
        this.warmInterval = null;
        this.healthCheckInterval = null;
        this.cleanupInterval = null;

        this.startCacheWarming();
        this.startHealthChecks();
        this.startCleanupJob();

        logger.info('FreeProvider v2 initialized', {
            sites: SITE_CONFIGS.filter(s => s.enabled).length,
            cacheTTL: this.CACHE_TTL,
            pollInterval: this.POLL_CONFIG.interval
        });
    }

    maskPhone(phone) {
        if (!phone) return '****';
        const str = phone.toString();
        if (str.length < 4) return '****';
        return str.slice(0, -4).replace(/./g, '*') + str.slice(-4);
    }
}

// ─── Mix the split modules into the class (methods keep working unchanged via `this`) ───
Object.assign(FreeProvider.prototype, healthMethods, scrapingMethods, numbersMethods, smsMethods, adsMethods);

export default FreeProvider;

