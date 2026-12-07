/**
 * Native Fastify UI HTML Pages & Static Shell Plugin (src/routes/pages.mjs)
 *
 * Serves `/pae-shell.js` and `/assets/js/:assetFile` from pre-warmed in-memory buffers
 * with weak SHA-256 ETags (`W/"<sha256>"`) and registers canonical V4 SSR HTML studios
 * directly on Fastify's radix tree.
 */

import {
  HTML_HEADERS,
  RESERVED_KEYWORD_SLUGS,
  isValidPinId,
  jsonResponse
} from '../http/security-and-response.mjs';
import { PAE_SHELL_BUF, PAE_SHELL_ETAG, PAE_SHELL_VERSION } from '../ui/shell-asset.mjs';
import { getClientJsAsset } from '../ui/client-assets.mjs';
import { getVendorAsset } from '../ui/vendor-assets.mjs';

const CLIENT_JS_FILE_RE = /^([a-z0-9-]+)\.js$/i;
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0f172a"/><circle cx="16" cy="13" r="4.5" fill="none" stroke="#ffffff" stroke-width="2.2"/><path d="M16 17.5V25M12 21h8" stroke="#94a3b8" stroke-width="2" stroke-linecap="round"/></svg>';
const STATIC_ASSET_REGEX = /\.(?:ico|png|jpe?g|gif|svg|webp|css|js|map|woff2?|ttf|xml|txt|json)$/i;
const VALID_HANDLE_RE = /^@?[a-z0-9._-]{1,64}$/i;
const VALID_BOARD_RE = /^[a-z0-9._~%-]{1,120}$/i;

