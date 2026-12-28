/**
 * src/modules/related-pins/rule-evaluator.mjs
 *
 * Shared Smart Related Pins Rule Evaluator & 14-Day Seed Deduplication Engine (L3/L4 leaf).
 * Used by `cluster-intelligence.mjs`, `serp-crawler.mjs`, `harvester.mjs`, and `intake-orchestrator.mjs`.
 *
 * Enforces:
 * - Age (`max_pin_age_days`: `0` = Any Age / Evergreen; positive enforces verified `created_at_pinterest` / `pin_created_at` / `age_days`)
 * - Engagement (`min_saves`, opt-in `min_repins` where `0` = disabled, `match_mode: 'any' | 'all'`)
 * - Linkless filtering (`linkless_only`) & 404/410 tombstone rejection
 * - 14-day seed deduplication (`seed_dedup_days`) scoped strictly to active `workspace_id`
 *   across `campaign_pin_graph_seeds`, `workspace_watchlist`, and caller-owned `cluster_seeds` (`ksp`/`wnp`/`ctp`/`wctp`/`cbp`).
 */

import { isPlainObject } from '../../domain/normalizers.mjs';
import { isOrganicLinklessDomain } from '../../domain/normalizers-linkless.mjs';
import { runInTx } from '../../db/client.mjs';
import { isPinTombstoned, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  normalizeWorkspacePinGraphRules,
  normalizePinGraphRules,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { buildCampaignDismissedPinIdsSelectSql } from '../workspaces/campaign-dismissals-sql.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { enrollCampaignTrackedPinsTx } from '../keywords/campaign-enrollment.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';

const MS_PER_DAY = 86_400_000;
const parseFiniteNonNeg = (raw) => (raw !== null && raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : null);

export function buildMasterRecordFromRelatedCandidate(c) {
  const pid = String(c?.candidate_pin_id || c?.pin_id || '').trim();
  const rawSaves = parseFiniteNonNeg(c?.saves ?? c?.save_count);
  const rawRepins = parseFiniteNonNeg(c?.repins ?? c?.repin_count);
  const parsedRepins = rawRepins !== null ? Math.max(0, Math.round(rawRepins)) : null;
  const isUnhydratedZeroRepin = parsedRepins === 0 && c?.has_explicit_repins === false && c?.is_hydrated !== true;
  const effectiveRepins = isUnhydratedZeroRepin ? null : parsedRepins;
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
    save_count: rawSaves !== null ? Math.max(0, Math.round(rawSaves)) : null,
    has_explicit_saves: rawSaves !== null,
    repin_count: effectiveRepins,
    has_explicit_repins: effectiveRepins !== null,
    is_hydrated: Boolean(c?.is_hydrated === true && (rawSaves !== null || c?.pin_created_at || c?.created_at_pinterest || c?.pin_resource_checked === true)),
    is_product: Boolean(c?.is_product),
    is_video: Boolean(c?.is_video),
    was_live_scraped: false,
    metadata: {
      related_seed_pin_id: c?.seed_pin_id || null,
      provenance_engine: c?.provenance_engine || 'P2P_TWO_TOWER'
    }
  };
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
    if (Number.isFinite(parsed)) return Math.max(0, (nowMs - parsed) / MS_PER_DAY);
  }

  if (pin.age_days !== null && pin.age_days !== undefined && pin.age_days !== '') {
    const ageNum = Number(pin.age_days);
    if (Number.isFinite(ageNum) && ageNum >= 0) return ageNum;
  }
  return null;
}

/**
 * Merges workspace defaults (5 user-configurable keys + internalized operational constants),
 * campaign folder overrides, and per-request overrides into a canonical `pin_graph_rules` object.
 */
export function mergeCampaignPinGraphRules(workspaceRules = {}, folderRules = {}, overrideRules = {}) {
  const cleanWs = normalizeWorkspacePinGraphRules(
    isPlainObject(workspaceRules) ? workspaceRules : {},
    DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules
  );
  const base = {
    ...cleanWs,
    ...WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules
  };
  const withFolder = isPlainObject(folderRules) && Object.keys(folderRules).length > 0
    ? normalizePinGraphRules(folderRules, base)
    : base;
  return isPlainObject(overrideRules) && Object.keys(overrideRules).length > 0
    ? normalizePinGraphRules(overrideRules, withFolder)
    : withFolder;
}

/**
 * Pure rule evaluator for Related Pins seeds & candidates.
 * Always rejects tombstoned `404`/`410` candidates before checking age/engagement/linkless rules.
 */
