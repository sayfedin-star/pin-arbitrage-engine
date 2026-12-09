/**
 * src/modules/pins/related-pin-tracker.mjs
 *
 * Zero-IDOR 1-Click `+ Track` service for Related Pins Graph candidates (`< 200 LOC`).
 * - Validates numeric Snowflake `seedPinId` & `candidatePinId`.
 * - Verifies caller workspace `wid` owns `seedPinId` AND owns a crawled graph seed edge
 *   `(seed_pin_id, candidate_pin_id)` in `candidate_graph_nodes` (`404 NOT_FOUND` otherwise).
 * - Attempts live Zero-Cookie hydration with safe non-fatal fallback to stored `candidate_graph_nodes`.
 * - Atomically upserts `universal_master_pins` + baseline `pins_daily_metrics` via `ingestPinsBatch`
 *   and enrolls `(wid, 'pin', candidatePinId)` into `workspace_watchlist`.
 */

import { runInTx } from '../../db/client.mjs';
import { fetchPinHybrid } from '../../core/pinterest/index.mjs';
import { checkPinterestCircuitBreaker } from '../../http/security-and-response.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { ingestPinsBatch } from './repository.mjs';

const SNOWFLAKE_RE = /^\d{10,30}$/;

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
  const destUrl = typeof row.destination_url === 'string' ? row.destination_url.trim() : '';
  const cleanDom = typeof row.domain === 'string' ? row.domain.trim() : '';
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
  if (!livePin || typeof livePin !== 'object') return fallbackPin;
  const liveSaves = livePin.save_count ?? livePin.saves ?? null;
  const liveRepins = livePin.repin_count ?? livePin.repins ?? null;
  const hasLiveSaves = liveSaves !== null && liveSaves !== undefined && Number.isFinite(Number(liveSaves));
  const hasLiveRepins = liveRepins !== null && liveRepins !== undefined && Number.isFinite(Number(liveRepins));

  return {
    ...fallbackPin,
    ...livePin,
    pin_id: cleanCandidateId,
    title: (livePin.title && String(livePin.title).trim()) ? livePin.title : fallbackPin.title,
    image_url: (livePin.image_url && String(livePin.image_url).trim()) ? livePin.image_url : fallbackPin.image_url,
    dominant_color: (livePin.dominant_color && livePin.dominant_color !== '#888888') ? livePin.dominant_color : fallbackPin.dominant_color,
    destination_url: (livePin.destination_url || livePin.link || fallbackPin.destination_url || ''),
    domain: (livePin.domain || fallbackPin.domain || ''),
    save_count: hasLiveSaves ? Math.max(0, Number(liveSaves)) : fallbackPin.save_count,
    repin_count: hasLiveRepins ? Math.max(0, Number(liveRepins)) : fallbackPin.repin_count,
    has_explicit_saves: hasLiveSaves || fallbackPin.has_explicit_saves,
    has_explicit_repins: hasLiveRepins || fallbackPin.has_explicit_repins,
    is_hydrated: true,
    was_live_scraped: true
  };
}

export async function trackRelatedPinCandidate({
  sql,
  seedPinId,
  candidatePinId,
  workspaceId,
  env = null,
  hydratePinFn = null
} = {}) {
  const cleanSeedId = String(seedPinId || '').trim();
  const cleanCandidateId = String(candidatePinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId);

  if (!SNOWFLAKE_RE.test(cleanSeedId)) {
    throw makeHttpError(400, 'INVALID_PIN_ID', 'Seed pin ID must be a valid numeric Snowflake identifier (10-30 digits).');
  }
  if (!SNOWFLAKE_RE.test(cleanCandidateId)) {
    throw makeHttpError(400, 'BAD_REQUEST', 'candidate_pin_id must be a valid numeric Snowflake identifier (10-30 digits).');
  }
  if (!wid || typeof sql !== 'function') {
    throw makeHttpError(400, 'BAD_REQUEST', 'Valid workspace_id and database client are required.');
  }

  // 1. Fail-closed workspace ownership of seed pin
  await assertPinVisibleWithAnchor(sql, cleanSeedId, wid);

  // 2. Zero-IDOR verification: caller workspace must own crawled graph seed AND edge (seed, candidate)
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
      cgn.ocr_text,
      cgn.provenance_engine
    FROM candidate_graph_nodes cgn
    WHERE cgn.seed_pin_id = ${cleanSeedId}
      AND cgn.candidate_pin_id = ${cleanCandidateId}
      AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')}
    LIMIT 1;
  `;
  const edgeRow = Array.isArray(edgeRows) ? (edgeRows[0] || null) : null;
  if (!edgeRow) {
    throw makeHttpError(404, 'NOT_FOUND', `Related candidate pin ${cleanCandidateId} not found under seed pin ${cleanSeedId} in this workspace.`);
  }

  // 3. Safe non-fatal Zero-Cookie hydration with fallback to stored candidate_graph_nodes
  const fallbackPin = buildFallbackCandidatePin(edgeRow, cleanCandidateId);
  let livePin = null;
  let hydrated = false;
  try {
    const cb = await checkPinterestCircuitBreaker(env, 'www');
    if (!cb?.active) {
      const hydrator = typeof hydratePinFn === 'function' ? hydratePinFn : fetchPinHybrid;
      const liveOutcome = await hydrator(cleanCandidateId, { timeoutMs: 6000 });
      if (liveOutcome?.ok && liveOutcome.pin) {
        livePin = liveOutcome.pin;
        hydrated = true;
      }
    }
  } catch (_) {
    // Non-fatal: fallback safely to candidate_graph_nodes metadata
  }

  const ingestPayload = mergeHydratedCandidatePin(fallbackPin, livePin, cleanCandidateId);
  const cleanNotes = String(ingestPayload.title || '').trim().slice(0, 140);

  // 4. Atomic ingestion into UMP + baseline pins_daily_metrics + workspace_watchlist enrollment
  await runInTx(sql, async (tx) => {
    await ingestPinsBatch(tx, [ingestPayload], {
      inTransaction: true,
      skipSerpUpsert: true,
      pillar: 'related_pins',
      isLiveSync: hydrated
    });

    await tx`
      INSERT INTO workspace_watchlist (
        workspace_id, entity_type, entity_key,
        sweep_mode, is_paused, notes, created_at, updated_at
      ) VALUES (
        ${wid}, 'pin', ${cleanCandidateId},
        'metrics_only', FALSE, ${cleanNotes}, NOW(), NOW()
      )
      ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
        is_paused = FALSE,
        notes = CASE WHEN workspace_watchlist.notes = '' THEN EXCLUDED.notes ELSE workspace_watchlist.notes END,
        updated_at = NOW()
      RETURNING id;
    `;
  });

  return {
    success: true,
    seed_pin_id: cleanSeedId,
    pin_id: cleanCandidateId,
    has_dossier: true,
    is_watchlisted: true,
    hydrated,
    dossier_url: `/pin/${encodeURIComponent(cleanCandidateId)}`
  };
}
