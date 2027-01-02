import crypto from 'node:crypto';
import { z } from 'zod';

export const DASHBOARD_WIDGET_TYPES = [
  // KPI & Summary
  'metric',
  'multi_metric',
  // Apache ECharts Visualizations
  'line_chart',
  'area_chart',
  'bar_chart',
  'pie_chart',
  'donut_chart',
  'combo_chart',
  'funnel_chart',
  'gauge_chart',
  'radar_chart',
  'scatter_chart',
  'heatmap_chart',
  'treemap_chart',
  'sunburst_chart',
  'waterfall_chart',
  'histogram_chart',
  'boxplot_chart',
  'sankey_chart',
  'candlestick_chart',
  'map_chart',
  'graph_chart',
  'rose_chart',
  'pictorial_chart',
  // Business Data Views
  'table',
  'data_grid',
  'pivot_table',
  'ranked_list',
  'kanban_board',
  'calendar_view',
  'timeline_view',
  'comparison_matrix',
  'progress',
  'goal_tracking',
  'alerts',
  'quick_actions',
] as const;
export type DashboardWidgetType = (typeof DASHBOARD_WIDGET_TYPES)[number];

export const DASHBOARD_WIDGET_SIZES = ['small', 'medium', 'large', 'full'] as const;
export type DashboardWidgetSize = (typeof DASHBOARD_WIDGET_SIZES)[number];

export const APPROVED_WIDGET_ICONS = new Set([
  'activity', 'archive', 'bar-chart', 'briefcase', 'building', 'check-circle',
  'clock', 'code', 'cpu', 'dashboard', 'database', 'eye', 'file', 'file-text',
  'gauge', 'globe', 'grid', 'hard-drive', 'image', 'key', 'layers', 'list',
  'lock', 'mail', 'palette', 'plus', 'puzzle', 'refresh', 'rollback', 'search',
  'server', 'settings', 'shield', 'shield-check', 'sliders', 'terminal', 'update',
  'upload', 'user', 'users', 'warn', 'zap',
]);

const WIDGET_SHORT_ID_RE = /^[a-z][a-z0-9._-]{1,63}$/;
const DEFAULT_PROVIDER_TIMEOUT_MS = 3000;
const DEFAULT_MAX_CONCURRENCY = 4;
const MAX_PAYLOAD_BYTES = 128 * 1024; // 128 KB bounded response per widget

export function isSafeDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/admin') || trimmed.startsWith('/app/')) {
    if (trimmed.includes('..') || trimmed.includes('\\') || /[\r\n\0]/.test(trimmed)) return undefined;
    return trimmed.slice(0, 255);
  }
  return undefined;
}

const widgetSettingsFieldSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'select']),
  label: z.string().min(1).max(80),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  options: z.array(z.object({ label: z.string(), value: z.union([z.string(), z.number()]) })).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});

export interface DashboardWidgetProviderContext {
  readonly tenantId: string;
  readonly organizationName: string;
  readonly userId: number;
  readonly userEmail: string;
  readonly userRole: string;
  readonly permissions: ReadonlySet<string>;
  readonly locale: string;
  readonly timezone: string;
  readonly dateRange: string;
  readonly compareMode?: string;
  readonly settings: Record<string, unknown>;
  readonly signal: AbortSignal;
}

export interface DashboardWidgetRegistration {
  id: string;
  title: string;
  description?: string;
  category?: string;
  type: DashboardWidgetType;
  icon?: string;
  permission?: string;
  defaultEnabled?: boolean;
  defaultSize?: DashboardWidgetSize;
  supportedSizes?: DashboardWidgetSize[];
  order?: number;
  refreshInterval?: number; // seconds (0 = manual only, else >= 30)
  cacheTTL?: number; // seconds (>= 0)
  settingsSchema?: Record<string, z.infer<typeof widgetSettingsFieldSchema>>;
  deepLink?: string;
  contractVersion?: string;
  allowChartSwitch?: boolean;
  alternativeTypes?: DashboardWidgetType[];
  supportedFilters?: string[];
  minSize?: DashboardWidgetSize;
  maxSize?: DashboardWidgetSize;
  eventSubscriptions?: string[];
  exportCapabilities?: Array<'csv' | 'png' | 'svg' | 'xlsx' | 'pdf'>;
  emptyState?: { title: string; description?: string; actionLabel?: string; actionHref?: string };
  provider: (context: DashboardWidgetProviderContext) => Promise<unknown> | unknown;
}

