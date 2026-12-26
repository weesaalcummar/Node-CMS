export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return 'Unknown';
    if (bytes === 0)
        return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = bytes / Math.pow(1024, idx);
    return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}
export function formatDateTime(input, timeZone = 'UTC') {
    if (!input)
        return '—';
    const date = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(date.getTime()))
        return '—';
    try {
        return new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: 'short',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        }).format(date);
    }
    catch {
        return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    }
}
export function formatUptime(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0)
        return `${d}d ${h}h ${m}m`;
    if (h > 0)
        return `${h}h ${m}m`;
    if (m > 0)
        return `${m}m ${s % 60}s`;
    return `${s}s`;
}
export function sanitizeSlugUrl(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return '';
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('URL must use http or https protocol');
    }
    return parsed.toString().replace(/\/+$/, '');
}
