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
  assertFolderInWorkspace
} from './context.mjs';

const VALID_PIN_GRAPH_SEED_STATUSES = Object.freeze(['queued', 'crawled', 'failed']);
const VALID_PIN_GRAPH_SEED_SOURCES = Object.freeze(['manual', 'trigger', 'newborn', 'search']);

const sanitizeSeedImageUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

export async function listCampaignPinGraphSeeds(sql, { folderId, workspaceId, status = null } = {}) {
  await assertFolderInWorkspace(sql, folderId, workspaceId);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rawStatus = status ? String(status).trim().toLowerCase() : '';
  const mappedStatus = rawStatus === 'pending' ? 'queued' : (rawStatus === 'done' ? 'crawled' : rawStatus);
  const cleanStatus = mappedStatus && VALID_PIN_GRAPH_SEED_STATUSES.includes(mappedStatus)
    ? mappedStatus
    : null;

  const rows = await sql`
    SELECT
      s.folder_id,
      s.workspace_id,
      s.seed_pin_id,
      s.source_type,
      s.status,
      s.last_crawled_at,
      s.created_at,
      ump.title,
      ump.image_url,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain,
      ump.save_count,
      ump.repin_count,
      CASE WHEN COALESCE(sa.has_multi_day, FALSE) THEN ump.daily_save_velocity ELSE NULL END AS daily_save_velocity
    FROM campaign_pin_graph_seeds s
    LEFT JOIN universal_master_pins ump ON ump.pin_id = s.seed_pin_id
    LEFT JOIN LATERAL (
      SELECT COUNT(*) >= 2 AS has_multi_day
      FROM (
        SELECT 1
        FROM pins_daily_metrics pdm
        WHERE pdm.pin_id = s.seed_pin_id
          AND pdm.recorded_date >= (s.created_at AT TIME ZONE 'UTC')::date
        LIMIT 2
      ) d
    ) sa ON TRUE
    WHERE s.folder_id = ${fid}
      AND s.workspace_id = ${wid}
      AND (${cleanStatus}::text IS NULL OR s.status = ${cleanStatus})
    ORDER BY s.created_at DESC;
  `;

  return (Array.isArray(rows) ? rows : []).map((r) => ({
    ...r,
    last_run_at: r.last_crawled_at || null,
    title: decodeHtmlEntities(r.title || ''),
    image_url: sanitizeSeedImageUrl(r.image_url)
  }));
}

export async function addCampaignPinGraphSeeds(sql, { folderId, workspaceId, pinIds = [], sourceType = 'manual', depth = 1 } = {}) {
  await assertFolderInWorkspace(sql, folderId, workspaceId);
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

  const rows = await runInTx(sql, async (tx) => {
    await tx`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
      SELECT p_id, 'related', NOW(), NOW()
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

export async function removeCampaignPinGraphSeed(sql, { folderId, workspaceId, pinId } = {}) {
  await assertFolderInWorkspace(sql, folderId, workspaceId);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinId = String(pinId || '').trim();

  const deleted = await sql`
    DELETE FROM campaign_pin_graph_seeds
    WHERE folder_id = ${fid}
      AND workspace_id = ${wid}
      AND seed_pin_id = ${cleanPinId}
    RETURNING seed_pin_id;
  `;

  return { removed: Array.isArray(deleted) ? deleted.length : 0, seed_pin_id: cleanPinId };
}
