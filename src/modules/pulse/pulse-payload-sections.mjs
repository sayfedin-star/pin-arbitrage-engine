/**
 * Global 24-Hour Algorithmic Pulse Pin Summaries, Breakout Feeds & Creator Breakouts (`< 500 LOC`)
 * Extracted from src/modules/pulse/pulse-payload-builder.mjs
 *
 * Pure module depending only on domain/pin-intelligence.mjs, domain/normalizers.mjs,
 * core/pinterest/pins.mjs, and ./pulse-normalizers.mjs.
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { isAggregatedClusterPin } from '../../domain/pin-intelligence.mjs';
import { PINTEREST_INTERNAL_HOST_RE } from '../domains/domain-constants.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import {
  fastParseIsoDateMs,
  getCanonicalCreativeKey,
  isPlaceholderColor,
  safeNullableNum,
  sortByRankAsc
} from './pulse-normalizers.mjs';

const PLACEHOLDER_PULSE_DOMAINS = new Set([
  'uploaded by user',
  'uploaded-by-user',
  'uploaded by pinner',
  'organic',
  'none',
  'null',
  'undefined',
  'unknown',
  'n/a',
  'localhost'
]);

function resolveSummaryExternalDomain(rawVal) {
  const clean = toSafePrimitiveString(rawVal)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .split(/[/?#:]/)[0]
    .replace(/\.+$/, '')
    .replace(/^www\./i, '');
  if (!clean || PLACEHOLDER_PULSE_DOMAINS.has(clean) || PINTEREST_INTERNAL_HOST_RE.test(clean)) {
    return '';
  }
  return clean;
}

const posRank = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return (Number.isFinite(n) && n > 0) ? Math.round(n) : null;
};

/**
 * Formats compact pin summary preserving 100% of Pulse UI & Blueprint fields (< 900 KB wire budget).
 * Memoized on p._summary [Wave 5A Wire-Budget Optimization]
 */
