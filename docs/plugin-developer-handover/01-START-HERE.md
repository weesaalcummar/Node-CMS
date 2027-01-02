# BasketHunt Enterprise CMS v2.2.0 — Plugin Developer Handover (`01-START-HERE.md`)

**CMS Version:** `2.2.0`  
**Official Plugin SDK:** `1.2.0` (`CMS_PLUGIN_SDK_VERSION = '1.2.0'`)  
**Backward Compatibility:** SDK `1.0` and `1.1` plugins continue working without modification.

## Authoritative Implemented References
- **SDK Contract & Types:** `src/enterprise/plugin-runtime.ts` (`PluginSdkContext`)
- **Service Registry:** `src/enterprise/plugin-service-registry.ts` (`globalPluginServiceRegistry`, `CMS_PLUGIN_SDK_VERSION`)
- **Dashboard Widget Registry:** `src/enterprise/dashboard-widget-registry.ts` (`globalDashboardWidgetRegistry`, `36` types)
- **Dashboard Service & Native Widgets:** `src/enterprise/dashboard-widget-service.ts`
- **Dashboard Migration:** `migrations/0014_dashboard_widget_preferences.ts`
- **Frontend ECharts Engine:** `public/assets/js/dashboard-widgets.js` + `public/assets/js/vendor/echarts.min.js`
- **Background Tasks:** `src/services/background-task-service.ts` + `src/routes/task-routes.ts`
- **Reference Plugin (non-production):** `examples/bh-dashboard-reference-plugin/`
- **Core Docs:** `docs/PLUGIN-SDK-v1.1.md`, `docs/PLUGIN-SDK-v1.2.md`, `docs/PLUGIN-DEVELOPER-NOTICE-v2.2.0.md`, `docs/PLUGIN-SERVICE-REGISTRY.md`, `docs/PLUGIN-UI-COMPONENTS.md`, `docs/PLUGIN-COMPATIBILITY.md`, `docs/PLUGIN-MIGRATION-GUIDE.md`
