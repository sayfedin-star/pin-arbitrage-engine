/**
 * src/modules/domains/dossier-blueprint-metrics.mjs
 *
 * Pure SSOT nullable metric accumulators, NULLS LAST comparators, and Dual-SERP
 * rank/grace/displaced appearance helpers shared across Domain Dossier modules.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { deriveDisplacedOrigin, computeSameTrackSerpRankDelta } from '../../domain/dual-serp-origin.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';

export function toNullableNonNegInt(val) {
  const n = toNullableNumber(val);
  return n !== null && n >= 0 ? Math.round(n) : null;
}

export function mergeNullableMax(cur, next) {
  return next !== null && (cur === null || next > cur) ? next : cur;
}

export function compareNullableDesc(aVal, bVal) {
  const aNum = toNullableNumber(aVal);
  const bNum = toNullableNumber(bVal);
  if ((aNum !== null) !== (bNum !== null)) return aNum !== null ? -1 : 1;
  if (aNum === null) return 0;
  return bNum - aNum;
}

export function createNullableSum() {
  return { sum: 0, count: 0 };
}

export function addNullableSum(acc, val, { clampNonNeg = false } = {}) {
  const n = toNullableNumber(val);
  if (n === null) return;
  acc.count += 1;
  acc.sum += clampNonNeg ? Math.max(0, n) : n;
}

export function finalizeNullableSum(acc, { decimals = null } = {}) {
  if (!acc || acc.count === 0) return null;
  if (decimals === 0) return Math.round(acc.sum);
  if (typeof decimals === 'number' && decimals > 0) return Number(acc.sum.toFixed(decimals));
  return acc.sum;
}

export function sumNullableField(items, getter, opts = {}) {
  const acc = createNullableSum();
  for (const item of items) addNullableSum(acc, getter(item), opts);
  return finalizeNullableSum(acc, opts);
}

function posRank(val) {
  const n = toNullableNumber(val);
  return n !== null && n > 0 ? Math.round(n) : null;
}

export function bestPositiveRank(authRank, guestRank) {
  const a = posRank(authRank);
  const g = posRank(guestRank);
  if (a !== null && g !== null) return Math.min(a, g);
  return a ?? g;
}

export function mergeDisplacedOrigin(prev, next) {
  if (!next) return prev || null;
  if (!prev || prev === next) return next;
  return 'dual';
}

export function resolveSerpRowAppearance(row, effectiveSaves, rowVel) {
  const rawAuthRank = posRank(row.rank_position);
  const rawGuestRank = posRank(row.guest_rank_position);
  const activeRank = bestPositiveRank(rawAuthRank, rawGuestRank);
  const effectiveDisplaced = Boolean(row.is_displaced) && activeRank === null;
  const authRank = effectiveDisplaced ? null : rawAuthRank;
  const guestRank = effectiveDisplaced ? null : rawGuestRank;
  const prevRank = bestPositiveRank(row.prev_rank_position, row.prev_guest_rank_position);
  const lastKnownAuth = posRank(row.last_known_rank);
  const lastKnownGuest = posRank(row.last_known_guest_rank);
  const rawPresence = typeof row.serp_presence === 'string' ? row.serp_presence.trim().toLowerCase() : '';
  const isGrace = !effectiveDisplaced && activeRank === null
    && (rawPresence === 'grace' || lastKnownAuth !== null || lastKnownGuest !== null);
  const effectivePresence = effectiveDisplaced
    ? (rawPresence === 'guest_unresolved' ? 'guest_unresolved' : 'displaced')
    : (isGrace
      ? 'grace'
      : (rawPresence && rawPresence !== 'displaced' && rawPresence !== 'grace'
        ? rawPresence
        : (authRank !== null && guestRank !== null ? 'dual' : (authRank !== null ? 'auth_only' : (guestRank !== null ? 'guest_only' : null)))));
  const displacedOrigin = effectiveDisplaced
    ? deriveDisplacedOrigin({
        ...row,
        rank_position: null,
        guest_rank_position: null,
        last_known_rank: lastKnownAuth,
        last_known_guest_rank: lastKnownGuest,
        is_displaced: true
      })
    : null;
  const rankDelta = effectiveDisplaced
    ? null
    : computeSameTrackSerpRankDelta({
        authRank,
        prevAuthRank: row.prev_rank_position,
        guestRank,
        prevGuestRank: row.prev_guest_rank_position
      });
  const decodedKwName = row.keyword_name ? decodeHtmlEntities(row.keyword_name) : `Keyword #${row.keyword_id}`;
  const kwSlug = toCanonicalKeywordSlug(row.keyword_slug || decodedKwName);

  let vulnScore = 0;
  if (activeRank !== null && activeRank <= 10) {
    const s = effectiveSaves ?? 0;
    const v = rowVel ?? 0;
    if (s >= 10000 && v <= 1.0) vulnScore = 95;
    else if (s >= 5000 && v <= 2.0) vulnScore = 88;
    else if (s >= 3000 && v <= 3.0) vulnScore = 78;
    else if (s >= 1000 && v <= 1.0) vulnScore = 65;
    else if (s >= 500 && v <= 0.5) vulnScore = 40;
  }

  return {
    activeRank,
    authRank,
    guestRank,
    prevRank,
    lastKnownAuth,
    lastKnownGuest,
    isGrace,
    effectiveDisplaced,
    effectivePresence,
    displacedOrigin,
    rankDelta,
    decodedKwName,
    kwSlug,
    vulnScore,
    appearance: {
      keyword_id: Number(row.keyword_id),
      keyword_name: decodedKwName,
      keyword_slug: kwSlug,
      rank_position: activeRank,
      auth_rank_position: authRank,
      guest_rank_position: guestRank,
      serp_presence: effectivePresence,
      prev_rank_position: prevRank,
      rank_delta: rankDelta,
      last_known_rank: lastKnownAuth,
      last_known_guest_rank: lastKnownGuest,
      displaced_origin: displacedOrigin,
      is_displaced: effectiveDisplaced,
      first_seen_at: row.first_seen_at || null,
      displaced_date: effectiveDisplaced ? (row.displaced_date || null) : null,
      vacuum_opportunity_score: row.vacuum_opportunity_score != null ? Number(row.vacuum_opportunity_score) : null
    }
  };
}
