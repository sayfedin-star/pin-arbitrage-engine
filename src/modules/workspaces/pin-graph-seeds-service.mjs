/**
 * Campaign Pin Graph Seeds Service (`src/modules/workspaces/pin-graph-seeds-service.mjs`)
 *
 * Layer-4 service split from `workspaces/tracking.mjs` managing `campaign_pin_graph_seeds`.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { runInTx } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import { assertPinAdmissibleInWorkspace } from './pin-admission-sql.mjs';
import { clusterSeedHasAnyOwnerSql } from './seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';

const VALID_PIN_GRAPH_SEED_STATUSES = Object.freeze(['queued', 'crawled', 'failed']);
const VALID_PIN_GRAPH_SEED_SOURCES = Object.freeze(['manual', 'trigger', 'newborn', 'search']);

const sanitizeSeedImageUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

export async function listCampaignPinGraphSeeds(sql, { folderId, workspaceId, status = null, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rawStatus = status ? String(status).trim().toLowerCase() : '';
  const mappedStatus = rawStatus === 'pending' ? 'queued' : (rawStatus === 'done' ? 'crawled' : rawStatus);
  const cleanStatus = mappedStatus && VALID_PIN_GRAPH_SEED_STATUSES.includes(mappedStatus)
    ? mappedStatus
    : null;

  const anchorCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'seed_rows',
    pinIdColumn: 'seed_pin_id',
    anchorCteName: 'seed_pin_anchors',
    includeCrawledGraphSeeds: true
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 's.seed_pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'sa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  const rows = await sql`
    WITH seed_rows AS (
      SELECT
        s.folder_id,
        s.workspace_id,
        REGEXP_REPLACE(COALESCE(s.seed_pin_id, ''), '^seed:', '') AS seed_pin_id,
        s.source_type,
        s.status,
        s.last_crawled_at,
        s.created_at
      FROM campaign_pin_graph_seeds s
      WHERE s.folder_id = ${fid}
        AND s.workspace_id = ${wid}
        AND (${cleanStatus}::text IS NULL OR s.status = ${cleanStatus})
    ),
    ${anchorCteSql}
    SELECT
      s.folder_id,
      s.workspace_id,
      s.seed_pin_id,
      s.source_type,
      s.status,
      CASE WHEN s.status = 'crawled' THEN s.last_crawled_at ELSE NULL END AS last_crawled_at,
      s.created_at,
      CASE WHEN s.status = 'crawled' THEN ump.title ELSE NULL END AS title,
      CASE WHEN s.status = 'crawled' THEN ump.image_url ELSE NULL END AS image_url,
      CASE WHEN s.status = 'crawled' THEN COALESCE(ump.clean_domain, ump.domain, '') ELSE '' END AS domain,
      CASE WHEN s.status = 'crawled' THEN ump.save_count ELSE NULL END AS save_count,
      CASE WHEN s.status = 'crawled' THEN ump.repin_count ELSE NULL END AS repin_count,
      CASE WHEN s.status = 'crawled' THEN ws_vel.daily_save_velocity ELSE NULL END AS daily_save_velocity
    FROM seed_rows s
    LEFT JOIN universal_master_pins ump
      ON ump.pin_id = s.seed_pin_id
     AND s.status = 'crawled'
    LEFT JOIN seed_pin_anchors sa
      ON sa.pin_id = s.seed_pin_id
     AND s.status = 'crawled'
    ${velocityLateralSql}
    ORDER BY s.created_at DESC;
  `;

  return (Array.isArray(rows) ? rows : []).map((r) => {
    const isCrawled = String(r?.status || '').trim().toLowerCase() === 'crawled';
    if (!isCrawled) {
      return {
        folder_id: r.folder_id,
        workspace_id: r.workspace_id,
        seed_pin_id: r.seed_pin_id,
        source_type: r.source_type,
        status: r.status,
        last_crawled_at: null,
        last_run_at: null,
        created_at: r.created_at,
        title: '',
        image_url: null,
        domain: '',
        save_count: null,
        repin_count: null,
        daily_save_velocity: null
      };
    }
    return {
      ...r,
      last_run_at: r.last_crawled_at || null,
      title: decodeHtmlEntities(r.title || ''),
      image_url: sanitizeSeedImageUrl(r.image_url)
    };
  });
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
        .map((id) => String(id || '').trim().replace(/^seed:/i, '').trim())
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
  const cleanPinId = String(pinId || '').trim().replace(/^seed:/i, '').trim();

  return await runInTx(sql, async (tx) => {
    await tx`SELECT pin_id FROM cluster_seeds WHERE pin_id = ${cleanPinId} FOR UPDATE;`;

    const deleted = await tx`
      DELETE FROM campaign_pin_graph_seeds
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND seed_pin_id IN (${cleanPinId}, ${`seed:${cleanPinId}`})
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
}
