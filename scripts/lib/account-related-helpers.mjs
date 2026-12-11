/**
 * scripts/lib/account-related-helpers.mjs
 *
 * Extracted runtime config parsing, RelatedModulesResource edge extraction,
 * seed-pin bootstrap, and retention/intersection SQL helpers for
 * `scripts/account-related-crawler.mjs`.
 */

import { isContainer } from '../../src/core/pinterest/pin-formatter-annotations.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { extractCreatorAndLinkMeta } from '../../src/modules/related-pins/graph-writer.mjs';
import { workspaceHasFullSweepCreatorSql } from '../../src/modules/workspaces/ownership-sql.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';

function getCliArg(flag, argv = process.argv) {
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx < argv.length - 1) return argv[idx + 1];
  return '';
}

export function parseAccountCrawlerRuntimeConfig(env = process.env, argv = process.argv) {
  const targetAccountArg = env.TARGET_ACCOUNT || getCliArg('--account', argv) || '';
  const targetPinIdsArg = env.TARGET_PIN_IDS || getCliArg('--pins', argv) || '';
  const rawPages = parseInt(env.MAX_PAGES || getCliArg('--pages', argv) || '2', 10);
  const maxPages = Number.isFinite(rawPages) && rawPages > 0 ? Math.min(Math.max(1, rawPages), 10) : 2;
  const cleanAccount = String(targetAccountArg || '').replace(/^@+/, '').trim().toLowerCase();
  const rawJob = String(getCliArg('--job', argv) || env.RELATED_JOB || 'all').trim().toLowerCase();
  const jobMode = ['plan-crawl', 'crawl', 'plan-enrich', 'enrich', 'finalize', 'all'].includes(rawJob) ? rawJob : 'all';
  const rawShardNum = env.SHARD_NUMBER ?? '';
  const rawShardIdx = env.SHARD_INDEX ?? env.WORKER_INDEX ?? '';
  const rawShardTot = env.SHARD_TOTAL ?? env.WORKER_TOTAL ?? '';
  let shardIdx = null;
  let shardTot = null;
  if (String(rawShardNum).trim() !== '') {
    const n = parseInt(rawShardNum, 10);
    if (Number.isInteger(n) && n > 0) shardIdx = n - 1;
  } else if (String(rawShardIdx).trim() !== '') {
    const n = parseInt(rawShardIdx, 10);
    if (Number.isInteger(n) && n >= 0) shardIdx = n;
  }
  if (String(rawShardTot).trim() !== '') {
    const t = parseInt(rawShardTot, 10);
    if (Number.isInteger(t) && t > 0) shardTot = t;
  }
  const rawWs = String(env.WORKSPACE_ID || getCliArg('--workspace', argv) || getCliArg('--workspace-id', argv) || '').trim();
  let workspaceId = null;
  if (rawWs && rawWs.toLowerCase() !== 'all') {
    if (!/^\d+$/.test(rawWs)) {
      throw new RangeError(`Invalid WORKSPACE_ID "${rawWs}": must be a positive integer or "all".`);
    }
    const parsedWs = Number(rawWs);
    if (!Number.isSafeInteger(parsedWs) || parsedWs <= 0) {
      throw new RangeError(`Invalid WORKSPACE_ID "${rawWs}": must be a positive integer or "all".`);
    }
    workspaceId = parsedWs;
  }
  return { targetAccountArg, targetPinIdsArg, maxPages, cleanAccount, workspaceId, jobMode, shardIdx, shardTot };
}

