import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { getPrimaryTenantId } from './bootstrap.js';
import { getPublicPrimaryBranding } from './enterprise-context.js';

type Page = {
  app_slug: string;
  slug: string;
  title: string;
  meta_description: string | null;
  body_text: string;
  indexable: number;
  canonical_url: string | null;
};

function pagePath(page: Page) {
  return '/public/' + encodeURIComponent(page.app_slug) + '/' + encodeURIComponent(page.slug);
}

export function registerPublicGatewayRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Only the configured installation origin owns the public site. Never derive
  // canonical URLs or tenant scope from request headers or signed-in cookies.
  const origin = () => new URL(ctx.configStore.get()!.siteUrl).origin;
  const available = () => ctx.configStore.isInstalled() && ctx.dbManager.isConnected();
  const missing = (reply: FastifyReply) =>
    reply.code(404).header('X-Robots-Tag', 'noindex').send('Page not found.');

  async function declarations(tenantOverride?: string) {
    const db = ctx.dbManager.get();
    const tenant = tenantOverride ?? (await getPrimaryTenantId(db));
    const from = `FROM ${db.table('public_content_declarations')} d
      JOIN ${db.table('plugins')} p ON p.plugin_id = d.plugin_id
      WHERE d.tenant_id = ? AND d.visibility = 'public'
        AND p.status = 'active' AND p.compliance_status = 'verified'`;
    // A verified plugin can opt in by declaring a public home page with
    // canonical_url '/'. Conflicting claims fall back to the built-in home.
    const homes = await db.query<Page>(
      `SELECT d.* ${from} AND d.slug = 'home' AND d.canonical_url = '/' LIMIT 2`, [tenant]);
    return { db, tenant, from, home: homes.rows.length === 1 ? homes.rows[0] : undefined };
  }

  async function render(reply: FastifyReply, path: string, page?: Page, pages?: Page[], appSlug?: string, primaryTenantId?: string) {
    const cfg = ctx.configStore.get()!;
    const canonical = origin() + path;
    const title = page ? page.title + ' · ' + cfg.siteName : appSlug ? appSlug + ' · ' + cfg.siteName : cfg.siteName;
    const description = page?.meta_description || page?.body_text?.slice(0, 155) ||
      (appSlug ? 'Explore publications from ' + appSlug + ' on ' + cfg.siteName + '.'
        : cfg.siteName + ' is online. Visit again soon for new pages and updates.');
    const indexable = page ? Number(page.indexable) === 1 : true;
    if (!indexable) reply.header('X-Robots-Tag', 'noindex');
    const structured = JSON.stringify({
      '@context': 'https://schema.org', '@type': path === '/' ? 'WebSite' : pages ? 'CollectionPage' : 'WebPage',
      name: title, description, url: canonical,
    }).replace(/</g, '\\u003c');
    return reply.view('public/gateway.njk', {
      title, canonical, description, indexable, structured, page, pages, appSlug,
      siteName: cfg.siteName, branding: await getPublicPrimaryBranding(ctx, primaryTenantId),
    });
  }

  app.get('/', async (_req, reply) => {
    if (!ctx.configStore.isInstalled()) return reply.redirect('/install');
    if (!available()) return reply.code(503).header('Retry-After', '60').send('Temporarily unavailable');
    const { tenant, home } = await declarations();
    return render(reply, '/', home, undefined, undefined, tenant);
  });

  app.get('/robots.txt', async (_req, reply) => {
    if (!available()) return reply.type('text/plain').send('User-agent: *\nDisallow: /\n');
    const privatePaths = ['login', 'install', 'settings', 'updates', 'migrations', 'modules', 'plugins',
      'developer', 'operations', 'tenant', 'api/', 'admin', 'super-admin', 'app/', 'profile', 'auth/', 'audit', 'security'];
    return reply.type('text/plain; charset=utf-8').send([
      'User-agent: *', 'Allow: /', ...privatePaths.map(path => 'Disallow: /' + path),
      'Sitemap: ' + origin() + '/sitemap.xml', '',
    ].join('\n'));
  });

  app.get('/sitemap.xml', async (_req, reply) => {
    if (!available()) return missing(reply);
    const { db, tenant, from, home } = await declarations();
    const result = await db.query<Page>(
      `SELECT d.app_slug, d.slug ${from} AND d.indexable = 1 ORDER BY d.app_slug, d.slug LIMIT 49999`, [tenant]);
    const urls = home && !Number(home.indexable) ? [] : ['/'];
    for (const page of result.rows) {
      if (home && pagePath(home) === pagePath(page)) continue;
      urls.push(pagePath(page));
    }
    const xml = urls.map(path => '<url><loc>' + (origin() + path).replace(/&/g, '&amp;') + '</loc></url>').join('\n');
    return reply.type('application/xml; charset=utf-8').send(
      '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + xml + '</urlset>');
  });

  app.get('/public/:appSlug', async (req, reply) => {
    if (!available()) return missing(reply);
    const { appSlug } = req.params as { appSlug: string };
    const { db, tenant, from } = await declarations();
    const result = await db.query<Page>(
      `SELECT d.title, d.app_slug, d.slug, d.meta_description ${from}
       AND d.app_slug = ? AND d.indexable = 1 ORDER BY d.updated_at DESC`, [tenant, appSlug]);
    if (!result.rows.length) return appSlug === 'central-cms' ? reply.redirect('/', 301) : missing(reply);
    return render(reply, '/public/' + encodeURIComponent(appSlug), undefined,
      result.rows.map(item => ({ ...item, href: pagePath(item) })), appSlug);
  });

  app.get('/public/:appSlug/:slug', async (req, reply) => {
    if (!available()) return missing(reply);
    const { appSlug, slug } = req.params as { appSlug: string; slug: string };
    if (appSlug === 'central-cms' && slug === 'welcome') return reply.redirect('/', 301);
    const { db, tenant, from, home } = await declarations();
    const result = await db.query<Page>(
      `SELECT d.* ${from} AND d.app_slug = ? AND d.slug = ? LIMIT 1`, [tenant, appSlug, slug]);
    const page = result.rows[0];
    if (!page) return missing(reply);
    if (home && pagePath(home) === pagePath(page)) return reply.redirect('/');
    return render(reply, pagePath(page), page);
  });
}
