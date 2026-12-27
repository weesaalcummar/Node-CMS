/**
 * Centralized route prefix constants and URL helpers for Super Admin and Tenant Admin isolation.
 */
export const SUPER_ADMIN_PREFIX = '/super-admin';
export const TENANT_ADMIN_PREFIX = '/admin';
export function superAdminUrl(subPath = '') {
    if (!subPath || subPath === '/')
        return SUPER_ADMIN_PREFIX;
    const clean = subPath.startsWith('/') ? subPath : `/${subPath}`;
    return `${SUPER_ADMIN_PREFIX}${clean}`;
}
export function tenantAdminUrl(subPath = '') {
    if (!subPath || subPath === '/')
        return TENANT_ADMIN_PREFIX;
    const clean = subPath.startsWith('/') ? subPath : `/${subPath}`;
    return `${TENANT_ADMIN_PREFIX}${clean}`;
}
export const SUPER_ADMIN_LEGACY_GET_PREFIXES = [
    '/organization-profile',
    '/operating-mode',
    '/updates',
    '/migrations',
    '/plugins',
    '/modules',
    '/tenants',
    '/themes',
    '/design',
    '/security',
    '/audit',
    '/media',
    '/settings',
    '/operations',
    '/developer',
];
