/**
 * scripts/lib/cluster-intel-candidate-merge.mjs
 *
 * Authoritative candidate provenance counts, enrichment row merge, and post-enrichment
 * DB candidate reload helpers extracted from `scripts/lib/cluster-intel-crawl.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { computeHighSaveTokens } from './cluster-intel-scoring.mjs';

export function countFreshCandidates30d(list) {
  const cutoffMs = Date.now() - (30 * 86_400_000);
  let count = 0;
  for (const c of list) {
    const rawDate = c?.pin_created_at ?? c?.created_at_pinterest ?? null;
    if (rawDate) {
      const ts = new Date(rawDate).getTime();
      if (!Number.isNaN(ts)) {
        if (ts >= cutoffMs) count++;
        continue;
      }
    }
    if (c?.age_days !== null && c?.age_days !== undefined && Number.isFinite(Number(c.age_days)) && Number(c.age_days) <= 30) {
      count++;
    }
  }
  return count;
}

export async function resolveAuthoritativeCandidateCounts(sql, {
  pinId,
  allCandidates,
  authoritativeCandidateCounts
}) {
  let resolvedCounts = authoritativeCandidateCounts;
  const hasAuthoritativeCounts = Boolean(
    resolvedCounts &&
    (resolvedCounts.navboost_count > 0 ||
     resolvedCounts.recgpt_count > 0 ||
     resolvedCounts.two_tower_count > 0)
  );

  if (hasAuthoritativeCounts) {
    if (resolvedCounts.recgpt_count === 0) {
      try {
        const prevRecgpt = await sql`
          SELECT recgpt_count
          FROM cluster_arbitrage_metrics
          WHERE seed_pin_id = ${pinId} AND recgpt_count > 0
          ORDER BY analyzed_at DESC
          LIMIT 1;
        `;
        if (prevRecgpt.length > 0 && prevRecgpt[0].recgpt_count > 0) {
          resolvedCounts.recgpt_count = Number(prevRecgpt[0].recgpt_count);
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[cluster-intel-crawl] Previous recgpt_count lookup warning for seed ${pinId}: ${redactSecrets(err?.message || String(err))}`);
      }
    }
    return resolvedCounts;
  }

  const computeCandidateFallbackCounts = () => ({
    navboost_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_NAVBOOST').length,
    recgpt_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_RECGPT').length,
    randomwalk_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_RANDOMWALK').length,
    two_tower_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_TWO_TOWER' || c.provenance_engine === 'P2P_SEO_PURE').length,
    fresh_candidate_count: countFreshCandidates30d(allCandidates)
  });
  try {
    const prevMetrics = await sql`
      SELECT recgpt_count, navboost_count, randomwalk_count, two_tower_count, fresh_candidate_count
      FROM cluster_arbitrage_metrics
      WHERE seed_pin_id = ${pinId} AND (recgpt_count > 0 OR navboost_count > 0)
      ORDER BY analyzed_at DESC
      LIMIT 1;
    `;
    if (prevMetrics.length > 0) {
      resolvedCounts = {
        navboost_count: Number(prevMetrics[0].navboost_count || 0),
        recgpt_count: Number(prevMetrics[0].recgpt_count || 0),
        randomwalk_count: Number(prevMetrics[0].randomwalk_count || 0),
        two_tower_count: Number(prevMetrics[0].two_tower_count || 0),
        fresh_candidate_count: Number(prevMetrics[0].fresh_candidate_count || 0)
      };
    } else {
      resolvedCounts = computeCandidateFallbackCounts();
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[cluster-intel-crawl] Previous cluster_arbitrage_metrics lookup warning for seed ${pinId}: ${redactSecrets(err?.message || String(err))}`);
    resolvedCounts = computeCandidateFallbackCounts();
  }
  return resolvedCounts;
}

export function applyEnrichedRowsToCandidates(allCandidates, enrichedRows) {
  if (!Array.isArray(enrichedRows) || enrichedRows.length === 0) return;
  const enrichedById = new Map(enrichedRows.map((row) => [String(row.candidate_pin_id), row]));
  for (const candidate of allCandidates) {
    const hit = enrichedById.get(String(candidate.candidate_pin_id));
    if (hit) {
      candidate.repins = hit.repins;
      candidate.repin_count = hit.repins;
      candidate.has_explicit_repins = hit.repins !== null && hit.repins !== undefined;
      if (hit.saves !== null && hit.saves !== undefined) {
        candidate.saves = hit.saves;
        candidate.save_count = hit.saves;
        candidate.has_explicit_saves = true;
      }
      if (hit.pin_resource_checked === true) {
        candidate.is_hydrated = true;
        candidate.pin_resource_checked = true;
      }
      candidate.save_rate = hit.save_rate;
      candidate.daily_velocity = hit.daily_velocity;
    }
  }
}

export async function reloadPostEnrichmentCandidates(sql, {
  pinId,
  allCandidates,
  fallbackHighSaveTokens
}) {
  let activeHighSaveTokens = fallbackHighSaveTokens;
  try {
    const freshCandidates = await sql`
      SELECT
        candidate_pin_id, title, ocr_text, saves, repins, save_rate, daily_velocity,
        domain, destination_url, pin_created_at,
        CASE WHEN pin_created_at IS NOT NULL THEN age_days ELSE NULL END AS age_days
      FROM candidate_graph_nodes
      WHERE seed_pin_id = ${pinId}
    `;
    if (freshCandidates && freshCandidates.length > 0) {
      activeHighSaveTokens = computeHighSaveTokens(freshCandidates);
      const freshById = new Map(freshCandidates.map((row) => [String(row.candidate_pin_id), row]));
      for (const candidate of allCandidates) {
        const fresh = freshById.get(String(candidate.candidate_pin_id));
        if (!fresh) continue;
        if (fresh.repins !== null && fresh.repins !== undefined) {
          candidate.repins = Number(fresh.repins);
          candidate.repin_count = Number(fresh.repins);
        }
        if (fresh.saves !== null && fresh.saves !== undefined) {
          candidate.saves = Number(fresh.saves);
          candidate.save_count = Number(fresh.saves);
        }
        if (fresh.save_rate !== null && fresh.save_rate !== undefined) candidate.save_rate = Number(fresh.save_rate);
        if (fresh.daily_velocity !== null && fresh.daily_velocity !== undefined) candidate.daily_velocity = Number(fresh.daily_velocity);
        if (fresh.pin_created_at && !candidate.pin_created_at) candidate.pin_created_at = fresh.pin_created_at;
        if (fresh.pin_created_at && fresh.age_days !== null && fresh.age_days !== undefined && candidate.age_days == null) {
          candidate.age_days = Number(fresh.age_days);
        }
      }
    }
  } catch (reloadErr) {
    if (isFatalPgSqlError(reloadErr)) throw reloadErr;
    console.warn(`[!] Post-enrichment candidate reload warning for seed ${pinId}: ${redactSecrets(reloadErr?.message || String(reloadErr))}`);
  }
  return activeHighSaveTokens;
}
