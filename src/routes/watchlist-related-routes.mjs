/**
 * src/routes/watchlist-related-routes.mjs
 *
 * Watchlist Pins Related Extraction Routes (`< 220 LOC`, EXACTLY +2 `/api/*` routes):
 * 1. `POST /api/watchlist/pins/extract-related` (single `pin_id` or bulk active Watchlist Pins;
 *    Zero-VPS-Egress default `fleet` via `related-pins-crawler.yml` `mode: 'watchlist_pins'`, or `direct`)
 * 2. `POST /api/watchlist/pins/scheduled-related/trigger` (server-PAT endpoint for Step 9 of
 *    `keyword-intelligence-velocity.yml` scanning workspaces with `watchlist_pins_auto_related_enabled = TRUE`)
 */

import { jsonbParam } from '../db/client.mjs';
import { isBrowserSessionRequest } from '../http/auth-gate.mjs';
import { redactSecrets, jsonResponse, isValidPinId, checkPinterestCircuitBreaker, invalidateWorkspaceEdgeCache } from '../http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { isTrueIdeaPin, hasValidVideoSignal } from '../domain/pin-format.mjs';
import { extractCanonicalNumericPinId } from '../core/pinterest/index.mjs';
import { DEFAULT_WORKSPACE_ID, getWorkspaceSettingsBundle, normalizeRelatedPinEngineMode } from '../modules/workspaces/context.mjs';
import { normalizeWatchlistPinsRelatedLimit } from '../modules/workspaces/settings-helpers.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { fetchLiveRelatedPinsPreview } from '../modules/keywords/visual-lens-live.mjs';
import { extractCreatorAndLinkMeta, upsertCandidateGraphEdges } from '../modules/related-pins/graph-writer.mjs';
import {
  launchWatchlistPinsRelatedFleet,
  drainStrandedCampaignGraphSeeds
} from '../modules/related-pins/seed-deep-dispatch.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

function buildDirectCandidateEdge(seedPinId, raw) {
  const candidatePinId = extractCanonicalNumericPinId(raw);
  if (!candidatePinId || candidatePinId === seedPinId) return null;
  const meta = extractCreatorAndLinkMeta(raw, { rawText: true });
  return {
    seed_pin_id: seedPinId,
    candidate_pin_id: candidatePinId,
    title: String(raw?.title || raw?.grid_title || '').trim(),
    image_url: String(raw?.images?.orig?.url || raw?.images?.['736x']?.url || raw?.images?.['564x']?.url || raw?.image_url || '').trim(),
    saves: raw?.aggregated_pin_data?.aggregated_stats?.saves ?? raw?.save_count ?? raw?.saves ?? null,
    repins: raw?.repin_count ?? raw?.repins ?? null,
    pin_created_at: raw?.created_at || raw?.pin_created_at || null,
    provenance_engine: raw?._preview_provenance_engine || 'P2P_TWO_TOWER',
    is_video: hasValidVideoSignal(raw),
    is_idea_pin: isTrueIdeaPin({ ...raw, ...meta }),
    is_product: Boolean(raw?.shopping_flags?.length || raw?.product_pin_data || raw?.is_product),
    ...meta
  };
}

function parseExplicitPinIds(body) {
  const rawList = body?.pin_ids ?? body?.seed_pin_ids;
  const single = body?.pin_id ?? body?.seed_pin_id;
  const raw = Array.isArray(rawList)
    ? rawList
    : (single !== undefined && single !== null && String(single).trim() !== '' ? [single] : null);
  if (raw === null) return { explicit: false, pinIds: [] };
  if (raw.length === 0) return { explicit: true, invalid: true, pinIds: [] };
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' && typeof entry !== 'number') return { explicit: true, invalid: true, pinIds: [] };
    const clean = String(entry).trim();
    if (!isValidPinId(clean)) return { explicit: true, invalid: true, pinIds: [] };
    out.push(clean);
  }
  return { explicit: true, invalid: false, pinIds: Array.from(new Set(out)).sort((a, b) => a.localeCompare(b)).slice(0, 50) };
}

