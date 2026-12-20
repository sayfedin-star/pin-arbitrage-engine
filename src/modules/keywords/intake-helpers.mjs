/**
 * src/modules/keywords/intake-helpers.mjs
 *
 * Pure validation and payload normalization helpers for `intake-orchestrator.mjs`.
 * Supports up to 500 unique keywords per intake request (`501+ -> HTTP 400`) and
 * workspace-isolated `intake_ws_<wid>_...` batch identifiers.
 */

import crypto from 'node:crypto';
import { jsonbParam } from '../../db/client.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { parseCreateFolderSpec } from './intake-folder-tx.mjs';
import { assertUniqueCampaignNameTx } from './folders-crud-helpers.mjs';

export const MAX_INTAKE_KEYWORDS = 500;
const MAX_CAMPAIGN_NAME_LENGTH = 255;
export const INTAKE_BATCH_RETENTION_DAYS = 7;
export const MAX_INTAKE_BATCHES_PER_ROW = 16;
const INTAKE_BATCH_ID_RE = /^intake_ws_([1-9]\d*)_[a-zA-Z0-9_-]{4,64}$/;

export function generateIntakeBatchId(workspaceId) {
  const wid = Number(workspaceId);
  if (!Number.isSafeInteger(wid) || wid <= 0) {
    throw createHttpError(400, 'Valid positive integer workspace_id is required to create an intake batch.', { code: 'BAD_REQUEST' });
  }
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `intake_ws_${wid}_${ts}_${rand}`;
}

export function validateIntakeBatchId(rawBatchId, expectedWorkspaceId = null) {
  if (rawBatchId === undefined || rawBatchId === null || rawBatchId === '') {
    return { ok: true, batchId: '', batchWorkspaceId: null };
  }
  if (typeof rawBatchId !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'intake_batch_id must be a string.'
    };
  }
  const clean = rawBatchId.trim();
  if (!clean) return { ok: true, batchId: '', batchWorkspaceId: null };
  const match = INTAKE_BATCH_ID_RE.exec(clean);
  if (!match) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'Invalid intake_batch_id format. Expected intake_ws_<workspace_id>_<token>.'
    };
  }
  const batchWorkspaceId = Number(match[1]);
  if (!Number.isSafeInteger(batchWorkspaceId) || batchWorkspaceId <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'Invalid workspace identifier embedded in intake_batch_id.'
    };
  }
  if (expectedWorkspaceId !== null && expectedWorkspaceId !== undefined && expectedWorkspaceId !== '') {
    const expWid = Number(expectedWorkspaceId);
    if (Number.isSafeInteger(expWid) && expWid > 0 && batchWorkspaceId !== expWid) {
      return {
        ok: false,
        status: 400,
        code: 'INTAKE_BATCH_WORKSPACE_MISMATCH',
        message: `intake_batch_id workspace (${batchWorkspaceId}) does not match active workspace (${expWid}).`
      };
    }
  }
  return { ok: true, batchId: clean, batchWorkspaceId };
}

