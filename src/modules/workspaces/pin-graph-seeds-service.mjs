/**
 * Campaign Pin Graph Seeds Service (`src/modules/workspaces/pin-graph-seeds-service.mjs`)
 *
 * Layer-4 service split from `workspaces/tracking.mjs` managing `campaign_pin_graph_seeds`.
 * Unifies explicit manual campaign graph seeds with automatic crawled `cluster_seeds` linked
 * to the campaign's pins (storing pure numeric `10..30`-digit Snowflake `pin_id`s 1:1 with
 * unified counts), always hydrates full master-pin metadata even when queued, and auto-upgrades manual status
 * to `'crawled'` whenever `cluster_seeds` confirms a completed crawl timestamp.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import { assertPinAdmissibleInWorkspace } from './pin-admission-sql.mjs';
import {
  clusterSeedHasAnyOwnerSql,
  buildCampaignUnifiedSeedsCteSql
} from './seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';

const VALID_PIN_GRAPH_SEED_STATUSES = Object.freeze(['queued', 'crawled', 'failed']);
const VALID_PIN_GRAPH_SEED_SOURCES = Object.freeze(['manual', 'trigger', 'newborn', 'search']);

const sanitizeSeedImageUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

function toNullableFiniteNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function listCampaignPinGraphSeeds(sql, { folderId, workspaceId, status = null, limit = null, offset = 0, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rawStatus = status ? String(status).trim().toLowerCase() : '';
  const mappedStatus = rawStatus === 'pending' ? 'queued' : (rawStatus === 'done' ? 'crawled' : rawStatus);
  const cleanStatus = mappedStatus && VALID_PIN_GRAPH_SEED_STATUSES.includes(mappedStatus)
    ? mappedStatus
    : null;
  const clampedLimit = limit !== null && limit !== undefined
    ? Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 50))
    : 500;
  const clampedOffset = Math.max(0, Math.trunc(Number(offset) || 0));

  const unifiedSeedsCteSql = buildCampaignUnifiedSeedsCteSql(sql, wid, {
    foldersCteName: 'scoped_folders',
    cteName: 'unified_seeds'
  });
  const anchorCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'seed_rows',
    pinIdColumn: 'seed_pin_id',
    anchorCteName: 'seed_pin_anchors',
    includeCrawledGraphSeeds: true,
    pinIdsAlreadyDistinct: true,
    smallTargetSet: true
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 's.seed_pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'sa.anchor_date',
    lateralAlias: 'ws_vel',
    mode: 'saves_only'
  });

  const rows = await sql`
    WITH scoped_folders AS (
      SELECT ${fid}::int AS id
    ),
    ${unifiedSeedsCteSql},
    seed_rows AS MATERIALIZED (
      SELECT
        u.folder_id,
        ${wid}::int AS workspace_id,
        u.seed_pin_id,
        u.is_manual,
        u.seed_origin,
        u.source_type,
        u.status,
        u.last_crawled_at,
        u.created_at
      FROM unified_seeds u
      WHERE (${cleanStatus}::text IS NULL OR u.status = ${cleanStatus})
      ORDER BY u.is_manual DESC, u.last_crawled_at DESC NULLS LAST, u.created_at DESC NULLS LAST, u.seed_pin_id ASC
      LIMIT ${clampedLimit} OFFSET ${clampedOffset}
    ),
    ${anchorCteSql}
    SELECT
      s.folder_id,
      s.workspace_id,
      s.seed_pin_id,
      s.is_manual,
      s.seed_origin,
      s.source_type,
      s.status,
      s.last_crawled_at,
      s.created_at,
      ump.title,
      ump.image_url,
      COALESCE(NULLIF(ump.clean_domain, ''), NULLIF(ump.domain, ''), '') AS domain,
      ump.save_count,
      ump.repin_count,
      ws_vel.daily_save_velocity,
      ws_vel.is_tombstoned AS is_deleted
    FROM seed_rows s
    LEFT JOIN universal_master_pins ump
      ON ump.pin_id = s.seed_pin_id
    LEFT JOIN seed_pin_anchors sa
      ON sa.pin_id = s.seed_pin_id
    ${velocityLateralSql}
    ORDER BY s.is_manual DESC, s.last_crawled_at DESC NULLS LAST, s.created_at DESC NULLS LAST, s.seed_pin_id ASC;
  `;

  // Defensive JS-side normalization & deduplication (guarantees 1:1 parity even on mock SQL rows)
  const deduped = new Map();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const cleanPinId = String(r?.seed_pin_id || '').trim();
    if (!/^[0-9]{10,30}$/.test(cleanPinId)) continue;
    const isManual = r?.is_manual !== undefined && r?.is_manual !== null
      ? Boolean(r.is_manual)
      : String(r?.seed_origin || '').trim().toLowerCase() !== 'automatic';
    const rawCrawlTs = r?.last_crawled_at || r?.cluster_last_crawled_at || r?.last_run_at || null;
    const rawStat = String(r?.status || 'queued').trim().toLowerCase();
    const effectiveStatus = (rawStat === 'crawled' || Boolean(rawCrawlTs)) ? 'crawled' : (VALID_PIN_GRAPH_SEED_STATUSES.includes(rawStat) ? rawStat : 'queued');
    if (cleanStatus && effectiveStatus !== cleanStatus) continue;
    const isDeleted = Boolean(r?.is_deleted === true);

    const entry = {
      folder_id: Number(r?.folder_id ?? fid),
      workspace_id: Number(r?.workspace_id ?? wid),
      seed_pin_id: cleanPinId,
      is_manual: isManual,
      can_remove: isManual,
      seed_origin: isManual ? 'manual' : 'automatic',
      source_type: r?.source_type || (isManual ? 'manual' : 'auto'),
      status: effectiveStatus,
      last_crawled_at: rawCrawlTs || null,
      last_run_at: rawCrawlTs || null,
      created_at: r?.created_at || null,
      title: decodeHtmlEntities(r?.title || ''),
      image_url: sanitizeSeedImageUrl(r?.image_url),
      domain: String(r?.domain || r?.clean_domain || '').trim(),
      save_count: toNullableFiniteNum(r?.save_count),
      repin_count: toNullableFiniteNum(r?.repin_count),
      daily_save_velocity: isDeleted ? null : toNullableFiniteNum(r?.daily_save_velocity),
      is_deleted: isDeleted
    };

    const existing = deduped.get(cleanPinId);
    if (!existing || (!existing.is_manual && entry.is_manual)) {
      if (existing && entry.is_manual && !entry.last_crawled_at && existing.last_crawled_at) {
        entry.last_crawled_at = existing.last_crawled_at;
        entry.last_run_at = existing.last_crawled_at;
        entry.status = 'crawled';
      }
      deduped.set(cleanPinId, entry);
    } else if (existing.is_manual && !existing.last_crawled_at && entry.last_crawled_at) {
      existing.last_crawled_at = entry.last_crawled_at;
      existing.last_run_at = entry.last_crawled_at;
      existing.status = 'crawled';
    }
  }

  return Array.from(deduped.values());
}

export async function addCampaignPinGraphSeeds(sql, { folderId, workspaceId, pinIds = [], sourceType = 'manual', depth = 1, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanDepth = Math.min(3, Math.max(1, Math.round(Number(depth) || 1)));
  const rawSource = String(sourceType || 'manual').trim().toLowerCase();
  const cleanSource = VALID_PIN_GRAPH_SEED_SOURCES.includes(rawSource) ? rawSource : 'manual';
  const cleanPinIds = Array.from(
    new Set(
      (Array.isArray(pinIds) ? pinIds : [pinIds])
        .map((id) => String(id || '').trim())
        .filter((id) => /^[0-9]{10,30}$/.test(id))
    )
  ).sort((a, b) => a.localeCompare(b));

  if (cleanPinIds.length === 0) {
    return { added: 0, folder_id: fid, workspace_id: wid, source_type: cleanSource, depth: cleanDepth };
  }

  await assertPinAdmissibleInWorkspace(sql, cleanPinIds, wid, { throwOnMissing: true });

  const rows = await runInTx(sql, async (tx) => {
    await tx`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
      SELECT p_id, 'related', NOW(), NULL
      FROM UNNEST(${cleanPinIds}::text[]) AS p_id
      ORDER BY p_id ASC
      ON CONFLICT (pin_id) DO NOTHING;
    `;

    await tx`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, created_at)
      SELECT p_id, 'Campaign Pin Graph Seed', FALSE, NOW()
      FROM UNNEST(${cleanPinIds}::text[]) AS p_id
      ORDER BY p_id ASC
      ON CONFLICT (pin_id) DO NOTHING;
    `;

    return await tx`
      INSERT INTO campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status, created_at)
      SELECT ${fid}, ${wid}, p_id, ${cleanSource}, 'queued', NOW()
      FROM UNNEST(${cleanPinIds}::text[]) AS p_id
      ORDER BY p_id ASC
      ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
        source_type = CASE WHEN EXCLUDED.source_type <> 'manual' THEN EXCLUDED.source_type ELSE campaign_pin_graph_seeds.source_type END,
        status = CASE WHEN campaign_pin_graph_seeds.status = 'failed' THEN 'queued' ELSE campaign_pin_graph_seeds.status END
      RETURNING seed_pin_id, source_type, status;
    `;
  });

  invalidateFolderCache(fid, wid);

  return {
    added: Array.isArray(rows) ? rows.length : 0,
    folder_id: fid,
    workspace_id: wid,
    source_type: cleanSource,
    depth: cleanDepth,
    seeds: Array.isArray(rows) ? rows : []
  };
}

export async function removeCampaignPinGraphSeed(sql, { folderId, workspaceId, pinId, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinId = String(pinId || '').trim();
  if (!/^[0-9]{10,30}$/.test(cleanPinId)) {
    return { removed: 0, reaped_cluster_seed: false, seed_pin_id: cleanPinId };
  }

  const out = await runInTx(sql, async (tx) => {
    await tx`SELECT pin_id FROM cluster_seeds WHERE pin_id = ${cleanPinId} FOR UPDATE;`;

    const deleted = await tx`
      DELETE FROM campaign_pin_graph_seeds
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND seed_pin_id = ${cleanPinId}
      RETURNING seed_pin_id;
    `;
    const removed = Array.isArray(deleted) ? deleted.length : 0;
    let reapedClusterSeed = false;

    if (removed > 0) {
      const reaped = await tx`
        DELETE FROM cluster_seeds cs
        WHERE cs.pin_id = ${cleanPinId}
          AND NOT ${clusterSeedHasAnyOwnerSql(tx, 'cs')}
        RETURNING cs.pin_id;
      `;
      reapedClusterSeed = Array.isArray(reaped) && reaped.length > 0;
    }

    return { removed, reaped_cluster_seed: reapedClusterSeed, seed_pin_id: cleanPinId };
  });

  if (out.removed > 0) invalidateFolderCache(fid, wid);
  return out;
}