export function evaluatePinGraphCandidateRules(candidate, rules = {}, { nowMs = Date.now() } = {}) {
  if (!candidate || (!candidate.candidate_pin_id && !candidate.pin_id)) return false;
  if (isPinTombstoned(candidate) || isPinTombstoned(candidate?.ump_metadata)) return false;
  const r = isPlainObject(rules) ? rules : {};

  // 1. Age window gate (`max_pin_age_days === 0` = Any Age / Evergreen; never fail-close `ageDays === null` when `0`)
  const maxAgeDays = r.max_pin_age_days !== undefined && r.max_pin_age_days !== null ? Number(r.max_pin_age_days) : 0;
  if (Number.isFinite(maxAgeDays) && maxAgeDays > 0) {
    const ageDays = resolvePinVerifiedAgeDays(candidate, nowMs);
    if (ageDays === null || ageDays > maxAgeDays) return false;
  }

  // 2. Engagement threshold gate (`min_saves` & opt-in `min_repins` with `match_mode: 'all' | 'any'`)
  const minSaves = Math.max(0, Number(r.min_saves ?? 0) || 0);
  const minRepins = Math.max(0, Number(r.min_repins ?? 0) || 0);
  const matchMode = String(r.match_mode || 'all').trim().toLowerCase() === 'any' ? 'any' : 'all';
  const rawSaves = parseFiniteNonNeg(candidate.saves ?? candidate.save_count);
  const rawRepins = parseFiniteNonNeg(candidate.repins ?? candidate.repin_count);
  const saves = rawSaves ?? 0;
  const repins = rawRepins ?? 0;

  if (minSaves > 0 && minRepins > 0) {
    const meetsSaves = rawSaves !== null && saves >= minSaves;
    const meetsRepins = rawRepins !== null && repins >= minRepins;
    if (matchMode === 'all' ? !(meetsSaves && meetsRepins) : !(meetsSaves || meetsRepins)) return false;
  } else if (minSaves > 0 && (rawSaves === null || saves < minSaves)) {
    return false;
  } else if (minRepins > 0 && (rawRepins === null || repins < minRepins)) {
    return false;
  }

  // 3. Linkless arbitrage filter
  if (r.linkless_only === true) {
    if (candidate.is_linkless === true && !String(candidate.destination_url || '').trim()) return true;
    const dest = String(candidate.destination_url || '').trim();
    const dom = String(candidate.clean_domain || candidate.domain || '').trim();
    if (dest && !isOrganicLinklessDomain(dest)) return false;
    if (!isOrganicLinklessDomain(dom)) return false;
  }

  return true;
}