export function normalizeIntakeKeywordList(options = {}) {
  for (const listKey of ['keywords', 'seed_keywords']) {
    if (Array.isArray(options[listKey]) && options[listKey].length > MAX_INTAKE_KEYWORDS) {
      throw createHttpError(
        400,
        `Keyword intake is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request (received ${options[listKey].length}).`,
        { code: 'BAD_REQUEST' }
      );
    }
  }
  const rawList = [];
  const pushVal = (v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) {
      if (v.length > MAX_INTAKE_KEYWORDS) {
        throw createHttpError(
          400,
          `Keyword intake is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request (received ${v.length}).`,
          { code: 'BAD_REQUEST' }
        );
      }
      for (const item of v) pushVal(item);
      return;
    }
    if (typeof v === 'object') {
      const inner = v.keyword ?? v.term ?? v.seed_keyword ?? v.expanded_term;
      if (inner === undefined || inner === null || (typeof inner !== 'string' && typeof inner !== 'number')) {
        throw createHttpError(400, 'Keyword entries must be strings.', { code: 'BAD_REQUEST' });
      }
      pushVal(inner);
      return;
    }
    if (typeof v !== 'string' && typeof v !== 'number') {
      throw createHttpError(400, 'Keyword entries must be strings.', { code: 'BAD_REQUEST' });
    }
    const str = String(v).trim();
    if (!str) return;
    for (const part of str.split(/[\n,;]+/)) {
      const clean = part.replace(/\s+/g, ' ').trim().toLowerCase();
      if (clean.length >= 2) {
        rawList.push(clean);
        if (rawList.length > MAX_INTAKE_KEYWORDS) {
          throw createHttpError(
            400,
            `Keyword intake is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request (received more than ${MAX_INTAKE_KEYWORDS}).`,
            { code: 'BAD_REQUEST' }
          );
        }
      }
    }
  };

  for (const scalarKey of ['seed_keyword', 'keyword', 'term', 'query']) {
    const val = options[scalarKey];
    if (val !== undefined && val !== null && typeof val !== 'string' && typeof val !== 'number') {
      throw createHttpError(400, `${scalarKey} must be a string.`, { code: 'BAD_REQUEST' });
    }
  }
  pushVal(options.keywords);
  pushVal(options.seed_keywords);
  pushVal(options.seed_keyword);
  pushVal(options.keyword);
  pushVal(options.term);
  pushVal(options.query);

  const unique = Array.from(new Set(rawList));
  if (unique.length > MAX_INTAKE_KEYWORDS) {
    throw createHttpError(
      400,
      `Keyword intake is limited to at most ${MAX_INTAKE_KEYWORDS} unique keywords per request (received ${unique.length}).`,
      { code: 'BAD_REQUEST' }
    );
  }
  return unique;
}

function parseStrictSurfaceEnabled(v) {
  if (v === undefined || v === null) return null;
  const val = (typeof v === 'object' && !Array.isArray(v)) ? v.enabled : v;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
    if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  }
  return null;
}

/**
 * Parses explicit per-request Newborn surface overrides strictly without synthesizing
 * `enabled: true` for omitted keys and without retired `related_pin_snowball` keys.
 */
export function buildIntakeSurfaceOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const searchVal = parseStrictSurfaceEnabled(raw.search ?? raw.pin_serp_capsules);
  if (searchVal !== null) out.pin_serp_capsules = { enabled: searchVal };
  const ideaVal = parseStrictSurfaceEnabled(raw.idea_page ?? raw.ideas_feeds ?? raw.ideas);
  if (ideaVal !== null) out.ideas_feeds = { enabled: ideaVal };
  const boardsVal = parseStrictSurfaceEnabled(raw.boards ?? raw.fresh_boards);
  if (boardsVal !== null) {
    out.fresh_boards = { enabled: boardsVal };
    out.board_more_ideas = { enabled: boardsVal };
    if (boardsVal === false) out.board_feed = { enabled: false };
  }
  const homeVal = parseStrictSurfaceEnabled(raw.home_feed ?? raw.home);
  if (homeVal !== null) out.home_feed = { enabled: homeVal };
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Shared SQL expression atomically merging a single `intake_batches[batchId]` entry into a
 * `workspace_keywords.metadata` JSONB column while pruning expired (>7d) & excess (>16) entries.
 */
export function buildPrunedIntakeBatchesMetaSql(sql, { metaColSql, intakeBatchId, batchEntry }) {
  return sql`jsonb_set(
    (CASE WHEN jsonb_typeof(${metaColSql}) = 'object' THEN ${metaColSql} ELSE '{}'::jsonb END)
      || ${jsonbParam(sql, { intake_batch_id: intakeBatchId })},
    '{intake_batches}',
    COALESCE(
      (
        SELECT jsonb_object_agg(pruned.k, pruned.v)
        FROM (
          SELECT e.key AS k, e.value AS v
          FROM jsonb_each(
            COALESCE(
              CASE WHEN jsonb_typeof(${metaColSql}->'intake_batches') = 'object'
                THEN ${metaColSql}->'intake_batches'
                ELSE NULL END,
              '{}'::jsonb
            ) || ${jsonbParam(sql, { [intakeBatchId]: batchEntry })}
          ) AS e(key, value)
          WHERE jsonb_typeof(e.value) = 'object'
            AND CASE
              WHEN NOT (e.value ? 'created_at') THEN TRUE
              WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
              THEN (e.value->>'created_at')::timestamptz >= NOW() - (${INTAKE_BATCH_RETENTION_DAYS}::int * INTERVAL '1 day')
              ELSE FALSE
            END
          ORDER BY (
            CASE
              WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
              THEN (e.value->>'created_at')::timestamptz
              ELSE NULL
            END
          ) DESC NULLS LAST, e.key DESC
          LIMIT ${MAX_INTAKE_BATCHES_PER_ROW}
        ) AS pruned
      ),
      '{}'::jsonb
    ),
    true
  )`;
}