export function formatPinSummary(p) {
  if (p._summary) return p._summary;
  const already = isWireDecoded(p);
  const rawAnns = Array.isArray(p.cleanAnnotations)
    ? p.cleanAnnotations
    : (Array.isArray(p.visual_annotations) ? p.visual_annotations : []);
  const allAnnStrings = [];
  for (let i = 0; i < rawAnns.length; i++) {
    const a = rawAnns[i];
    const rawLabel = typeof a === 'string'
      ? a
      : toSafePrimitiveString(a?.display || a?.name || a?.norm || '');
    const cleanLabel = decodeWireTextOnce(rawLabel, already || isWireDecoded(a)).trim();
    if (cleanLabel.length >= 2 && !allAnnStrings.includes(cleanLabel)) {
      allAnnStrings.push(cleanLabel);
    }
  }
  const annStrings = allAnnStrings.length > 4 ? allAnnStrings.slice(0, 4) : allAnnStrings;
  const rawDailyVel = safeNullableNum(p.daily_save_velocity);
  const rawDeltaSaves = safeNullableNum(p.delta_saves_24h);
  const rawDeltaRepins = safeNullableNum(p.delta_repins_24h);
  const effectiveSaves24h = (rawDailyVel !== null && rawDeltaSaves !== null)
    ? Math.max(rawDailyVel, rawDeltaSaves)
    : (rawDailyVel !== null ? rawDailyVel : rawDeltaSaves);
  const effective24hGain = p.effective_24h_gain !== undefined
    ? safeNullableNum(p.effective_24h_gain)
    : effectiveSaves24h;

  const sanitizedDest = already ? toSafePrimitiveString(p.destination_url) : (sanitizeDestinationUrl(toSafePrimitiveString(p.destination_url)) || '');
  const resolvedExternalDom = resolveSummaryExternalDomain(p.clean_domain) || resolveSummaryExternalDomain(p.domain) || resolveSummaryExternalDomain(sanitizedDest);
  const isDomainless = Boolean(
    !resolvedExternalDom ||
    (p.is_linkless === true && !sanitizedDest)
  );
  const resolvedCleanDomain = isDomainless ? 'uploaded by user' : resolvedExternalDom;

  const sortedKws = (Array.isArray(p.keywords) && p.keywords.length > 1)
    ? [...p.keywords].sort(sortByRankAsc)
    : (Array.isArray(p.keywords) ? p.keywords : []);
  const primaryKw = sortedKws[0] || null;
  const kwText = decodeWireTextOnce(primaryKw?.keyword_text || p.keyword_text || '', already || isWireDecoded(primaryKw));
  const rawKwId = primaryKw?.keyword_id ?? p.keyword_id ?? null;
  const kwIdNum = (rawKwId !== null && rawKwId !== undefined && rawKwId !== '') ? Number(rawKwId) : null;
  const kwId = (kwIdNum !== null && Number.isFinite(kwIdNum) && kwIdNum > 0) ? Math.round(kwIdNum) : null;
  const rawKwSlug = toSafePrimitiveString(primaryKw?.keyword_slug || p.keyword_slug || '').trim();
  const kwSlug = (kwId !== null && kwId > 0) ? toCanonicalKeywordSlug(rawKwSlug || kwText) : '';
  const isVaultSurge = Boolean(p.is_vault_surge || (p.sources && p.sources.includes('vault_surge')));
  const hasActiveSerp = Boolean(p.sources && p.sources.includes('active_serp'));
  const isDisplaced = Boolean((isVaultSurge && !hasActiveSerp) || (p.sources && p.sources.includes('displaced')) || (p.is_displaced && !hasActiveSerp));
  const authRank = !isDisplaced ? (posRank(primaryKw?.rank_position) ?? posRank(p.rank_position)) : null;
  const guestRank = !isDisplaced ? (posRank(primaryKw?.guest_rank_position) ?? posRank(p.guest_rank_position)) : null;
  const lastKnownRank = posRank(primaryKw?.last_known_rank) ?? posRank(p.last_known_rank) ?? (isDisplaced ? posRank(p.best_rank) : null);
  const dailyVel = (rawDailyVel !== null && rawDailyVel > 0) ? rawDailyVel : effectiveSaves24h;
  const winGain = p.window_saves_gain !== undefined ? safeNullableNum(p.window_saves_gain) : dailyVel;
  const isDay1 = Boolean(p.is_day1 || (dailyVel === null && winGain === null && effective24hGain === null));
  const overlapCount = p.overlap_count ?? sortedKws.length;
  const rankClimb = (p.rank_delta != null && Number.isFinite(Number(p.rank_delta)))
    ? Math.round(Number(p.rank_delta))
    : (p.rank_climb_24h ?? 0);
  const qIdx = sanitizedDest.indexOf('?');
  const cleanDest = isDomainless ? '' : (qIdx > 0 ? sanitizedDest.slice(0, qIdx) : sanitizedDest);
  const rawTitle = decodeWireTextOnce(toSafePrimitiveString(p.title).trim(), already);
  const compactTitle = rawTitle.length > 105 ? `${rawTitle.slice(0, 104)}…` : rawTitle;
  const rawBoard = decodeWireTextOnce(toSafePrimitiveString(p.board_name).trim(), already);
  const compactBoard = rawBoard.length > 48 ? `${rawBoard.slice(0, 47)}…` : rawBoard;

  let pinAgeDays = (p.pin_age_days != null && Number.isFinite(Number(p.pin_age_days)))
    ? Math.max(0, Math.floor(Number(p.pin_age_days)))
    : null;
  if (pinAgeDays === null && p.created_at_pinterest) {
    const createdMs = fastParseIsoDateMs(p.created_at_pinterest);
    const nowMs = Date.now();
    if (Number.isFinite(createdMs)) {
      pinAgeDays = createdMs <= nowMs ? Math.floor((nowMs - createdMs) / 86400000) : 0;
    }
  }

  const rawMethod = toSafePrimitiveString(p.creation_method).trim();
  const creationMethod = (rawMethod && rawMethod.toLowerCase() !== 'unhydrated_stub')
    ? rawMethod
    : 'pinterest_platform';

  const rawFolders = Array.isArray(p.folders)
    ? p.folders
    : (Array.isArray(p.folderList) ? p.folderList : []);
  const cleanFolders = [];
  for (let i = 0; i < rawFolders.length; i++) {
    const f = rawFolders[i];
    if (!f || typeof f !== 'object') continue;
    const fid = Number(f.folder_id ?? f.id);
    if (!Number.isInteger(fid) || fid <= 0) continue;
    if (cleanFolders.some((existing) => existing.id === fid)) continue;
    cleanFolders.push({
      id: fid,
      name: decodeWireTextOnce(toSafePrimitiveString(f.folder_name ?? f.name ?? '').trim(), already || isWireDecoded(f))
    });
  }

  const trackedSrc = Array.isArray(p.tracked_sources)
    ? p.tracked_sources
    : (p.source_type ? [toSafePrimitiveString(p.source_type).trim().toLowerCase()] : []);
  const rawSurface = toSafePrimitiveString(p.discovery_surface).trim().toLowerCase();
  const discoverySurface = (rawSurface === 'newborn' || rawSurface === 'related' || rawSurface === 'vault')
    ? rawSurface
    : (trackedSrc.includes('newborn')
      ? 'newborn'
      : (trackedSrc.includes('related')
        ? 'related'
        : (isVaultSurge ? 'vault' : null)));

  const summary = {
    pin_id: String(p.pin_id),
    title: compactTitle,
    ...(annStrings.length > 0 ? { visual_annotations: annStrings, annotations_total: allAnnStrings.length } : {}),
    ...(sortedKws.length > 1 ? {
      keywords: sortedKws.slice(0, 2).map(k => {
        const kText = decodeWireTextOnce(k.keyword_text || '', already || isWireDecoded(k));
        const kIdNum = (k.keyword_id !== null && k.keyword_id !== undefined && k.keyword_id !== '') ? Number(k.keyword_id) : null;
        const kId = (kIdNum !== null && Number.isFinite(kIdNum) && kIdNum > 0) ? Math.round(kIdNum) : null;
        const kSlug = (kId !== null && kId > 0) ? toCanonicalKeywordSlug(toSafePrimitiveString(k.keyword_slug || '').trim() || kText) : '';
        const kAuth = posRank(k.rank_position);
        const kGuest = posRank(k.guest_rank_position);
        return {
          keyword_id: kId,
          keyword_text: kText,
          ...(kSlug ? { keyword_slug: kSlug } : {}),
          rank: kAuth,
          ...(kGuest !== null ? { guest_rank_position: kGuest } : {})
        };
      })
    } : {}),
    domain: resolvedCleanDomain,
    clean_domain: resolvedCleanDomain,
    ...(cleanDest ? { destination_url: cleanDest } : {}),
    image_url: already ? toSafePrimitiveString(p.image_url) : (sanitizeHttpUrl(toSafePrimitiveString(p.image_url), { allowRelative: false }) || ''),
    ...(p.creator_username ? { creator_username: p.creator_username } : {}),
    ...(compactBoard ? { board_name: compactBoard } : {}),
    ...(!isPlaceholderColor(p.dominant_color) ? { dominant_color: p.dominant_color } : {}),
    save_count: p.save_count,
    ...(p.repin_count > 0 ? { repin_count: p.repin_count } : {}),
    ...(p.url_global_saves > 0 ? { url_global_saves: p.url_global_saves } : {}),
    ...(p.url_leverage_ratio && p.url_leverage_ratio !== 1 ? { url_leverage_ratio: p.url_leverage_ratio } : {}),
    daily_save_velocity: dailyVel,
    ...(winGain !== dailyVel ? { window_saves_gain: winGain } : {}),
    ...(rawDeltaSaves !== null && rawDeltaSaves > 0 && rawDeltaSaves !== dailyVel ? { delta_saves_24h: rawDeltaSaves } : {}),
    ...(rawDeltaRepins !== null && rawDeltaRepins > 0 ? { delta_repins_24h: rawDeltaRepins } : {}),
    ...(isDay1 ? { is_day1: true } : {}),
    ...(isAggregatedClusterPin({
      daily_save_velocity: dailyVel ?? 0,
      delta_repins_24h: rawDeltaRepins ?? 0,
      save_count: p.save_count ?? 0,
      repin_count: p.repin_count
    }) ? { is_aggregated_cluster: true } : {}),
    ...(effective24hGain !== dailyVel ? { effective_24h_gain: effective24hGain } : {}),
    ...(pinAgeDays != null ? { pin_age_days: pinAgeDays } : {}),
    ...(p.is_fresh_14d ? { is_fresh_14d: true } : {}),
    ...(isDomainless ? { is_domainless_viral: true } : {}),
    creation_method: creationMethod,
    ...(kwId !== null ? { keyword_id: kwId } : {}),
    ...(kwText ? { keyword_text: kwText } : {}),
    ...(kwSlug ? { keyword_slug: kwSlug } : {}),
    rank_position: authRank,
    ...(guestRank !== null ? { guest_rank_position: guestRank } : {}),
    ...((isVaultSurge || isDisplaced) && lastKnownRank !== null ? { last_known_rank: lastKnownRank } : {}),
    ...(cleanFolders.length > 0 ? { campaigns: cleanFolders.slice(0, 3), campaigns_count: cleanFolders.length } : {}),
    ...(discoverySurface ? { discovery_surface: discoverySurface } : {}),
    ...(isVaultSurge ? { is_vault_surge: true } : {}),
    ...(isDisplaced ? { is_displaced: true } : {}),
    ...(overlapCount > 1 ? { overlap_count: overlapCount } : {}),
    ...(rankClimb !== 0 ? { rank_climb_24h: rankClimb } : {})
  };
  p._summary = summary;
  return summary;
}

