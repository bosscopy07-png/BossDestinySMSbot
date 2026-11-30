// services/sms/free/config.js — site list, country codes and health thresholds for the free (public SMS) provider

// ─── Site Configurations v2 ────────────────────────────────────────────────────
// Added: health tracking fields, lastSuccess timestamp, failCount
export const SITE_CONFIGS = [
    {
        id: 'receive_a_sms',
        name: 'receive-a-sms.com',
        enabled: true,
        baseUrl: 'https://receive-a-sms.com',
        numbersPath: '/',
        inboxPath: (number) => `/${number.replace('+', '')}`,
        priority: 3,
        timeout: 8000,
        retries: 2,
        // Health metrics (dynamic)
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100, // 0-100
        disabledUntil: 0
    },
    {
        id: 'smsreceivefree',
        name: 'smsreceivefree.com',
        enabled: true,
        baseUrl: 'https://smsreceivefree.com',
        numbersPath: '/',
        inboxPath: (number) => `/info/${number.replace('+', '')}`,
        priority: 2,
        timeout: 8000,
        retries: 2,
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100,
        disabledUntil: 0
    },
    {
        id: 'sms_online_co',
        name: 'sms-online.co',
        enabled: true,
        baseUrl: 'https://sms-online.co',
        numbersPath: '/free-phone-number',
        inboxPath: (number) => `/receive-sms/${number.replace('+', '')}`,
        priority: 4,
        timeout: 8000,
        retries: 2,
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100,
        disabledUntil: 0
    },
    {
        id: 'sellaite',
        name: 'sms.sellaite.com',
        enabled: true,
        baseUrl: 'http://sms.sellaite.com',
        numbersPath: '/',
        inboxPath: (number) => `/sms/${number.replace('+', '')}`,
        priority: 1,
        timeout: 10000,
        retries: 3,
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100,
        disabledUntil: 0
    },
    {
        id: 'receive_sms_online',
        name: 'receive-sms-online.com',
        enabled: true,
        baseUrl: 'https://receive-sms-online.com',
        numbersPath: '/',
        inboxPath: (number) => `/read-sms/${number.replace('+', '')}`,
        priority: 2,
        timeout: 8000,
        retries: 2,
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100,
        disabledUntil: 0
    },
    {
        id: 'receivesmsonline',
        name: 'receivesmsonline.net',
        enabled: true,
        baseUrl: 'https://receivesmsonline.net',
        numbersPath: '/',
        inboxPath: (number) => `/read-sms/${number.replace('+', '')}`,
        priority: 2,
        timeout: 8000,
        retries: 2,
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100,
        disabledUntil: 0
    },
    {
        id: 'smslisten',
        name: 'smslisten.com',
        enabled: true,
        baseUrl: 'https://smslisten.com',
        numbersPath: '/',
        inboxPath: (number) => `/receive-sms/${number.replace('+', '')}`,
        priority: 3,
        timeout: 8000,
        retries: 2,
        lastSuccess: 0,
        failCount: 0,
        successCount: 0,
        consecutiveFails: 0,
        healthScore: 100,
        disabledUntil: 0
    }
];

// ─── Country Code Mapping v2 ──────────────────────────────────────────────────
// FIX: Resolved US/CA collision by using full number prefix analysis
export const COUNTRY_CODES = {
    'ID': { regex: /^\+62\d{9,12}$/, flag: '🇮🇩', name: 'Indonesia', minLength: 10, maxLength: 15 },
    'IN': { regex: /^\+91\d{10}$/, flag: '🇮🇳', name: 'India', minLength: 12, maxLength: 13 },
    'VN': { regex: /^\+84\d{9,10}$/, flag: '🇻🇳', name: 'Vietnam', minLength: 11, maxLength: 13 },
    'PH': { regex: /^\+63\d{10}$/, flag: '🇵🇭', name: 'Philippines', minLength: 12, maxLength: 13 },
    'US': { regex: /^\+1\d{10}$/, flag: '🇺🇸', name: 'United States', minLength: 11, maxLength: 12 },
    'CA': { regex: /^\+1\d{10}$/, flag: '🇨🇦', name: 'Canada', minLength: 11, maxLength: 12 },
    'RU': { regex: /^\+7\d{10}$/, flag: '🇷🇺', name: 'Russia', minLength: 11, maxLength: 12 },
    'DE': { regex: /^\+49\d{10,11}$/, flag: '🇩🇪', name: 'Germany', minLength: 12, maxLength: 14 },
    'FR': { regex: /^\+33\d{9}$/, flag: '🇫🇷', name: 'France', minLength: 11, maxLength: 12 },
    'GB': { regex: /^\+44\d{10}$/, flag: '🇬🇧', name: 'United Kingdom', minLength: 12, maxLength: 13 },
    'MY': { regex: /^\+60\d{9,10}$/, flag: '🇲🇾', name: 'Malaysia', minLength: 11, maxLength: 13 }
};

// ─── Default Priority Countries ───────────────────────────────────────────────
export const DEFAULT_COUNTRIES = ['ID', 'IN', 'VN', 'PH', 'US', 'GB'];

// ─── Provider Health Thresholds ───────────────────────────────────────────────
export const HEALTH_CONFIG = {
    DISABLE_AFTER_CONSECUTIVE_FAILS: 5,
    DISABLE_DURATION_MS: 300000, // 5 minutes
    HEALTH_RECOVERY_RATE: 10,    // Points recovered per success
    HEALTH_PENALTY_FAIL: 20,     // Points lost per fail
    MIN_HEALTH_SCORE: 30          // Below this, provider is unhealthy
};