function normalizeFolderSummaryRow(row, fallbackWid) {
  if (!row || typeof row !== 'object') return null;
  const rawSrcCluster = row.source_cluster_id;
  const sourceClusterId = rawSrcCluster !== null && rawSrcCluster !== undefined && Number(rawSrcCluster) > 0
    ? Number(rawSrcCluster)
    : null;
  return {
    ...row,
    id: Number(row.id),
    name: row.name,
    workspace_id: Number(row.workspace_id ?? fallbackWid),
    serp_top_n: row.serp_top_n === undefined ? null : row.serp_top_n,
    serp_crawl_enabled: row.serp_crawl_enabled ?? true,
    newborn_crawl_enabled: row.newborn_crawl_enabled ?? true,
    velocity_tracking_enabled: row.velocity_tracking_enabled ?? true,
    pin_graph_rules: row.pin_graph_rules && typeof row.pin_graph_rules === 'object' ? row.pin_graph_rules : {},
    source_cluster_id: sourceClusterId,
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  };
}

export function parseCampaignSelectionInputs(input = {}) {
  const rawFolderId = input?.folderId ?? input?.folder_id ?? input?.promote_to_campaign_folder_id ?? null;
  const hasFolderIdInput = rawFolderId !== null && rawFolderId !== undefined && (typeof rawFolderId !== 'string' || rawFolderId.trim() !== '');
  let parsedFolderId = null;
  if (hasFolderIdInput) {
    parsedFolderId = parseStrictPositiveInt(rawFolderId);
    if (!parsedFolderId) {
      throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    }
  }
  const createFolderSpec = parseCreateFolderSpec(input?.create_folder ?? input?.createFolder ?? null);
  const rawNewFolderName = input?.new_folder_name ?? input?.newFolderName ?? null;
  if (rawNewFolderName !== null && rawNewFolderName !== undefined && typeof rawNewFolderName !== 'string') {
    throw createHttpError(400, 'new_folder_name must be a string.', { code: 'BAD_REQUEST' });
  }
  const rawCleanNew = typeof rawNewFolderName === 'string' ? rawNewFolderName.trim() : '';
  if (rawCleanNew.length > MAX_CAMPAIGN_NAME_LENGTH) {
    throw createHttpError(400, `Campaign name must be ${MAX_CAMPAIGN_NAME_LENGTH} characters or fewer.`, { code: 'BAD_REQUEST' });
  }
  const cleanNewFolderName = createFolderSpec?.name || rawCleanNew;
  const rawClusterId = input?.source_cluster_id ?? input?.sourceClusterId ?? input?.cluster_id ?? input?.clusterId ?? createFolderSpec?.source_cluster_id ?? null;
  let sourceClusterId = null;
  if (rawClusterId !== null && rawClusterId !== undefined && (typeof rawClusterId !== 'string' || rawClusterId.trim() !== '')) {
    sourceClusterId = parseStrictPositiveInt(rawClusterId);
    if (!sourceClusterId) {
      throw createHttpError(400, 'Valid positive integer source_cluster_id is required.', { code: 'BAD_REQUEST' });
    }
  }
  return { parsedFolderId, cleanNewFolderName, createFolderSpec, sourceClusterId };
}

export function createCampaignRequiredError(message = 'Campaign selection is required: provide a valid folder_id, create_folder, or a non-empty new_folder_name.') {
  return createHttpError(400, message, { code: 'CAMPAIGN_REQUIRED' });
}

export async function findCampaignFolderByName(sql, workspaceId, folderName) {
  const wid = parseStrictPositiveInt(workspaceId);
  const cleanName = typeof folderName === 'string' ? folderName.trim() : '';
  if (!wid || !cleanName || typeof sql !== 'function') return null;
  const rows = await sql`
    SELECT id, name, workspace_id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled, pin_graph_rules, source_cluster_id, metadata
    FROM keyword_folders
    WHERE workspace_id = ${wid} AND LOWER(BTRIM(name)) = LOWER(${cleanName})
    ORDER BY id ASC
    LIMIT 1;
  `;
  return rows?.[0]?.id ? normalizeFolderSummaryRow(rows[0], wid) : null;
}

