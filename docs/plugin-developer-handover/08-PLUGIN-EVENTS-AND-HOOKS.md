# Plugin Events & Hooks

Lifecycle exports: `export async function register(sdk)` and optional `export async function healthCheck(sdk)`. Cleanup via `sdk.onCleanup(fn)`. Widget event invalidation via `eventSubscriptions` and `globalDashboardWidgetRegistry.emitEvent(eventName)`.
