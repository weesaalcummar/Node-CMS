/**
 * Core product identity and compile-time release metadata.
 * Update packages replace this module cleanly to advance the CMS version.
 */
export const PRODUCT_ID = 'baskethunt-cms';
export const PRODUCT_NAME = 'BasketHunt Enterprise CMS';
export const CMS_VERSION = '1.1.18';
export const PACKAGE_FORMAT_VERSION = 1;
export const MIN_NODE_MAJOR = 20;
export const MAX_UPLOAD_SIZE_BYTES = 150 * 1024 * 1024; // 150 MB
export const MAX_EXTRACTED_SIZE_BYTES = 450 * 1024 * 1024; // 450 MB
export const MAX_ARCHIVE_FILES = 15000;
export const MAX_COMPRESSION_RATIO = 50;
export const SESSION_COOKIE_NAME = 'bh_cms_session';
export const CSRF_COOKIE_NAME = 'bh_cms_csrf';
export const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
export const REAUTH_WINDOW_MS = 1000 * 60 * 10; // 10 minutes
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_WINDOW_MS = 1000 * 60 * 15; // 15 minutes
export const SUPPORTED_TIMEZONES = [
    'UTC',
    'Asia/Kolkata',
    'America/New_York',
    'America/Chicago',
    'America/Denver',
    'America/Los_Angeles',
    'Europe/London',
    'Europe/Berlin',
    'Europe/Paris',
    'Asia/Singapore',
    'Asia/Tokyo',
    'Australia/Sydney',
];
export const SUPPORTED_LANGUAGES = [
    { code: 'en', label: 'English' },
    { code: 'en-GB', label: 'English (UK)' },
    { code: 'en-IN', label: 'English (India)' },
];