export interface RegisteredDashboardWidget {
  readonly widgetId: string; // globally unique: "<ownerPluginId>.<id>"
  readonly shortId: string;
  readonly ownerPluginId: string;
  readonly ownerName: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly type: DashboardWidgetType;
  readonly icon: string;
  readonly permission: string | null;
  readonly defaultEnabled: boolean;
  readonly defaultSize: DashboardWidgetSize;
  readonly supportedSizes: DashboardWidgetSize[];
  readonly order: number;
  readonly refreshInterval: number;
  readonly cacheTTL: number;
  readonly settingsSchema: Record<string, z.infer<typeof widgetSettingsFieldSchema>>;
  readonly deepLink: string | null;
  readonly contractVersion: string;
  readonly allowChartSwitch: boolean;
  readonly alternativeTypes: DashboardWidgetType[];
  readonly supportedFilters: string[];
  readonly minSize: DashboardWidgetSize;
  readonly maxSize: DashboardWidgetSize;
  readonly eventSubscriptions: string[];
  readonly exportCapabilities: Array<'csv' | 'png' | 'svg' | 'xlsx' | 'pdf'>;
  readonly emptyState: { title: string; description?: string; actionLabel?: string; actionHref?: string } | null;
  readonly registeredAt: string;
  readonly provider: (context: DashboardWidgetProviderContext) => Promise<unknown> | unknown;
}

export interface WidgetExecutionResult {
  widgetId: string;
  ok: boolean;
  cached?: boolean;
  stale?: boolean;
  durationMs: number;
  updatedAt: string;
  data?: Record<string, unknown>;
  error?: string;
  errorCode?: 'NOT_FOUND' | 'FORBIDDEN' | 'TIMEOUT' | 'PROVIDER_ERROR' | 'INVALID_DATA' | 'PAYLOAD_TOO_LARGE';
}

