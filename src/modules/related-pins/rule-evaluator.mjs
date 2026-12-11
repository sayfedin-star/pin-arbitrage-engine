/**
 * src/modules/related-pins/rule-evaluator.mjs
 *
 * Shared Smart Related Pins Rule Evaluator & 14-Day Seed Deduplication Engine (L3/L4 leaf).
 * Used by `cluster-intelligence.mjs`, `serp-crawler.mjs`, `harvester.mjs`, and `intake-orchestrator.mjs`.
 *
 * Enforces:
 * - Age (`max_pin_age_days` via verified `created_at_pinterest` / `pin_created_at` / `age_days`)
 * - Engagement (`min_saves`, `min_repins`, `match_mode: 'any' | 'all'`)
 * - Linkless filtering (`linkless_only`)
 * - 14-day seed deduplication (`seed_dedup_days`) scoped strictly to active `workspace_id`
 *   across `campaign_pin_graph_seeds` & `competitor_seed_pins` with cached `candidate_graph_nodes` reuse.
 */

import { runInTx } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  normalizePinGraphRules,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { enrollCampaignTrackedPinsTx } from '../keywords/campaign-enrollment.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';

export function buildMasterRecordFromRelatedCandidate(c) {
  const pid = String(c?.candidate_pin_id || c?.pin_id || '').trim();
  const rawSaves = c?.saves ?? c?.save_count;
  const hasSaves = rawSaves !== null && rawSaves !== undefined && Number.isFinite(Number(rawSaves));
  const rawRepins = c?.repins ?? c?.repin_count;
  const parsedRepins = rawRepins !== null && rawRepins !== undefined && Number.isFinite(Number(rawRepins))
    ? Math.max(0, Math.round(Number(rawRepins)))
    : null;
  const isUnhydratedZeroRepin = parsedRepins === 0 && c?.has_explicit_repins === false && c?.is_hydrated !== true;
  const effectiveRepins = isUnhydratedZeroRepin ? null : parsedRepins;
  const hasRepins = effectiveRepins !== null;
  return {
    pin_id: pid,
    title: c?.title || '',
    image_url: c?.image_url || '',
    dominant_color: c?.dominant_color || '#888888',
    domain: c?.clean_domain || c?.domain || null,
    clean_domain: c?.clean_domain || null,
    destination_url: c?.destination_url || null,
    creator_username: c?.creator_username || null,
    created_at_pinterest: c?.pin_created_at || c?.created_at_pinterest || null,
    save_count: hasSaves ? Math.max(0, Math.round(Number(rawSaves))) : null,
    has_explicit_saves: hasSaves,
    repin_count: effectiveRepins,
    has_explicit_repins: hasRepins,
    is_hydrated: Boolean(c?.is_hydrated === true && (hasSaves || c?.pin_created_at || c?.created_at_pinterest || c?.pin_resource_checked === true)),
    is_product: Boolean(c?.is_product),
    is_video: Boolean(c?.is_video),
    was_live_scraped: false,
    metadata: {
      related_seed_pin_id: c?.seed_pin_id || null,
      provenance_engine: c?.provenance_engine || 'P2P_TWO_TOWER'
    }
  };
}

const MS_PER_DAY = 86_400_000;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isLinklessDomainValue(val) {
  const clean = String(val || '').trim().toLowerCase();
  return (
    !clean ||
    clean === 'uploaded by user' ||
    clean === 'uploaded-by-user' ||
    clean === 'organic' ||
    clean === 'pinterest.com' ||
    clean === 'www.pinterest.com' ||
    clean.endsWith('.pinterest.com') ||
    clean === 'pin.it' ||
    clean.endsWith('.pin.it')
  );
}

/**
 * Resolves a pin's verified age in days from `created_at_pinterest`, `pin_created_at`, or numeric `age_days`.
 * Returns `null` when no trustworthy timestamp or age is present.
 */
export function resolvePinVerifiedAgeDays(pin, nowMs = Date.now()) {
  if (!pin || typeof pin !== 'object') return null;

  const rawDate = pin.created_at_pinterest ?? pin.pin_created_at ?? pin.created_at ?? null;
  if (rawDate instanceof Date && Number.isFinite(rawDate.getTime())) {
    return Math.max(0, (nowMs - rawDate.getTime()) / MS_PER_DAY);
  }
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = Date.parse(rawDate.trim());
    if (Number.isFinite(parsed)) {
      return Math.max(0, (nowMs - parsed) / MS_PER_DAY);
    }
  }

  if (pin.age_days !== null && pin.age_days !== undefined && pin.age_days !== '') {
    const ageNum = Number(pin.age_days);
    if (Number.isFinite(ageNum) && ageNum >= 0) {
      return ageNum;
    }
  }
  return null;
}

