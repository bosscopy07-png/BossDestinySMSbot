// services/sms/freeNumberProbe.js — pure logic for deciding whether a PUBLIC free number is worth giving to a user.
// (No network / no database: everything is injected, so it is unit-tested.)

const ALIASES = {
    whatsapp: ['whatsapp'], telegram: ['telegram'], instagram: ['instagram'], facebook: ['facebook', 'fb-'], google: ['google', 'gmail', 'g-'],
    tiktok: ['tiktok'], twitter: ['twitter', 'x.com'], discord: ['discord'], snapchat: ['snapchat'], amazon: ['amazon'], microsoft: ['microsoft'],
    uber: ['uber'], paypal: ['paypal'], netflix: ['netflix'], linkedin: ['linkedin'], viber: ['viber'], signal: ['signal'], wechat: ['wechat']
};

export function serviceKeywords(service) {
    const s = String(service || '').trim().toLowerCase();
    if (!s || s === 'any') return [];
    const key = Object.keys(ALIASES).find(k => s.includes(k));
    return key ? ALIASES[key] : [s.replace(/[^a-z0-9]/g, '')].filter(x => x.length >= 3);
}

/**
 * Decide from the public inbox contents whether the number is likely to work.
 *  - EMPTY_INBOX : nothing ever received => dead / not real
 *  - STALE       : nothing for `maxIdleHours` => abandoned
 *  - BURNED_FOR_SERVICE : the requested service already texted this number recently => it is already registered there
 */
export function assessInbox(messages, { service = 'Any', now = Date.now(), maxIdleHours = 72, burnedWindowHours = 72 } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return { ok: false, reason: 'EMPTY_INBOX' };
    const stamped = messages.map(m => ({ m, t: new Date(m.time).getTime() })).filter(x => Number.isFinite(x.t));
    const last = stamped.length ? Math.max(...stamped.map(x => x.t)) : now;
    const ageHours = Math.max(0, (now - last) / 3600e3);
    if (ageHours > maxIdleHours) return { ok: false, reason: 'STALE', ageHours };
    const kws = serviceKeywords(service);
    if (kws.length) {
        const burned = stamped.some(({ m, t }) => (now - t) / 3600e3 <= burnedWindowHours && kws.some(k => `${m.text || ''} ${m.from || ''}`.toLowerCase().includes(k)));
        if (burned) return { ok: false, reason: 'BURNED_FOR_SERVICE', ageHours };
    }
    return { ok: true, lastMessageAt: new Date(last), ageHours, count: messages.length };
}

/** If a site's inbox parser has NEVER produced a message after several tries, the parser (not the numbers) is broken: fail open. */
export function shouldFailOpen(stats, minEmpty = 5) { return !!stats && stats.ok === 0 && stats.empty >= minEmpty; }

/** Probe ranked candidates in small parallel batches; return the best-ranked one that passes (and is not taken). */
export async function selectWorkingNumber({ ranked, probe, isTaken = () => false, maxProbes = 9, batchSize = 3 }) {
    const pool = ranked.slice(0, maxProbes);
    for (let i = 0; i < pool.length; i += batchSize) {
        const batch = pool.slice(i, i + batchSize);
        const results = await Promise.all(batch.map(c => probe(c).catch(() => ({ ok: false, reason: 'PROBE_ERROR' }))));
        for (let j = 0; j < batch.length; j++) if (results[j].ok && !isTaken(batch[j])) return { candidate: batch[j], probe: results[j] };
    }
    return null;
}
