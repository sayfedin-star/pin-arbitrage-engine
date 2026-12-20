/**
 * src/modules/keywords/intake-folder-tx.mjs
 *
 * Lean atomic folder creation payload sanitizer & post-registration `keyword_expansions`
 * linker for `intake-helpers.mjs` and `intake-orchestrator.mjs` (`<= 140 NL`, 0 SCCs).
 */

import { jsonbParam } from '../../db/client.mjs';
import { clampSerpTopN, parseStrictPositiveInt } from '../../lib/validators.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import {
  sanitizeHexColor,
  sanitizeFolderPinGraphRules,
  parseNullableCampaignSwitch,
  sanitizeFolderMetadataPatch
} from './folders-crud-helpers.mjs';
import { parseNullableNewbornCadenceDays } from '../newborn/settings-schedule.mjs';

const MAX_CAMPAIGN_NAME_LENGTH = 255;
const VALID_FOLDER_STATUSES = new Set(['active', 'archived', 'paused', 'completed']);

function assertOptionalStr(val, field) {
  if (val !== undefined && val !== null && typeof val !== 'string') {
    throw createHttpError(400, `${field} must be a string.`, { code: 'BAD_REQUEST' });
  }
}

function parseOptionalCreateTopN(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw createHttpError(400, 'create_folder.serp_top_n must be a finite number or null.', { code: 'BAD_REQUEST' });
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw createHttpError(400, 'create_folder.serp_top_n must be a finite number or null.', { code: 'BAD_REQUEST' });
  }
  return clampSerpTopN(n, null);
}

/**
 * Validates and normalizes an atomic `create_folder` object passed to `POST /api/keywords/intake`.
 */
export function parseCreateFolderSpec(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw createHttpError(400, 'create_folder must be an object.', { code: 'BAD_REQUEST' });
  }
  if (raw.name !== undefined && raw.name !== null && typeof raw.name !== 'string') {
    throw createHttpError(400, 'create_folder.name must be a string.', { code: 'BAD_REQUEST' });
  }
  const cleanName = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (cleanName.length > MAX_CAMPAIGN_NAME_LENGTH) {
    throw createHttpError(400, `Campaign name must be ${MAX_CAMPAIGN_NAME_LENGTH} characters or fewer.`, { code: 'BAD_REQUEST' });
  }
  assertOptionalStr(raw.description, 'create_folder.description');
  assertOptionalStr(raw.icon, 'create_folder.icon');
  const rawProjectId = raw.project_id ?? raw.projectId;
  assertOptionalStr(rawProjectId, 'create_folder.project_id');
  if (raw.status !== undefined && raw.status !== null && typeof raw.status !== 'string') {
    throw createHttpError(400, 'Invalid folder status. Allowed values: active, archived, paused, completed', { code: 'BAD_REQUEST' });
  }

  const serpTopN = parseOptionalCreateTopN(raw.serp_top_n);
  const serpCrawl = parseNullableCampaignSwitch(raw.serp_crawl_enabled, 'create_folder.serp_crawl_enabled');
  const newbornCrawl = parseNullableCampaignSwitch(raw.newborn_crawl_enabled, 'create_folder.newborn_crawl_enabled');
  const velocityTrack = parseNullableCampaignSwitch(raw.velocity_tracking_enabled, 'create_folder.velocity_tracking_enabled');
  const autoTrackCreators = (raw.auto_track_serp_creators === undefined || raw.auto_track_serp_creators === null || raw.auto_track_serp_creators === '')
    ? null
    : parseNullableCampaignSwitch(raw.auto_track_serp_creators, 'create_folder.auto_track_serp_creators');
  const cadenceParsed = parseNullableNewbornCadenceDays(raw.newborn_cadence_days, 'create_folder.newborn_cadence_days');
  const color = sanitizeHexColor(raw.color, '#ec4899');
  const pinGraphRules = sanitizeFolderPinGraphRules(raw.pin_graph_rules);
  const statusStr = String(raw.status ?? 'active').trim().toLowerCase();
  const status = VALID_FOLDER_STATUSES.has(statusStr) ? statusStr : 'active';
  const metadata = { ...sanitizeFolderMetadataPatch(raw.metadata), status };

  const rawCluster = raw.source_cluster_id ?? raw.sourceClusterId ?? raw.cluster_id ?? raw.clusterId ?? null;
  let sourceClusterId = null;
  if (rawCluster !== null && rawCluster !== undefined && rawCluster !== '') {
    sourceClusterId = parseStrictPositiveInt(rawCluster);
    if (!sourceClusterId) {
      throw createHttpError(400, 'Valid positive integer source_cluster_id is required.', { code: 'BAD_REQUEST' });
    }
  }

  return {
    name: cleanName,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    color,
    icon: typeof raw.icon === 'string' && raw.icon.trim() ? raw.icon.trim() : 'folder',
    projectId: typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId.trim() : 'default',
    serp_top_n: serpTopN,
    serp_crawl_enabled: serpCrawl ?? true,
    newborn_crawl_enabled: newbornCrawl ?? true,
    velocity_tracking_enabled: velocityTrack ?? true,
    newborn_cadence_days: cadenceParsed.provided ? cadenceParsed.value : null,
    auto_track_serp_creators: autoTrackCreators,
    pin_graph_rules: pinGraphRules,
    status,
    metadata,
    source_cluster_id: sourceClusterId
  };
}