/**
 * Merges workspace defaults, campaign folder overrides, and per-request overrides
 * into a canonical `pin_graph_rules` object using `normalizePinGraphRules`.
 */
export function mergeCampaignPinGraphRules(workspaceRules = {}, folderRules = {}, overrideRules = {}) {
  const base = normalizePinGraphRules(
    isPlainObject(workspaceRules) ? workspaceRules : {},
    DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules
  );
  const withFolder = isPlainObject(folderRules) && Object.keys(folderRules).length > 0
    ? normalizePinGraphRules(folderRules, base)
    : base;
  if (isPlainObject(overrideRules) && Object.keys(overrideRules).length > 0) {
    return normalizePinGraphRules(overrideRules, withFolder);
  }
  return withFolder;
}

/**
 * Pure rule evaluator for Related Pins seeds & candidates.
 * Supports:
 * - `max_pin_age_days` (strictly enforced when explicitly positive; requires verifiable pin age)
 * - `min_saves` & `min_repins` combined via `match_mode` (`'all'` default vs `'any'`)
 * - `linkless_only` (true -> rejects pins with external domain or external `destination_url`)
 */
export function evaluatePinGraphCandidateRules(candidate, rules = {}, { nowMs = Date.now() } = {}) {
  if (!candidate || (!candidate.candidate_pin_id && !candidate.pin_id)) return false;
  const r = isPlainObject(rules) ? rules : {};

  // 1. Age window gate (enforced whenever rules.max_pin_age_days is explicitly positive)
  const maxAgeDays = r.max_pin_age_days !== undefined && r.max_pin_age_days !== null
    ? Number(r.max_pin_age_days)
    : 0;
  if (Number.isFinite(maxAgeDays) && maxAgeDays > 0) {
    const ageDays = resolvePinVerifiedAgeDays(candidate, nowMs);
    if (ageDays === null || ageDays > maxAgeDays) {
      return false;
    }
  }

  // 2. Engagement threshold gate (`min_saves` & `min_repins` with `match_mode: 'all' | 'any'`)
  const minSaves = Math.max(0, Number(r.min_saves ?? 0) || 0);
  const minRepins = Math.max(0, Number(r.min_repins ?? 0) || 0);
  const matchMode = String(r.match_mode || 'all').trim().toLowerCase() === 'any' ? 'any' : 'all';

  const rawSaves = candidate.saves ?? candidate.save_count;
  const saves = rawSaves !== null && rawSaves !== undefined && Number.isFinite(Number(rawSaves))
    ? Number(rawSaves)
    : 0;
  const rawRepins = candidate.repins ?? candidate.repin_count;
  const repins = rawRepins !== null && rawRepins !== undefined && Number.isFinite(Number(rawRepins))
    ? Number(rawRepins)
    : 0;

  if (minSaves > 0 && minRepins > 0) {
    const meetsSaves = saves >= minSaves;
    const meetsRepins = repins >= minRepins;
    if (matchMode === 'all' ? !(meetsSaves && meetsRepins) : !(meetsSaves || meetsRepins)) {
      return false;
    }
  } else if (minSaves > 0) {
    if (saves < minSaves) return false;
  } else if (minRepins > 0) {
    if (repins < minRepins) return false;
  }

  // 3. Linkless arbitrage filter
  if (r.linkless_only === true) {
    if (candidate.is_linkless === true && !String(candidate.destination_url || '').trim()) {
      return true;
    }
    const dest = String(candidate.destination_url || '').trim();
    const dom = String(candidate.clean_domain || candidate.domain || '').trim().toLowerCase();

    if (dest) {
      try {
        const host = new URL(dest).hostname.toLowerCase().replace(/^www\./, '');
        if (!isLinklessDomainValue(host)) return false;
      } catch (_) {
        if (!isLinklessDomainValue(dest)) return false;
      }
    }
    if (!isLinklessDomainValue(dom)) return false;
  }

  return true;
}

/**
 * Workspace-scoped 14-Day Seed Deduplication & Cached Graph Edge Reuse Planner.
 * Checks caller workspace's own crawled `campaign_pin_graph_seeds` and `competitor_seed_pins`
 * within `seed_dedup_days` (default `14`). Never grants reuse from another workspace's crawl.
 */
