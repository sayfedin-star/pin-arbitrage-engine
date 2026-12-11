/**
 * src/routes/post-crawl-fanout-route.mjs
 *
 * Unified 3-Pronged Post-Crawl Fan-Out Route (`POST /api/cache/post-crawl-fanout`).
 * Strictly machine API-key authenticated (`request.authMode === 'api_key'` and non-browser-session),
 * offline-safe (`sql === null` flushes caches cleanly with `due_probes_skipped: 'db_unavailable'`),
 * synchronously resolves `folder_id`/`keyword_id -> workspace_id`, flushes caches + bumps epochs,
 * and dispatches due zero-cookie operational prongs with 20s per-(workspace, prong) burst coalescing.
 */

import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import { POST_CRAWL_FANOUT_PATH, executePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

function isBrowserSessionRequest(request) {
  const rawCookieHeader = Array.isArray(request.headers?.cookie)
    ? request.headers.cookie.join('; ')
    : String(request.headers?.cookie || '');
  return (
    request.authMode === 'session'
    || String(request.headers?.['x-pae-edge-auth'] || '').trim().toLowerCase() === 'cookie'
    || /(?:^|;\s*)(?:pae_shield_auth|pae_session)=/i.test(rawCookieHeader)
  );
}

function parseOptionalPositiveIntField(raw, fieldName, { allowAll = false } = {}) {
  if (raw === undefined || raw === null) return { ok: true, value: null, explicit: false };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null, explicit: false };
    if (allowAll && trimmed.toLowerCase() === 'all') return { ok: true, value: null, explicit: true, isAll: true };
  }
  const parsed = parseStrictPositiveInt(raw);
  if (!parsed) {
    return { ok: false, message: `Valid positive integer ${fieldName} is required.` };
  }
  return { ok: true, value: parsed, explicit: true, isAll: false };
}

function parseOptionalScopes(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') return { ok: true, value: raw };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') return { ok: false, message: 'scopes array entries must be strings.' };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, message: 'scopes must be a string or array of strings.' };
}

export function registerPostCrawlFanoutRoute(app) {
  app.post(POST_CRAWL_FANOUT_PATH, async (request) => {
    if (request.authMode !== 'api_key' || isBrowserSessionRequest(request)) {
      return jsonResponse({
        success: false,
        error: 'FORBIDDEN',
        message: 'POST /api/cache/post-crawl-fanout requires API-key authentication and cannot be called from a browser session.'
      }, 403, -1);
    }

    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));

    const wsCheck = parseOptionalPositiveIntField(body?.workspace_id, 'workspace_id', { allowAll: true });
    if (!wsCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1);

    const fidCheck = parseOptionalPositiveIntField(body?.folder_id, 'folder_id');
    if (!fidCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: fidCheck.message }, 400, -1);

    const kidCheck = parseOptionalPositiveIntField(body?.keyword_id, 'keyword_id');
    if (!kidCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: kidCheck.message }, 400, -1);

    if (body?.source !== undefined && body?.source !== null && typeof body.source !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'source must be a string.' }, 400, -1);
    }
    const scopesCheck = parseOptionalScopes(body?.scopes);
    if (!scopesCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopesCheck.message }, 400, -1);

    const hasExplicitHeaderOrQueryWs = Boolean(
      request.headers?.['x-workspace-id'] || searchParams?.has?.('workspace_id')
    );
    let effectiveWorkspaceId = wsCheck.value;
    if (!wsCheck.explicit && fidCheck.value === null && kidCheck.value === null && hasExplicitHeaderOrQueryWs) {
      effectiveWorkspaceId = parseStrictPositiveInt(workspaceId);
    }

    try {
      const result = await executePostCrawlFanout({
        sql,
        env,
        workspaceId: effectiveWorkspaceId,
        folderId: fidCheck.value,
        keywordId: kidCheck.value,
        source: typeof body?.source === 'string' ? body.source : 'crawler',
        scopes: scopesCheck.value
      });
      return jsonResponse(result, 200, -1);
    } catch (err) {
      return jsonResponse({
        success: false,
        error: err?.code || 'FANOUT_FAILED',
        message: redactSecrets(err?.message || 'Post-crawl fan-out failed.')
      }, err?.status || 500, -1);
    }
  });
}
