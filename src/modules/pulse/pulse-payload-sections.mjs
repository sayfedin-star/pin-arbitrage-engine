/**
 * Global 24-Hour Algorithmic Pulse Pin Summaries, Breakout Feeds & Creator Breakouts (`< 500 LOC`)
 * Extracted from src/modules/pulse/pulse-payload-builder.mjs
 *
 * Pure module depending only on domain/pin-intelligence.mjs, domain/normalizers.mjs,
 * core/pinterest/pins.mjs, and ./pulse-normalizers.mjs.
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isAggregatedClusterPin } from '../../domain/pin-intelligence.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import {
  fastParseIsoDateMs,
  getCanonicalCreativeKey,
  isPlaceholderColor
} from './pulse-normalizers.mjs';

/**
 * Formats compact pin summary preserving 100% of Pulse UI & Blueprint fields (< 900 KB wire budget).
 * Memoized on p._summary [Wave 5A Wire-Budget Optimization]
 */
export function formatPinSummary(p) {
  if (p._summary) return p._summary;
  const cleanAnns = p.cleanAnnotations || [];
  const annStrings = (cleanAnns.length > 4 ? cleanAnns.slice(0, 4) : cleanAnns)
    .map(a => (typeof a === 'string' ? a : (a.display || a.norm || '')))
    .filter(Boolean);
  const effectiveSaves24h = (p.daily_save_velocity > p.delta_saves_24h) ? p.daily_save_velocity : p.delta_saves_24h;
  const effectiveRepins24h = (p.delta_repins_24h > 0) ? p.delta_repins_24h : 0;
  const effective24hGain = Number.isFinite(p.effective_24h_gain)
    ? p.effective_24h_gain
    : (effectiveSaves24h > effectiveRepins24h ? effectiveSaves24h : effectiveRepins24h);

  const already = isWireDecoded(p);
  const sanitizedDest = already ? toSafePrimitiveString(p.destination_url) : (sanitizeDestinationUrl(toSafePrimitiveString(p.destination_url)) || '');
  const domLower = toSafePrimitiveString(p.domain).trim().toLowerCase();
  const isDomainless = Boolean(
    !domLower ||
    domLower === 'uploaded by user' ||
    domLower === 'uploaded-by-user' ||
    domLower === 'organic' ||
    domLower.includes('pinterest.') ||
    !sanitizedDest
  );

  const primaryKw = (p.keywords && p.keywords[0]) ? p.keywords[0] : null;
  const kwText = decodeWireTextOnce(p.keyword_text || primaryKw?.keyword_text || '', already || isWireDecoded(primaryKw));
  const kwId = primaryKw?.keyword_id ?? (p.keyword_id ?? null);
  const rankPosition = primaryKw?.rank_position ?? p.best_rank ?? null;
  const isVaultSurge = Boolean(p.sources && p.sources.includes('vault_surge'));
  const isDisplaced = Boolean(isVaultSurge || (p.sources && p.sources.includes('displaced')) || p.is_displaced);
  const dailyVel = p.daily_save_velocity > 0 ? p.daily_save_velocity : effectiveSaves24h;
  const winGain = p.window_saves_gain ?? dailyVel;
  const overlapCount = p.overlap_count ?? (p.keywords ? p.keywords.length : 0);
  const rankClimb = p.rank_climb_24h ?? 0;
  const qIdx = sanitizedDest.indexOf('?');
  const cleanDest = isDomainless ? '' : (qIdx > 0 ? sanitizedDest.slice(0, qIdx) : sanitizedDest);
  const rawTitle = decodeWireTextOnce(toSafePrimitiveString(p.title).trim(), already);
  const compactTitle = rawTitle.length > 105 ? `${rawTitle.slice(0, 104)}…` : rawTitle;
  const rawBoard = decodeWireTextOnce(toSafePrimitiveString(p.board_name).trim(), already);
  const compactBoard = rawBoard.length > 48 ? `${rawBoard.slice(0, 47)}…` : rawBoard;

  const summary = {
    pin_id: String(p.pin_id),
    title: compactTitle,
    ...(annStrings.length > 0 ? { visual_annotations: annStrings } : {}),
    ...(p.keywords && p.keywords.length > 1 ? {
      keywords: p.keywords.slice(0, 2).map(k => ({
        keyword_id: k.keyword_id,
        keyword_text: decodeWireTextOnce(k.keyword_text || '', already || isWireDecoded(k)),
        rank: k.rank_position
      }))
    } : {}),
    ...(p.domain ? { domain: p.domain } : {}),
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
    ...(p.delta_saves_24h > 0 && p.delta_saves_24h !== dailyVel ? { delta_saves_24h: p.delta_saves_24h } : {}),
    ...(p.delta_repins_24h > 0 ? { delta_repins_24h: p.delta_repins_24h } : {}),
    ...(isAggregatedClusterPin({
      daily_save_velocity: dailyVel,
      delta_repins_24h: p.delta_repins_24h,
      save_count: p.save_count,
      repin_count: p.repin_count
    }) ? { is_aggregated_cluster: true } : {}),
    ...(effective24hGain !== dailyVel ? { effective_24h_gain: effective24hGain } : {}),
    ...(p.pin_age_days != null ? { pin_age_days: p.pin_age_days } : {}),
    ...(p.is_fresh_14d ? { is_fresh_14d: true } : {}),
    ...(isDomainless ? { is_domainless_viral: true } : {}),
    ...(p.creation_method && p.creation_method !== 'pinterest_platform' ? { creation_method: p.creation_method } : {}),
    ...(kwId != null ? { keyword_id: kwId } : {}),
    ...(kwText ? { keyword_text: kwText } : {}),
    ...(rankPosition != null ? { rank_position: rankPosition } : {}),
    ...(isVaultSurge ? { is_vault_surge: true } : {}),
    ...(isDisplaced ? { is_displaced: true } : {}),
    ...(overlapCount > 1 ? { overlap_count: overlapCount } : {}),
    ...(p.best_rank != null && p.best_rank !== rankPosition ? { best_rank: p.best_rank } : {}),
    ...(rankClimb !== 0 ? { rank_climb_24h: rankClimb } : {})
  };
  p._summary = summary;
  return summary;
}