function etagMatches(rawIfNoneMatch, targetEtag) {
  if (!rawIfNoneMatch || !targetEtag) return false;
  const stripWeak = (val) => val.trim().replace(/^W\//i, '');
  const normalizedTarget = stripWeak(targetEtag);
  return String(rawIfNoneMatch)
    .split(',')
    .some((candidate) => {
      const clean = candidate.trim();
      return clean === '*' || stripWeak(clean) === normalizedTarget;
    });
}

function safeDecodeParam(value) {
  return String(value ?? '');
}

function buildPageHtmlHeaders(allowDevIframe) {
  if (!allowDevIframe) return HTML_HEADERS;
  const headers = {
    ...HTML_HEADERS,
    'Content-Security-Policy': HTML_HEADERS['Content-Security-Policy'].replace(
      "frame-ancestors 'none';",
      'frame-ancestors *;'
    )
  };
  delete headers['X-Frame-Options'];
  return headers;
}

function sendHeaders(reply, headers) {
  for (const [k, v] of Object.entries(headers)) {
    reply.header(k, v);
  }
}

function sendNotFoundText(reply, text = 'Page Not Found') {
  return reply
    .code(404)
    .header('Content-Type', 'text/plain; charset=utf-8')
    .header('Cache-Control', 'no-cache, no-store, must-revalidate')
    .header('X-Content-Type-Options', 'nosniff')
    .send(text);
}

/**
 * Registers all static UI asset routes and canonical V4 SSR studio pages natively on Fastify.
 */
export async function pagesRoutesPlugin(app, options = {}) {
  const pageHtmlHeaders = buildPageHtmlHeaders(Boolean(options.allowDevIframe));

  async function sendHtmlPage(request, reply, renderFn) {
    sendHeaders(reply, pageHtmlHeaders);
    if ((request.method || 'GET').toUpperCase() === 'HEAD') {
      return reply.code(200).send('');
    }
    const html = await renderFn();
    return reply.code(200).send(html);
  }

  function sendStaticBufferAsset(request, reply, { buf, etag, version, contentType = 'application/javascript; charset=utf-8' }) {
    const versionParam = String(request.query?.v || '');
    const isVersionPinned = Boolean(version && versionParam === version);
    const headers = {
      'Content-Type': contentType,
      'ETag': etag,
      'Cache-Control': isVersionPinned
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Accept-Encoding'
    };
    sendHeaders(reply, headers);
    const rawIfNoneMatch = request.headers?.['if-none-match'] || '';
    if (etagMatches(rawIfNoneMatch, etag)) {
      return reply.code(304).send('');
    }
    return reply.code(200).send(buf);
  }

  // 1. Static Shell, Vendored UI Dependencies & Extracted Client JS Assets
  app.get('/pae-shell.js', async (request, reply) => {
    return sendStaticBufferAsset(request, reply, {
      buf: PAE_SHELL_BUF,
      etag: PAE_SHELL_ETAG,
      version: PAE_SHELL_VERSION
    });
  });

  app.get('/vendor/:assetFile', async (request, reply) => {
    const asset = getVendorAsset(request.params?.assetFile);
    if (!asset) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    return sendStaticBufferAsset(request, reply, asset);
  });

  app.get('/assets/js/:assetFile', async (request, reply) => {
    const fileMatch = String(request.params?.assetFile || '').match(CLIENT_JS_FILE_RE);
    const asset = fileMatch ? getClientJsAsset(fileMatch[1].toLowerCase()) : null;
    if (!asset) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    return sendStaticBufferAsset(request, reply, asset);
  });

  // 2. Favicons & Robots Policy
  const sendFavicon = async (request, reply) => {
    sendHeaders(reply, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    });
    if ((request.method || 'GET').toUpperCase() === 'HEAD') {
      return reply.code(200).send('');
    }
    return reply.code(200).send(FAVICON_SVG);
  };
  app.get('/favicon.ico', sendFavicon);
  app.get('/favicon.svg', sendFavicon);
  app.get('/favicon.png', sendFavicon);

  app.get('/robots.txt', async (request, reply) => {
    sendHeaders(reply, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff'
    });
    if ((request.method || 'GET').toUpperCase() === 'HEAD') {
      return reply.code(200).send('');
    }
    return reply.code(200).send('User-agent: *\nDisallow: /api/\n');
  });

  // 3. Canonical V4 Core Studios
  const renderRadar = async (request, reply) => {
    const tabParam = String(request.query?.tab || 'pulse');
    const folderIdParam = String(request.query?.folder_id || '');
    return sendHtmlPage(request, reply, async () => {
      const { getRadarPageHtml } = await import('../ui/radar/index.mjs');
      return getRadarPageHtml(tabParam, folderIdParam);
    });
  };
  app.get('/', renderRadar);
  app.get('/radar', renderRadar);
  app.get('/pulse', renderRadar);

  app.get('/discover', async (request, reply) => {
    return sendHtmlPage(request, reply, async () => {
      const { getNewbornPageHtml } = await import('../ui/newborn/index.mjs');
      return getNewbornPageHtml('', '');
    });
  });

  app.get('/discover/:subRoom', async (request, reply) => {
    const subRoom = safeDecodeParam(request.params?.subRoom).trim().toLowerCase();
    if (STATIC_ASSET_REGEX.test(subRoom)) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getNewbornPageHtml } = await import('../ui/newborn/index.mjs');
      return getNewbornPageHtml('', subRoom);
    });
  });

  app.get('/watchlist', async (request, reply) => {
    const tabParam = String(request.query?.tab || 'creators');
    return sendHtmlPage(request, reply, async () => {
      const { getWatchlistPageHtml } = await import('../ui/watchlist/index.mjs');
      return getWatchlistPageHtml(tabParam);
    });
  });

  app.get('/settings', async (request, reply) => {
    return sendHtmlPage(request, reply, async () => {
      const { getSettingsPageHtml } = await import('../ui/settings/index.mjs');
      return getSettingsPageHtml();
    });
  });

  app.get('/creators', async (request, reply) => {
    return sendHtmlPage(request, reply, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    });
  });

  app.get('/creators/:username', async (request, reply) => {
    const username = safeDecodeParam(request.params?.username).trim();
    if (STATIC_ASSET_REGEX.test(username)) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    if (!username || !VALID_HANDLE_RE.test(username)) {
      return sendNotFoundText(reply, 'Page Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    });
  });

  app.get('/creators/:username/:tab', async (request, reply) => {
    const username = safeDecodeParam(request.params?.username).trim();
    const tab = safeDecodeParam(request.params?.tab).trim();
    if (STATIC_ASSET_REGEX.test(`/${username}/${tab}`)) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    if (!username || !tab || !VALID_HANDLE_RE.test(username) || !VALID_BOARD_RE.test(tab)) {
      return sendNotFoundText(reply, 'Page Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    });
  });

  // 4. Pin Intelligence & Legacy Creator Pin 301 Unification
  const renderPinDetail = async (request, reply) => {
    const cleanPinId = String(request.params?.pin_id || '').trim();
    if (!cleanPinId || !isValidPinId(cleanPinId)) {
      return jsonResponse(
        { success: false, error: 'INVALID_PIN_ID', message: 'Pin ID is required (numeric ID, 10-30 digits)' },
        400,
        0,
        null,
        reply
      );
    }
    return sendHtmlPage(request, reply, async () => {
      const { getPinDetailPageHtml } = await import('../ui/pin-details/index.mjs');
      return getPinDetailPageHtml(cleanPinId);
    });
  };
  app.get('/pin/:pin_id', renderPinDetail);
  app.get('/pins/:pin_id', renderPinDetail);

  const redirectLegacyCreatorPin = async (request, reply) => {
    const rawUsername = safeDecodeParam(request.params?.username).trim();
    const userLower = rawUsername.toLowerCase();
    const cleanPinId = String(request.params?.pin_id || '').trim();

    if (userLower === 'api') {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'API endpoint not found.' }, 404, 0, null, reply);
    }
    if (!rawUsername || RESERVED_KEYWORD_SLUGS.has(userLower) || !isValidPinId(cleanPinId)) {
      return sendNotFoundText(reply, 'Page Not Found');
    }

    const cleanCreator = rawUsername.replace(/^@+/, '').trim();
    const reqUrl = String(request.url || '/');
    const qIdx = reqUrl.indexOf('?');
    const targetParams = new URLSearchParams(qIdx === -1 ? '' : reqUrl.slice(qIdx + 1));
    if (!targetParams.has('creator') && !targetParams.has('account') && cleanCreator) {
      targetParams.set('creator', cleanCreator);
    }
    const qs = targetParams.toString();
    return reply
      .code(301)
      .header('Location', `/pin/${cleanPinId}${qs ? `?${qs}` : ''}`)
      .header('Cache-Control', 'public, max-age=86400')
      .send('');
  };
  app.get('/:username/pin/:pin_id', redirectLegacyCreatorPin);
  app.get('/:username/pins/:pin_id', redirectLegacyCreatorPin);

  // 5. Campaign Workspace Rooms (/campaigns, /campaigns/:folderId, /campaigns/:folderId/:room)
  app.get('/campaigns', async (request, reply) => {
    return sendHtmlPage(request, reply, async () => {
      const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
      return getCampaignFoldersPageHtml('');
    });
  });

  app.get('/campaigns/:folderId', async (request, reply) => {
    const folderId = safeDecodeParam(request.params?.folderId).trim();
    if (STATIC_ASSET_REGEX.test(folderId)) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
      return getCampaignFoldersPageHtml(folderId);
    });
  });

  app.get('/campaigns/:folderId/:room', async (request, reply) => {
    const folderId = safeDecodeParam(request.params?.folderId).trim();
    const room = safeDecodeParam(request.params?.room).trim().toLowerCase();

    if (room === 'keywords') {
      return sendHtmlPage(request, reply, async () => {
        const { getKeywordsPageHtml } = await import('../ui/keywords/index.mjs');
        return getKeywordsPageHtml('', '', folderId);
      });
    }
    if (room === 'creators') {
      return sendHtmlPage(request, reply, async () => {
        const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
        return getDashboardHtml(folderId);
      });
    }
    if (room === 'domains') {
      return sendHtmlPage(request, reply, async () => {
        const { getDomainsPageHtml } = await import('../ui/domains/index.mjs');
        return getDomainsPageHtml('', folderId);
      });
    }
    if (room === 'inbox') {
      return sendHtmlPage(request, reply, async () => {
        const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
        return getCampaignFoldersPageHtml(folderId, 'inbox');
      });
    }
    if (room === 'promoted-ads' || room === 'promoted') {
      return sendHtmlPage(request, reply, async () => {
        const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
        return getCampaignFoldersPageHtml(folderId, 'promoted');
      });
    }
    if (room === 'settings') {
      return sendHtmlPage(request, reply, async () => {
        const { getCampaignFoldersPageHtml } = await import('../ui/folders/index.mjs');
        return getCampaignFoldersPageHtml(folderId, 'settings');
      });
    }
    if (room === 'discover' || room === 'newborn') {
      return sendHtmlPage(request, reply, async () => {
        const { getNewbornPageHtml } = await import('../ui/newborn/index.mjs');
        return getNewbornPageHtml(folderId, '');
      });
    }

    // Retired rooms (/pulse, /24h) and unknown campaign sub-routes return 404
    return sendNotFoundText(reply, 'Page Not Found');
  });

  app.get('/campaigns/:folderId/domains/:domain', async (request, reply) => {
    const folderId = safeDecodeParam(request.params?.folderId).trim();
    const domain = safeDecodeParam(request.params?.domain).trim();
    return sendHtmlPage(request, reply, async () => {
      const { getDomainsPageHtml } = await import('../ui/domains/index.mjs');
      return getDomainsPageHtml(domain, folderId);
    });
  });

  // 6. Domains & Keywords Studios
  app.get('/domains', async (request, reply) => {
    return sendHtmlPage(request, reply, async () => {
      const { getDomainsPageHtml } = await import('../ui/domains/index.mjs');
      return getDomainsPageHtml('');
    });
  });

  app.get('/domains/:domain', async (request, reply) => {
    const domain = safeDecodeParam(request.params?.domain).trim();
    return sendHtmlPage(request, reply, async () => {
      const { getDomainsPageHtml } = await import('../ui/domains/index.mjs');
      return getDomainsPageHtml(domain);
    });
  });

  app.get('/keywords', async (request, reply) => {
    const slug = String(request.query?.q || request.query?.keyword || request.query?.slug || '').trim();
    return sendHtmlPage(request, reply, async () => {
      const { getKeywordsPageHtml } = await import('../ui/keywords/index.mjs');
      return getKeywordsPageHtml(slug);
    });
  });

  app.get('/keywords/:slug', async (request, reply) => {
    const rawSlug = safeDecodeParam(request.params?.slug).trim();
    const slugLower = rawSlug.toLowerCase();
    if (!rawSlug || RESERVED_KEYWORD_SLUGS.has(slugLower)) {
      return sendNotFoundText(reply, 'Page Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getKeywordsPageHtml } = await import('../ui/keywords/index.mjs');
      return getKeywordsPageHtml(rawSlug);
    });
  });

  // 7. Creator Handle & Board Views (strictly excluding reserved system slugs & static assets)
  app.get('/:username', async (request, reply) => {
    const username = safeDecodeParam(request.params?.username).trim();
    const usernameLower = username.toLowerCase();
    const pathname = `/${username}`;
    if (usernameLower === 'api') {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'API endpoint not found.' }, 404, 0, null, reply);
    }
    if (STATIC_ASSET_REGEX.test(pathname)) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    if (!username || RESERVED_KEYWORD_SLUGS.has(usernameLower) || !VALID_HANDLE_RE.test(username)) {
      return sendNotFoundText(reply, 'Page Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    });
  });

  app.get('/:username/:boardSlug', async (request, reply) => {
    const username = safeDecodeParam(request.params?.username).trim();
    const boardSlug = safeDecodeParam(request.params?.boardSlug).trim();
    const usernameLower = username.toLowerCase();
    const pathname = `/${username}/${boardSlug}`;
    if (usernameLower === 'api') {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'API endpoint not found.' }, 404, 0, null, reply);
    }
    if (STATIC_ASSET_REGEX.test(pathname)) {
      return sendNotFoundText(reply, 'Asset Not Found');
    }
    if (
      !username ||
      !boardSlug ||
      RESERVED_KEYWORD_SLUGS.has(usernameLower) ||
      !VALID_HANDLE_RE.test(username) ||
      !VALID_BOARD_RE.test(boardSlug)
    ) {
      return sendNotFoundText(reply, 'Page Not Found');
    }
    return sendHtmlPage(request, reply, async () => {
      const { getDashboardHtml } = await import('../ui/dashboard/index.mjs');
      return getDashboardHtml();
    });
  });
}
