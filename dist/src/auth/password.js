import crypto from 'node:crypto';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;
const DUMMY_SALT = '00000000000000000000000000000000';
const DUMMY_EXPECTED = Buffer.alloc(KEY_LENGTH, 0);
function scryptPromise(password, salt, keylen, options) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
            if (err)
                reject(err);
            else
                resolve(derivedKey);
        });
    });
}
/**
 * Constant-work dummy scrypt verification used when an email does not exist,
 * preventing timing-based account enumeration while preserving identical work factors.
 */
export async function verifyDummyPassword(password) {
    try {
        const derived = await scryptPromise(String(password || '').slice(0, 256), DUMMY_SALT, KEY_LENGTH, SCRYPT_PARAMS);
        crypto.timingSafeEqual(derived, DUMMY_EXPECTED);
    }
    catch {
        // Always return false
    }
    return false;
}
export async function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = await scryptPromise(password, salt, KEY_LENGTH, SCRYPT_PARAMS);
    return `scrypt$N=${SCRYPT_PARAMS.N}$r=${SCRYPT_PARAMS.r}$p=${SCRYPT_PARAMS.p}$${salt}$${derived.toString('hex')}`;
}
export async function verifyPassword(password, storedHash) {
    try {
        const parts = storedHash.split('$');
        if (parts.length !== 6 || parts[0] !== 'scrypt')
            return false;
        const N = Number(parts[1]?.replace('N=', ''));
        const r = Number(parts[2]?.replace('r=', ''));
        const p = Number(parts[3]?.replace('p=', ''));
        const salt = parts[4];
        const expectedHex = parts[5];
        if (!salt || !expectedHex || !Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) {
            return false;
        }
        const expected = Buffer.from(expectedHex, 'hex');
        const derived = await scryptPromise(password, salt, expected.length, {
            N,
            r,
            p,
            maxmem: 64 * 1024 * 1024,
        });
        if (derived.length !== expected.length)
            return false;
        return crypto.timingSafeEqual(derived, expected);
    }
    catch {
        return false;
    }
}
export function validatePasswordStrength(password) {
    if (typeof password !== 'string' || password.length < 10) {
        return { valid: false, message: 'Password must be at least 10 characters long.' };
    }
    if (password.length > 128) {
        return { valid: false, message: 'Password must not exceed 128 characters.' };
    }
    if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
        return {
            valid: false,
            message: 'Password must contain at least one uppercase letter, one lowercase letter, and one digit.',
        };
    }
    return { valid: true };
}