/**
 * Lightweight Memoized Matrix Pin Summary (for drill-downs & matching pins, 3 compact tag strings)
 */
export function formatMatrixPinSummary(p) {
  if (p._matrixSummary) return p._matrixSummary;
  const cleanAnns = p.cleanAnnotations || [];
  const annStrings = (cleanAnns.length > 3 ? cleanAnns.slice(0, 3) : cleanAnns)
    .map(a => (typeof a === 'string' ? a : (a.display || a.norm || '')))
    .filter(Boolean);
  const effectiveSaves24h = (p.daily_save_velocity > p.delta_saves_24h) ? p.daily_save_velocity : p.delta_saves_24h;
  const dailyVel = p.daily_save_velocity > 0 ? p.daily_save_velocity : effectiveSaves24h;
  const winGain = p.window_saves_gain ?? dailyVel;
  const already = isWireDecoded(p);
  const rawTitle = decodeWireTextOnce(toSafePrimitiveString(p.title).trim(), already);
  const compactTitle = rawTitle.length > 80 ? `${rawTitle.slice(0, 79)}…` : rawTitle;

  const matrixSummary = {
    pin_id: String(p.pin_id),
    title: compactTitle,
    image_url: already ? toSafePrimitiveString(p.image_url) : (sanitizeHttpUrl(toSafePrimitiveString(p.image_url), { allowRelative: false }) || ''),
    ...(p.domain ? { domain: p.domain } : {}),
    save_count: p.save_count,
    ...(p.repin_count > 0 ? { repin_count: p.repin_count } : {}),
    ...(p.url_global_saves > 0 ? { url_global_saves: p.url_global_saves } : {}),
    ...(p.url_leverage_ratio && p.url_leverage_ratio !== 1 ? { url_leverage_ratio: p.url_leverage_ratio } : {}),
    daily_save_velocity: dailyVel,
    ...(winGain !== dailyVel ? { window_saves_gain: winGain } : {}),
    ...(p.delta_repins_24h > 0 ? { delta_repins_24h: p.delta_repins_24h } : {}),
    ...(isAggregatedClusterPin({
      daily_save_velocity: dailyVel,
      delta_repins_24h: p.delta_repins_24h,
      save_count: p.save_count,
      repin_count: p.repin_count
    }) ? { is_aggregated_cluster: true } : {}),
    ...(p.pin_age_days != null ? { pin_age_days: p.pin_age_days } : {}),
    ...(annStrings.length > 0 ? { visual_annotations: annStrings } : {})
  };
  p._matrixSummary = matrixSummary;
  return matrixSummary;
}

/**
 * Partitions sorted active pins into Breakout Pins (top 250), Fresh Rockets (14d),
 * Vault Surges, Vacuum Hijack candidates, and Domainless Viral candidates.
 */