/**
 * Links matching `keyword_expansions` rows inside the atomic intake transaction so
 * cluster-inherited or pre-existing expansions receive `folder_id`, `seed_keyword_id`,
 * and `tracked_keyword_id` without unnecessary dead tuples (`IS DISTINCT FROM`).
 * Returns the exact prior snapshot of mutated rows so a failed GHA dispatch rollback
 * can restore them surgically before `reapUnreferencedTrackedKeywordsTx` runs.
 */
export async function linkKeywordExpansionsOnIntakeTx(tx, {
  workspaceId,
  folderId = null,
  clusterId = null,
  registeredKeywords = []
} = {}) {
  if (typeof tx !== 'function') return { updatedCount: 0, priorExpansions: [] };
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  const cid = parseStrictPositiveInt(clusterId);
  const kwPairs = [];
  const seen = new Set();
  for (const kw of (Array.isArray(registeredKeywords) ? registeredKeywords : [])) {
    const id = parseStrictPositiveInt(kw?.id);
    const keyword = String(kw?.keyword || '').trim().toLowerCase();
    if (!id || !keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    kwPairs.push({ id, keyword });
  }
  if (!wid || (fid === null && kwPairs.length === 0) || (cid === null && kwPairs.length === 0)) {
    return { updatedCount: 0, priorExpansions: [] };
  }

  const kwTerms = kwPairs.map((p) => p.keyword);
  const candidateIdsSql = cid !== null && kwTerms.length > 0
    ? tx`
        SELECT ke.id
        FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid}
          AND ke.cluster_id = ${cid}::bigint
        UNION
        SELECT ke.id
        FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid}
          AND LOWER(ke.seed_term) = ANY(${kwTerms}::text[])
      `
    : (cid !== null
      ? tx`
          SELECT ke.id
          FROM keyword_expansions ke
          WHERE ke.workspace_id = ${wid}
            AND ke.cluster_id = ${cid}::bigint
        `
      : tx`
          SELECT ke.id
          FROM keyword_expansions ke
          WHERE ke.workspace_id = ${wid}
            AND LOWER(ke.seed_term) = ANY(${kwTerms}::text[])
        `);

  const updated = await tx`
    WITH kw_map AS MATERIALIZED (
      SELECT x.id, x.keyword
      FROM jsonb_to_recordset(${jsonbParam(tx, kwPairs)}) AS x(id int, keyword text)
    ),
    candidate_ids AS (
      ${candidateIdsSql}
    ),
    locked AS (
      SELECT ke.id, ke.folder_id, ke.seed_keyword_id, ke.tracked_keyword_id, ke.seed_term, ke.expanded_term
      FROM keyword_expansions ke
      JOIN candidate_ids c ON c.id = ke.id
      WHERE ke.workspace_id = ${wid}
        AND (
          (${fid}::int IS NOT NULL AND ke.folder_id IS NULL)
          OR ke.seed_keyword_id IS NULL
          OR ke.tracked_keyword_id IS NULL
        )
      ORDER BY ke.id ASC
      FOR UPDATE OF ke
    ),
    matched AS (
      SELECT
        l.id AS exp_id,
        l.folder_id AS prev_folder_id,
        l.seed_keyword_id AS prev_seed_keyword_id,
        l.tracked_keyword_id AS prev_tracked_keyword_id,
        COALESCE(l.folder_id, ${fid}::int) AS next_folder_id,
        COALESCE(l.seed_keyword_id, km_seed.id) AS next_seed_kw_id,
        COALESCE(l.tracked_keyword_id, km_exp.id) AS next_tracked_kw_id
      FROM locked l
      LEFT JOIN kw_map km_seed ON l.seed_keyword_id IS NULL AND km_seed.keyword = LOWER(l.seed_term)
      LEFT JOIN kw_map km_exp ON l.tracked_keyword_id IS NULL AND km_exp.keyword = LOWER(l.expanded_term)
    )
    UPDATE keyword_expansions ke
    SET
      folder_id = m.next_folder_id,
      seed_keyword_id = m.next_seed_kw_id,
      tracked_keyword_id = m.next_tracked_kw_id,
      updated_at = NOW()
    FROM matched m
    WHERE ke.id = m.exp_id
      AND (
        ke.folder_id IS DISTINCT FROM m.next_folder_id
        OR ke.seed_keyword_id IS DISTINCT FROM m.next_seed_kw_id
        OR ke.tracked_keyword_id IS DISTINCT FROM m.next_tracked_kw_id
      )
    RETURNING
      m.exp_id AS id,
      m.prev_folder_id AS folder_id,
      m.prev_seed_keyword_id AS seed_keyword_id,
      m.prev_tracked_keyword_id AS tracked_keyword_id,
      m.next_folder_id,
      m.next_seed_kw_id AS next_seed_keyword_id,
      m.next_tracked_kw_id AS next_tracked_keyword_id;
  `;
  const rows = Array.isArray(updated) ? updated : [];
  const priorExpansions = rows
    .map((r) => ({
      id: parseStrictPositiveInt(r?.id),
      folder_id: parseStrictPositiveInt(r?.folder_id),
      seed_keyword_id: parseStrictPositiveInt(r?.seed_keyword_id),
      tracked_keyword_id: parseStrictPositiveInt(r?.tracked_keyword_id),
      next_folder_id: parseStrictPositiveInt(r?.next_folder_id),
      next_seed_keyword_id: parseStrictPositiveInt(r?.next_seed_keyword_id),
      next_tracked_keyword_id: parseStrictPositiveInt(r?.next_tracked_keyword_id)
    }))
    .filter((r) => r.id !== null)
    .sort((a, b) => a.id - b.id);
  return { updatedCount: rows.length, priorExpansions };
}

/**
 * Surgically restores `keyword_expansions` links & optional pre-existing folder `source_cluster_id`
 * stamped during a failed intake batch (only reverting columns whose current values still match
 * what this batch stamped, preserving any concurrent peer batch edits). Must run BEFORE
 * `reapUnreferencedTrackedKeywordsTx` so orphaned `tracked_keywords` can be reaped cleanly.
 */
export async function restoreIntakeExpansionsAndFolderClusterTx(tx, {
  workspaceId,
  priorExpansions = [],
  stampedSourceClusterFolder = null
} = {}) {
  if (typeof tx !== 'function') return { restoredExpansions: 0, restoredFolderCluster: false };
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid) return { restoredExpansions: 0, restoredFolderCluster: false };

  const cleanPrior = (Array.isArray(priorExpansions) ? priorExpansions : [])
    .map((r) => ({
      id: parseStrictPositiveInt(r?.id),
      folder_id: parseStrictPositiveInt(r?.folder_id),
      seed_keyword_id: parseStrictPositiveInt(r?.seed_keyword_id),
      tracked_keyword_id: parseStrictPositiveInt(r?.tracked_keyword_id),
      next_folder_id: parseStrictPositiveInt(r?.next_folder_id),
      next_seed_keyword_id: parseStrictPositiveInt(r?.next_seed_keyword_id),
      next_tracked_keyword_id: parseStrictPositiveInt(r?.next_tracked_keyword_id)
    }))
    .filter((r) => r.id !== null)
    .sort((a, b) => a.id - b.id);

  let restoredExpansions = 0;
  if (cleanPrior.length > 0) {
    const expIds = cleanPrior.map((r) => r.id);
    await tx`
      SELECT id FROM keyword_expansions
      WHERE workspace_id = ${wid} AND id = ANY(${expIds}::bigint[])
      ORDER BY id ASC FOR UPDATE;
    `;
    const reverted = await tx`
      UPDATE keyword_expansions AS ke
      SET
        folder_id = CASE WHEN ke.folder_id IS NOT DISTINCT FROM x.next_folder_id THEN x.folder_id ELSE ke.folder_id END,
        seed_keyword_id = CASE WHEN ke.seed_keyword_id IS NOT DISTINCT FROM x.next_seed_keyword_id THEN x.seed_keyword_id ELSE ke.seed_keyword_id END,
        tracked_keyword_id = CASE WHEN ke.tracked_keyword_id IS NOT DISTINCT FROM x.next_tracked_keyword_id THEN x.tracked_keyword_id ELSE ke.tracked_keyword_id END,
        updated_at = NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, cleanPrior)}) AS x(
        id bigint, folder_id int, seed_keyword_id int, tracked_keyword_id int,
        next_folder_id int, next_seed_keyword_id int, next_tracked_keyword_id int
      )
      WHERE ke.id = x.id
        AND ke.workspace_id = ${wid}
        AND (
          (ke.folder_id IS NOT DISTINCT FROM x.next_folder_id AND ke.folder_id IS DISTINCT FROM x.folder_id)
          OR (ke.seed_keyword_id IS NOT DISTINCT FROM x.next_seed_keyword_id AND ke.seed_keyword_id IS DISTINCT FROM x.seed_keyword_id)
          OR (ke.tracked_keyword_id IS NOT DISTINCT FROM x.next_tracked_keyword_id AND ke.tracked_keyword_id IS DISTINCT FROM x.tracked_keyword_id)
        )
      RETURNING ke.id;
    `;
    restoredExpansions = Array.isArray(reverted) ? reverted.length : 0;
  }

  let restoredFolderCluster = false;
  const stampFid = parseStrictPositiveInt(stampedSourceClusterFolder?.folderId ?? stampedSourceClusterFolder?.folder_id);
  const stampCid = parseStrictPositiveInt(stampedSourceClusterFolder?.sourceClusterId ?? stampedSourceClusterFolder?.source_cluster_id);
  if (stampFid !== null && stampCid !== null) {
    const revFolder = await tx`
      UPDATE keyword_folders
      SET source_cluster_id = NULL, updated_at = NOW()
      WHERE id = ${stampFid}
        AND workspace_id = ${wid}
        AND source_cluster_id = ${stampCid}
      RETURNING id;
    `;
    restoredFolderCluster = Array.isArray(revFolder) && revFolder.length > 0;
  }

  return { restoredExpansions, restoredFolderCluster };
}