export async function planSeedDedupAndReuse(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  seedPins = [],
  rules = {},
  linkReusedToCampaign = true,
  nowMs = Date.now()
} = {}) {
  const wid = workspaceId === undefined ? DEFAULT_WORKSPACE_ID : parsePositiveWorkspaceId(workspaceId);
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const mergedRules = normalizePinGraphRules(rules, DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules);
  const dedupDays = Math.max(1, Math.min(365, Number(mergedRules.seed_dedup_days) || 14));

  const normalizedSeeds = new Map();
  for (const item of (Array.isArray(seedPins) ? seedPins : [])) {
    const rawPid = typeof item === 'string'
      ? item.trim()
      : String(item?.pin_id || item?.seed_pin_id || '').trim();
    const pid = rawPid.replace(/^seed:/i, '').trim();
    if (!isValidPinId(pid)) continue;
    if (!normalizedSeeds.has(pid)) {
      normalizedSeeds.set(pid, typeof item === 'string'
        ? { pin_id: pid, label: `Pin ${pid}`, is_competitor: false }
        : {
            pin_id: pid,
            label: String(item.label || item.title || `Pin ${pid}`).slice(0, 250),
            is_competitor: Boolean(item.is_competitor)
          });
    }
  }

  const allSeedIds = Array.from(normalizedSeeds.keys()).sort((a, b) => a.localeCompare(b));
  if (allSeedIds.length === 0) {
    return {
      dedup_days: dedupDays,
      fresh_seeds_to_reuse: [],
      seeds_to_crawl: [],
      reused_edges_count: 0,
      qualified_reused_pin_ids: [],
      linked_campaign_count: 0
    };
  }
  if (!wid) {
    return {
      dedup_days: dedupDays,
      fresh_seeds_to_reuse: [],
      seeds_to_crawl: allSeedIds.map((pid) => normalizedSeeds.get(pid)),
      reused_edges_count: 0,
      reused_edges: [],
      qualified_reused_pin_ids: [],
      linked_campaign_count: 0
    };
  }

  const freshRows = typeof sql === 'function'
    ? await sql`
        WITH seed_history AS (
          SELECT REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '') AS pin_id, MAX(cpgs.last_crawled_at) AS last_crawled_at
          FROM campaign_pin_graph_seeds cpgs
          WHERE cpgs.workspace_id = ${wid}
            AND cpgs.status = 'crawled'
            AND REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '') = ANY(${allSeedIds}::text[])
            AND cpgs.last_crawled_at IS NOT NULL
            AND cpgs.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '')
            )
          GROUP BY REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '')
          UNION ALL
          SELECT csp.pin_id, MAX(csp.last_crawled_at) AS last_crawled_at
          FROM competitor_seed_pins csp
          WHERE csp.workspace_id = ${wid}
            AND csp.pin_id = ANY(${allSeedIds}::text[])
            AND csp.last_crawled_at IS NOT NULL
            AND csp.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = csp.pin_id
            )
          GROUP BY csp.pin_id
          UNION ALL
          SELECT ww.entity_key AS pin_id, MAX(ww.last_swept_at) AS last_crawled_at
          FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid}
            AND ww.entity_type = 'pin'
            AND ww.entity_key = ANY(${allSeedIds}::text[])
            AND ww.last_swept_at IS NOT NULL
            AND ww.last_swept_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = ww.entity_key
            )
          GROUP BY ww.entity_key
        )
        SELECT pin_id, MAX(last_crawled_at) AS last_crawled_at
        FROM seed_history
        GROUP BY pin_id
        ORDER BY pin_id ASC;
      `
    : [];

  const freshMap = new Map();
  for (const row of (Array.isArray(freshRows) ? freshRows : [])) {
    const pid = String(row?.pin_id || '').trim();
    if (pid) freshMap.set(pid, row.last_crawled_at);
  }

  const freshSeedsToReuse = [];
  const seedsToCrawl = [];
  for (const pid of allSeedIds) {
    const meta = normalizedSeeds.get(pid);
    if (freshMap.has(pid)) {
      freshSeedsToReuse.push({ ...meta, last_crawled_at: freshMap.get(pid) });
    } else {
      seedsToCrawl.push(meta);
    }
  }

  let reusedEdges = [];
  const qualifiedReusedPinIds = [];
  let linkedCampaignCount = 0;

  if (freshSeedsToReuse.length > 0 && typeof sql === 'function') {
    const freshIds = freshSeedsToReuse.map((s) => s.pin_id);
    const cachedNodes = await sql`
      SELECT
        cgn.seed_pin_id,
        cgn.candidate_pin_id,
        COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) AS title,
        COALESCE(ump.image_url, cgn.image_url) AS image_url,
        COALESCE(ump.dominant_color, cgn.dominant_color) AS dominant_color,
        COALESCE(ump.creator_username, cgn.creator_username) AS creator_username,
        cgn.provenance_engine,
        COALESCE(ump.is_product, cgn.is_product, FALSE) AS is_product,
        COALESCE(ump.is_video, cgn.is_video, FALSE) AS is_video,
        COALESCE(ump.save_count, cgn.saves) AS saves,
        COALESCE(ump.repin_count, cgn.repins) AS repins,
        COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
        CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
        COALESCE(ump.clean_domain, cgn.domain) AS domain,
        ump.clean_domain,
        COALESCE(ump.destination_url, cgn.destination_url) AS destination_url,
        COALESCE(ump.is_linkless, FALSE) AS is_linkless
      FROM candidate_graph_nodes cgn
      LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
      WHERE cgn.seed_pin_id = ANY(${freshIds}::text[])
      ORDER BY cgn.seed_pin_id ASC, cgn.candidate_pin_id ASC;
    `;
    reusedEdges = Array.isArray(cachedNodes) ? cachedNodes : [];

    const qualifiedEdgesByPin = new Map();
    for (const edge of reusedEdges) {
      const candPinId = String(edge?.candidate_pin_id || '').trim();
      if (!isValidPinId(candPinId) || candPinId === String(edge?.seed_pin_id || '').trim()) continue;
      if (evaluatePinGraphCandidateRules(edge, mergedRules, { nowMs }) && !qualifiedEdgesByPin.has(candPinId)) {
        qualifiedEdgesByPin.set(candPinId, edge);
      }
    }
    qualifiedReusedPinIds.push(...Array.from(qualifiedEdgesByPin.keys()).sort((a, b) => a.localeCompare(b)));

    if (fid !== null && linkReusedToCampaign) {
      // Stamp caller workspace's own NOW() crawl timestamp and atomically enroll qualifying
      // non-discarded candidates via UMP-first `ingestPinsBatch` + `enrollCampaignTrackedPinsTx`.
      linkedCampaignCount = await runInTx(sql, async (tx) => {
        await tx`
          INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
          SELECT p.pin_id, 'related', NOW(), NULL
          FROM UNNEST(${freshIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (pin_id) DO NOTHING;
        `;
        await tx`
          INSERT INTO campaign_pin_graph_seeds (
            folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at
          )
          SELECT
            ${fid},
            ${wid},
            p.pin_id,
            'trigger',
            'crawled',
            NOW(),
            NOW()
          FROM UNNEST(${freshIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
            status = 'crawled',
            last_crawled_at = NOW()
          WHERE campaign_pin_graph_seeds.workspace_id = ${wid};
        `;

        if (qualifiedReusedPinIds.length === 0) return 0;

        const discardedRows = await tx`
          SELECT pin_id
          FROM workspace_newborn_pins
          WHERE workspace_id = ${wid}
            AND pin_id = ANY(${qualifiedReusedPinIds}::text[])
            AND stage = 'discarded'
          UNION
          SELECT pin_id
          FROM campaign_tracked_pins
          WHERE workspace_id = ${wid}
            AND folder_id = ${fid}
            AND pin_id = ANY(${qualifiedReusedPinIds}::text[])
            AND is_active = FALSE;
        `;
        const discardedSet = new Set((Array.isArray(discardedRows) ? discardedRows : []).map((r) => String(r?.pin_id || '').trim()));
        const activePinIds = qualifiedReusedPinIds.filter((pid) => !discardedSet.has(pid));
        if (activePinIds.length === 0) return 0;

        const masterBatch = activePinIds.map((pid) => buildMasterRecordFromRelatedCandidate(qualifiedEdgesByPin.get(pid)));
        await ingestPinsBatch(tx, masterBatch, { pillar: 'related', inTransaction: true });
        return await enrollCampaignTrackedPinsTx(tx, {
          folderId: fid,
          workspaceId: wid,
          pinIds: activePinIds,
          sourceType: 'related',
          sourceRef: 'pin_graph_cache_reuse'
        });
      });
    }
  }

  return {
    dedup_days: dedupDays,
    fresh_seeds_to_reuse: freshSeedsToReuse,
    seeds_to_crawl: seedsToCrawl,
    reused_edges_count: reusedEdges.length,
    reused_edges: reusedEdges,
    qualified_reused_pin_ids: qualifiedReusedPinIds,
    linked_campaign_count: linkedCampaignCount
  };
}