export function buildBreakoutAndSurgeFeeds({ allActivePins, paPinsList }) {
  const seenBreakoutIds = new Set();
  const seenCreativeKeys = new Set();
  const breakoutPinsTop250 = [];

  const hydratedPins = [];
  const skeletonPins = [];
  const freshRocketCandidates = [];
  const seenFreshRocketKeys = new Set();
  const vacuumHijackCandidates = [];
  const domainlessViralCandidates = [];
  const vaultSurgeCandidates = [];
  let domainlessViralTotalCount = 0;
  let vaultSurgeTotalCount = 0;

  for (let i = 0; i < allActivePins.length; i++) {
    const p = allActivePins[i];
    const hasGain = (p.effective_24h_gain > 0 || p.daily_save_velocity > 0 || p.delta_repins_24h > 0 || (p.window_saves_gain || 0) > 0);
    if (p.is_hydrated_int === 1) {
      if ((hasGain || hydratedPins.length < 100) && hydratedPins.length < 500) {
        hydratedPins.push(p);
      }
    } else {
      if (skeletonPins.length < 15) skeletonPins.push(p);
    }
    if (freshRocketCandidates.length < 100 && p.is_fresh_14d && hasGain) {
      const cKey = getCanonicalCreativeKey(p);
      if (!cKey || !seenFreshRocketKeys.has(cKey)) {
        if (cKey) seenFreshRocketKeys.add(cKey);
        freshRocketCandidates.push(p);
      }
    }
    if (vacuumHijackCandidates.length < 25 && p.is_vacuum_hijack_target) {
      vacuumHijackCandidates.push(p);
    }
    if (p.is_domainless_viral && (hasGain || p.save_count >= 100)) {
      domainlessViralTotalCount++;
      if (domainlessViralCandidates.length < 100) {
        domainlessViralCandidates.push(p);
      }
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
    const cKey = getCanonicalCreativeKey(p);
    if (!seenBreakoutIds.has(p.pin_id) && (!cKey || !seenCreativeKeys.has(cKey))) {
      seenBreakoutIds.add(p.pin_id);
      if (cKey) seenCreativeKeys.add(cKey);
      breakoutPinsTop250.push(formatPinSummary(p));
    }
  }
  for (let i = 0; i < skeletonPins.length; i++) {
    if (breakoutPinsTop250.length >= 250) break;
    const p = skeletonPins[i];
    const cKey = getCanonicalCreativeKey(p);
    if (!seenBreakoutIds.has(p.pin_id) && (!cKey || !seenCreativeKeys.has(cKey))) {
      seenBreakoutIds.add(p.pin_id);
      if (cKey) seenCreativeKeys.add(cKey);
      breakoutPinsTop250.push(formatPinSummary(p));
    }
  }

  const freshRocketPinsTop100 = freshRocketCandidates.slice(0, 100).map(formatPinSummary);
  const vaultSurgePinsFormatted = vaultSurgeCandidates.slice(0, 150).map(formatPinSummary);

  return {
    breakoutPinsTop250,
    freshRocketPinsTop100,
    vaultSurgePinsFormatted,
    vacuumHijackCandidates,
    domainlessViralCandidates,
    domainlessViralTotalCount,
    vaultSurgeTotalCount
  };
}

/**
 * Section 5: Creator Breakouts (Strictly positive growth only + David Accounts boundary fix)
 */
export function buildCreatorBreakouts({ creatorBreakoutRows, minAudience, nowMs }) {
  let breakoutCreatorsCount = 0;
  const creatorBreakouts = creatorBreakoutRows
    .filter(cp => {
      const reach = Number(cp.monthly_reach || 0);
      const views = Number(cp.profile_views || 0);
      if (!Number.isFinite(reach) || !Number.isFinite(views) || reach < 0 || views < 0) return false;
      if (minAudience > 0 && reach < minAudience) return false;
      const deltaReach = Number(cp.effective_delta_reach_24h || cp.delta_reach_24h || 0);
      const deltaViews = Number(cp.effective_delta_views_24h || cp.delta_views_24h || 0);
      const driverPins = Array.isArray(cp.driver_pins) ? cp.driver_pins : [];
      const maxPinVel = driverPins.reduce((max, dp) => Math.max(max, Number(dp.daily_save_velocity || dp.delta_saves_24h || 0)), 0);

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
      const deltaReach = Number(cp.effective_delta_reach_24h || cp.delta_reach_24h || 0);
      const deltaViews = Number(cp.effective_delta_views_24h || cp.delta_views_24h || 0);
      const reach7d = Number(cp.effective_reach_delta_7d || cp.reach_delta_7d || 0);
      const views7d = Number(cp.effective_views_delta_7d || cp.views_delta_7d || 0);
      const totalPins = Number(cp.total_pins || 0);
      const followers = Number(cp.follower_count || 0);

      if (deltaReach > 0 || deltaViews > 0) breakoutCreatorsCount++;

      const mappedDriverPins = (Array.isArray(cp.driver_pins) ? cp.driver_pins : [])
        .filter(dp => dp && dp.image_url && typeof dp.image_url === 'string' && dp.image_url.trim().length > 0)
        .map(dp => {
          const saves = Number(dp.save_count || 0);
          let vel = Number(dp.daily_save_velocity || 0);
          let dSaves = Number(dp.delta_saves_24h || 0);
          if (vel <= 0 && dSaves <= 0 && saves > 0 && dp.created_at_pinterest) {
            const createdMs = fastParseIsoDateMs(dp.created_at_pinterest);
            if (Number.isFinite(createdMs) && createdMs < nowMs) {
              const ageDays = Math.max(1, Math.floor((nowMs - createdMs) / 86400000));
              vel = Number((saves / ageDays).toFixed(1));
            }
          }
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
            repin_count: Number(dp.repin_count || 0)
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
    breakoutCreatorsCount
  };
}