export async function findOrCreateCampaignFolderTx(tx, options = {}) {
  const wid = parseStrictPositiveInt(options?.workspaceId);
  const cleanName = typeof options?.name === 'string' ? options.name.trim() : '';
  if (!wid || !cleanName || typeof tx !== 'function') {
    throw createCampaignRequiredError();
  }
  if (cleanName.length > MAX_CAMPAIGN_NAME_LENGTH) {
    throw createHttpError(400, `Campaign name must be ${MAX_CAMPAIGN_NAME_LENGTH} characters or fewer.`, { code: 'BAD_REQUEST' });
  }
  const rawCluster = options?.sourceClusterId ?? options?.source_cluster_id ?? options?.clusterId ?? options?.cluster_id ?? null;
  const cleanClusterId = (rawCluster !== null && rawCluster !== undefined && rawCluster !== '') ? parseStrictPositiveInt(rawCluster) : null;
  if (rawCluster !== null && rawCluster !== undefined && rawCluster !== '' && !cleanClusterId) {
    throw createHttpError(400, 'Valid positive integer source_cluster_id is required.', { code: 'BAD_REQUEST' });
  }

  const strictCreate = Boolean(options?.strictCreate ?? options?.strict_create ?? false);
  if (strictCreate) {
    await assertUniqueCampaignNameTx(tx, { workspaceId: wid, name: cleanName });
  } else {
    const lockKey = `kf_name:${wid}:${cleanName.toLowerCase()}`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${lockKey})) AS locked;`;
    const existingRows = await tx`
      SELECT id, name, workspace_id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled,
             velocity_tracking_enabled, pin_graph_rules, source_cluster_id, metadata
      FROM keyword_folders
      WHERE workspace_id = ${wid} AND LOWER(BTRIM(name)) = LOWER(${cleanName})
      ORDER BY id ASC
      LIMIT 1
      FOR UPDATE;
    `;
    if (existingRows?.[0]?.id) {
      let row = existingRows[0];
      if (cleanClusterId !== null && (row.source_cluster_id === null || row.source_cluster_id === undefined)) {
        const stamped = await tx`
          UPDATE keyword_folders
          SET source_cluster_id = ${cleanClusterId}, updated_at = NOW()
          WHERE id = ${Number(row.id)} AND workspace_id = ${wid} AND source_cluster_id IS NULL
          RETURNING id, name, workspace_id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled, pin_graph_rules, source_cluster_id, metadata;
        `;
        if (stamped?.[0]?.id) row = stamped[0];
      }
      return { folder: normalizeFolderSummaryRow(row, wid), created: false };
    }
  }

  const spec = parseCreateFolderSpec({ ...options, name: cleanName, source_cluster_id: cleanClusterId });
  const insertedRows = await tx`
    INSERT INTO keyword_folders (
      name, description, color, icon, project_id, workspace_id,
      serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled,
      newborn_cadence_days, auto_track_serp_creators, pin_graph_rules,
      source_cluster_id, metadata, created_at, updated_at
    )
    VALUES (
      ${spec.name}, ${spec.description}, ${spec.color}, ${spec.icon}, ${spec.projectId}, ${wid},
      ${spec.serp_top_n}, ${spec.serp_crawl_enabled}, ${spec.newborn_crawl_enabled}, ${spec.velocity_tracking_enabled},
      ${spec.newborn_cadence_days}, ${spec.auto_track_serp_creators}, ${jsonbParam(tx, spec.pin_graph_rules)},
      ${cleanClusterId}, ${jsonbParam(tx, spec.metadata)}, NOW(), NOW()
    )
    RETURNING id, name, workspace_id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled, pin_graph_rules, source_cluster_id, metadata;
  `;
  const created = insertedRows?.[0] || null;
  if (!created?.id) {
    throw createHttpError(500, 'Failed to create campaign folder.', { code: 'FOLDER_CREATE_FAILED' });
  }
  return { folder: normalizeFolderSummaryRow(created, wid), created: true };
}