function clampStr(val: unknown, maxLen = 160): string {
  return String(val ?? '')
    .replace(/[\0\r\n]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeNum(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function sanitizeTreeNodes(raw: unknown, depth = 0): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || depth > 4) return [];
  return raw
    .slice(0, 40)
    .filter((n): n is Record<string, unknown> => Boolean(n && typeof n === 'object'))
    .map((n) => ({
      name: clampStr(n.name, 60),
      value: sanitizeNum(n.value),
      children: Array.isArray(n.children) ? sanitizeTreeNodes(n.children, depth + 1) : undefined,
    }));
}

/**
 * Validates and sanitizes plugin widget responses strictly into serializable,
 * XSS-safe native component / ECharts payloads. Arbitrary HTML/JS/SQL is never allowed.
 */
export function sanitizeWidgetPayload(type: DashboardWidgetType, raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  switch (type) {
    case 'metric':
      return {
        value: obj.value !== undefined && obj.value !== null ? (typeof obj.value === 'number' ? obj.value : clampStr(obj.value, 64)) : 0,
        label: clampStr(obj.label || '', 80),
        sublabel: obj.sublabel ? clampStr(obj.sublabel, 100) : undefined,
        trend: obj.trend ? clampStr(obj.trend, 32) : undefined,
        trendDirection: obj.trendDirection === 'up' || obj.trendDirection === 'down' || obj.trendDirection === 'flat' ? obj.trendDirection : undefined,
        sparkline: Array.isArray(obj.sparkline) ? obj.sparkline.slice(0, 48).map(sanitizeNum) : undefined,
        previousValue: typeof obj.previousValue === 'number' ? obj.previousValue : undefined,
      };
    case 'multi_metric': {
      const items = Array.isArray(obj.items) ? obj.items.slice(0, 12) : [];
      return {
        items: items
          .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
          .map((i) => ({
            label: clampStr(i.label, 60),
            value: typeof i.value === 'number' ? i.value : clampStr(i.value, 48),
            trend: i.trend ? clampStr(i.trend, 24) : undefined,
            tone: i.tone === 'ok' || i.tone === 'warn' || i.tone === 'error' || i.tone === 'orange' ? i.tone : 'slate',
          })),
      };
    }
    case 'line_chart':
    case 'area_chart':
    case 'bar_chart':
    case 'pie_chart':
    case 'donut_chart':
    case 'combo_chart':
    case 'funnel_chart':
    case 'rose_chart':
    case 'pictorial_chart':
    case 'waterfall_chart':
    case 'histogram_chart': {
      const labels = Array.isArray(obj.labels) ? obj.labels.slice(0, 64).map((l) => clampStr(l, 48)) : [];
      const values = Array.isArray(obj.values) ? obj.values.slice(0, 64).map(sanitizeNum) : [];
      const series = Array.isArray(obj.series)
        ? obj.series
            .slice(0, 8)
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
            .map((s) => ({
              name: clampStr(s.name, 48),
              type: s.type ? clampStr(s.type, 20) : undefined,
              yAxisIndex: s.yAxisIndex === 1 ? 1 : 0,
              stack: s.stack ? clampStr(s.stack, 24) : undefined,
              smooth: Boolean(s.smooth),
              step: s.step === 'start' || s.step === 'middle' || s.step === 'end' ? s.step : undefined,
              data: Array.isArray(s.data) ? s.data.slice(0, 64).map(sanitizeNum) : [],
            }))
        : undefined;
      return {
        labels,
        values,
        series,
        horizontal: Boolean(obj.horizontal),
        stacked: Boolean(obj.stacked),
        smooth: Boolean(obj.smooth),
        stepped: Boolean(obj.stepped),
        unit: obj.unit ? clampStr(obj.unit, 20) : undefined,
        zoom: Boolean(obj.zoom),
      };
    }
    case 'gauge_chart':
      return {
        value: sanitizeNum(obj.value),
        min: obj.min !== undefined ? sanitizeNum(obj.min) : 0,
        max: obj.max !== undefined ? sanitizeNum(obj.max) : 100,
        label: clampStr(obj.label || '', 64),
        unit: obj.unit ? clampStr(obj.unit, 16) : '%',
      };
    case 'radar_chart': {
      const indicators = Array.isArray(obj.indicators)
        ? obj.indicators
            .slice(0, 12)
            .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
            .map((i) => ({ name: clampStr(i.name, 36), max: Math.max(1, sanitizeNum(i.max || 100)) }))
        : [];
      const series = Array.isArray(obj.series)
        ? obj.series
            .slice(0, 6)
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
            .map((s) => ({
              name: clampStr(s.name, 40),
              values: Array.isArray(s.values) ? s.values.slice(0, 12).map(sanitizeNum) : [],
            }))
        : [];
      return { indicators, series };
    }
    case 'scatter_chart': {
      const points = Array.isArray(obj.points)
        ? obj.points.slice(0, 150).map((p) => (Array.isArray(p) ? p.slice(0, 3).map(sanitizeNum) : [0, 0]))
        : [];
      return { points, xLabel: clampStr(obj.xLabel || '', 32), yLabel: clampStr(obj.yLabel || '', 32) };
    }
    case 'heatmap_chart': {
      const xLabels = Array.isArray(obj.xLabels) ? obj.xLabels.slice(0, 32).map((l) => clampStr(l, 24)) : [];
      const yLabels = Array.isArray(obj.yLabels) ? obj.yLabels.slice(0, 24).map((l) => clampStr(l, 24)) : [];
      const cells = Array.isArray(obj.cells)
        ? obj.cells.slice(0, 500).map((c) => (Array.isArray(c) ? [sanitizeNum(c[0]), sanitizeNum(c[1]), sanitizeNum(c[2])] : [0, 0, 0]))
        : [];
      return { xLabels, yLabels, cells, min: sanitizeNum(obj.min ?? 0), max: sanitizeNum(obj.max ?? 100) };
    }
    case 'treemap_chart':
    case 'sunburst_chart':
      return { nodes: sanitizeTreeNodes(obj.nodes) };
    case 'boxplot_chart': {
      const labels = Array.isArray(obj.labels) ? obj.labels.slice(0, 24).map((l) => clampStr(l, 32)) : [];
      const boxes = Array.isArray(obj.boxes)
        ? obj.boxes.slice(0, 24).map((b) => (Array.isArray(b) ? b.slice(0, 5).map(sanitizeNum) : [0, 0, 0, 0, 0]))
        : [];
      return { labels, boxes };
    }
    case 'sankey_chart':
    case 'graph_chart': {
      const nodes = Array.isArray(obj.nodes)
        ? obj.nodes
            .slice(0, 50)
            .filter((n): n is Record<string, unknown> => Boolean(n && typeof n === 'object'))
            .map((n) => ({ name: clampStr(n.name, 48), value: n.value !== undefined ? sanitizeNum(n.value) : undefined, category: n.category !== undefined ? sanitizeNum(n.category) : undefined }))
        : [];
      const links = Array.isArray(obj.links)
        ? obj.links
            .slice(0, 100)
            .filter((l): l is Record<string, unknown> => Boolean(l && typeof l === 'object'))
            .map((l) => ({ source: clampStr(l.source, 48), target: clampStr(l.target, 48), value: sanitizeNum(l.value || 1) }))
        : [];
      return { nodes, links };
    }
    case 'candlestick_chart': {
      const labels = Array.isArray(obj.labels) ? obj.labels.slice(0, 60).map((l) => clampStr(l, 24)) : [];
      const ohlc = Array.isArray(obj.ohlc)
        ? obj.ohlc.slice(0, 60).map((c) => (Array.isArray(c) ? c.slice(0, 4).map(sanitizeNum) : [0, 0, 0, 0]))
        : [];
      return { labels, ohlc };
    }
    case 'map_chart': {
      const regions = Array.isArray(obj.regions)
        ? obj.regions
            .slice(0, 60)
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
            .map((r) => ({ name: clampStr(r.name, 48), value: sanitizeNum(r.value) }))
        : [];
      return { regions, unit: obj.unit ? clampStr(obj.unit, 20) : undefined };
    }
    case 'table':
    case 'data_grid':
    case 'pivot_table':
    case 'comparison_matrix': {
      const columns = Array.isArray(obj.columns) ? obj.columns.slice(0, 10).map((c) => clampStr(c, 48)) : [];
      const rows = Array.isArray(obj.rows)
        ? obj.rows.slice(0, 50).map((r) => (Array.isArray(r) ? r.slice(0, 10).map((cell) => clampStr(cell, 96)) : []))
        : [];
      return { columns, rows, emptyText: obj.emptyText ? clampStr(obj.emptyText, 120) : 'No records found.' };
    }
    case 'ranked_list': {
      const items = Array.isArray(obj.items) ? obj.items.slice(0, 20) : [];
      return {
        items: items
          .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
          .map((i) => ({
            label: clampStr(i.label, 80),
            value: typeof i.value === 'number' ? i.value : clampStr(i.value, 40),
            percent: i.percent !== undefined ? Math.max(0, Math.min(100, sanitizeNum(i.percent))) : undefined,
            href: isSafeDeepLink(i.href),
          })),
      };
    }
    case 'kanban_board': {
      const columns = Array.isArray(obj.columns) ? obj.columns.slice(0, 6) : [];
      return {
        columns: columns
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c) => ({
            title: clampStr(c.title, 40),
            items: Array.isArray(c.items)
              ? c.items.slice(0, 12).map((it) => {
                  const o = (it && typeof it === 'object' ? it : { title: it }) as Record<string, unknown>;
                  return { title: clampStr(o.title, 80), badge: o.badge ? clampStr(o.badge, 24) : undefined, href: isSafeDeepLink(o.href) };
                })
              : [],
          })),
      };
    }
    case 'calendar_view':
    case 'timeline_view': {
      const items = Array.isArray(obj.items) ? obj.items.slice(0, 24) : [];
      return {
        items: items
          .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
          .map((i) => ({
            date: clampStr(i.date || i.time || '', 32),
            title: clampStr(i.title, 96),
            detail: i.detail ? clampStr(i.detail, 120) : '',
            tone: i.tone === 'ok' || i.tone === 'warn' || i.tone === 'error' ? i.tone : 'slate',
            href: isSafeDeepLink(i.href),
          })),
      };
    }
    case 'progress':
    case 'goal_tracking':
      return {
        label: clampStr(obj.label || '', 80),
        current: obj.current !== undefined ? sanitizeNum(obj.current) : undefined,
        target: obj.target !== undefined ? sanitizeNum(obj.target) : undefined,
        percent: Math.max(0, Math.min(100, Math.round(sanitizeNum(obj.percent)))),
        detail: obj.detail ? clampStr(obj.detail, 120) : undefined,
      };
    case 'alerts': {
      const items = Array.isArray(obj.items) ? obj.items.slice(0, 12) : [];
      return {
        items: items
          .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
          .map((i) => ({
            severity: i.severity === 'error' || i.severity === 'warn' || i.severity === 'ok' ? i.severity : 'info',
            message: clampStr(i.message, 160),
            href: isSafeDeepLink(i.href),
          })),
      };
    }
    case 'quick_actions': {
      const actions = Array.isArray(obj.actions) ? obj.actions.slice(0, 10) : [];
      return {
        actions: actions
          .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
          .map((a) => ({
            label: clampStr(a.label, 60),
            href: isSafeDeepLink(a.href) || '/admin',
            icon: APPROVED_WIDGET_ICONS.has(String(a.icon || '')) ? String(a.icon) : 'arrow-right',
          })),
      };
    }
    default:
      return null;
  }
}

class ConcurrencySemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

interface CacheEntry {
  data: Record<string, unknown>;
  expiresAt: number;
  staleUntil: number;
  updatedAt: string;
}

export class DashboardWidgetRegistry {
  private readonly widgets = new Map<string, RegisteredDashboardWidget>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<WidgetExecutionResult>>();
  private readonly semaphore = new ConcurrencySemaphore(
    Math.max(1, Math.min(16, Number(process.env.BH_DASHBOARD_MAX_CONCURRENCY || DEFAULT_MAX_CONCURRENCY)))
  );

  public register(params: {
    ownerPluginId: string;
    ownerName: string;
    widget: DashboardWidgetRegistration;
  }): RegisteredDashboardWidget {
    const owner = String(params.ownerPluginId || '').trim().toLowerCase();
    const shortId = String(params.widget?.id || '').trim().toLowerCase();
    if (!owner || !WIDGET_SHORT_ID_RE.test(shortId) || shortId.includes('..')) {
      throw new Error(`Invalid dashboard widget ID "${params.widget?.id}". Use lowercase alphanumeric with . _ - (2-64 chars).`);
    }
    if (!DASHBOARD_WIDGET_TYPES.includes(params.widget.type)) {
      throw new Error(`Unsupported widget type "${params.widget.type}".`);
    }
    if (typeof params.widget.provider !== 'function') {
      throw new Error(`Widget "${shortId}" must declare a provider function.`);
    }

    const fullId = `${owner}.${shortId}`;
    const existing = this.widgets.get(fullId);
    if (existing && existing.ownerPluginId !== owner) {
      throw new Error(`Widget ID "${fullId}" is already owned by "${existing.ownerPluginId}".`);
    }

    const defaultSize: DashboardWidgetSize =
      params.widget.defaultSize && DASHBOARD_WIDGET_SIZES.includes(params.widget.defaultSize)
        ? params.widget.defaultSize
        : 'small';
    const supportedSizes = (params.widget.supportedSizes?.length ? params.widget.supportedSizes : DASHBOARD_WIDGET_SIZES).filter(
      (s): s is DashboardWidgetSize => DASHBOARD_WIDGET_SIZES.includes(s)
    );
    const settingsSchema: Record<string, z.infer<typeof widgetSettingsFieldSchema>> = {};
    if (params.widget.settingsSchema && typeof params.widget.settingsSchema === 'object') {
      for (const [k, def] of Object.entries(params.widget.settingsSchema)) {
        const parsed = widgetSettingsFieldSchema.safeParse(def);
        if (parsed.success && /^[a-zA-Z0-9_]{1,40}$/.test(k)) {
          settingsSchema[k] = parsed.data;
        }
      }
    }

    const rawRefresh = Number(params.widget.refreshInterval ?? 300);
    const refreshInterval = rawRefresh <= 0 ? 0 : Math.max(30, Math.min(3600, Math.round(rawRefresh)));
    const cacheTTL = Math.max(0, Math.min(3600, Math.round(Number(params.widget.cacheTTL ?? 120))));
    const icon = APPROVED_WIDGET_ICONS.has(String(params.widget.icon || '')) ? String(params.widget.icon) : 'bar-chart';

    const record: RegisteredDashboardWidget = {
      widgetId: fullId,
      shortId,
      ownerPluginId: owner,
      ownerName: clampStr(params.ownerName || owner, 80),
      title: clampStr(params.widget.title || shortId, 80),
      description: clampStr(params.widget.description || '', 200),
      category: clampStr(params.widget.category || 'General', 40),
      type: params.widget.type,
      icon,
      permission: params.widget.permission ? clampStr(params.widget.permission, 100) : null,
      defaultEnabled: params.widget.defaultEnabled !== false,
      defaultSize,
      supportedSizes: supportedSizes.length > 0 ? supportedSizes : [defaultSize],
      order: Number.isFinite(Number(params.widget.order)) ? Number(params.widget.order) : 100,
      refreshInterval,
      cacheTTL,
      settingsSchema,
      deepLink: isSafeDeepLink(params.widget.deepLink) || null,
      contractVersion: clampStr(params.widget.contractVersion || '1.2.0', 24),
      allowChartSwitch: params.widget.allowChartSwitch !== false,
      alternativeTypes: Array.isArray(params.widget.alternativeTypes)
        ? params.widget.alternativeTypes.filter((t): t is DashboardWidgetType => DASHBOARD_WIDGET_TYPES.includes(t))
        : [],
      supportedFilters: Array.isArray(params.widget.supportedFilters)
        ? params.widget.supportedFilters.slice(0, 12).map((f) => clampStr(f, 32))
        : ['dateRange'],
      minSize: params.widget.minSize && DASHBOARD_WIDGET_SIZES.includes(params.widget.minSize) ? params.widget.minSize : 'small',
      maxSize: params.widget.maxSize && DASHBOARD_WIDGET_SIZES.includes(params.widget.maxSize) ? params.widget.maxSize : 'full',
      eventSubscriptions: Array.isArray(params.widget.eventSubscriptions)
        ? params.widget.eventSubscriptions.slice(0, 16).map((e) => clampStr(e, 64).toLowerCase())
        : [],
      exportCapabilities: Array.isArray(params.widget.exportCapabilities)
        ? params.widget.exportCapabilities.filter((c) => ['csv', 'png', 'svg', 'xlsx', 'pdf'].includes(c))
        : ['csv', 'png'],
      emptyState: params.widget.emptyState
        ? {
            title: clampStr(params.widget.emptyState.title, 80),
            description: params.widget.emptyState.description ? clampStr(params.widget.emptyState.description, 160) : undefined,
            actionLabel: params.widget.emptyState.actionLabel ? clampStr(params.widget.emptyState.actionLabel, 40) : undefined,
            actionHref: isSafeDeepLink(params.widget.emptyState.actionHref),
          }
        : null,
      registeredAt: new Date().toISOString(),
      provider: params.widget.provider,
    };

    this.widgets.set(fullId, record);
    return record;
  }

