/**
 * src/modules/pins/related-pin-tracker.mjs
 *
 * Zero-IDOR 1-Click & Batch `+ Track` service for Related Pins Graph candidates (`< 280 LOC`).
 * - Validates numeric Snowflake `seedPinId` & up to 250 `candidatePinIds` (plus optional `folderId`).
 * - Verifies caller workspace `wid` owns `seedPinId` AND every candidate belongs to
 *   `candidate_graph_nodes WHERE seed_pin_id = seedPinId` under caller's crawled seed (`404 NOT_FOUND`).
 * - Batch-hydrates via 50-pin Zero-Cookie `fetchPinsBatchFromPidgets` (safe fallback to stored CGN).
 * - Atomically persists `destination_url`/`domain` back to `candidate_graph_nodes`, upserts
 *   `universal_master_pins` + baseline `pins_daily_metrics` via `ingestPinsBatch`, enrolls into
 *   `workspace_watchlist`, and optionally enrolls into `campaign_tracked_pins` (`folder_id`).
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import { fetchPinsBatchFromPidgets } from '../../core/pinterest/index.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence.mjs';
import { sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { checkPinterestCircuitBreaker } from '../../http/security-and-response.mjs';
import { parsePositiveWorkspaceId, resolveVerifiedFolder } from '../workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { enrollCampaignTrackedPinsTx } from '../keywords/campaign-enrollment.mjs';
import { ingestPinsBatch } from './repository.mjs';

const SNOWFLAKE_RE = /^\d{10,30}$/;
const MAX_BATCH_TRACK_IDS = 250;

function makeHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  return err;
}

function buildFallbackCandidatePin(row, cleanCandidateId) {
  const savesNum = row.saves != null && Number.isFinite(Number(row.saves)) ? Math.max(0, Number(row.saves)) : null;
  const repinsNum = row.repins != null && Number.isFinite(Number(row.repins)) ? Math.max(0, Number(row.repins)) : null;
  const destUrl = sanitizeDestinationUrl(typeof row.destination_url === 'string' ? row.destination_url.trim() : '') || '';
  const cleanDom = normalizeCleanDomain(typeof row.domain === 'string' ? row.domain.trim() : '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: destUrl
  }) || '';
  const createdAt = row.pin_created_at ? (row.pin_created_at instanceof Date ? row.pin_created_at.toISOString() : String(row.pin_created_at)) : null;

  return {
    pin_id: cleanCandidateId,
    title: typeof row.title === 'string' ? row.title.trim() : '',
    image_url: typeof row.image_url === 'string' ? row.image_url.trim() : '',
    dominant_color: row.dominant_color || '#888888',
    save_count: savesNum,
    repin_count: repinsNum,
    has_explicit_saves: savesNum !== null,
    has_explicit_repins: repinsNum !== null,
    domain: cleanDom,
    destination_url: destUrl,
    is_linkless: !destUrl && !cleanDom,
    is_product: Boolean(row.is_product),
    is_video: Boolean(row.is_video),
    creator_username: typeof row.creator_username === 'string' ? row.creator_username.trim() : '',
    created_at_pinterest: createdAt,
    is_hydrated: savesNum !== null,
    was_live_scraped: false,
    metadata: row.ocr_text ? { ocr_text: String(row.ocr_text) } : {}
  };
}

function mergeHydratedCandidatePin(fallbackPin, livePin, cleanCandidateId) {
  if (!livePin || typeof livePin !== 'object' || livePin.is_missing || livePin.is_transient_error) {
    return { payload: fallbackPin, hydrated: false };
  }
  const liveSaves = livePin.save_count ?? livePin.saves ?? null;
  const liveRepins = livePin.repin_count ?? livePin.repins ?? null;
  const hasLiveSaves = liveSaves !== null && liveSaves !== undefined && Number.isFinite(Number(liveSaves));
  const hasLiveRepins = liveRepins !== null && liveRepins !== undefined && Number.isFinite(Number(liveRepins));
  const liveDest = sanitizeDestinationUrl(livePin.destination_url || livePin.link || '') || fallbackPin.destination_url || '';
  const liveDom = normalizeCleanDomain(livePin.clean_domain || livePin.domain || '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: liveDest
  }) || fallbackPin.domain || '';

  return {
    hydrated: true,
    payload: {
      ...fallbackPin,
      ...livePin,
      pin_id: cleanCandidateId,
      title: (livePin.title && String(livePin.title).trim()) ? livePin.title : fallbackPin.title,
      image_url: (livePin.image_url && String(livePin.image_url).trim()) ? livePin.image_url : fallbackPin.image_url,
      dominant_color: (livePin.dominant_color && livePin.dominant_color !== '#888888') ? livePin.dominant_color : fallbackPin.dominant_color,
      destination_url: liveDest,
      domain: liveDom,
      is_linkless: !liveDest && !liveDom,
      save_count: hasLiveSaves ? Math.max(0, Number(liveSaves)) : fallbackPin.save_count,
      repin_count: hasLiveRepins ? Math.max(0, Number(liveRepins)) : fallbackPin.repin_count,
      has_explicit_saves: hasLiveSaves || fallbackPin.has_explicit_saves,
      has_explicit_repins: hasLiveRepins || fallbackPin.has_explicit_repins,
      is_hydrated: Boolean(livePin.pin_resource_checked === true || (hasLiveSaves && Boolean(livePin.created_at_pinterest || fallbackPin.created_at_pinterest)) || fallbackPin.is_hydrated),
      was_live_scraped: true
    }
  };
}

async function resolveParentSeedPrimaryCampaign(sql, cleanSeedId, wid) {
  const rows = await sql`
    SELECT folder_id, folder_name
    FROM (
      SELECT ctp.folder_id, kf.name AS folder_name, 1 AS pri, ctp.added_at AS ts
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${wid}
      WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ${cleanSeedId} AND ctp.is_active = TRUE
      UNION ALL
      SELECT cpgs.folder_id, kf.name AS folder_name, 2 AS pri, cpgs.created_at AS ts
      FROM campaign_pin_graph_seeds cpgs
      JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = ${wid}
      WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id IN (${cleanSeedId}, ${`seed:${cleanSeedId}`})
      UNION ALL
      SELECT kf.id AS folder_id, kf.name AS folder_name, 3 AS pri, COALESCE(ksp.updated_at, ksp.first_seen_at) AS ts
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid}
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = ${wid}
      WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ${cleanSeedId}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT kf.id AS folder_id, kf.name AS folder_name, 4 AS pri, COALESCE(wnp.promoted_at, wnp.updated_at, wnp.first_seen_at) AS ts
      FROM workspace_newborn_pins wnp
      LEFT JOIN keyword_folder_items kfi ON kfi.keyword_id = wnp.source_keyword_id AND kfi.workspace_id = ${wid}
      JOIN keyword_folders kf ON kf.workspace_id = ${wid} AND kf.id = COALESCE(wnp.folder_id, kfi.folder_id)
      WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ${cleanSeedId} AND wnp.stage <> 'discarded'
    ) parent_campaigns
    WHERE folder_id IS NOT NULL
    ORDER BY pri ASC, ts DESC NULLS LAST, folder_id ASC
    LIMIT 1;
  `.catch((err) => {
    if (err?.code && /^(42|22|23|08|53|57)/.test(String(err.code))) throw err;
    return [];
  });
  const row = Array.isArray(rows) ? rows[0] : null;
  const fid = Number(row?.folder_id);
  if (!Number.isInteger(fid) || fid <= 0) return null;
  return { folder_id: fid, folder_name: row?.folder_name ? String(row.folder_name).trim() : `Campaign #${fid}` };
}

export async function trackRelatedPinCandidatesBatch({
  sql,
  seedPinId,
  candidatePinIds = [],
  folderId = null,
  watchlistOnly = false,
  workspaceId,
  env = null,
  singleMode = false,
  hydratePinFn = null,
  batchHydrateFn = null
} = {}) {
  const cleanSeedId = String(seedPinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!SNOWFLAKE_RE.test(cleanSeedId)) {
    throw makeHttpError(400, 'INVALID_PIN_ID', 'Seed pin ID must be a valid numeric Snowflake identifier (10-30 digits).');
  }
  if (!wid || typeof sql !== 'function') {
    throw makeHttpError(400, 'BAD_REQUEST', 'Valid workspace_id and database client are required.');
  }

  const rawList = Array.isArray(candidatePinIds) ? candidatePinIds : [candidatePinIds];
  if (rawList.length === 0) {
    throw makeHttpError(400, 'BAD_REQUEST', 'Provide at least one valid numeric candidate_pin_id (10-30 digits).');
  }
  const normalizedIds = [];
  for (const item of rawList) {
    const s = (typeof item === 'string' || typeof item === 'number') ? String(item).trim() : '';
    if (!SNOWFLAKE_RE.test(s)) {
      throw makeHttpError(400, 'BAD_REQUEST', 'Every candidate_pin_id must be a valid numeric Snowflake identifier (10-30 digits).');
    }
    normalizedIds.push(s);
  }
  const cleanCandidateIds = Array.from(new Set(normalizedIds)).sort((a, b) => a.localeCompare(b));
  if (cleanCandidateIds.length === 0 || cleanCandidateIds.length > MAX_BATCH_TRACK_IDS) {
    throw makeHttpError(400, 'BAD_REQUEST', `Provide between 1 and ${MAX_BATCH_TRACK_IDS} unique candidate_pin_ids.`);
  }

  const isWatchlistOnly = Boolean(
    watchlistOnly === true ||
    (typeof folderId === 'string' && ['none', 'watchlist', 'watchlist_only'].includes(folderId.trim().toLowerCase()))
  );

  let fid = null;
  let resolvedFolderName = null;
  if (!isWatchlistOnly && folderId !== null && folderId !== undefined && folderId !== '') {
    fid = Number(folderId);
    if (!Number.isInteger(fid) || fid <= 0) {
      throw makeHttpError(400, 'BAD_REQUEST', 'folder_id must be a positive integer.');
    }
    const verifiedFolder = await resolveVerifiedFolder(sql, fid, wid);
    resolvedFolderName = verifiedFolder?.name ? String(verifiedFolder.name).trim() : `Campaign #${fid}`;
  }

  // 1. Fail-closed workspace ownership of seed pin
  await assertPinVisibleWithAnchor(sql, cleanSeedId, wid);

  if (!isWatchlistOnly && fid === null) {
    const autoCampaign = await resolveParentSeedPrimaryCampaign(sql, cleanSeedId, wid);
    if (autoCampaign) {
      fid = autoCampaign.folder_id;
      resolvedFolderName = autoCampaign.folder_name;
    }
  }

  // 2. Zero-IDOR verification: every candidate MUST belong to candidate_graph_nodes under caller's crawled seed
  const edgeRows = await sql`
    SELECT
      cgn.seed_pin_id,
      cgn.candidate_pin_id,
      cgn.title,
      cgn.image_url,
      cgn.dominant_color,
      cgn.saves,
      cgn.repins,
      cgn.domain,
      cgn.destination_url,
      cgn.is_product,
      cgn.is_video,
      cgn.creator_username,
      cgn.creator_name,
      cgn.pin_created_at,
      cgn.ocr_text
    FROM candidate_graph_nodes cgn
    WHERE cgn.seed_pin_id = ${cleanSeedId}
      AND cgn.candidate_pin_id = ANY(${cleanCandidateIds}::text[])
      AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')};
  `;
  const edgeById = new Map((Array.isArray(edgeRows) ? edgeRows : []).map((r) => [String(r.candidate_pin_id), r]));
  const missingId = cleanCandidateIds.find((id) => !edgeById.has(id));
  if (missingId) {
    throw makeHttpError(404, 'NOT_FOUND', `Related candidate pin ${missingId} not found under seed pin ${cleanSeedId} in this workspace.`);
  }

  // 3. Safe non-fatal 50-pin Pidgets batch hydration (with legacy single-pin hydrator support)
  let hydratedMap = new Map();
  try {
    if (typeof hydratePinFn === 'function' && cleanCandidateIds.length === 1) {
      const outcome = await hydratePinFn(cleanCandidateIds[0], { timeoutMs: 6000 });
      if (outcome?.ok && outcome.pin) hydratedMap.set(cleanCandidateIds[0], outcome.pin);
    } else {
      const cb = await checkPinterestCircuitBreaker(env, 'pidgets');
      if (!cb?.active) {
        const batchFn = typeof batchHydrateFn === 'function' ? batchHydrateFn : fetchPinsBatchFromPidgets;
        const resMap = await batchFn(cleanCandidateIds, { timeoutMs: 8000 });
        if (resMap instanceof Map) hydratedMap = resMap;
      }
    }
  } catch (_) {
    // Non-fatal: fallback safely to candidate_graph_nodes metadata
  }

  const ingestPayloads = [];
  const cgnBackfillRows = [];
  const watchlistNotes = [];
  let hydratedCount = 0;

  for (const cid of cleanCandidateIds) {
    const edgeRow = edgeById.get(cid);
    const fallbackPin = buildFallbackCandidatePin(edgeRow, cid);
    const livePin = hydratedMap.get(cid) || null;
    const { payload, hydrated } = mergeHydratedCandidatePin(fallbackPin, livePin, cid);
    if (hydrated) {
      hydratedCount += 1;
      if (payload.destination_url || payload.domain || payload.save_count !== null || payload.repin_count !== null) {
        cgnBackfillRows.push({
          seed_pin_id: cleanSeedId,
          candidate_pin_id: cid,
          destination_url: payload.destination_url || '',
          domain: payload.domain || '',
          saves: payload.save_count,
          repins: payload.repin_count
        });
      }
    }
    ingestPayloads.push(payload);
    watchlistNotes.push(String(payload.title || '').trim().slice(0, 140));
  }

  // 4. Atomic ingestion into CGN backfill + UMP + baseline pins_daily_metrics + Campaign OR Personal Watchlist (mutually exclusive)
  const enrollIntoCampaign = Boolean(!isWatchlistOnly && fid !== null);
  const enrollIntoWatchlist = !enrollIntoCampaign;
  let alreadyTrackedCount = 0;
  await runInTx(sql, async (tx) => {
    if (enrollIntoCampaign) {
      const existingCamp = await tx`
        SELECT pin_id
        FROM campaign_tracked_pins
        WHERE workspace_id = ${wid}
          AND folder_id = ${fid}
          AND pin_id = ANY(${cleanCandidateIds}::text[])
          AND is_active = TRUE;
      `;
      const alreadySet = new Set((Array.isArray(existingCamp) ? existingCamp : []).map((r) => String(r?.pin_id || '').trim()));
      alreadyTrackedCount = cleanCandidateIds.filter((id) => alreadySet.has(id)).length;
    } else {
      const existingWl = await tx`
        SELECT entity_key
        FROM workspace_watchlist
        WHERE workspace_id = ${wid}
          AND entity_type = 'pin'
          AND entity_key = ANY(${cleanCandidateIds}::text[])
          AND is_paused = FALSE;
      `;
      const alreadySet = new Set((Array.isArray(existingWl) ? existingWl : []).map((r) => String(r?.entity_key || '').trim()));
      alreadyTrackedCount = cleanCandidateIds.filter((id) => alreadySet.has(id)).length;
    }

    if (cgnBackfillRows.length > 0) {
      await tx`
        UPDATE candidate_graph_nodes cgn
        SET
          destination_url = COALESCE(NULLIF(BTRIM(x.destination_url), ''), cgn.destination_url),
          domain = COALESCE(NULLIF(BTRIM(x.domain), ''), cgn.domain),
          saves = COALESCE(x.saves, cgn.saves),
          repins = COALESCE(x.repins, cgn.repins)
        FROM jsonb_to_recordset(${jsonbParam(tx, cgnBackfillRows)}) AS x(
          seed_pin_id text, candidate_pin_id text, destination_url text, domain text, saves bigint, repins bigint
        )
        WHERE cgn.seed_pin_id = x.seed_pin_id
          AND cgn.candidate_pin_id = x.candidate_pin_id;
      `;
    }

    await ingestPinsBatch(tx, ingestPayloads, {
      inTransaction: true,
      skipSerpUpsert: true,
      pillar: 'related_pins',
      isLiveSync: hydratedCount > 0
    });

    if (enrollIntoCampaign) {
      await enrollCampaignTrackedPinsTx(tx, {
        folderId: fid,
        workspaceId: wid,
        pinIds: cleanCandidateIds,
        sourceType: 'related',
        sourceRef: cleanSeedId
      });
    } else {
      await tx`
        INSERT INTO workspace_watchlist (
          workspace_id, entity_type, entity_key,
          sweep_mode, is_paused, notes, added_from_folder_id, created_at, updated_at
        )
        SELECT
          ${wid}, 'pin', t.pin_id,
          'metrics_only', FALSE, t.notes, NULL, NOW(), NOW()
        FROM UNNEST(${cleanCandidateIds}::text[], ${watchlistNotes}::text[]) AS t(pin_id, notes)
        ORDER BY t.pin_id ASC
        ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
          is_paused = FALSE,
          notes = CASE WHEN workspace_watchlist.notes = '' THEN EXCLUDED.notes ELSE workspace_watchlist.notes END,
          updated_at = NOW()
        RETURNING id;
      `;
    }
  });

  invalidateWorkspaceCaches(wid, {
    pinId: cleanSeedId,
    ...(enrollIntoCampaign ? { folderId: fid } : {})
  });
  for (const cid of cleanCandidateIds) {
    invalidateWorkspaceCaches(wid, { pinId: cid });
  }

  const newlyTrackedCount = Math.max(0, cleanCandidateIds.length - alreadyTrackedCount);
  const singleId = singleMode && cleanCandidateIds.length === 1 ? cleanCandidateIds[0] : null;
  const enrolledCampaigns = enrollIntoCampaign
    ? [{ folder_id: fid, name: resolvedFolderName || `Campaign #${fid}` }]
    : [];
  return {
    success: true,
    seed_pin_id: cleanSeedId,
    destination: enrollIntoCampaign ? 'campaign' : 'watchlist',
    tracked_pin_ids: cleanCandidateIds,
    newly_tracked_count: newlyTrackedCount,
    already_tracked_count: alreadyTrackedCount,
    folder_id: enrollIntoCampaign ? fid : null,
    folder_name: enrollIntoCampaign ? (resolvedFolderName || `Campaign #${fid}`) : null,
    enrolled_campaigns: enrolledCampaigns,
    is_watchlisted: enrollIntoWatchlist,
    ...(singleId ? {
      pin_id: singleId,
      has_dossier: true,
      hydrated: hydratedCount > 0,
      dossier_url: `/pin/${encodeURIComponent(singleId)}`
    } : {})
  };
}

export async function trackRelatedPinCandidate({
  sql,
  seedPinId,
  candidatePinId,
  folderId = null,
  watchlistOnly = false,
  workspaceId,
  env = null,
  hydratePinFn = null
} = {}) {
  return trackRelatedPinCandidatesBatch({
    sql,
    seedPinId,
    candidatePinIds: [candidatePinId],
    folderId,
    watchlistOnly,
    workspaceId,
    env,
    singleMode: true,
    hydratePinFn
  });
}
