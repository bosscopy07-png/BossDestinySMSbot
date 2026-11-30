// services/sms/adAward.js — pure, dependency-injected logic for ad links and awarding ad credits (unit-tested).

/** Public URL of the ad interstitial. Uses APP_URL (config.app.url) — NOT the non-existent config.baseUrl the old code read. */
export function buildAdUrl({ appUrl, verificationId, userId }) {
    const base = String(appUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]+/i.test(base)) return null;
    return `${base}/webhooks/ad/redirect?vid=${encodeURIComponent(verificationId)}&uid=${encodeURIComponent(userId)}`;
}

export const OPEN_STATUSES = ['PENDING', 'STARTED', 'WATCHED'];

/**
 * Award ad credits exactly once.
 *  1. Atomically CLAIM the verification (open -> COMPLETED). A double tap / replayed postback / concurrent worker gets null here.
 *  2. Credit the user. If that fails, the claim is rolled back so the user can retry (never credited without a claim, never claimed without credit).
 *  3. Bookkeeping (AdView row, transaction log) is best-effort and can no longer cause a second award.
 */
export async function awardCredits({ models, verification, userId, metadata = {}, now = () => new Date(), log = {} }) {
    const { User, AdView, AdVerification } = models;
    const uid = String(userId);
    const claimed = await AdVerification.findOneAndUpdate(
        { verificationId: verification.verificationId, userId: uid, status: { $in: OPEN_STATUSES } },
        { $set: { status: 'COMPLETED', claimedAt: now(), watchDuration: metadata.elapsed || 0 } },
        { new: true }
    );
    if (!claimed) return { success: false, error: 'ALREADY_COMPLETED', message: 'Credits already claimed for this ad.' };

    let userAfter;
    try {
        userAfter = await User.findOneAndUpdate({ userId: uid }, { $inc: { adCredits: verification.credits } }, { new: true });
        if (!userAfter) throw new Error('User not found during award');
    } catch (error) {
        await AdVerification.findOneAndUpdate({ verificationId: verification.verificationId }, { $set: { status: 'STARTED', claimedAt: null } }).catch(() => {});
        log.error?.('Failed to award ad credits (claim rolled back)', { verificationId: verification.verificationId, error: error.message });
        return { success: false, error: 'AWARD_FAILED', message: 'System error. Please try again.' };
    }

    try {
        await AdView.create({
            viewId: verification.verificationId, userId: uid, network: verification.urlType, creditsEarned: verification.credits,
            status: 'COMPLETED', completedAt: now(), watchDuration: metadata.elapsed || 0,
            metadata: { ...metadata, source: metadata.source || 'time_based_claim' }
        });
    } catch (e) { log.warn?.('AdView record failed (credits already awarded)', { verificationId: verification.verificationId, error: e.message }); }

    return { success: true, creditsAdded: verification.credits, totalCredits: userAfter.adCredits, watchDuration: metadata.elapsed };
}