  public unregisterByOwner(ownerPluginId: string): number {
    const owner = String(ownerPluginId || '').trim().toLowerCase();
    let removed = 0;
    for (const [id, w] of this.widgets.entries()) {
      if (w.ownerPluginId === owner) {
        this.widgets.delete(id);
        this.invalidateCache(owner, id);
        removed++;
      }
    }
    return removed;
  }

  public list(): RegisteredDashboardWidget[] {
    return Array.from(this.widgets.values()).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  }

  public get(widgetId: string): RegisteredDashboardWidget | null {
    return this.widgets.get(widgetId) || null;
  }

  public invalidateCache(ownerPluginId?: string, widgetId?: string): number {
    let count = 0;
    for (const key of this.cache.keys()) {
      if (widgetId) {
        if (key.includes(`|w:${widgetId}|`)) {
          this.cache.delete(key);
          count++;
        }
      } else if (ownerPluginId) {
        const prefix = `|w:${ownerPluginId.toLowerCase()}.`;
        if (key.includes(prefix)) {
          this.cache.delete(key);
          count++;
        }
      } else {
        this.cache.delete(key);
        count++;
      }
    }
    return count;
  }

  private buildCacheKey(widget: RegisteredDashboardWidget, ctx: DashboardWidgetProviderContext): string {
    const settingsHash = crypto
      .createHash('sha1')
      .update(JSON.stringify(ctx.settings || {}))
      .digest('hex')
      .slice(0, 12);
    return `t:${ctx.tenantId}|w:${widget.widgetId}|r:${ctx.userRole}|u:${ctx.userId}|d:${ctx.dateRange}|c:${ctx.compareMode || 'none'}|s:${settingsHash}`;
  }