/**
 * Partitions sorted active pins into Breakout Pins (top 250), Fresh Rockets (14d),
 * and Vault Surges, while counting domainless viral and vault surge totals for KPIs.
 */
export function buildBreakoutAndSurgeFeeds({ allActivePins, paPinsList }) {
  const seenBreakoutIds = new Set();
  const seenCreativeKeys = new Set();
  const breakoutPinsTop250 = [];

  const hydratedPins = [];
  const day1ActivePins = [];
  const freshRocketCandidates = [];
  const seenFreshRocketKeys = new Set();
  const vaultSurgeCandidates = [];
  let domainlessViralTotalCount = 0;
  let vaultSurgeTotalCount = 0;

  const pinHasPositiveSaveGain = (p) => Boolean(
    p && (
      (p.effective_24h_gain != null && p.effective_24h_gain > 0) ||
      (p.daily_save_velocity != null && p.daily_save_velocity > 0) ||
      (p.window_saves_gain != null && p.window_saves_gain > 0)
    )
  );

  for (let i = 0; i < allActivePins.length; i++) {
    const p = allActivePins[i];
    if (p.is_repin === true) continue;
    const hasGain = pinHasPositiveSaveGain(p);
    if (p.is_hydrated_int === 1 && hasGain && hydratedPins.length < 500) {
      hydratedPins.push(p);
    } else if (
      p.is_hydrated_int === 1 &&
      p.is_day1 === true &&
      p.sources &&
      (p.sources.includes('active_serp') || p.sources.includes('campaign_tracked')) &&
      day1ActivePins.length < 250
    ) {
      day1ActivePins.push(p);
    }
    if (freshRocketCandidates.length < 100 && p.is_fresh_14d && hasGain) {
      const cKey = getCanonicalCreativeKey(p);
      if (!cKey || !seenFreshRocketKeys.has(cKey)) {
        if (cKey) seenFreshRocketKeys.add(cKey);
        freshRocketCandidates.push(p);
      }
    }
    if (p.is_domainless_viral && (hasGain || (p.save_count || 0) >= 100)) {
      domainlessViralTotalCount++;
    }
    if (p.sources && p.sources.includes('vault_surge') && hasGain) {
      vaultSurgeTotalCount++;
      if (vaultSurgeCandidates.length < 150) {
        vaultSurgeCandidates.push(p);
      }
    }
  }

  for (let i = 0; i < hydratedPins.length; i++) {
    if (breakoutPinsTop250.length >= 250) break;
    const p = hydratedPins[i];
    const cKey = getCanonicalCreativeKey(p);
    if (seenBreakoutIds.has(p.pin_id) || (cKey && seenCreativeKeys.has(cKey))) continue;
    seenBreakoutIds.add(p.pin_id);
    if (cKey) seenCreativeKeys.add(cKey);
    breakoutPinsTop250.push(formatPinSummary(p));
  }
  for (let i = 0; i < paPinsList.length; i++) {
    if (breakoutPinsTop250.length >= 250) break;
    const p = paPinsList[i];
    if (p.is_repin === true || p.is_hydrated_int !== 1 || !pinHasPositiveSaveGain(p)) continue;
    const cKey = getCanonicalCreativeKey(p);
    if (!seenBreakoutIds.has(p.pin_id) && (!cKey || !seenCreativeKeys.has(cKey))) {
      seenBreakoutIds.add(p.pin_id);
      if (cKey) seenCreativeKeys.add(cKey);
      breakoutPinsTop250.push(formatPinSummary(p));
    }
  }
  for (let i = 0; i < day1ActivePins.length; i++) {
    if (breakoutPinsTop250.length >= 250) break;
    const p = day1ActivePins[i];
    const cKey = getCanonicalCreativeKey(p);
    if (seenBreakoutIds.has(p.pin_id) || (cKey && seenCreativeKeys.has(cKey))) continue;
    seenBreakoutIds.add(p.pin_id);
    if (cKey) seenCreativeKeys.add(cKey);
    breakoutPinsTop250.push(formatPinSummary(p));
  }

  const freshRocketPinsTop100 = freshRocketCandidates.slice(0, 100).map(formatPinSummary);
  const vaultSurgePinsFormatted = vaultSurgeCandidates.slice(0, 150).map(formatPinSummary);

  return {
    breakoutPinsTop250,
    freshRocketPinsTop100,
    vaultSurgePinsFormatted,
    domainlessViralTotalCount,
    vaultSurgeTotalCount
  };
}

