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
 * - 14-day seed deduplication (`seed_dedup_days`) across `campaign_pin_graph_seeds` & `cluster_seeds`
 *   with immediate reuse/linking of cached `candidate_graph_nodes` edges.
 */

import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  buildRelatedPinsStatus,
  normalizePinGraphRules,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { bulkCreateClusterSeedsService } from './seed-writer.mjs';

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
 * - `min_saves` & `min_repins` combined via `match_mode` (`'any'` default vs `'all'`)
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

  // 2. Engagement threshold gate (`min_saves` & `min_repins` with `match_mode: 'any' | 'all'`)
  const minSaves = Math.max(0, Number(r.min_saves ?? 0) || 0);
  const minRepins = Math.max(0, Number(r.min_repins ?? 0) || 0);
  const matchMode = String(r.match_mode || 'any').trim().toLowerCase() === 'all' ? 'all' : 'any';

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
 * 14-Day Seed Deduplication & Cached Graph Edge Reuse Planner.
 * Checks `campaign_pin_graph_seeds` and `cluster_seeds` for seeds crawled within
 * `seed_dedup_days` (default `14`). Fresh seeds skip redundant Pinterest HTTP crawls
 * and immediately evaluate/link existing `candidate_graph_nodes` into the campaign!
 */
export async function planSeedDedupAndReuse(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  seedPins = [],
  rules = {},
  linkReusedToCampaign = true,
  nowMs = Date.now()
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const mergedRules = normalizePinGraphRules(rules, DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules);
  const dedupDays = Math.max(1, Math.min(90, Number(mergedRules.seed_dedup_days) || 14));

  const normalizedSeeds = new Map();
  for (const item of (Array.isArray(seedPins) ? seedPins : [])) {
    const pid = typeof item === 'string'
      ? item.trim()
      : String(item?.pin_id || item?.seed_pin_id || '').trim();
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

  const freshRows = typeof sql === 'function'
    ? await sql`
        WITH seed_history AS (
          SELECT cpgs.seed_pin_id AS pin_id, MAX(cpgs.last_crawled_at) AS last_crawled_at
          FROM campaign_pin_graph_seeds cpgs
          WHERE cpgs.seed_pin_id = ANY(${allSeedIds}::text[])
            AND cpgs.last_crawled_at IS NOT NULL
            AND cpgs.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = cpgs.seed_pin_id
            )
          GROUP BY cpgs.seed_pin_id
          UNION ALL
          SELECT cs.pin_id, cs.last_crawled_at
          FROM cluster_seeds cs
          WHERE cs.pin_id = ANY(${allSeedIds}::text[])
            AND cs.last_crawled_at IS NOT NULL
            AND cs.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = cs.pin_id
            )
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
        COALESCE(ump.title, cgn.title) AS title,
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

    const qualifiedSet = new Set();
    for (const edge of reusedEdges) {
      const candPinId = String(edge?.candidate_pin_id || '').trim();
      if (!isValidPinId(candPinId)) continue;
      if (evaluatePinGraphCandidateRules(edge, mergedRules, { nowMs })) {
        qualifiedSet.add(candPinId);
      }
    }
    qualifiedReusedPinIds.push(...Array.from(qualifiedSet).sort((a, b) => a.localeCompare(b)));

    if (fid !== null && linkReusedToCampaign) {
      // Record fresh seeds on the campaign as already crawled (preserving last_crawled_at)
      const freshLabels = freshSeedsToReuse.map((s) => s.label);
      const freshCrawledAts = freshSeedsToReuse.map((s) => (
        s.last_crawled_at instanceof Date ? s.last_crawled_at.toISOString() : String(s.last_crawled_at || new Date(nowMs).toISOString())
      ));
      await sql`
        INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
        SELECT p.pin_id, 'related', NOW(), NOW()
        FROM UNNEST(${freshIds}::text[]) AS p(pin_id)
        ORDER BY p.pin_id ASC
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await sql`
        INSERT INTO campaign_pin_graph_seeds (
          folder_id, workspace_id, seed_pin_id, label, source_type, status, last_crawled_at, created_at
        )
        SELECT
          ${fid},
          ${wid},
          p.pin_id,
          p.label,
          'trigger',
          'crawled',
          p.last_crawled_at::timestamptz,
          NOW()
        FROM UNNEST(${freshIds}::text[], ${freshLabels}::text[], ${freshCrawledAts}::text[])
          AS p(pin_id, label, last_crawled_at)
        ORDER BY p.pin_id ASC
        ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
          status = 'crawled',
          last_crawled_at = GREATEST(COALESCE(campaign_pin_graph_seeds.last_crawled_at, EXCLUDED.last_crawled_at), EXCLUDED.last_crawled_at);
      `;

      if (qualifiedReusedPinIds.length > 0) {
        await sql`
          INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
          SELECT p.pin_id, 'related', NOW(), NOW()
          FROM UNNEST(${qualifiedReusedPinIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (pin_id) DO NOTHING;
        `;
        const linked = await sql`
          INSERT INTO campaign_tracked_pins (
            folder_id, workspace_id, pin_id, source_type, source_ref, is_active, added_at
          )
          SELECT ${fid}, ${wid}, p.pin_id, 'related', 'pin_graph_cache_reuse', TRUE, NOW()
          FROM UNNEST(${qualifiedReusedPinIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
            is_active = TRUE
          RETURNING pin_id;
        `;
        linkedCampaignCount = Array.isArray(linked) && linked.length > 0
          ? linked.length
          : qualifiedReusedPinIds.length;
      }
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

/**
 * Auto-seeds qualifying pins discovered in SERP, Newborn, or Intake pipelines into the
 * Related Pins Graph (`cluster_seeds` + `campaign_pin_graph_seeds`) with 14-day seed dedup.
 */
export async function autoSeedQualifyingPinsForGraph(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  pins = [],
  workspaceRules = {},
  folderRules = {},
  overrideRules = {},
  forceTrigger = false,
  sourceType = 'trigger',
  nowMs = Date.now()
} = {}) {
  const mergedRules = mergeCampaignPinGraphRules(workspaceRules, folderRules, overrideRules);
  const enabled = Boolean(forceTrigger || mergedRules.auto_trigger_enabled);
  const relatedPinsStatus = buildRelatedPinsStatus(mergedRules, { enabledOverride: enabled });

  if (!enabled || !Array.isArray(pins) || pins.length === 0) {
    return {
      triggered: false,
      qualified_count: 0,
      seeded_count: 0,
      reused_seeds_count: 0,
      linked_reused_pins_count: 0,
      related_pins_status: relatedPinsStatus
    };
  }

  const qualifying = [];
  const seen = new Set();
  for (const pin of pins) {
    const pid = String(pin?.pin_id || pin?.id || '').trim();
    if (!isValidPinId(pid) || seen.has(pid)) continue;
    if (!evaluatePinGraphCandidateRules({ ...pin, pin_id: pid }, mergedRules, { nowMs })) continue;
    seen.add(pid);
    qualifying.push({
      pin_id: pid,
      label: String(pin?.title || pin?.seed_query || `Auto Seed ${pid}`).slice(0, 250),
      is_competitor: false
    });
  }

  if (qualifying.length === 0) {
    return {
      triggered: true,
      qualified_count: 0,
      seeded_count: 0,
      reused_seeds_count: 0,
      linked_reused_pins_count: 0,
      related_pins_status: relatedPinsStatus
    };
  }

  const dedupPlan = await planSeedDedupAndReuse(sql, {
    workspaceId,
    folderId,
    seedPins: qualifying,
    rules: mergedRules,
    linkReusedToCampaign: true,
    nowMs
  });

  let seededCount = 0;
  if (dedupPlan.seeds_to_crawl.length > 0 && typeof sql === 'function') {
    const created = await bulkCreateClusterSeedsService(sql, dedupPlan.seeds_to_crawl, {
      workspaceId,
      folderId,
      sourceType,
      status: 'queued'
    });
    seededCount = Array.isArray(created) ? created.length : dedupPlan.seeds_to_crawl.length;
  }

  return {
    triggered: true,
    qualified_count: qualifying.length,
    seeded_count: seededCount,
    reused_seeds_count: dedupPlan.fresh_seeds_to_reuse.length,
    linked_reused_pins_count: dedupPlan.linked_campaign_count,
    related_pins_status: relatedPinsStatus
  };
}
