/**
 * src/modules/keywords/serp-intelligence-metrics.mjs
 *
 * V6 SERP Intelligence Bento Metrics Engine (`< 260 LOC`):
 * - Live pin age from `created_at_pinterest` (fallback `_meta.pin_age_days`) + 5 freshness buckets
 * - Null-honest save percentiles (`p1_floor`, `median`, `p75`, `p90`) & repin benchmarks
 *   (`median_repins`, `p75_repins`, `repin_to_save_ratio` strictly `null` when unhydrated)
 * - True Idea Pin classification via `isTrueIdeaPin` (direct-outbound pins are NEVER Idea Pins)
 * - `direct_outbound_pct` vs `linkless_pct` and top `creator_breakdown`
 */

import { isTrueIdeaPin } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { deriveIsLinkless, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';

const DAY_MS = 86_400_000;

function parseFiniteMetric(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function computePercentile(sortedNums, p) {
  if (!Array.isArray(sortedNums) || sortedNums.length === 0) return null;
  if (p === 0.5) {
    const mid = Math.floor(sortedNums.length / 2);
    return sortedNums.length % 2 !== 0
      ? Math.round(sortedNums[mid])
      : Math.round((sortedNums[mid - 1] + sortedNums[mid]) / 2);
  }
  const pos = (sortedNums.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return Math.round(lo === hi ? sortedNums[lo] : (sortedNums[lo] + (sortedNums[hi] - sortedNums[lo]) * (pos - lo)));
}

const pctOf = (count, denom) => (denom > 0 ? Math.round((count / denom) * 100) : 0);

/**
 * Resolves live pin age in days from `created_at_pinterest` (using `nowMs`),
 * falling back to cached `_meta.pin_age_days` / `pin_age_days` / `age_days`.
 */
export function resolveLivePinAgeDays(pin, nowMs = Date.now()) {
  if (!pin || typeof pin !== 'object') return null;
  const meta = pin._meta && typeof pin._meta === 'object' ? pin._meta : (pin.metadata && typeof pin.metadata === 'object' ? pin.metadata : {});
  const rawCreated = pin.created_at_pinterest || meta.created_at_pinterest || meta.created_at || pin.created_at || null;
  if (rawCreated) {
    const tsMs = rawCreated instanceof Date ? rawCreated.getTime() : Date.parse(String(rawCreated));
    if (Number.isFinite(tsMs) && tsMs > 0) {
      const diffDays = (nowMs - tsMs) / DAY_MS;
      if (Number.isFinite(diffDays)) return Math.max(0, Math.round(diffDays * 10) / 10);
    }
  }
  const fallback = parseFiniteMetric(meta.pin_age_days ?? pin.pin_age_days ?? pin.age_days);
  return fallback !== null ? Math.round(fallback * 10) / 10 : null;
}

/**
 * Classifies a pin into canonical V6 format (`product`, `video`, `idea_pin`, `standard_image`)
 * and `isLinkless`, using `isTrueIdeaPin` so direct-outbound pins are NEVER counted as Idea Pins.
 */
export function classifySerpPinFormat(pin) {
  const meta = pin?._meta && typeof pin._meta === 'object' ? pin._meta : (pin?.metadata && typeof pin.metadata === 'object' ? pin.metadata : {});
  const domainStr = toSafePrimitiveString(pin?.domain || pin?.clean_domain || '').trim();
  const destStr = toSafePrimitiveString(pin?.destination_url || pin?.link || '').trim();
  const isLinkless = deriveIsLinkless({ domain: domainStr, destination_url: destStr });
  const fmtRaw = toSafePrimitiveString(meta.format || pin?.format).trim().toUpperCase();
  const methodRaw = toSafePrimitiveString(pin?.creation_method || meta.creation_method || meta.method).trim().toLowerCase();

  const isProduct = Boolean(pin?.is_product === true || meta.is_product === true || fmtRaw === 'PRODUCT CARD');
  const isVideo = !isProduct && Boolean(pin?.is_video === true || meta.is_video === true || fmtRaw === 'VIDEO PIN' || methodRaw === 'video');
  const isIdea = !isProduct && !isVideo && isTrueIdeaPin({
    ...meta,
    ...pin,
    is_linkless: isLinkless,
    link: destStr || (!isLinkless && domainStr ? `https://${domainStr}/` : ''),
    is_idea_pin: Boolean(pin?.is_idea_pin === true || meta.is_idea_pin === true || fmtRaw === 'IDEA PIN' || methodRaw === 'idea_pin')
  });
  return { format: isProduct ? 'product' : (isVideo ? 'video' : (isIdea ? 'idea_pin' : 'standard_image')), isLinkless };
}

export function buildEmptySerpV6Bento() {
  return {
    total_pins: 0,
    freshness: {
      evaluated_count: 0, unknown_count: 0, median_age_days: null,
      under_30d_count: 0, under_30d_pct: 0, under_90d_pct: 0,
      buckets: [
        { key: '<=7d', label: '<=7d', count: 0, pct: 0 },
        { key: '8-30d', label: '8-30d', count: 0, pct: 0 },
        { key: '31-90d', label: '31-90d', count: 0, pct: 0 },
        { key: '91-365d', label: '91-365d', count: 0, pct: 0 },
        { key: '1y+', label: '1y+', count: 0, pct: 0 }
      ]
    },
    save_benchmarks: { p1_floor: null, median: null, p75: null, p90: null, hydrated_count: 0 },
    repin_benchmarks: { median_repins: null, p75_repins: null, repin_to_save_ratio: null, hydrated_count: 0 },
    formats: {
      standard_image_pct: 0, video_pct: 0, product_pct: 0, idea_pin_pct: 0, direct_outbound_pct: 0, linkless_pct: 0,
      counts: { standard_image: 0, video: 0, product: 0, idea_pin: 0, direct_outbound: 0, linkless: 0 }
    },
    direct_outbound_pct: 0,
    linkless_pct: 0,
    creator_breakdown: []
  };
}

/**
 * Computes V6 SERP Intelligence Bento metrics over normalized ranked pins.
 */
export function computeSerpV6BentoMetrics(normalizedPins = [], { nowMs = Date.now(), effectiveRankFn } = {}) {
  const total = Array.isArray(normalizedPins) ? normalizedPins.length : 0;
  if (total === 0) return buildEmptySerpV6Bento();

  const getRank = typeof effectiveRankFn === 'function'
    ? effectiveRankFn
    : (p) => {
        const rA = Number(p?.rank_position);
        if (Number.isFinite(rA) && rA > 0) return rA;
        const rG = Number(p?.guest_rank_position);
        return Number.isFinite(rG) && rG > 0 ? rG : 999999;
      };

  const ages = [];
  let b7 = 0; let b30 = 0; let b90 = 0; let b365 = 0; let b1y = 0;
  const saves = [];
  const page1Saves = [];
  const repins = [];
  let pairedRepinSum = 0;
  let pairedSaveSum = 0;
  let standardImageCount = 0; let videoCount = 0; let productCount = 0; let ideaPinCount = 0;
  let directOutboundCount = 0; let linklessCount = 0;
  const creatorMap = new Map();

  for (let i = 0; i < total; i++) {
    const p = normalizedPins[i];
    const age = resolveLivePinAgeDays(p, nowMs);
    if (age !== null) {
      ages.push(age);
      if (age <= 7) b7++;
      else if (age <= 30) b30++;
      else if (age <= 90) b90++;
      else if (age <= 365) b365++;
      else b1y++;
    }

    const rank = getRank(p);
    const explicitSaves = parseFiniteMetric(p.save_count);
    const explicitRepins = parseFiniteMetric(p.repin_count ?? p._meta?.repin_count);
    if (explicitSaves !== null) {
      saves.push(explicitSaves);
      if (rank <= 25 || (rank >= 999999 && i < 25)) page1Saves.push(explicitSaves);
    }
    if (explicitRepins !== null) {
      repins.push(explicitRepins);
      if (explicitSaves !== null && explicitSaves > 0) {
        pairedRepinSum += explicitRepins;
        pairedSaveSum += explicitSaves;
      }
    }

    const { format, isLinkless } = classifySerpPinFormat(p);
    if (format === 'product') productCount++;
    else if (format === 'video') videoCount++;
    else if (format === 'idea_pin') ideaPinCount++;
    else standardImageCount++;
    if (isLinkless) linklessCount++;
    else directOutboundCount++;

    const uname = normalizePinterestUsername(
      p.creator_username || p._meta?.pinner?.username || p.origin_creator_username || p.pinner_username || ''
    );
    if (uname) {
      let cEntry = creatorMap.get(uname);
      if (!cEntry) {
        cEntry = {
          username: uname, full_name: toSafePrimitiveString(p._meta?.pinner?.full_name || '').trim(),
          pin_count: 0, total_saves: 0, hydrated_saves_count: 0, follower_count: null, best_rank: null
        };
        creatorMap.set(uname, cEntry);
      }
      cEntry.pin_count++;
      if (!cEntry.full_name && p._meta?.pinner?.full_name) cEntry.full_name = toSafePrimitiveString(p._meta.pinner.full_name).trim();
      if (explicitSaves !== null) { cEntry.total_saves += explicitSaves; cEntry.hydrated_saves_count++; }
      const fCount = parseFiniteMetric(p._meta?.pinner?.follower_count);
      if (fCount !== null && (cEntry.follower_count === null || fCount > cEntry.follower_count)) cEntry.follower_count = Math.round(fCount);
      if (rank < 999999 && (cEntry.best_rank === null || rank < cEntry.best_rank)) cEntry.best_rank = rank;
    }
  }

  const sortedAges = [...ages].sort((a, b) => a - b);
  const sortedSaves = [...saves].sort((a, b) => a - b);
  const sortedRepins = [...repins].sort((a, b) => a - b);
  const p1Floor = page1Saves.length > 0 ? Math.min(...page1Saves) : (sortedSaves.length > 0 ? sortedSaves[0] : null);
  const medianAge = sortedAges.length > 0
    ? (() => {
        const m = Math.floor(sortedAges.length / 2);
        return Math.round((sortedAges.length % 2 !== 0 ? sortedAges[m] : (sortedAges[m - 1] + sortedAges[m]) / 2) * 10) / 10;
      })()
    : null;

  const directOutboundPct = pctOf(directOutboundCount, total);
  const linklessPct = total > 0 ? Math.max(0, 100 - directOutboundPct) : 0;
  const under30dCount = b7 + b30;
  const creatorBreakdown = Array.from(creatorMap.values())
    .map((c) => ({
      username: c.username, full_name: c.full_name || c.username, pin_count: c.pin_count,
      share_pct: Number(((c.pin_count / total) * 100).toFixed(1)), total_saves: c.total_saves,
      avg_saves: c.hydrated_saves_count > 0 ? Math.round(c.total_saves / c.hydrated_saves_count) : null,
      follower_count: c.follower_count, best_rank: c.best_rank
    }))
    .sort((a, b) => (b.pin_count - a.pin_count) || (b.total_saves - a.total_saves) || ((a.best_rank ?? 9999) - (b.best_rank ?? 9999)) || a.username.localeCompare(b.username))
    .slice(0, 15);

  return {
    total_pins: total,
    freshness: {
      evaluated_count: sortedAges.length, unknown_count: total - sortedAges.length, median_age_days: medianAge,
      under_30d_count: under30dCount, under_30d_pct: pctOf(under30dCount, sortedAges.length), under_90d_pct: pctOf(under30dCount + b90, sortedAges.length),
      buckets: [
        { key: '<=7d', label: '<=7d', count: b7, pct: pctOf(b7, sortedAges.length) },
        { key: '8-30d', label: '8-30d', count: b30, pct: pctOf(b30, sortedAges.length) },
        { key: '31-90d', label: '31-90d', count: b90, pct: pctOf(b90, sortedAges.length) },
        { key: '91-365d', label: '91-365d', count: b365, pct: pctOf(b365, sortedAges.length) },
        { key: '1y+', label: '1y+', count: b1y, pct: pctOf(b1y, sortedAges.length) }
      ]
    },
    save_benchmarks: {
      p1_floor: p1Floor, median: computePercentile(sortedSaves, 0.5),
      p75: computePercentile(sortedSaves, 0.75), p90: computePercentile(sortedSaves, 0.90), hydrated_count: sortedSaves.length
    },
    repin_benchmarks: {
      median_repins: computePercentile(sortedRepins, 0.5), p75_repins: computePercentile(sortedRepins, 0.75),
      repin_to_save_ratio: pairedSaveSum > 0 ? Number((pairedRepinSum / pairedSaveSum).toFixed(2)) : null, hydrated_count: sortedRepins.length
    },
    formats: {
      standard_image_pct: pctOf(standardImageCount, total), video_pct: pctOf(videoCount, total),
      product_pct: pctOf(productCount, total), idea_pin_pct: pctOf(ideaPinCount, total),
      direct_outbound_pct: directOutboundPct, linkless_pct: linklessPct,
      counts: {
        standard_image: standardImageCount, video: videoCount, product: productCount,
        idea_pin: ideaPinCount, direct_outbound: directOutboundCount, linkless: linklessCount
      }
    },
    direct_outbound_pct: directOutboundPct,
    linkless_pct: linklessPct,
    creator_breakdown: creatorBreakdown
  };
}
