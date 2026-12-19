/**
 * Native Fastify UI HTML Pages & Static Shell Plugin (src/routes/pages.mjs)
 *
 * Serves `/pae-shell.js`, `/vendor/:assetFile`, `/assets/js/:assetFile` with weak SHA-256 ETags
 * and registers canonical V6 SSR HTML studios, canonical `/keywords/:slug` 302 redirects,
 * byte-bounded inline SSR bootstrap hydration, and safe URI decoding.
 */

import { getSqlClient, isTransientPgConnectionError } from '../db/client.mjs';
import { isFatalPgSqlError } from '../db/retry.mjs';
import { toCanonicalKeywordSlug, buildCanonicalKeywordUrl, isReservedKeywordRouteSegment, safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { buildPageHtmlHeaders, RESERVED_KEYWORD_SLUGS, isValidPinId, jsonResponse, requestContextStorage } from '../http/security-and-response.mjs';
import { matchesIfNoneMatch } from '../http/conditional-cache.mjs';
import { resolveAndAttachSsrBootstrap } from './ssr-bootstrap.mjs';
import { PAE_SHELL_BUF, PAE_SHELL_ETAG, PAE_SHELL_VERSION, getVendorAsset, resolveStaticEncoding } from '../ui/shell-asset.mjs';
import { getClientJsAsset } from '../ui/client-assets.mjs';

const CLIENT_JS_FILE_RE = /^([a-z0-9-]+)\.js$/i;
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0f172a"/><circle cx="16" cy="13" r="4.5" fill="none" stroke="#ffffff" stroke-width="2.2"/><path d="M16 17.5V25M12 21h8" stroke="#94a3b8" stroke-width="2" stroke-linecap="round"/></svg>';
const STATIC_ASSET_REGEX = /\.(?:ico|png|jpe?g|gif|svg|webp|css|js|map|woff2?|ttf|xml|txt|json)$/i;
const VALID_HANDLE_RE = /^@?[a-z0-9._-]{1,64}$/i;
const VALID_BOARD_RE = /^[a-z0-9._~%-]{1,120}$/i;
const NUMERIC_ID_RE = /^[1-9]\d{0,14}$/;
const NO_STORE_CACHE = 'private, no-store, no-cache, must-revalidate';
const LINKLESS_DOMAIN_SLUGS = new Set(['uploaded by user', 'uploaded-by-user', 'organic']);

function sendHeaders(reply, headers) { for (const [k, v] of Object.entries(headers)) reply.header(k, v); }
function sendPlainError(reply, status, text) {
  return reply.code(status).header('Content-Type', 'text/plain; charset=utf-8').header('Cache-Control', NO_STORE_CACHE).header('Pragma', 'no-cache').header('X-Content-Type-Options', 'nosniff').send(text);
}

function sendSafeRedirect(reply, targetPath) {
  const safe = typeof targetPath === 'string' && targetPath.startsWith('/') && !targetPath.startsWith('//') && !/[\r\n\0]/.test(targetPath)
    ? targetPath
    : '/keywords';
  return reply.code(302).header('Location', safe).header('Cache-Control', NO_STORE_CACHE).header('Pragma', 'no-cache').header('X-Content-Type-Options', 'nosniff').send('');
}

function decodeRouteSegment(request, segIndex, paramKey) {
  const rawUrl = String(request.url || '/');
  const qIdx = rawUrl.indexOf('?');
  const segs = (qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)).split('/').filter(Boolean);
  if (segIndex < segs.length) {
    const dec = safeDecodeUriParam(segs[segIndex]);
    return dec.ok ? { ok: true, value: dec.value } : { ok: false, value: '' };
  }
  return { ok: true, value: String(request.params?.[paramKey] ?? '') };
}

