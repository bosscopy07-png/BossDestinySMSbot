// ═══════════════════════════════════════════════════════════════════════════════
// AdCreditSystem.js — MongoDB-backed, cross-process safe
// FIXED: Removed all freeUsedToday mutations — bot controls daily limits
// ═══════════════════════════════════════════════════════════════════════════════

import { User, AdView, CreditTransaction, AdVerification } from '../../models/index.js';
import logger from '../../utils/logger.js';
import config from '../../config/env.js';
import crypto from 'crypto';
import { buildAdUrl, awardCredits, OPEN_STATUSES } from './adAward.js';

class AdCreditSystem {
    constructor() {
        this.PRIMARY_URL = config.adSystem?.primaryUrl || process.env.AD_PRIMARY_URL || 'https://omg10.com/4/10967769';
        this.FALLBACK_URL = config.adSystem?.fallbackUrl || process.env.AD_FALLBACK_URL || 'https://www.profitablecpmratenetwork.com/zs5wg1ki?key=cb472c48fad6246f544094483b9f9bcc';

        // FIX: Removed DAILY_FREE_LIMIT from COSTS — bot controls this, not ad system
        this.COSTS = {
            NUMBER_REQUEST: config.adSystem?.creditsPerRequest || 2
        };

        this.CREDITS_PER_AD = parseInt(process.env.AD_CREDITS_PER_VIEW || '2', 10) || 2;
        this.MIN_WATCH_TIME = 30000;
        this.CLAIM_COOLDOWN = 60000;
        this.MAX_CLAIMS_PER_HOUR = 10;
        this.HOLD_EXPIRY_MS = 30000;

        this.POSTBACK_SECRET = config.adSystem?.postbackSecret || process.env.AD_POSTBACK_SECRET || 'default-secret-change-me';

        // In-memory tracking (kept for speed, but backed by MongoDB)
        this.activeHolds = new Map();
        this.userClaimHistory = new Map();
        this.userHoldHistory = new Map();

        this.MAX_CLAIM_HISTORY_PER_USER = 50;
        this.MAX_HOLDS_PER_USER = 5;

        this._startCleanupInterval();

        logger.info('AdCreditSystem v3-FIXED initialized', {
            primaryUrl: this._maskUrl(this.PRIMARY_URL),
            costPerRequest: this.COSTS.NUMBER_REQUEST
        });
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  VERIFICATION CRUD (MongoDB-backed)
    // ═══════════════════════════════════════════════════════════════════════

    async createVerification(userId, networkType = 'primary') {
        const verificationId = `ad_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
        const isPrimary = networkType === 'primary';
        const networkEnum = isPrimary ? 'omg10' : 'profitablecpm';

        const verification = await AdVerification.create({
            verificationId,
            userId: String(userId),
            credits: this.CREDITS_PER_AD,
            status: 'PENDING',
            urlType: networkEnum
        });

        logger.info('Ad verification created', { userId, verificationId, network: networkEnum });

        return {
            verificationId,
            adUrl: this._buildAdUrl(verificationId, userId),
            network: networkEnum,
            creditValue: this.CREDITS_PER_AD,
            minWatchTime: this.MIN_WATCH_TIME
        };
    }

    async getVerification(verificationId) {
        return AdVerification.findOne({ verificationId }).lean();
    }

    async updateVerification(verificationId, updates) {
        return AdVerification.findOneAndUpdate(
            { verificationId },
            { $set: updates },
            { new: true }
        ).lean();
    }

    async cleanupOldVerifications() {
        const cutoff = new Date(Date.now() - 3600000);
        
        const result = await AdVerification.deleteMany({
            createdAt: { $lt: cutoff },
            status: { $in: ['PENDING', 'STARTED', 'WATCHED'] }
        });
        
        if (result.deletedCount > 0) {
            logger.debug('Cleaned old ad verifications', { count: result.deletedCount });
        }
        
        return result.deletedCount;
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  AD VIEW GENERATION
    // ═══════════════════════════════════════════════════════════════════════

    async generateAdView(userId, networkType = 'primary') {
        const recentGens = this._getRecentAdGenerations(userId, 60000);
        if (recentGens > 5) {
            return {
                success: false,
                error: 'RATE_LIMITED',
                message: 'Too many ad requests. Please slow down.'
            };
        }

        let result;
        try { result = await this.createVerification(userId, networkType); }
        catch (e) { logger.error('Ad generation failed', { error: e.message }); return { success: false, error: e.message, message: e.message === 'APP_URL_NOT_CONFIGURED' ? 'Ads are not configured yet (APP_URL missing).' : 'Ad unavailable. Please try again.' }; }
        this._recordAdGeneration(userId);

        return {
            success: true,
            ...result
        };
    }

    _buildAdUrl(verificationId, userId) {
        // Public base URL of THIS server (set APP_URL in .env). The old code read config.baseUrl, which does not exist.
        const appUrl = config.app?.url || process.env.APP_URL || process.env.BASE_URL;
        const url = buildAdUrl({ appUrl, verificationId, userId });
        if (!url) throw new Error('APP_URL_NOT_CONFIGURED');
        if (/api\.swiftsms\.com|yourbot\.com/i.test(appUrl)) logger.warn('APP_URL looks like a placeholder — ad links will not reach your server. Set APP_URL in .env', { appUrl });
        return url;
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  RECORD AD START — MongoDB-backed
    // ═══════════════════════════════════════════════════════════════════════

    async recordAdStart(verificationId, requestingUserId) {
        const verification = await this.getVerification(verificationId);

        if (!verification) {
            return { success: false, error: 'VERIFICATION_NOT_FOUND' };
        }

        if (verification.userId !== String(requestingUserId)) {
            logger.warn('Ad start ownership mismatch', {
                expected: verification.userId,
                got: requestingUserId
            });
            return { success: false, error: 'OWNERSHIP_MISMATCH' };
        }

        if (verification.status === 'COMPLETED') {
            return { success: false, error: 'ALREADY_COMPLETED' };
        }

        const updated = await this.updateVerification(verificationId, {
            startTime: new Date(),
            status: 'STARTED'
        });

        logger.info('Ad watch started', {
            userId: verification.userId,
            verificationId,
            startedAt: updated.startTime
        });

        return {
            success: true,
            startedAt: updated.startTime,
            minWatchTime: this.MIN_WATCH_TIME,
            canClaimAt: new Date(Date.now() + this.MIN_WATCH_TIME)
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  CLAIM CREDITS — MongoDB-backed
    // ═══════════════════════════════════════════════════════════════════════

    async claimCredits(verificationId, requestingUserId, userMetadata = {}) {
        const verification = await this.getVerification(verificationId);

        if (!verification) {
            return {
                success: false,
                error: 'VERIFICATION_NOT_FOUND',
                message: 'Ad session expired. Please watch a new ad.'
            };
        }

        if (verification.userId !== String(requestingUserId)) {
            return { success: false, error: 'OWNERSHIP_MISMATCH' };
        }

        if (verification.status === 'COMPLETED') {
            return {
                success: false,
                error: 'ALREADY_COMPLETED',
                message: 'Credits already claimed for this ad.'
            };
        }

        if (!verification.startTime) {
            return {
                success: false,
                error: 'WATCH_NOT_STARTED',
                message: 'Please open the ad first.',
                minWatchTime: Math.floor(this.MIN_WATCH_TIME / 1000)
            };
        }

        const elapsed = Date.now() - new Date(verification.startTime).getTime();
        if (elapsed < this.MIN_WATCH_TIME) {
            const remaining = Math.ceil((this.MIN_WATCH_TIME - elapsed) / 1000);
            return {
                success: false,
                error: 'TIME_NOT_ELAPSED',
                message: `Please wait ${remaining} more seconds.`,
                elapsed: Math.floor(elapsed / 1000),
                required: Math.floor(this.MIN_WATCH_TIME / 1000),
                remaining
            };
        }

        const lastClaim = this._getLastClaimTime(requestingUserId);
        if (lastClaim && (Date.now() - lastClaim) < this.CLAIM_COOLDOWN) {
            const waitSec = Math.ceil((this.CLAIM_COOLDOWN - (Date.now() - lastClaim)) / 1000);
            return {
                success: false,
                error: 'CLAIM_COOLDOWN',
                message: `Please wait ${waitSec} seconds before your next ad.`,
                waitSeconds: waitSec
            };
        }

        const recentClaims = this._getRecentClaimsCount(requestingUserId, 3600000);
        if (recentClaims >= this.MAX_CLAIMS_PER_HOUR) {
            return {
                success: false,
                error: 'HOURLY_LIMIT_REACHED',
                message: `Ad limit reached: ${this.MAX_CLAIMS_PER_HOUR} per hour. Try again later.`,
                limit: this.MAX_CLAIMS_PER_HOUR
            };
        }

        return this._awardCredits(verification, requestingUserId, {
            elapsed,
            userMetadata,
            claimedAt: Date.now()
        });
    }

    async _awardCredits(verification, requestingUserId, metadata = {}) {
        const result = await awardCredits({
            models: { User, AdView, AdVerification }, verification, userId: requestingUserId, metadata, log: logger
        });
        if (!result.success) return result;
        this._recordClaim(requestingUserId);
        try {
            await this._logTransaction({
                userId: requestingUserId, type: 'AD_AWARD', amount: verification.credits, reason: metadata.source || 'claim',
                metadata: { verificationId: verification.verificationId, network: verification.urlType }
            });
        } catch (e) { logger.warn('Ad credit log failed (credits already awarded)', { error: e.message }); }
        logger.info('Ad credit awarded', { userId: requestingUserId, verificationId: verification.verificationId, credits: verification.credits, watchDuration: metadata.elapsed });
        return result;
    }

    /** Most recent unfinished ad for a user — lets "Check My Credits" work even after a bot restart (no session needed). */
    async getLatestOpenVerification(userId) {
        return AdVerification.findOne({ userId: String(userId), status: { $in: OPEN_STATUSES } }).sort({ createdAt: -1 }).lean();
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  POSTBACK HANDLER
    // ═══════════════════════════════════════════════════════════════════════

    async handlePostback(network, query = {}) {
        const { verify, subId, status } = query;
        const verificationId = verify || subId;

        if (!verificationId) {
            return { success: false, error: 'MISSING_VERIFICATION_ID' };
        }

        if (status !== 'completed' && status !== 'approved') {
            return { success: false, error: 'STATUS_NOT_COMPLETED' };
        }

        const verification = await this.getVerification(verificationId);
        if (!verification) {
            return { success: false, error: 'VERIFICATION_NOT_FOUND' };
        }

        if (verification.status === 'COMPLETED') {
            return { success: false, error: 'ALREADY_COMPLETED' };
        }

        return this._awardCredits(verification, verification.userId, { source: 'postback' });
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  CREDIT INQUIRY — FIXED: Removed all freeUsedToday logic
    // ═══════════════════════════════════════════════════════════════════════

    async getCredits(userId) {
        const user = await User.findOne({ userId: String(userId) }).lean();
        if (!user) {
            return { 
                credits: 0, 
                holds: 0
            };
        }

        const creditBalance = user.adCredits || 0;
        const activeHoldCount = await this._countActiveHolds(userId);

        return {
            credits: creditBalance,
            holds: activeHoldCount,
            // effectiveAvailable = credits minus held credits
            effectiveAvailable: Math.max(0, creditBalance - (activeHoldCount * this.COSTS.NUMBER_REQUEST))
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  CAN REQUEST NUMBER — FIXED: Only checks credit balance, NOT daily limits
    // ═══════════════════════════════════════════════════════════════════════

    async canRequestNumber(userId) {
        const credits = await this.getCredits(userId);

        // FIX: Only check hold limits and credit balance
        // Daily free limits are checked by the bot via _canUseFree()
        if (credits.holds >= this.MAX_HOLDS_PER_USER) {
            return { 
                allowed: false, 
                reason: 'TOO_MANY_HOLDS', 
                message: `You have ${credits.holds} pending requests.`, 
                credits: credits.credits, 
                required: this.COSTS.NUMBER_REQUEST 
            };
        }

        // FIX: Removed DAILY_FREE branch — bot handles free allowance separately
        // Only check if user has enough CREDITS (not free allowance)
        const requiredWithHolds = this.COSTS.NUMBER_REQUEST * (credits.holds + 1);
        
        if (credits.credits >= requiredWithHolds) {
            return { 
                allowed: true, 
                reason: 'CREDITS_SUFFICIENT', 
                credits: credits.credits, 
                required: this.COSTS.NUMBER_REQUEST, 
                remainingAfter: credits.credits - requiredWithHolds
            };
        }

        return { 
            allowed: false, 
            reason: 'INSUFFICIENT_CREDITS', 
            message: `Need ${this.COSTS.NUMBER_REQUEST} credits. You have ${credits.credits}.`, 
            credits: credits.credits, 
            required: this.COSTS.NUMBER_REQUEST, 
            shortfall: requiredWithHolds - credits.credits 
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  HOLD CREDITS — FIXED: Always deducts credits, no "free" holds
    // ═══════════════════════════════════════════════════════════════════════

    async holdCredits(userId) {
        const check = await this.canRequestNumber(userId);
        if (!check.allowed) {
            const error = new Error(check.reason);
            error.code = check.reason;
            error.creditInfo = check;
            throw error;
        }

        const holdId = `hold_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const cost = this.COSTS.NUMBER_REQUEST;  // FIX: Always costs credits

        // Deduct credits immediately
        const result = await User.findOneAndUpdate(
            { userId: String(userId), adCredits: { $gte: cost } },
            { $inc: { adCredits: -cost } },
            { new: true }
        );
        
        if (!result) throw new Error('CREDIT_RACE_CONDITION');

        const holdData = { 
            holdId, 
            userId: String(userId), 
            cost, 
            createdAt: Date.now(), 
            expiresAt: Date.now() + this.HOLD_EXPIRY_MS, 
            status: 'HELD', 
            committed: false, 
            released: false 
        };
        
        this.activeHolds.set(holdId, holdData);
        this._trackUserHold(userId, holdId);

        await this._logTransaction({ 
            userId: String(userId), 
            type: 'HOLD', 
            amount: -cost, 
            holdId, 
            balanceAfter: result.adCredits, 
            reason: 'CREDIT_NUMBER_HOLD' 
        });

        return holdId;
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  RELEASE HOLD — FIXED: Refunds credits, does NOT touch freeUsedToday
    // ═══════════════════════════════════════════════════════════════════════
async releaseHold(holdId) {
        const hold = this.activeHolds.get(holdId);
        if (!hold) return { success: false, error: 'HOLD_NOT_FOUND' };
        if (hold.released || hold.committed) return { success: false, error: 'HOLD_ALREADY_FINALIZED' };

        // FIX: Always refund credits (no special "free" case)
        if (hold.cost > 0) {
            await User.updateOne(
                { userId: hold.userId }, 
                { $inc: { adCredits: hold.cost } }
            );
        }

        hold.status = 'RELEASED'; 
        hold.released = true; 
        hold.releasedAt = Date.now();
        this.activeHolds.set(holdId, hold);

        await this._logTransaction({ 
            userId: hold.userId, 
            type: 'RELEASE', 
            amount: hold.cost, 
            holdId, 
            reason: 'CREDIT_NUMBER_RELEASED' 
        });
        
        return { success: true, refunded: hold.cost };
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  COMMIT HOLD — FIXED: Does NOT touch freeUsedToday
    // ═══════════════════════════════════════════════════════════════════════

    async commitHold(holdId) {
        const hold = this.activeHolds.get(holdId);
        if (!hold) return { success: false, error: 'HOLD_NOT_FOUND' };
        if (hold.released || hold.committed) return { success: false, error: 'HOLD_ALREADY_FINALIZED' };

        // FIX: Removed all freeUsedToday logic — bot handles this

        hold.status = 'COMMITTED'; 
        hold.committed = true; 
        hold.committedAt = Date.now();
        this.activeHolds.set(holdId, hold);

        await this._logTransaction({ 
            userId: hold.userId, 
            type: 'COMMIT', 
            amount: -hold.cost, 
            holdId, 
            reason: 'CREDIT_NUMBER_ASSIGNED' 
        });
        
        return { success: true, cost: hold.cost };
    }

    // ═══════════════════════════════════════════════════════════════════════
    //  INTERNAL HELPERS
    // ═══════════════════════════════════════════════════════════════════════

    async _logTransaction({ userId, type, amount, holdId = null, balanceAfter = null, reason, metadata = {} }) {
        try {
            await CreditTransaction.create({ 
                userId: String(userId), 
                type, 
                amount, 
                holdId, 
                balanceAfter, 
                reason, 
                metadata: { ...metadata, timestamp: new Date() } 
            });
        } catch (error) {
            logger.error('Credit transaction log failed', { userId, type, error: error.message });
        }
    }

        async _countActiveHolds(userId) {
        const holdIds = this.userHoldHistory.get(userId);
        if (!holdIds) return 0;
        let count = 0;
        for (const holdId of holdIds) {
            const hold = this.activeHolds.get(holdId);
            if (hold && !hold.released && !hold.committed && hold.expiresAt > Date.now()) count++;
        }
        return count;
    }

    _trackUserHold(userId, holdId) {
        if (!this.userHoldHistory.has(userId)) this.userHoldHistory.set(userId, new Set());
        this.userHoldHistory.get(userId).add(holdId);
    }

    _cleanupExpiredHolds() {
        const now = Date.now();
        let cleaned = 0;
        for (const [holdId, hold] of this.activeHolds) {
            if (hold.expiresAt < now && !hold.released && !hold.committed) {
                this.releaseHold(holdId).catch(() => {});
                cleaned++;
            }
        }
        return cleaned;
    }

    _recordClaim(userId) {
        if (!this.userClaimHistory.has(userId)) this.userClaimHistory.set(userId, []);
        const history = this.userClaimHistory.get(userId);
        history.push(Date.now());
        if (history.length > this.MAX_CLAIM_HISTORY_PER_USER) history.shift();
    }

    _getLastClaimTime(userId) {
        const history = this.userClaimHistory.get(userId);
        return history?.length > 0 ? history[history.length - 1] : null;
    }

    _getRecentClaimsCount(userId, windowMs) {
        const history = this.userClaimHistory.get(userId);
        return history ? history.filter(t => t > Date.now() - windowMs).length : 0;
    }

    _recordAdGeneration(userId) {
        if (!this.userClaimHistory.has(userId)) this.userClaimHistory.set(userId, []);
        this.userClaimHistory.get(userId).push(-Date.now());
    }

    _getRecentAdGenerations(userId, windowMs) {
        const history = this.userClaimHistory.get(userId);
        return history ? history.filter(t => t < 0 && Math.abs(t) > Date.now() - windowMs).length : 0;
    }

    _startCleanupInterval() {
        setInterval(() => {
            const holdsCleaned = this._cleanupExpiredHolds();
            if (holdsCleaned > 0) logger.debug('Cleanup completed', { holdsCleaned });
        }, 300000);
    }

    getAvailableNetworks() {
        return [
            { id: 'primary', name: 'Watch Ad', creditValue: 2, configured: !!this.PRIMARY_URL, minWatchTime: Math.floor(this.MIN_WATCH_TIME / 1000) },
            { id: 'fallback', name: 'Watch Ad (Alt)', creditValue: 2, configured: !!this.FALLBACK_URL, minWatchTime: Math.floor(this.MIN_WATCH_TIME / 1000) }
        ].filter(n => n.configured);
    }

    _maskUrl(url) {
        if (!url) return 'none';
        try { const u = new URL(url); return `${u.protocol}//${u.hostname}/...`; } catch { return 'invalid'; }
    }
}

let _shared = null;
/** One shared instance for routes (each `new AdCreditSystem()` used to start another cleanup timer: a leak). */
export function getAdCreditSystem() { return _shared || (_shared = new AdCreditSystem()); }

export default AdCreditSystem;
