# Inter-Plugin Service Registry (`sdk.registerService` / `sdk.getService`)

The generic service registry lets independent plugins communicate via **versioned public contracts** without accessing each other's private database tables.

## Registering a Service (Provider Plugin)
```ts
export async function register(sdk) {
  sdk.registerService(
    'catalog.products',
    '1.0.0',
    {
      async getProductBySku(tenantId, sku) {
        // Query provider's own tables using sdk.db() & sdk.table()
      },
    },
    'Public tenant-scoped product lookup contract'
  );
}
```
- **Names:** lowercase namespaced format (`vendor.capability`, `3–96` chars).
- **Versioning:** strict SemVer (`1.0.0`).
- **Ownership:** another plugin cannot overwrite a service registered by a different `pluginId`.
- **Automatic cleanup:** all services registered by a plugin are automatically removed on reload, failure, rollback, deactivation, or CMS shutdown.

## Consuming a Service (Consumer Plugin)
```ts
if (sdk.hasService('catalog.products', '^1.0.0')) {
  const catalog = sdk.getService('catalog.products', '^1.0.0');
  const product = await catalog.getProductBySku(tenantId, 'SKU-001');
} else {
  // Handle unavailable service gracefully — never crash!
}
```

## Best Practices
1. Always pass `tenantId` explicitly and enforce tenant isolation inside the provider.
2. Always guard consumers with `sdk.hasService()` or null-check `sdk.getService()`.
3. Never hardcode another plugin's database table names.
4. Declare hard dependencies in `plugin.json` `dependencies` so the CMS initializes providers first in topological order.