/**
 * Workspace-scoped 14-Day Seed Deduplication & Cached Graph Edge Reuse Planner.
 * Checks caller workspace's own crawled `campaign_pin_graph_seeds`, `workspace_watchlist`, and
 * caller-owned `cluster_seeds` (`ksp`/`wnp`/`ctp`/`wctp`/`cbp`) within `seed_dedup_days` (default `14`).
 * Never grants reuse from another workspace's crawl.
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
  const mergedRules = normalizePinGraphRules(rules, {
    ...DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules,
    ...WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules
  });
  const dedupDays = Math.max(1, Math.min(365, Number(mergedRules.seed_dedup_days) || WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules.seed_dedup_days));

  const normalizedSeeds = new Map();
  for (const item of (Array.isArray(seedPins) ? seedPins : [])) {
    const pid = typeof item === 'string'
      ? item.trim()
      : String(item?.pin_id || item?.seed_pin_id || '').trim();
    if (!isValidPinId(pid) || normalizedSeeds.has(pid)) continue;
    normalizedSeeds.set(pid, typeof item === 'string'
      ? { pin_id: pid, label: `Pin ${pid}`, is_competitor: false }
      : {
          pin_id: pid,
          label: String(item.label || item.title || `Pin ${pid}`).slice(0, 250),
          is_competitor: Boolean(item.is_competitor)
        });
  }

  const allSeedIds = Array.from(normalizedSeeds.keys()).sort((a, b) => a.localeCompare(b));
  if (allSeedIds.length === 0 || !wid) {
    return {
      dedup_days: dedupDays,
      fresh_seeds_to_reuse: [],
      seeds_to_crawl: wid ? [] : allSeedIds.map((pid) => normalizedSeeds.get(pid)),
      reused_edges_count: 0,
      ...(wid ? {} : { reused_edges: [] }),
      qualified_reused_pin_ids: [],
      linked_campaign_count: 0
    };
  }

  const freshRows = typeof sql === 'function'
    ? await sql`
        WITH seed_history AS (
          SELECT cpgs.seed_pin_id AS pin_id, MAX(cpgs.last_crawled_at) AS last_crawled_at
          FROM campaign_pin_graph_seeds cpgs
          WHERE cpgs.workspace_id = ${wid}
            AND cpgs.status = 'crawled'
            AND cpgs.seed_pin_id = ANY(${allSeedIds}::text[])
            AND cpgs.last_crawled_at IS NOT NULL
            AND cpgs.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (
              SELECT 1 FROM candidate_graph_nodes cgn_chk
              WHERE cgn_chk.seed_pin_id = cpgs.seed_pin_id
            )
          GROUP BY cpgs.seed_pin_id
          UNION ALL
          SELECT ww.entity_key AS pin_id, MAX(ww.last_swept_at) AS last_crawled_at
          FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid}
            AND ww.entity_type = 'pin'
            AND ww.entity_key = ANY(${allSeedIds}::text[])
            AND ww.last_swept_at IS NOT NULL
            AND ww.last_swept_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (SELECT 1 FROM candidate_graph_nodes cgn_chk WHERE cgn_chk.seed_pin_id = ww.entity_key)
          GROUP BY ww.entity_key
          UNION ALL
          SELECT cs_d.pin_id, MAX(cs_d.last_crawled_at) AS last_crawled_at
          FROM cluster_seeds cs_d
          WHERE cs_d.pin_id = ANY(${allSeedIds}::text[])
            AND cs_d.last_crawled_at IS NOT NULL
            AND cs_d.last_crawled_at >= NOW() - make_interval(days => ${dedupDays}::int)
            AND EXISTS (SELECT 1 FROM candidate_graph_nodes cgn_chk WHERE cgn_chk.seed_pin_id = cs_d.pin_id)
            AND (
              EXISTS (
                SELECT 1 FROM keyword_serp_positions ksp_d
                WHERE ksp_d.workspace_id = ${wid} AND ksp_d.pin_id = cs_d.pin_id
                  AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_d WHERE kip_d.workspace_id = ${wid} AND kip_d.keyword_id = ksp_d.keyword_id AND kip_d.pin_id = ksp_d.pin_id)
                  AND (EXISTS (SELECT 1 FROM workspace_keywords wk_d WHERE wk_d.workspace_id = ${wid} AND wk_d.keyword_id = ksp_d.keyword_id)
                    OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_d WHERE kfi_d.keyword_id = ksp_d.keyword_id AND kfi_d.workspace_id = ${wid}))
              )
              OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_d WHERE wnp_d.workspace_id = ${wid} AND wnp_d.pin_id = cs_d.pin_id AND wnp_d.stage <> 'discarded')
              OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_d WHERE ctp_d.workspace_id = ${wid} AND ctp_d.pin_id = cs_d.pin_id AND ctp_d.is_active = TRUE)
              OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_d WHERE wctp_d.workspace_id = ${wid} AND wctp_d.pin_id = cs_d.pin_id AND wctp_d.is_active = TRUE)
              OR EXISTS (
                SELECT 1 FROM competitor_board_pins cbp_f
                JOIN folder_competitor_items fci_d ON fci_d.competitor_id = cbp_f.competitor_id AND fci_d.workspace_id = ${wid} AND fci_d.tracking_mode = 'full_sweep' AND fci_d.is_active = TRUE
                WHERE cbp_f.pin_id = cs_d.pin_id
              )
              OR EXISTS (
                SELECT 1 FROM competitor_board_pins cbp_w
                JOIN competitor_profiles cp_d ON cp_d.id = cbp_w.competitor_id
                JOIN workspace_watchlist ww_cd ON ww_cd.workspace_id = ${wid} AND ww_cd.entity_type = 'creator' AND ww_cd.sweep_mode = 'full_sweep' AND ww_cd.is_paused = FALSE AND ww_cd.entity_key = cp_d.username
                WHERE cbp_w.pin_id = cs_d.pin_id
              )
            )
          GROUP BY cs_d.pin_id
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
    if (freshMap.has(pid)) freshSeedsToReuse.push({ ...meta, last_crawled_at: freshMap.get(pid) });
    else seedsToCrawl.push(meta);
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
        AND (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')})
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
          SELECT ${fid}, ${wid}, p.pin_id, 'trigger', 'crawled', NOW(), NOW()
          FROM UNNEST(${freshIds}::text[]) AS p(pin_id)
          ORDER BY p.pin_id ASC
          ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
            status = 'crawled',
            last_crawled_at = NOW()
          WHERE campaign_pin_graph_seeds.workspace_id = ${wid};
        `;

        if (qualifiedReusedPinIds.length === 0) return 0;

        const discardedRows = await tx`
          ${buildCampaignDismissedPinIdsSelectSql(tx, { workspaceId: wid, folderId: fid, pinIds: qualifiedReusedPinIds })}
          UNION
          SELECT ump.pin_id FROM universal_master_pins ump
          WHERE ump.pin_id = ANY(${qualifiedReusedPinIds}::text[]) AND NOT ${liveMasterPinPredicateSql(tx, 'ump')};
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