export function extractRelatedPinEdges(items = [], seedPinId = '', { provenanceEngine = 'P2P_TWO_TOWER', nowMs = Date.now() } = {}) {
  const seedStr = String(seedPinId || '');
  const rawEdges = [];
  const seen = new Set([seedStr]);

  const flattened = [];
  for (const entity of (Array.isArray(items) ? items : [])) {
    if (!entity || typeof entity !== 'object') continue;
    if (Array.isArray(entity.pins)) flattened.push(...entity.pins);
    if (Array.isArray(entity.objects)) flattened.push(...entity.objects);
    if (Array.isArray(entity.items)) flattened.push(...entity.items);
    if (!isContainer(entity)) flattened.push(entity);
  }

  for (const item of flattened) {
    if (isContainer(item)) continue;
    const candId = String(item.id || item.pin_id || '').trim();
    const isPin = (item.type === 'pin' || Boolean(item.images || item.videos || item.story_pin_data)) && /^\d{10,30}$/.test(candId);
    if (!isPin || seen.has(candId)) continue;
    seen.add(candId);

    const title = (typeof item.title === 'string' && item.title.trim())
      ? item.title
      : ((typeof item.grid_title === 'string' && item.grid_title.trim())
        ? item.grid_title
        : (typeof item.seo_alt_text === 'string' ? item.seo_alt_text : ''));
    const rawSaves = item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count;
    const saves = (rawSaves !== null && rawSaves !== undefined && String(rawSaves).trim() !== '' && Number.isFinite(Number(rawSaves)))
      ? Math.max(0, Math.round(Number(rawSaves)))
      : null;
    const rawRepins = item.repin_count;
    const parsedRepins = (rawRepins !== null && rawRepins !== undefined && String(rawRepins).trim() !== '' && Number.isFinite(Number(rawRepins)))
      ? Math.max(0, Math.round(Number(rawRepins)))
      : null;
    const isHydratedRepins = Boolean(item.is_hydrated === true || item.has_explicit_repins === true);
    const repins = (parsedRepins === 0 && !isHydratedRepins) ? null : parsedRepins;

    let pinCreatedAt = null;
    let ageDays = null;
    const rawCreatedAt = item.created_at || item.story_pin_data?.metadata?.pin_created_at || null;
    if (rawCreatedAt) {
      const parsedDate = new Date(rawCreatedAt);
      if (!Number.isNaN(parsedDate.getTime())) {
        pinCreatedAt = parsedDate.toISOString();
        ageDays = Math.max(1, Math.floor((nowMs - parsedDate.getTime()) / 86400000));
      }
    }

    const meta = extractCreatorAndLinkMeta(item, { rawText: true });
    const img = item.images?.['236x']?.url || item.images?.['736x']?.url || item.images?.orig?.url || '';
    const rawColor = typeof item.dominant_color === 'string' ? item.dominant_color.trim() : '';
    const dominantColor = (rawColor && rawColor.toLowerCase() !== '#888888') ? rawColor : null;
    const isProduct = Boolean(item.is_product || item.commerce_product);

    rawEdges.push({
      seed_pin_id: seedStr,
      candidate_pin_id: candId,
      title: title.slice(0, 500),
      image_url: img,
      dominant_color: dominantColor,
      saves,
      repins,
      pin_created_at: pinCreatedAt,
      age_days: ageDays,
      domain: meta.domain,
      clean_domain: meta.clean_domain,
      destination_url: meta.destination_url,
      is_product: isProduct,
      creator_username: meta.creator_username,
      creator_name: meta.creator_name,
      provenance_engine: provenanceEngine
    });
  }

  return rawEdges;
}

export async function resolveOrAutoRegisterCompetitor(dbSql, cleanAccount, { env = process.env } = {}) {
  const [comp] = await dbSql`
    SELECT id, username, display_name
    FROM competitor_profiles
    WHERE LOWER(username) = ${cleanAccount}
    LIMIT 1;
  `;

  if (comp) {
    console.log(`[+] Found Competitor Profile: ${redactCreator(comp.username, { id: comp.id, env })}`);
    return { competitorId: comp.id, username: comp.username };
  }

  console.log(`[*] Competitor ${redactCreator(cleanAccount, { env })} not tracked yet. Auto-registering...`);
  const [inserted] = await dbSql`
    INSERT INTO competitor_profiles (username, display_name, activity_status)
    VALUES (${cleanAccount}, ${cleanAccount}, 'active')
    ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
    RETURNING id, username;
  `;
  return { competitorId: inserted.id, username: inserted.username };
}

