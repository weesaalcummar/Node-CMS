import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { PRODUCT_NAME } from '../core/constants.js';

/**
 * Governed Public Content & SEO Gateway (PDF Section 20).
 * Serves ONLY explicitly declared public, indexable plugin resources.
 * Private admin routes, drafts, and undeclared plugin data are strictly excluded.
 */
export function registerPublicGatewayRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/robots.txt', async (req, reply) => {
    const baseUrl = ctx.configStore.get()?.siteUrl || `${req.protocol}://${req.headers.host || 'localhost:3000'}`;
    const body = [
      'User-agent: *',
      'Allow: /public/',
      'Disallow: /login',
      'Disallow: /install',
      'Disallow: /settings',
      'Disallow: /updates',
      'Disallow: /migrations',
      'Disallow: /modules',
      'Disallow: /plugins',
      'Disallow: /developer',
      'Disallow: /operations',
      'Disallow: /tenant',
      'Disallow: /api/',
      `Sitemap: ${baseUrl.replace(/\/$/, '')}/sitemap.xml`,
      '',
    ].join('\n');
    return reply.type('text/plain; charset=utf-8').send(body);
  });

  app.get('/sitemap.xml', async (req, reply) => {
    const baseUrl = (ctx.configStore.get()?.siteUrl || `${req.protocol}://${req.headers.host || 'localhost:3000'}`).replace(/\/$/, '');
    let entries: Array<{ app_slug: string; slug: string; updated_at: string }> = [];
    if (ctx.configStore.isInstalled() && ctx.dbManager.isConnected()) {
      const db = ctx.dbManager.get();
      const res = await db.query<{ app_slug: string; slug: string; updated_at: string }>(
        `SELECT app_slug, slug, updated_at
           FROM ${db.table('public_content_declarations')}
          WHERE visibility = 'public' AND indexable = 1
          ORDER BY updated_at DESC
          LIMIT 500`
      ).catch(() => ({ rows: [] }));
      entries = res.rows;
    }

    const xmlUrls = entries
      .map((e) => `  <url><loc>${baseUrl}/public/${encodeURIComponent(e.app_slug)}/${encodeURIComponent(e.slug)}</loc><lastmod>${e.updated_at.slice(0, 10)}</lastmod></url>`)
      .join('\n');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${xmlUrls}\n</urlset>\n`;
    return reply.type('application/xml; charset=utf-8').send(xml);
  });

  app.get('/public/:appSlug', async (req, reply) => {
    if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
      return reply.code(404).send('Not available.');
    }
    const { appSlug } = req.params as { appSlug: string };
    const db = ctx.dbManager.get();
    const pages = await db.query(
      `SELECT content_id, app_slug, slug, title, meta_description, updated_at
         FROM ${db.table('public_content_declarations')}
        WHERE app_slug = ? AND visibility = 'public'
        ORDER BY updated_at DESC`,
      [appSlug]
    );
    return reply.view('public/gateway.njk', {
      title: `${appSlug} · ${PRODUCT_NAME}`,
      appSlug,
      pages: pages.rows,
      page: null,
      productName: PRODUCT_NAME,
    });
  });

  app.get('/public/:appSlug/:slug', async (req, reply) => {
    if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
      return reply.code(404).send('Not available.');
    }
    const { appSlug, slug } = req.params as { appSlug: string; slug: string };
    const db = ctx.dbManager.get();
    const res = await db.query(
      `SELECT content_id, app_slug, slug, title, meta_description, body_text, canonical_url, indexable, updated_at
         FROM ${db.table('public_content_declarations')}
        WHERE app_slug = ? AND slug = ? AND visibility = 'public'
        LIMIT 1`,
      [appSlug, slug]
    );
    const page = res.rows[0];
    if (!page) {
      return reply.code(404).view('errors/error.njk', {
        title: 'Not Found',
        statusCode: 404,
        message: 'Requested public content declaration was not found or is private.',
      });
    }
    return reply.view('public/gateway.njk', {
      title: `${String(page.title)} · ${PRODUCT_NAME}`,
      appSlug,
      page,
      pages: [],
      productName: PRODUCT_NAME,
    });
  });
}
