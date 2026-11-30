// utils/publicUrl.js — the PUBLIC base URL of this server (used for ad links, payment callbacks, webhook URLs).
// Order: BASE_URL (what the rest of this project already uses) → APP_URL → RENDER_EXTERNAL_URL (set automatically by Render) → PUBLIC_URL.
// The built-in placeholder default (https://api.swiftsms.com) is NEVER used: an unset URL returns null instead of a dead link.
const PLACEHOLDER = /(^|\.)swiftsms\.com|yourbot\.com|example\.(com|org)|localhost:0/i;

export function getPublicBaseUrl(env = process.env) {
    for (const key of ['BASE_URL', 'APP_URL', 'RENDER_EXTERNAL_URL', 'PUBLIC_URL']) {
        const v = String(env[key] || '').trim().replace(/\/+$/, '');
        if (/^https?:\/\/[^/\s]+/i.test(v) && !PLACEHOLDER.test(v)) return v;
    }
    return null;
}
export default getPublicBaseUrl;