export async function resolveAndEnsureSeedPins(dbSql, { workspaceId, competitorId, username, targetPinIdsArg = '', env = process.env }) {
  let seedIds = [];
  const trimmedTargetPins = String(targetPinIdsArg || '').trim();
  if (trimmedTargetPins) {
    seedIds = [...new Set(
      trimmedTargetPins
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => /^\d{10,30}$/.test(s))
    )];
    console.log(`[+] Explicit Pin IDs supplied via args (${seedIds.length} unique seeds):`, seedIds);
    if (seedIds.length === 0) {
      console.log(`[-] No valid 10-30 digit numeric pin IDs found in explicit args for ${redactCreator(username, { id: competitorId, env })}.`);
      return [];
    }
  } else {
    const dbSeeds = await dbSql`
      SELECT pin_id
      FROM competitor_seed_pins
      WHERE workspace_id = ${workspaceId}
        AND competitor_id = ${competitorId}
      ORDER BY created_at DESC;
    `;
    seedIds = [...new Set(dbSeeds.map((r) => String(r.pin_id || '').trim()).filter(Boolean))];
    console.log(`[+] Loaded ${seedIds.length} stored seeds from competitor_seed_pins for #${competitorId}`);
  }

  if (seedIds.length === 0) {
    const topPins = await dbSql`
      SELECT cbp.pin_id
      FROM competitor_board_pins cbp
      JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE cbp.competitor_id = ${competitorId}
        AND ${workspaceHasFullSweepCreatorSql(dbSql, workspaceId, 'cp')}
      ORDER BY ump.save_count DESC NULLS LAST
      LIMIT 10;
    `;
    if (topPins.length > 0) {
      seedIds = [...new Set(topPins.map((p) => String(p.pin_id || '').trim()).filter(Boolean))];
      console.log(`[*] No explicit seeds found, auto-seeded top ${seedIds.length} winning pins from competitor_board_pins.`);
    } else {
      console.log(`[-] No seed pins found to crawl for ${redactCreator(username, { id: competitorId, env })}. Register seeds first via UI or --pins argument.`);
      return [];
    }
  }

  const cleanSeedIds = [...new Set(seedIds)].sort();
  if (cleanSeedIds.length > 0) {
    const metaRows = await dbSql`
      SELECT cbp.pin_id, ump.title, ump.image_url, ump.board_name, ump.save_count
      FROM competitor_board_pins cbp
      JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE cbp.competitor_id = ${competitorId}
        AND cbp.pin_id = ANY(${cleanSeedIds})
        AND ${workspaceHasFullSweepCreatorSql(dbSql, workspaceId, 'cp')};
    `;
    const metaMap = new Map();
    for (const m of metaRows) metaMap.set(m.pin_id, m);

    const seedRecords = cleanSeedIds.map((sid) => {
      const meta = metaMap.get(sid);
      return {
        workspace_id: workspaceId,
        competitor_id: competitorId,
        pin_id: sid,
        title: (meta?.title || `Seed ${sid}`).slice(0, 500),
        image_url: meta?.image_url || null,
        board_name: (meta?.board_name || null)?.slice(0, 255),
        save_count: Number(meta?.save_count || 0)
      };
    });

    seedRecords.sort((a, b) => a.pin_id.localeCompare(b.pin_id));

    await dbSql`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar)
      SELECT x.pin_id, 'creator'
      FROM jsonb_to_recordset(${jsonbParam(dbSql, seedRecords)}) AS x(pin_id varchar)
      ON CONFLICT (pin_id) DO NOTHING;
    `;

    await dbSql`
      INSERT INTO competitor_seed_pins (workspace_id, competitor_id, pin_id, title, image_url, board_name, save_count)
      SELECT x.workspace_id, x.competitor_id, x.pin_id, x.title, x.image_url, x.board_name, x.save_count
      FROM jsonb_to_recordset(${jsonbParam(dbSql, seedRecords)}) AS x(
        workspace_id int, competitor_id int, pin_id varchar, title text, image_url text, board_name varchar, save_count bigint
      )
      ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
        title = CASE WHEN EXCLUDED.title <> '' AND EXCLUDED.title NOT LIKE 'Seed %' THEN EXCLUDED.title ELSE competitor_seed_pins.title END,
        image_url = COALESCE(EXCLUDED.image_url, competitor_seed_pins.image_url),
        board_name = COALESCE(EXCLUDED.board_name, competitor_seed_pins.board_name),
        save_count = CASE WHEN EXCLUDED.save_count > 0 THEN EXCLUDED.save_count ELSE competitor_seed_pins.save_count END;
    `;
  }

  return cleanSeedIds;
}

export async function logAccountRetentionSummary(dbSql, { workspaceId, competitorId }) {
  console.log('\n================================================================');
  console.log('📊 Account Graph Radar & Retention Summary');
  console.log('================================================================');

  const [retentionRow] = await dbSql`
    SELECT
      COUNT(*)::int AS total_nodes,
      COUNT(DISTINCT cgn.candidate_pin_id)::int AS unique_candidates,
      COUNT(*) FILTER (
        WHERE BTRIM(COALESCE(cgn.creator_username, '')) <> ''
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
      )::int AS self_nodes,
      COUNT(*) FILTER (
        WHERE NOT (
          BTRIM(COALESCE(cgn.creator_username, '')) <> ''
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
        )
      )::int AS rival_nodes
    FROM competitor_seed_pins csp
    INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
    INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
    WHERE csp.workspace_id = ${workspaceId}
      AND csp.competitor_id = ${competitorId};
  `;

  const totalNodes = Number(retentionRow?.total_nodes || 0);
  const uniqueCand = Number(retentionRow?.unique_candidates || 0);
  const selfNodes = Number(retentionRow?.self_nodes || 0);
  const rivalNodes = Number(retentionRow?.rival_nodes || 0);
  const retentionRate = totalNodes > 0 ? ((selfNodes / totalNodes) * 100).toFixed(1) : 0;
  const leakageRate = (100 - Number(retentionRate)).toFixed(1);

  console.log(`  Total Related Nodes Tracked:    ${totalNodes}`);
  console.log(`  Unique Candidate Pins:         ${uniqueCand}`);
  console.log(`  Self-Retention Pins:           ${selfNodes} (${retentionRate}%)`);
  console.log(`  Traffic Leakage Pins (Rivals): ${rivalNodes} (${leakageRate}%)`);

  const [intersectionsRow] = await dbSql`
    SELECT COUNT(*)::int AS multi_hit_hubs
    FROM (
      SELECT cgn.candidate_pin_id
      FROM competitor_seed_pins csp
      INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
      WHERE csp.workspace_id = ${workspaceId}
        AND csp.competitor_id = ${competitorId}
      GROUP BY cgn.candidate_pin_id
      HAVING COUNT(DISTINCT cgn.seed_pin_id) >= 2
    ) sub;
  `;
  const multiHitHubs = Number(intersectionsRow?.multi_hit_hubs || 0);
  console.log(`  🎯 Multi-Seed Intersections (2+ Seeds): ${multiHitHubs} Hubs`);
  console.log('================================================================\n');

  return { totalNodes, uniqueCand, selfNodes, rivalNodes, multiHitHubs };
}
