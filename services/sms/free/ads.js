// services/sms/free/ads.js — Ad-credit wrappers (watch an ad = credits for Free mode)
// Mixed into FreeProvider.prototype by services/sms/FreeProvider.js (bodies unchanged: `this` is the FreeProvider instance).


export const adsMethods = {
    
    // ═══════════════════════════════════════════════════════════════════════
    //  AD SYSTEM PROXY METHODS
    // ═══════════════════════════════════════════════════════════════════════

    
async canRequestNumber(userId) {
        // No ads => no credits to check. The per-user daily limit is enforced by the bot (FREE_DAILY_LIMIT).
        return this.adSystem ? this.adSystem.canRequestNumber(userId) : { allowed: true, credits: 0, required: 0 };
    },

    async getCredits(userId) {
        return this.adSystem ? this.adSystem.getCredits(userId) : { credits: 0 };
    },

    async generateAdView(userId, network = 'shorte_st') {
        return this.adSystem ? this.adSystem.generateAdView(userId, network) : { success: false, message: 'Ads are disabled' };
    },

    async handleAdWebhook(verificationId, payload) {
        return this.adSystem ? this.adSystem.handleAdWebhook(verificationId, payload) : { success: false, message: 'Ads are disabled' };
    },

    getAvailableNetworks() {
        return this.adSystem ? this.adSystem.getAvailableNetworks() : [];
    },

    async deductCredits(userId) {
        return this.adSystem ? this.adSystem.deductCredits(userId) : { success: true };
    }
};

export default adsMethods;