function parseRawQueryParams(request, excludeKeys = []) {
  const rawUrl = String(request.url || '/');
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return { ok: true, params: new URLSearchParams() };
  const rawQuery = rawUrl.slice(qIdx + 1);
  if (rawQuery.includes('%') && !safeDecodeUriParam(rawQuery).ok) return { ok: false, params: new URLSearchParams() };
  const excluded = new Set(excludeKeys.map((k) => k.toLowerCase()));
  const params = new URLSearchParams();
  for (const [k, v] of new URLSearchParams(rawQuery).entries()) {
    if (!excluded.has(k.toLowerCase())) params.append(k, v);
  }
  return { ok: true, params };
}

async function lookupKeywordCanonical(sql, workspaceId, { numericId = null, rawTerm = '', computedSlug = '' } = {}) {
  if (typeof sql !== 'function') return null;
  try {
    if (numericId !== null) {
      const rows = await sql`
        SELECT tk.canonical_keyword, tk.keyword FROM tracked_keywords tk
        WHERE tk.id = ${numericId}
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceId} AND wk.keyword_id = tk.id)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kf.workspace_id = ${workspaceId} AND kfi.keyword_id = tk.id)
          )
        LIMIT 1;
      `;
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    }
    const lowerTerm = String(rawTerm || '').trim().toLowerCase();
    const lowerSlug = String(computedSlug || '').trim().toLowerCase();
    if (!lowerTerm && !lowerSlug) return null;
    const rows = await sql`
      SELECT tk.canonical_keyword, tk.keyword FROM tracked_keywords tk
      WHERE ((${lowerSlug !== ''} AND LOWER(tk.canonical_keyword) = ${lowerSlug}) OR (${lowerTerm !== ''} AND LOWER(BTRIM(tk.keyword)) = ${lowerTerm}))
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceId} AND wk.keyword_id = tk.id)
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kf.workspace_id = ${workspaceId} AND kfi.keyword_id = tk.id)
        )
      ORDER BY (LOWER(tk.canonical_keyword) = ${lowerSlug}) DESC, tk.id ASC
      LIMIT 1;
    `;
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch (err) {
    if (isFatalPgSqlError(err) || isTransientPgConnectionError(err)) throw err;
    return null;
  }
}

/**
 * Registers all static UI asset routes and canonical V6 SSR studio pages natively on Fastify.
 */
export async function pagesRoutesPlugin(app, options = {}) {
  const env = options.env || {};
  const pageHtmlHeaders = {
    ...buildPageHtmlHeaders(Boolean(options.allowDevIframe), { revalidatable: true }),
    Vary: 'Cookie, x-workspace-id, Accept-Encoding'
  };
  const resolveSql = () => {
    const dsn = Object.prototype.hasOwnProperty.call(env, 'DATABASE_URL') ? env.DATABASE_URL : process.env?.DATABASE_URL;
    return env.SQL_CLIENT || (dsn ? getSqlClient(env) : null);
  };
  const resolveWorkspaceId = () => parseStrictPositiveInt(requestContextStorage?.getStore?.()?.workspaceId) || 1;
  const sendNotFound = (reply, text = 'Page Not Found') => sendPlainError(reply, 404, text);
  const sendBadRequest = (reply, text = 'Bad Request: Malformed URL encoding') => sendPlainError(reply, 400, text);

  async function sendHtmlPage(request, reply, renderFn, routeKind = 'radar') {
    await resolveAndAttachSsrBootstrap({ sql: resolveSql(), request, env, routeKind });
    sendHeaders(reply, pageHtmlHeaders);
    return reply.code(200).send(await renderFn());
  }

  function sendStaticBufferAsset(request, reply, { buf, etag, version, precompressed = null, contentType = 'application/javascript; charset=utf-8' }) {
    const isPinned = Boolean(version && String(request.query?.v || '') === version);
    sendHeaders(reply, {
      'Content-Type': contentType,
      'ETag': etag,
      'Cache-Control': isPinned ? 'public, max-age=31536000, immutable' : 'public, max-age=3600, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Accept-Encoding'
    });
    if (matchesIfNoneMatch(request.headers?.['if-none-match'] || '', etag)) return reply.code(304).send('');
    if (contentType.startsWith('image/svg+xml') && precompressed) {
      const enc = resolveStaticEncoding(precompressed, request.headers?.['accept-encoding']);
      if (enc) {
        reply.header('Content-Encoding', enc.encoding).header('Content-Length', String(enc.buf.length));
        return reply.code(200).send(enc.buf);
      }
    }
    return reply.code(200).send(buf);
  }

  // 1. Static Shell, Vendored UI Dependencies & Extracted Client JS Assets
  app.get('/pae-shell.js', async (req, rep) =>
    sendStaticBufferAsset(req, rep, { buf: PAE_SHELL_BUF, etag: PAE_SHELL_ETAG, version: PAE_SHELL_VERSION })
  );

  app.get('/vendor/:assetFile', async (req, rep) => {
    const seg = decodeRouteSegment(req, 1, 'assetFile');
    if (!seg.ok) return sendBadRequest(rep);
    const asset = getVendorAsset(seg.value);
    return asset ? sendStaticBufferAsset(req, rep, asset) : sendNotFound(rep, 'Asset Not Found');
  });

  app.get('/assets/js/:assetFile', async (req, rep) => {
    const seg = decodeRouteSegment(req, 2, 'assetFile');
    if (!seg.ok) return sendBadRequest(rep);
    const m = seg.value.match(CLIENT_JS_FILE_RE);
    const asset = m ? getClientJsAsset(m[1].toLowerCase()) : null;
    return asset ? sendStaticBufferAsset(req, rep, asset) : sendNotFound(rep, 'Asset Not Found');
  });

  // 2. Favicons & Robots Policy
  const sendFavicon = async (req, rep) => {
    sendHeaders(rep, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return rep.code(200).send((req.method || 'GET').toUpperCase() === 'HEAD' ? '' : FAVICON_SVG);
  };
  app.get('/favicon.ico', sendFavicon);
  app.get('/favicon.svg', sendFavicon);
  app.get('/favicon.png', sendFavicon);

  app.get('/robots.txt', async (req, rep) => {
    sendHeaders(rep, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    return rep.code(200).send((req.method || 'GET').toUpperCase() === 'HEAD' ? '' : 'User-agent: *\nDisallow: /api/\n');
  });

  // 3. Canonical V6 Core Studios
  const renderRadar = async (req, rep) => sendHtmlPage(req, rep, async () => {
    const { getRadarPageHtml } = await import('../ui/radar/index.mjs');
    return getRadarPageHtml(String(req.query?.tab || 'pulse'), String(req.query?.folder_id || ''));
  }, 'radar');
  app.get('/', renderRadar);
  app.get('/radar', renderRadar);

  app.get('/discover', async (req, rep) => sendHtmlPage(req, rep, async () => {
    const { getNewbornPageHtml } = await import('../ui/newborn/index.mjs');
    return getNewbornPageHtml('', '');
  }, 'discover'));

  app.get('/discover/:subRoom', async (req, rep) => {
    const sub = decodeRouteSegment(req, 1, 'subRoom');
    if (!sub.ok) return sendBadRequest(rep);
    const subRoom = sub.value.trim().toLowerCase();
    if (STATIC_ASSET_REGEX.test(subRoom)) return sendNotFound(rep, 'Asset Not Found');
    return sendHtmlPage(req, rep, async () => {
      const { getNewbornPageHtml } = await import('../ui/newborn/index.mjs');
      return getNewbornPageHtml('', subRoom);
    }, 'discover');
  });

  app.get('/watchlist', async (req, rep) => sendHtmlPage(req, rep, async () => {
    const { getWatchlistPageHtml } = await import('../ui/watchlist/index.mjs');
    return getWatchlistPageHtml(String(req.query?.tab || 'creators'));
  }, 'watchlist'));

  app.get('/settings', async (req, rep) => sendHtmlPage(req, rep, async () => {
    const { getSettingsPageHtml } = await import('../ui/settings/index.mjs');
    return getSettingsPageHtml();
  }, 'settings'));

  app.get('/creators', async (req, rep) => sendHtmlPage(req, rep, async () => {
    const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
    return getDashboardHtml();
  }, 'creators'));

  app.get('/creators/:username', async (req, rep) => {
    const u = decodeRouteSegment(req, 1, 'username');
    if (!u.ok) return sendBadRequest(rep);
    const username = u.value.trim();
    if (STATIC_ASSET_REGEX.test(username)) return sendNotFound(rep, 'Asset Not Found');
    if (!username || !VALID_HANDLE_RE.test(username)) return sendNotFound(rep);
    return sendHtmlPage(req, rep, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    }, 'creators');
  });

  app.get('/creators/:username/:tab', async (req, rep) => {
    const u = decodeRouteSegment(req, 1, 'username');
    const t = decodeRouteSegment(req, 2, 'tab');
    if (!u.ok || !t.ok) return sendBadRequest(rep);
    const username = u.value.trim();
    const tab = t.value.trim();
    if (STATIC_ASSET_REGEX.test(`/${username}/${tab}`)) return sendNotFound(rep, 'Asset Not Found');
    if (!username || !tab || !VALID_HANDLE_RE.test(username) || !VALID_BOARD_RE.test(tab)) return sendNotFound(rep);
    return sendHtmlPage(req, rep, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    }, 'creators');
  });

  // 4. Pin Intelligence
  const renderPinDetail = async (req, rep) => {
    const seg = decodeRouteSegment(req, 1, 'pin_id');
    if (!seg.ok) return sendBadRequest(rep);
    const cleanPinId = seg.value.trim();
    if (!cleanPinId || !isValidPinId(cleanPinId)) {
      return jsonResponse({ success: false, error: 'INVALID_PIN_ID', message: 'Pin ID is required (numeric ID, 10-30 digits)' }, 400, 0, null, rep);
    }
    return sendHtmlPage(req, rep, async () => {
      const { getPinDetailPageHtml } = await import('../ui/pin-details/index.mjs');
      return getPinDetailPageHtml(cleanPinId);
    }, 'pin_detail');
  };
  app.get('/pin/:pin_id', renderPinDetail);

  // 5. Campaign Workspace Rooms (/campaigns, /campaigns/:folderId, /campaigns/:folderId/:room)
  app.get('/campaigns', async (req, rep) => sendHtmlPage(req, rep, async () => {
    const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
    return getCampaignFoldersPageHtml('');
  }, 'campaigns_hub'));

  app.get('/campaigns/:folderId', async (req, rep) => {
    const f = decodeRouteSegment(req, 1, 'folderId');
    if (!f.ok) return sendBadRequest(rep);
    const folderId = f.value.trim();
    if (STATIC_ASSET_REGEX.test(folderId)) return sendNotFound(rep, 'Asset Not Found');
    return sendHtmlPage(req, rep, async () => {
      const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
      return getCampaignFoldersPageHtml(folderId);
    }, 'campaign_detail');
  });

  app.get('/campaigns/:folderId/:room', async (req, rep) => {
    const f = decodeRouteSegment(req, 1, 'folderId');
    const r = decodeRouteSegment(req, 2, 'room');
    if (!f.ok || !r.ok) return sendBadRequest(rep);
    const folderId = f.value.trim();
    const room = r.value.trim().toLowerCase();
    if (!folderId || STATIC_ASSET_REGEX.test(folderId)) return sendNotFound(rep, 'Asset Not Found');

    if (room === 'keywords') return sendHtmlPage(req, rep, async () => (await import('../ui/keywords/index.mjs')).getKeywordsPageHtml('', '', folderId), 'campaign_keywords');
    if (room === 'creators') return sendHtmlPage(req, rep, async () => (await import('../ui/dashboard/index.mjs')).getDashboardHtml(folderId), 'creators');
    if (room === 'domains') return sendHtmlPage(req, rep, async () => (await import('../ui/domains/index.mjs')).getDomainsPageHtml('', folderId), 'domains');
    if (room === 'settings') {
      return sendHtmlPage(req, rep, async () => (await import('../ui/folders/index.mjs')).getCampaignSettingsPageHtml(folderId), 'campaign_detail');
    }
    if (room === 'promoted-ads' || room === 'promoted' || room === 'taxonomy') {
      const activeRoom = room === 'promoted-ads' ? 'promoted' : room;
      return sendHtmlPage(req, rep, async () => (await import('../ui/folders/index.mjs')).getCampaignFoldersPageHtml(folderId, activeRoom), 'campaign_detail');
    }
    if (room === 'discover' || room === 'newborn') {
      return sendHtmlPage(req, rep, async () => (await import('../ui/newborn/index.mjs')).getNewbornPageHtml(folderId, ''), 'campaign_discover');
    }
    return sendNotFound(rep);
  });

  app.get('/campaigns/:folderId/domains/:domain', async (req, rep) => {
    const f = decodeRouteSegment(req, 1, 'folderId');
    const d = decodeRouteSegment(req, 3, 'domain');
    if (!f.ok || !d.ok) return sendBadRequest(rep);
    const folderId = f.value.trim();
    const dom = d.value.trim();
    if (LINKLESS_DOMAIN_SLUGS.has(dom.toLowerCase())) return sendSafeRedirect(rep, `/campaigns/${encodeURIComponent(folderId)}/domains?domain_type=linkless`);
    return sendHtmlPage(req, rep, async () => (await import('../ui/domains/index.mjs')).getDomainsPageHtml(dom, folderId), 'domains');
  });

  // 6. Domains & Canonical Keywords Studios
  app.get('/domains', async (req, rep) => sendHtmlPage(req, rep, async () => (await import('../ui/domains/index.mjs')).getDomainsPageHtml(''), 'domains'));

  app.get('/domains/:domain', async (req, rep) => {
    const d = decodeRouteSegment(req, 1, 'domain');
    if (!d.ok) return sendBadRequest(rep);
    const dom = d.value.trim();
    if (LINKLESS_DOMAIN_SLUGS.has(dom.toLowerCase())) return sendSafeRedirect(rep, '/domains?domain_type=linkless');
    return sendHtmlPage(req, rep, async () => (await import('../ui/domains/index.mjs')).getDomainsPageHtml(dom), 'domains');
  });

  app.get('/keywords', async (req, rep) => {
    const parsedQ = parseRawQueryParams(req, ['q', 'keyword', 'slug', 'id']);
    if (!parsedQ.ok) return sendBadRequest(rep);
    const rawId = req.query?.id;
    const rawTerm = String(req.query?.q ?? req.query?.keyword ?? req.query?.slug ?? '').trim();
    const sql = resolveSql();
    const wid = resolveWorkspaceId();

    if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
      const numericId = parseStrictPositiveInt(String(rawId).trim());
      if (!numericId) return sendBadRequest(rep, 'Bad Request: Invalid keyword id');
      const row = await lookupKeywordCanonical(sql, wid, { numericId });
      const targetSlug = row ? toCanonicalKeywordSlug(row.canonical_keyword || row.keyword) : '';
      return targetSlug ? sendSafeRedirect(rep, buildCanonicalKeywordUrl(targetSlug, parsedQ.params)) : sendNotFound(rep, 'Keyword Not Found');
    }

    if (rawTerm) {
      const computed = toCanonicalKeywordSlug(rawTerm);
      const dbRow = await lookupKeywordCanonical(sql, wid, { rawTerm, computedSlug: computed });
      const targetSlug = dbRow ? toCanonicalKeywordSlug(dbRow.canonical_keyword || dbRow.keyword) : computed;
      if (targetSlug && !isReservedKeywordRouteSegment(targetSlug)) {
        return sendSafeRedirect(rep, buildCanonicalKeywordUrl(targetSlug, parsedQ.params));
      }
      return sendHtmlPage(req, rep, async () => (await import('../ui/keywords/index.mjs')).getKeywordsPageHtml(targetSlug || rawTerm), 'keywords');
    }

    return sendHtmlPage(req, rep, async () => (await import('../ui/keywords/index.mjs')).getKeywordsPageHtml(''), 'keywords');
  });

  app.get('/keywords/:slug', async (req, rep) => {
    const seg = decodeRouteSegment(req, 1, 'slug');
    if (!seg.ok) return sendBadRequest(rep);
    const parsedQ = parseRawQueryParams(req);
    if (!parsedQ.ok) return sendBadRequest(rep);

    const rawSlug = seg.value.trim();
    if (!rawSlug || isReservedKeywordRouteSegment(rawSlug)) return sendNotFound(rep);

    const sql = resolveSql();
    const wid = resolveWorkspaceId();
    if (NUMERIC_ID_RE.test(rawSlug)) {
      const numericId = parseStrictPositiveInt(rawSlug);
      if (numericId && sql) {
        const byId = await lookupKeywordCanonical(sql, wid, { numericId });
        if (byId) {
          const target = toCanonicalKeywordSlug(byId.canonical_keyword || byId.keyword);
          if (target && target !== rawSlug && !isReservedKeywordRouteSegment(target)) {
            return sendSafeRedirect(rep, buildCanonicalKeywordUrl(target, parsedQ.params));
          }
          if (target) return sendHtmlPage(req, rep, async () => (await import('../ui/keywords/index.mjs')).getKeywordsPageHtml(target), 'keywords');
        }
        const byLiteral = await lookupKeywordCanonical(sql, wid, { rawTerm: rawSlug, computedSlug: rawSlug });
        if (!byLiteral) return sendNotFound(rep, 'Keyword Not Found');
      }
    }

    const computed = toCanonicalKeywordSlug(rawSlug);
    if (!computed || isReservedKeywordRouteSegment(computed)) return sendNotFound(rep);
    const dbRow = sql ? await lookupKeywordCanonical(sql, wid, { rawTerm: rawSlug, computedSlug: computed }) : null;
    const canonicalSlug = dbRow ? toCanonicalKeywordSlug(dbRow.canonical_keyword || dbRow.keyword) : computed;
    if (canonicalSlug && canonicalSlug !== rawSlug && !isReservedKeywordRouteSegment(canonicalSlug)) {
      return sendSafeRedirect(rep, buildCanonicalKeywordUrl(canonicalSlug, parsedQ.params));
    }
    return sendHtmlPage(req, rep, async () => (await import('../ui/keywords/index.mjs')).getKeywordsPageHtml(canonicalSlug || rawSlug), 'keywords');
  });

  // 7. Creator Handle & Board Views (strictly excluding reserved system slugs & static assets)
  app.get('/:username', async (req, rep) => {
    const u = decodeRouteSegment(req, 0, 'username');
    if (!u.ok) return sendBadRequest(rep);
    const username = u.value.trim();
    const lower = username.toLowerCase();
    if (lower === 'api') return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'API endpoint not found.' }, 404, 0, null, rep);
    if (STATIC_ASSET_REGEX.test(`/${username}`)) return sendNotFound(rep, 'Asset Not Found');
    if (!username || RESERVED_KEYWORD_SLUGS.has(lower) || !VALID_HANDLE_RE.test(username)) return sendNotFound(rep);
    return sendHtmlPage(req, rep, async () => (await import('../ui/dashboard/index.mjs')).getDashboardHtml(), 'creators');
  });

  app.get('/:username/:boardSlug', async (req, rep) => {
    const u = decodeRouteSegment(req, 0, 'username');
    const b = decodeRouteSegment(req, 1, 'boardSlug');
    if (!u.ok || !b.ok) return sendBadRequest(rep);
    const username = u.value.trim();
    const boardSlug = b.value.trim();
    const lower = username.toLowerCase();
    if (lower === 'api') return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'API endpoint not found.' }, 404, 0, null, rep);
    if (STATIC_ASSET_REGEX.test(`/${username}/${boardSlug}`)) return sendNotFound(rep, 'Asset Not Found');
    if (!username || !boardSlug || RESERVED_KEYWORD_SLUGS.has(lower) || !VALID_HANDLE_RE.test(username) || !VALID_BOARD_RE.test(boardSlug)) {
      return sendNotFound(rep);
    }
    return sendHtmlPage(req, rep, async () => (await import('../ui/dashboard/index.mjs')).getDashboardHtml(), 'creators');
  });
}
