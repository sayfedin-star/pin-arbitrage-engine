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
 */
export async function linkKeywordExpansionsOnIntakeTx(tx, {
  workspaceId,
  folderId = null,
  clusterId = null,
  registeredKeywords = []
} = {}) {
  if (typeof tx !== 'function') return 0;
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
  if (!wid || (fid === null && kwPairs.length === 0) || (cid === null && kwPairs.length === 0)) return 0;

  const updated = await tx`
    WITH kw_map AS (
      SELECT x.id, x.keyword
      FROM jsonb_to_recordset(${jsonbParam(tx, kwPairs)}) AS x(id int, keyword text)
    ),
    matched AS (
      SELECT
        ke.id AS exp_id,
        COALESCE(ke.folder_id, ${fid}::int) AS next_folder_id,
        COALESCE(ke.seed_keyword_id, (SELECT km.id FROM kw_map km WHERE km.keyword = LOWER(ke.seed_term) LIMIT 1)) AS next_seed_kw_id,
        COALESCE(ke.tracked_keyword_id, (SELECT km.id FROM kw_map km WHERE km.keyword = LOWER(ke.expanded_term) LIMIT 1)) AS next_tracked_kw_id
      FROM keyword_expansions ke
      WHERE ke.workspace_id = ${wid}
        AND (
          (${cid}::bigint IS NOT NULL AND ke.cluster_id = ${cid}::bigint)
          OR LOWER(ke.seed_term) IN (SELECT keyword FROM kw_map)
        )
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
    RETURNING ke.id;
  `;
  return Array.isArray(updated) ? updated.length : 0;
}
