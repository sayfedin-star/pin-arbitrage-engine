/**
 * scripts/lib/cluster-intel-candidate-merge.mjs
 *
 * Enrichment row merge, archived candidate pruning, and post-enrichment / sharded
 * DB candidate reload helpers extracted from `scripts/lib/cluster-intel-crawl.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { normalizeCleanDomain } from '../../src/domain/pin-intelligence-domain.mjs';
import { deriveIsLinkless } from '../../src/domain/normalizers.mjs';
import { sanitizeDestinationUrl } from '../../src/domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';

function applyStage1FieldsToCandidate(candidate, src) {
  if (!candidate || !src) return candidate;
  if (src.repins !== null && src.repins !== undefined && Number.isFinite(Number(src.repins))) {
    candidate.repins = Number(src.repins);
    candidate.repin_count = Number(src.repins);
    candidate.has_explicit_repins = true;
  }
  if (src.saves !== null && src.saves !== undefined && Number.isFinite(Number(src.saves))) {
    candidate.saves = Number(src.saves);
    candidate.save_count = Number(src.saves);
    candidate.has_explicit_saves = true;
  }
  if (src.pin_resource_checked === true) {
    candidate.is_hydrated = true;
    candidate.pin_resource_checked = true;
  }
  if (src.save_rate !== null && src.save_rate !== undefined && Number.isFinite(Number(src.save_rate))) {
    candidate.save_rate = Number(src.save_rate);
  }
  if (src.daily_velocity !== null && src.daily_velocity !== undefined && Number.isFinite(Number(src.daily_velocity))) {
    candidate.daily_velocity = Number(src.daily_velocity);
  }
  const resolvedCreatedAt = src.pin_created_at || src.created_at_pinterest || null;
  if (resolvedCreatedAt) {
    candidate.pin_created_at = resolvedCreatedAt;
    candidate.created_at_pinterest = resolvedCreatedAt;
  }
  if (src.age_days !== null && src.age_days !== undefined && Number.isFinite(Number(src.age_days)) && Number(src.age_days) >= 0) {
    candidate.age_days = Number(src.age_days);
  } else if (resolvedCreatedAt && candidate.age_days == null) {
    const ts = resolvedCreatedAt instanceof Date ? resolvedCreatedAt.getTime() : Date.parse(String(resolvedCreatedAt));
    if (Number.isFinite(ts) && ts > 0) {
      candidate.age_days = Math.max(0.05, Number(((Date.now() - ts) / 86_400_000).toFixed(2)));
    }
  }
  const destUrl = sanitizeDestinationUrl(src.destination_url || candidate.destination_url || '') || '';
  if (destUrl) candidate.destination_url = destUrl;
  const cleanDom = normalizeCleanDomain(src.clean_domain || src.domain || candidate.clean_domain || candidate.domain || '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: destUrl
  }) || null;
  if (cleanDom) {
    candidate.domain = cleanDom;
    candidate.clean_domain = cleanDom;
    candidate.is_linkless = false;
  } else {
    candidate.clean_domain = null;
    if (!destUrl && src.is_linkless !== undefined && src.is_linkless !== null) {
      candidate.is_linkless = Boolean(src.is_linkless);
    } else {
      candidate.is_linkless = deriveIsLinkless({ domain: cleanDom, destination_url: destUrl });
    }
  }
  if (typeof src.title === 'string' && src.title.trim()) {
    candidate.title = src.title.trim();
  }
  return candidate;
}

export function applyEnrichedRowsToCandidates(allCandidates, enrichedRows) {
  if (!Array.isArray(enrichedRows) || enrichedRows.length === 0) return;
  const enrichedById = new Map(enrichedRows.map((row) => [String(row.candidate_pin_id), row]));
  for (const candidate of allCandidates) {
    const hit = enrichedById.get(String(candidate.candidate_pin_id || candidate.pin_id || ''));
    if (hit) applyStage1FieldsToCandidate(candidate, hit);
  }
}

export function pruneArchivedCandidatesInPlace(allCandidates, archivedIdsSet) {
  if (!Array.isArray(allCandidates) || !(archivedIdsSet instanceof Set) || archivedIdsSet.size === 0) return 0;
  let removed = 0;
  for (let i = allCandidates.length - 1; i >= 0; i -= 1) {
    const id = String(allCandidates[i]?.candidate_pin_id || allCandidates[i]?.pin_id || '').trim();
    if (id && archivedIdsSet.has(id)) {
      allCandidates.splice(i, 1);
      removed += 1;
    }
  }
  return removed;
}

export async function reloadPostEnrichmentCandidates(sql, {
  pinId,
  allCandidates
}) {
  try {
    const freshCandidates = await sql`
      SELECT
        cgn.candidate_pin_id,
        COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) AS title,
        cgn.ocr_text,
        COALESCE(ump.save_count, cgn.saves) AS saves,
        COALESCE(ump.repin_count, cgn.repins) AS repins,
        cgn.save_rate,
        cgn.daily_velocity,
        COALESCE(ump.clean_domain, cgn.domain) AS domain,
        ump.clean_domain,
        COALESCE(ump.destination_url, cgn.destination_url) AS destination_url,
        ump.is_linkless,
        COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
        CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
        (NOT ${liveMasterPinPredicateSql(sql, 'ump')}) AS is_archived_404
      FROM candidate_graph_nodes cgn
      LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
      WHERE cgn.seed_pin_id = ${pinId}
    `;
    if (freshCandidates && freshCandidates.length > 0) {
      const archivedIds = new Set(
        freshCandidates
          .filter((row) => row?.is_archived_404 === true)
          .map((row) => String(row.candidate_pin_id || '').trim())
          .filter(Boolean)
      );
      if (archivedIds.size > 0) pruneArchivedCandidatesInPlace(allCandidates, archivedIds);
      const liveRows = freshCandidates.filter((row) => row?.is_archived_404 !== true);
      const freshById = new Map(liveRows.map((row) => [String(row.candidate_pin_id), row]));
      for (const candidate of allCandidates) {
        const fresh = freshById.get(String(candidate.candidate_pin_id || candidate.pin_id || ''));
        if (fresh) applyStage1FieldsToCandidate(candidate, fresh);
      }
    }
  } catch (reloadErr) {
    if (isFatalPgSqlError(reloadErr)) throw reloadErr;
    console.warn(`[!] Post-enrichment candidate reload warning for seed ${pinId}: ${redactSecrets(reloadErr?.message || String(reloadErr))}`);
  }
}

export async function loadShardedCandidatesForSeed(sql, {
  pinId,
  workerIndex = null,
  workerTotal = null
}) {
  const hasShard = workerIndex !== null && workerIndex !== undefined &&
    Number.isInteger(Number(workerIndex)) && Number(workerIndex) >= 0 &&
    Number.isInteger(Number(workerTotal)) && Number(workerTotal) > 1;
  const rows = await sql`
    SELECT
      cgn.seed_pin_id,
      cgn.candidate_pin_id,
      COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) AS title,
      cgn.ocr_text,
      COALESCE(ump.image_url, cgn.image_url) AS image_url,
      COALESCE(ump.dominant_color, cgn.dominant_color) AS dominant_color,
      COALESCE(ump.creator_username, cgn.creator_username) AS creator_username,
      cgn.provenance_engine,
      COALESCE(ump.is_product, cgn.is_product, FALSE) AS is_product,
      COALESCE(ump.is_video, cgn.is_video, FALSE) AS is_video,
      COALESCE(ump.save_count, cgn.saves) AS saves,
      COALESCE(ump.repin_count, cgn.repins) AS repins,
      cgn.save_rate,
      cgn.daily_velocity,
      COALESCE(ump.clean_domain, cgn.domain) AS domain,
      ump.clean_domain,
      COALESCE(ump.destination_url, cgn.destination_url) AS destination_url,
      ump.is_linkless,
      COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
      CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
      COALESCE(ump.is_hydrated, FALSE) AS is_hydrated
    FROM candidate_graph_nodes cgn
    LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
    WHERE cgn.seed_pin_id = ${pinId}
      AND (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')})
      ${hasShard ? sql`AND ${shardModSql(sql, 'cgn.candidate_pin_id', Number(workerIndex), Number(workerTotal))}` : sql``}
    ORDER BY cgn.candidate_pin_id ASC;
  `;
  return (Array.isArray(rows) ? rows : []).map((row) => applyStage1FieldsToCandidate({ ...row }, row));
}
