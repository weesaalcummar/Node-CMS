export async function register(sdk) {
  sdk.registerMenu({
    label: 'Starter App',
    path: `/app/${sdk.pluginId}`,
    scope: 'both',
  });

  sdk.registerRoute('GET', `/app/${sdk.pluginId}`, async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    const tenant = await sdk.resolveTenant(req);
    return sdk.renderPage(
      reply,
      'BasketHunt Starter Plugin',
      `<div class="card"><h2>Starter Plugin Running</h2><p>Version: <strong>v${sdk.version}</strong></p><p>Active Tenant: <strong>${tenant.activeTenant.name}</strong></p></div>`
    );
  });

  sdk.registerRoute('GET', `/api/v1/plugins/${sdk.pluginId}/health`, async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    return reply.send({ ok: true, pluginId: sdk.pluginId, version: sdk.version });
  });
}
