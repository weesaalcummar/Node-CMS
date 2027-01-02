# Security & Data Isolation

Scope every query by `ctx.tenantId`. Never return stack traces, audit logs, system logs, or credentials. CMS rechecks permissions on every request including cached responses.