async function fetchWatchlistRelatedDirect(directPins, { cookie = '', engineMode = 'seo_pure' } = {}) {
  const allEdges = [];
  const succeededSeeds = [];
  const results = [];
  let totalDiscovered = 0;

  for (const seedPinId of directPins) {
    const preview = await fetchLiveRelatedPinsPreview(seedPinId, { cookie, engineMode });
    const edges = (preview?.items || []).map((item) => buildDirectCandidateEdge(seedPinId, item)).filter(Boolean);
    const cleanPreview = Boolean(
      preview &&
      !preview.error &&
      !preview.rateLimited &&
      preview.sourceMode !== 'related_pin_feed_auth_required'
    );
    if (edges.length > 0) {
      allEdges.push(...edges);
    }
    if (edges.length > 0 || cleanPreview) {
      succeededSeeds.push({ pin_id: seedPinId, label: `Watchlist Pin ${seedPinId}` });
    }
    totalDiscovered += edges.length;
    results.push({
      seed_pin_id: seedPinId,
      discovered: edges.length,
      staged: 0,
      source_mode: preview?.sourceMode || engineMode
    });
  }

  return { allEdges, succeededSeeds, totalDiscovered, results };
}

async function upsertWatchlistSeedPinsBatch(sql, workspaceId, sortedSeedIds, { status = 'crawled' } = {}) {
  if (!workspaceId || !Array.isArray(sortedSeedIds) || sortedSeedIds.length === 0 || status !== 'crawled') {
    return 0;
  }
  const rows = await sql`
    WITH target_pins AS (
      SELECT p.pin_id
      FROM UNNEST(${sortedSeedIds}::text[]) AS p(pin_id)
      ORDER BY p.pin_id ASC
    )
    UPDATE workspace_watchlist SET last_swept_at = NOW(), updated_at = NOW()
    FROM target_pins tp
    WHERE workspace_watchlist.workspace_id = ${workspaceId}
      AND workspace_watchlist.entity_type = 'pin'
      AND workspace_watchlist.entity_key = tp.pin_id
    RETURNING workspace_watchlist.entity_key;
  `;
  return Array.isArray(rows) ? rows.length : 0;
}

