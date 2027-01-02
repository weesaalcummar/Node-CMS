# Plugin API Contracts

Confine REST endpoints to `/api/v1/plugins/{pluginId}/*` via `sdk.registerRoute()`. Use `sdk.registerService(name, semver, impl)` / `sdk.getService(name, range)` for inter-plugin calls.