/**
 * Section 5: Creator Breakouts (Strictly positive growth only + 1-to-1 KPI parity, zero synthetic velocity)
 */
export function buildCreatorBreakouts({ creatorBreakoutRows, minAudience }) {
  const safePositive = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const creatorBreakouts = (Array.isArray(creatorBreakoutRows) ? creatorBreakoutRows : [])
    .filter(cp => {
      const reach = Number(cp.monthly_reach || 0);
      const views = Number(cp.profile_views || 0);
      if (!Number.isFinite(reach) || !Number.isFinite(views) || reach < 0 || views < 0) return false;
      if (minAudience > 0 && reach < minAudience) return false;
      const deltaReach = sanitizeStoredCeilingDelta(reach, cp.effective_delta_reach_24h || cp.delta_reach_24h || 0);
      const deltaViews = sanitizeStoredCeilingDelta(views, cp.effective_delta_views_24h || cp.delta_views_24h || 0);
      const driverPins = Array.isArray(cp.driver_pins) ? cp.driver_pins : [];
      const maxPinVel = driverPins.reduce(
        (max, dp) => Math.max(max, safePositive(dp?.daily_save_velocity), safePositive(dp?.delta_saves_24h)),
        0
      );

      if (!Number.isFinite(deltaReach) || !Number.isFinite(deltaViews)) return false;
      if (deltaReach < 0 || deltaViews < 0) {
        if (deltaReach <= 0 && deltaViews <= 0) return false;
      }
      if (deltaReach <= 0 && deltaViews <= 0 && maxPinVel <= 0) return false;
      return true;
    })
    .map(cp => {
      const reach = Number(cp.monthly_reach || 0);
      const views = Number(cp.profile_views || 0);
      const deltaReach = sanitizeStoredCeilingDelta(reach, cp.effective_delta_reach_24h || cp.delta_reach_24h || 0);
      const deltaViews = sanitizeStoredCeilingDelta(views, cp.effective_delta_views_24h || cp.delta_views_24h || 0);
      const reach7d = sanitizeStoredCeilingDelta(reach, cp.effective_reach_delta_7d || cp.reach_delta_7d || 0);
      const views7d = sanitizeStoredCeilingDelta(views, cp.effective_views_delta_7d || cp.views_delta_7d || 0);
      const totalPins = Number(cp.total_pins || 0);
      const followers = Number(cp.follower_count || 0);

      // Strictly authentic workspace-anchored velocity only (zero synthetic `saves / ageDays` fallback)
      const mappedDriverPins = (Array.isArray(cp.driver_pins) ? cp.driver_pins : [])
        .filter(dp => dp && dp.image_url && typeof dp.image_url === 'string' && dp.image_url.trim().length > 0)
        .map(dp => {
          const saves = Number(dp.save_count || 0);
          const vel = safePositive(dp.daily_save_velocity);
          const dSaves = safePositive(dp.delta_saves_24h);
          const dpDecoded = isWireDecoded(dp);
          return {
            ...dp,
            ...(dp.title != null ? { title: decodeWireTextOnce(dp.title, dpDecoded) } : {}),
            ...(dp.board_name != null ? { board_name: decodeWireTextOnce(dp.board_name, dpDecoded) } : {}),
            image_url: dpDecoded ? toSafePrimitiveString(dp.image_url) : (sanitizeHttpUrl(toSafePrimitiveString(dp.image_url), { allowRelative: false }) || ''),
            ...(dp.destination_url != null ? { destination_url: dpDecoded ? toSafePrimitiveString(dp.destination_url) : (sanitizeDestinationUrl(toSafePrimitiveString(dp.destination_url)) || '') } : {}),
            dossier_url: '/pin/' + encodeURIComponent(dp.pin_id),
            daily_save_velocity: vel > 0 ? vel : dSaves,
            delta_saves_24h: dSaves > 0 ? dSaves : vel,
            save_count: saves,
            repin_count: dp.repin_count != null ? Number(dp.repin_count) : null
          };
        });
      const positiveDriverPins = mappedDriverPins.filter(dp => dp.daily_save_velocity > 0 || dp.delta_saves_24h > 0);
      const rawDriverPins = positiveDriverPins.length > 0 ? positiveDriverPins : mappedDriverPins;

      const maxPinVel = rawDriverPins.reduce((max, dp) => Math.max(max, dp.daily_save_velocity || dp.delta_saves_24h || 0), 0);
      const audiencePerPin = totalPins > 0 ? Math.round(reach / totalPins) : 0;

      const isDavidBreakout = totalPins > 0 && totalPins <= 250 && reach <= 500000 && (deltaReach >= 1000 || deltaViews >= 5000 || maxPinVel >= 20);

      let milestoneTier = 'Emerging';
      if (reach >= 10_000_000) milestoneTier = 'Titan (10M+)';
      else if (reach >= 1_000_000) milestoneTier = 'Whale (1M+)';
      else if (reach >= 250_000) milestoneTier = 'Established (250K+)';
      else if (reach >= 50_000) milestoneTier = 'Growth (50K+)';

      const cpDecoded = isWireDecoded(cp);
      return {
        id: cp.id,
        username: cp.username,
        display_name: decodeWireTextOnce(cp.display_name || cp.username || '', cpDecoded),
        avatar_url: cpDecoded ? toSafePrimitiveString(cp.avatar_url) : (sanitizeHttpUrl(toSafePrimitiveString(cp.avatar_url), { allowRelative: false }) || ''),
        bio: decodeWireTextOnce(cp.bio || '', cpDecoded).slice(0, 120),
        website_url: cpDecoded ? toSafePrimitiveString(cp.website_url) : (sanitizeDestinationUrl(toSafePrimitiveString(cp.website_url)) || ''),
        monthly_reach: reach,
        profile_views: views,
        total_pins: totalPins,
        total_boards: Number(cp.total_boards || 0),
        follower_count: followers,
        effective_delta_reach_24h: deltaReach,
        effective_delta_views_24h: deltaViews,
        reach_delta_7d: reach7d,
        views_delta_7d: views7d,
        delta_pins_24h: Number(cp.delta_pins_24h || 0),
        last_synced_at: cp.last_synced_at,
        audience_per_pin: audiencePerPin,
        is_david_breakout: isDavidBreakout,
        is_david_account: isDavidBreakout,
        milestone_tier: milestoneTier,
        max_pin_velocity: maxPinVel,
        driver_pins: rawDriverPins
      };
    })
    .sort((a, b) => {
      const aReach = a.effective_delta_reach_24h;
      const bReach = b.effective_delta_reach_24h;
      if (bReach !== aReach) return bReach - aReach;
      const aReach7d = a.reach_delta_7d;
      const bReach7d = b.reach_delta_7d;
      if (bReach7d !== aReach7d) return bReach7d - aReach7d;
      if (b.max_pin_velocity !== a.max_pin_velocity) return b.max_pin_velocity - a.max_pin_velocity;
      const aGain = Math.max(a.effective_delta_reach_24h, a.effective_delta_views_24h);
      const bGain = Math.max(b.effective_delta_reach_24h, b.effective_delta_views_24h);
      if (bGain !== aGain) return bGain - aGain;
      return b.monthly_reach - a.monthly_reach;
    })
    .slice(0, 20);

  return {
    creatorBreakouts,
    breakoutCreatorsCount: creatorBreakouts.length
  };
}