export function registerWatchlistRelatedRoutes(app) {
  // 1. POST /api/watchlist/pins/extract-related
  app.post('/api/watchlist/pins/extract-related', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);

    const wid = parseStrictPositiveInt(workspaceId) || DEFAULT_WORKSPACE_ID;
    const body = await request.json().catch(() => ({}));
    const rawExec = typeof body?.execution_mode === 'string' ? body.execution_mode.trim().toLowerCase() : '';
    if (rawExec && rawExec !== 'fleet' && rawExec !== 'direct') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid execution_mode. Allowed values: fleet, direct' }, 400, -1);
    }

    const parsed = parseExplicitPinIds(body);
    if (parsed.invalid) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide valid numeric pin_id values (10-30 digits).' }, 400, -1);
    }

    try {
      const wantDirectHint = rawExec === 'direct';
      const bundle = await getWorkspaceSettingsBundle(sql, wid, { includeCookieEnc: wantDirectHint, env });
      const wsSettings = bundle?.wsSettings || {};
      const execMode = rawExec || (wsSettings.execution_mode === 'direct' ? 'direct' : 'fleet');
      const pinLimit = Math.max(1, Math.min(50, Math.round(Number(body?.limit) || normalizeWatchlistPinsRelatedLimit(wsSettings.watchlist_pins_related_limit, 30))));

      let targetPinIds = [];
      if (parsed.explicit) {
        const ownedRows = await sql`SELECT entity_key FROM workspace_watchlist WHERE workspace_id = ${wid} AND entity_type = 'pin' AND entity_key = ANY(${parsed.pinIds}::text[]);`;
        const ownedSet = new Set((ownedRows || []).map((r) => String(r.entity_key)));
        const missing = parsed.pinIds.filter((pid) => !ownedSet.has(pid));
        if (missing.length > 0) {
          return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Watchlist pin(s) not found in active workspace: ${missing.slice(0, 5).join(', ')}` }, 404, -1);
        }
        targetPinIds = parsed.pinIds;
      } else {
        const activeRows = await sql`
          SELECT entity_key FROM workspace_watchlist
          WHERE workspace_id = ${wid} AND entity_type = 'pin' AND is_paused = FALSE
          ORDER BY last_swept_at ASC NULLS FIRST, created_at ASC, entity_key ASC LIMIT ${pinLimit};
        `;
        targetPinIds = (activeRows || []).map((r) => String(r.entity_key)).filter((id) => isValidPinId(id));
      }

      if (targetPinIds.length === 0) {
        return jsonResponse({ success: true, dispatched: false, execution_mode: execMode, mode: 'watchlist_pins', workspace_id: wid, seed_pin_ids: [], seed_count: 0 }, 200, -1);
      }

      if (execMode === 'fleet') {
        const maxPages = body?.max_pages ?? body?.maxPages ?? wsSettings?.pin_graph_rules?.max_pages ?? 20;
        const forceRecrawl = Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force);
        const fleetRes = await launchWatchlistPinsRelatedFleet(sql, { workspaceId: wid, pinIds: targetPinIds, maxPages, forceRecrawl, env });
        if (!fleetRes.ok) {
          return jsonResponse({ success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message }, fleetRes.status || 502, -1);
        }
        return jsonResponse({ success: true, execution_mode: 'fleet', ...fleetRes }, 202, -1);
      }

      const cb = await checkPinterestCircuitBreaker(env, 'www');
      if (cb?.active) {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
        return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: `Pinterest circuit breaker active (${cb.remaining_seconds}s).`, retry_after: cb.remaining_seconds }, 429, -1);
      }

      const fullBundle = wantDirectHint ? bundle : await getWorkspaceSettingsBundle(sql, wid, { includeCookieEnc: true, env });
      const engineMode = normalizeRelatedPinEngineMode(wsSettings?.pin_graph_rules?.engine_mode, 'seo_pure');
      const cookie = fullBundle?.resolvedCookie?.rawCookie || '';
      const directPins = targetPinIds.slice(0, 10);
      const { allEdges, succeededSeeds, totalDiscovered, results } = await fetchWatchlistRelatedDirect(directPins, {
        cookie,
        engineMode
      });

      if (allEdges.length > 0) {
        await upsertCandidateGraphEdges(sql, allEdges, { mode: 'quick' });
      }
      if (succeededSeeds.length > 0) {
        const sortedSeedRows = [...succeededSeeds].sort((a, b) => a.pin_id.localeCompare(b.pin_id));
        const sortedSeedIds = sortedSeedRows.map((s) => s.pin_id);
        await sql`
          INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, last_crawled_at)
          SELECT r.pin_id, r.label, FALSE, 0, NOW()
          FROM jsonb_to_recordset(${jsonbParam(sql, sortedSeedRows)}) AS r(pin_id text, label text)
          ORDER BY r.pin_id ASC
          ON CONFLICT (pin_id) DO UPDATE SET last_crawled_at = NOW();
        `;
        await upsertWatchlistSeedPinsBatch(sql, wid, sortedSeedIds, { status: 'crawled' });
      }

      invalidateWorkspaceCaches(wid);
      await invalidateWorkspaceEdgeCache(wid).catch(() => {});
      schedulePostCrawlFanout({
        sql,
        env,
        ctx,
        workspaceId: wid,
        source: 'watchlist_direct_related',
        scopes: ['watchlist', 'pins', 'newborn']
      });
      return jsonResponse({
        success: true, dispatched: false, execution_mode: 'direct', mode: 'watchlist_pins',
        workspace_id: wid, seed_pin_ids: directPins, seed_count: directPins.length,
        total_discovered: totalDiscovered, total_staged: 0, results
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: err?.code || 'INTERNAL_ERROR', message: redactSecrets(err?.message || String(err)) }, err?.status || 500, -1);
    }
  });

  // 2. POST /api/watchlist/pins/scheduled-related/trigger
  app.post('/api/watchlist/pins/scheduled-related/trigger', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (request.authMode !== 'api_key' || isBrowserSessionRequest(request)) {
      return jsonResponse({
        success: false,
        error: 'FORBIDDEN',
        message: 'POST /api/watchlist/pins/scheduled-related/trigger requires API-key authentication and cannot be called from a browser session.'
      }, 403, -1);
    }
    const { sql, env } = request.paeApi;
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);

    const body = await request.json().catch(() => ({}));
    const rawFilterWid = body?.workspace_id ?? body?.workspaceId ?? null;
    let filterWid = null;
    if (rawFilterWid !== null && rawFilterWid !== undefined && String(rawFilterWid).trim() !== '' && String(rawFilterWid).trim().toLowerCase() !== 'all') {
      filterWid = parseStrictPositiveInt(rawFilterWid);
      if (!filterWid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer workspace_id (or "all") is required.' }, 400, -1);
    }
    const dryRun = Boolean(body?.dry_run === true || body?.dryRun === true);

    try {
      const wsRows = await sql`
        SELECT workspace_id, watchlist_pins_auto_related_enabled, watchlist_pins_related_limit, pin_graph_rules
        FROM workspace_settings
        WHERE watchlist_pins_auto_related_enabled = TRUE AND (${filterWid}::int IS NULL OR workspace_id = ${filterWid})
        ORDER BY workspace_id ASC;
      `;
      const dispatched = [];
      const skipped = [];
      const errors = [];

      for (const ws of (Array.isArray(wsRows) ? wsRows : [])) {
        const wsWid = Number(ws.workspace_id);
        const pinLimit = normalizeWatchlistPinsRelatedLimit(ws.watchlist_pins_related_limit, 30);
        const rules = ws.pin_graph_rules && typeof ws.pin_graph_rules === 'object' ? ws.pin_graph_rules : {};
        const dedupDays = Math.max(1, Math.min(365, Math.round(Number(rules.seed_dedup_days) || 14)));
        const maxPages = Math.max(1, Math.min(200, Math.round(Number(rules.max_pages) || 20)));

        const dueRows = await sql`
          SELECT entity_key FROM workspace_watchlist
          WHERE workspace_id = ${wsWid} AND entity_type = 'pin' AND is_paused = FALSE
            AND (last_swept_at IS NULL OR last_swept_at < NOW() - make_interval(days => ${dedupDays}))
          ORDER BY last_swept_at ASC NULLS FIRST, created_at ASC, entity_key ASC LIMIT ${pinLimit};
        `;
        const duePins = (dueRows || []).map((r) => String(r.entity_key)).filter((id) => isValidPinId(id));
        if (duePins.length === 0) { skipped.push({ workspace_id: wsWid, reason: 'no_due_watchlist_pins' }); continue; }
        if (dryRun) { dispatched.push({ workspace_id: wsWid, dry_run: true, seed_count: duePins.length, seed_pin_ids: duePins }); continue; }
        const res = await launchWatchlistPinsRelatedFleet(sql, { workspaceId: wsWid, pinIds: duePins, maxPages, forceRecrawl: false, env });
        if (res.ok) dispatched.push({ workspace_id: wsWid, seed_count: res.seed_count, seed_pin_ids: res.seed_pin_ids, workflow: res.workflow });
        else errors.push({ workspace_id: wsWid, status: res.status || 502, error: res.error || 'DISPATCH_FAILED', message: res.message });
      }

      const staleMinutes = body?.stale_minutes ?? body?.staleMinutes ?? 15;
      const strandedDrain = await drainStrandedCampaignGraphSeeds(sql, {
        workspaceId: filterWid,
        dryRun,
        staleMinutes,
        limitPerWorkspace: 25,
        env
      });

      return jsonResponse({
        success: true, dry_run: dryRun, scanned_workspaces: (wsRows || []).length,
        dispatched_count: dispatched.length, skipped_count: skipped.length, error_count: errors.length,
        dispatched, skipped, errors,
        stranded_campaign_seeds: strandedDrain
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: err?.code || 'INTERNAL_ERROR', message: redactSecrets(err?.message || String(err)) }, err?.status || 500, -1);
    }
  });
}