  public async execute(
    widgetId: string,
    ctx: DashboardWidgetProviderContext,
    opts?: { bypassCache?: boolean; timeoutMs?: number }
  ): Promise<WidgetExecutionResult> {
    const start = performance.now();
    const widget = this.widgets.get(widgetId);
    if (!widget) {
      return {
        widgetId,
        ok: false,
        durationMs: Math.round(performance.now() - start),
        updatedAt: new Date().toISOString(),
        error: 'Widget provider is unavailable.',
        errorCode: 'NOT_FOUND',
      };
    }

    const cacheKey = this.buildCacheKey(widget, ctx);
    const now = Date.now();
    if (!opts?.bypassCache && widget.cacheTTL > 0) {
      const hit = this.cache.get(cacheKey);
      if (hit && now < hit.expiresAt) {
        return {
          widgetId,
          ok: true,
          cached: true,
          stale: false,
          durationMs: Math.round(performance.now() - start),
          updatedAt: hit.updatedAt,
          data: hit.data,
        };
      }
    }

    const inflightHit = this.inflight.get(cacheKey);
    if (inflightHit && !opts?.bypassCache) {
      return inflightHit;
    }

    const timeoutMs = Math.max(250, Math.min(10000, opts?.timeoutMs ?? Number(process.env.BH_DASHBOARD_PROVIDER_TIMEOUT_MS || DEFAULT_PROVIDER_TIMEOUT_MS)));

    const runPromise = this.semaphore.run(async (): Promise<WidgetExecutionResult> => {
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener('abort', onParentAbort, { once: true });

      let timer: NodeJS.Timeout | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(Object.assign(new Error(`Provider timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' }));
          }, timeoutMs);
        });
        const providerCtx: DashboardWidgetProviderContext = { ...ctx, signal: controller.signal };
        const raw = await Promise.race([Promise.resolve(widget.provider(providerCtx)), timeoutPromise]);
        const serializedSize = Buffer.byteLength(JSON.stringify(raw ?? null), 'utf8');
        if (serializedSize > MAX_PAYLOAD_BYTES) {
          return {
            widgetId,
            ok: false,
            durationMs: Math.round(performance.now() - start),
            updatedAt: new Date().toISOString(),
            error: 'Widget response exceeded size limit.',
            errorCode: 'PAYLOAD_TOO_LARGE',
          };
        }
        const sanitized = sanitizeWidgetPayload(widget.type, raw);
        if (!sanitized) {
          return {
            widgetId,
            ok: false,
            durationMs: Math.round(performance.now() - start),
            updatedAt: new Date().toISOString(),
            error: 'Widget returned invalid data format.',
            errorCode: 'INVALID_DATA',
          };
        }
        const updatedAt = new Date().toISOString();
        if (widget.cacheTTL > 0) {
          this.cache.set(cacheKey, {
            data: sanitized,
            expiresAt: Date.now() + widget.cacheTTL * 1000,
            staleUntil: Date.now() + widget.cacheTTL * 3000,
            updatedAt,
          });
        }
        return {
          widgetId,
          ok: true,
          cached: false,
          durationMs: Math.round(performance.now() - start),
          updatedAt,
          data: sanitized,
        };
      } catch (err: any) {
        const isTimeout = err?.code === 'TIMEOUT' || err?.name === 'AbortError';
        const staleHit = this.cache.get(cacheKey);
        if (staleHit && Date.now() < staleHit.staleUntil) {
          return {
            widgetId,
            ok: true,
            cached: true,
            stale: true,
            durationMs: Math.round(performance.now() - start),
            updatedAt: staleHit.updatedAt,
            data: staleHit.data,
          };
        }
        return {
          widgetId,
          ok: false,
          durationMs: Math.round(performance.now() - start),
          updatedAt: new Date().toISOString(),
          error: isTimeout ? 'Provider timed out.' : 'Unable to load widget data.',
          errorCode: isTimeout ? 'TIMEOUT' : 'PROVIDER_ERROR',
        };
      } finally {
        if (timer) clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onParentAbort);
      }
    });

    if (!opts?.bypassCache) {
      this.inflight.set(cacheKey, runPromise);
      runPromise.finally(() => this.inflight.delete(cacheKey));
    }
    return runPromise;
  }

  public emitEvent(eventName: string): number {
    const normalized = String(eventName || '').trim().toLowerCase();
    if (!normalized) return 0;
    let invalidated = 0;
    for (const w of this.widgets.values()) {
      if (w.eventSubscriptions.includes(normalized)) {
        invalidated += this.invalidateCache(w.ownerPluginId, w.widgetId);
      }
    }
    return invalidated;
  }

  public clearAll(): void {
    this.widgets.clear();
    this.cache.clear();
    this.inflight.clear();
  }
}

export const globalDashboardWidgetRegistry = new DashboardWidgetRegistry();
