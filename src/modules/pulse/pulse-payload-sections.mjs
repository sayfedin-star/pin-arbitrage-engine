/**
 * Global 24-Hour Algorithmic Pulse Pin Summaries & 3-Lens Breakout Feeds (`< 350 LOC`)
 * Extracted from src/modules/pulse/pulse-payload-builder.mjs
 *
 * Pure module depending only on domain/pin-intelligence.mjs, domain/normalizers.mjs,
 * domain/keyword-slug.mjs, domain/wire-sanitizer.mjs, and ./pulse-normalizers.mjs.
 */

import { parsePositiveRank as posRank } from '../../lib/validators.mjs';
import { clampPgVarchar, stripPgNulAndLoneSurrogates } from '../../domain/pg-payload-guards.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { isAggregatedClusterPin } from '../../domain/pin-intelligence-meta.mjs';
import { PINTEREST_INTERNAL_HOST_RE } from '../../domain/pin-intelligence-domain.mjs';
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

/**
 * Formats compact pin summary preserving 100% of Pulse UI & Blueprint fields (< 900 KB wire budget).
 * Memoized on p._summary [Wave 5A Wire-Budget Optimization]
 */
function formatPinSummary(p) {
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
  const vaultSrc = primaryKw || p;
  const lastKnownRank = posRank(vaultSrc.last_known_rank);
  const lastKnownGuestRank = posRank(vaultSrc.last_known_guest_rank);
  const displacedOrigin = (isVaultSurge || isDisplaced)
    ? (typeof vaultSrc.displaced_origin === 'string'
      ? vaultSrc.displaced_origin
      : deriveDisplacedOrigin({ ...vaultSrc, rank_position: null, guest_rank_position: null, last_known_rank: lastKnownRank, last_known_guest_rank: lastKnownGuestRank, is_displaced: true }))
    : null;
  const dailyVel = (rawDailyVel !== null && rawDailyVel > 0) ? rawDailyVel : effectiveSaves24h;
  const winGain = p.window_saves_gain !== undefined ? safeNullableNum(p.window_saves_gain) : dailyVel;
  const isDay1 = Boolean(p.is_day1 || (dailyVel === null && winGain === null && effective24hGain === null));
  const overlapCount = p.overlap_count ?? sortedKws.length;
  const rankClimb = (p.rank_delta != null && Number.isFinite(Number(p.rank_delta)))
    ? Math.round(Number(p.rank_delta))
    : (p.rank_climb_24h ?? 0);
  const qIdx = sanitizedDest.indexOf('?');
  const cleanDest = isDomainless ? '' : (qIdx > 0 ? sanitizedDest.slice(0, qIdx) : sanitizedDest);
  const rawTitle = stripPgNulAndLoneSurrogates(decodeWireTextOnce(toSafePrimitiveString(p.title).trim(), already));
  const compactTitle = rawTitle.length > 105 ? `${clampPgVarchar(rawTitle, 104)}…` : rawTitle;
  const rawBoard = stripPgNulAndLoneSurrogates(decodeWireTextOnce(toSafePrimitiveString(p.board_name).trim(), already));
  const compactBoard = rawBoard.length > 48 ? `${clampPgVarchar(rawBoard, 47)}…` : rawBoard;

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
        const kDisp = Boolean(k.is_displaced);
        const kWasAuth = kDisp ? posRank(k.last_known_rank) : null;
        const kWasGuest = kDisp ? posRank(k.last_known_guest_rank) : null;
        const kOrigin = kDisp
          ? (typeof k.displaced_origin === 'string'
            ? k.displaced_origin
            : deriveDisplacedOrigin({ ...k, rank_position: null, guest_rank_position: null, last_known_rank: kWasAuth, last_known_guest_rank: kWasGuest, is_displaced: true }))
          : null;
        return {
          keyword_id: kId,
          keyword_text: kText,
          ...(kSlug ? { keyword_slug: kSlug } : {}),
          rank: kAuth,
          ...(kGuest !== null ? { guest_rank_position: kGuest } : {}),
          ...(kWasAuth !== null ? { last_known_rank: kWasAuth } : {}),
          ...(kWasGuest !== null ? { last_known_guest_rank: kWasGuest } : {}),
          ...(kOrigin ? { displaced_origin: kOrigin } : {})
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
    ...(p.is_fresh_30d || (pinAgeDays != null && pinAgeDays <= 30) ? { is_fresh_30d: true } : {}),
    ...(p.is_fresh_14d || (pinAgeDays != null && pinAgeDays <= 14) ? { is_fresh_14d: true } : {}),
    ...(isDomainless ? { is_domainless_viral: true } : {}),
    creation_method: creationMethod,
    ...(kwId !== null ? { keyword_id: kwId } : {}),
    ...(kwText ? { keyword_text: kwText } : {}),
    ...(kwSlug ? { keyword_slug: kwSlug } : {}),
    rank_position: authRank,
    ...(guestRank !== null ? { guest_rank_position: guestRank } : {}),
    ...((isVaultSurge || isDisplaced) && lastKnownRank !== null ? { last_known_rank: lastKnownRank } : {}),
    ...((isVaultSurge || isDisplaced) && lastKnownGuestRank !== null ? { last_known_guest_rank: lastKnownGuestRank } : {}),
    ...((isVaultSurge || isDisplaced) && displacedOrigin ? { displaced_origin: displacedOrigin } : {}),
    ...(cleanFolders.length > 0 ? { campaigns: cleanFolders.slice(0, 3), campaigns_count: cleanFolders.length } : {}),
    ...(discoverySurface ? { discovery_surface: discoverySurface } : {}),
    ...(typeof p.has_creator_studio === 'boolean' ? { has_creator_studio: p.has_creator_studio } : {}),
    ...(p.profile_status ? { profile_status: p.profile_status } : {}),
    is_watchlisted: Boolean(p.is_watchlisted),
    ...(isVaultSurge ? { is_vault_surge: true } : {}),
    ...(isDisplaced ? { is_displaced: true } : {}),
    ...(overlapCount > 1 ? { overlap_count: overlapCount } : {}),
    ...(rankClimb !== 0 ? { rank_climb_24h: rankClimb } : {})
  };
  p._summary = summary;
  return summary;
}

/**
 * Partitions sorted active pins into the 3 pure rising-pin lenses:
 * Breakout Pins (top 250), Fresh Rockets <= 30d (top 100), and Vault Surges (top 150),
 * strictly requiring positive save gains in the active window.
 */
export function buildBreakoutAndSurgeFeeds({ allActivePins, paPinsList = [], windowParam = '24h' }) {
  const seenBreakoutIds = new Set();
  const seenCreativeKeys = new Set();
  const breakoutPinsTop250 = [];

  const hydratedPins = [];
  const freshRocketCandidates = [];
  const seenFreshRocketKeys = new Set();
  const vaultSurgeCandidates = [];
  const seenVaultKeys = new Set();
  let domainlessViralTotalCount = 0;
  let vaultSurgeTotalCount = 0;
  const is3d = String(windowParam || '24h').toLowerCase() === '3d';

  const pinHasPositiveSaveGain = (p) => {
    if (!p) return false;
    if (is3d) {
      const g3 = p.window_saves_gain !== undefined ? p.window_saves_gain : p.gains_3d;
      return g3 != null && g3 > 0;
    }
    return Boolean(
      (p.effective_24h_gain != null && p.effective_24h_gain > 0) ||
      (p.daily_save_velocity != null && p.daily_save_velocity > 0) ||
      (p.window_saves_gain != null && p.window_saves_gain > 0)
    );
  };

  for (let i = 0; i < allActivePins.length; i++) {
    const p = allActivePins[i];
    const hasGain = pinHasPositiveSaveGain(p);
    if (p.is_hydrated_int === 1 && hasGain && hydratedPins.length < 500) {
      hydratedPins.push(p);
    }
    const isFresh30 = Boolean(p.is_fresh_30d || (p.pin_age_days != null && p.pin_age_days <= 30));
    if (p.is_hydrated_int === 1 && freshRocketCandidates.length < 100 && isFresh30 && hasGain) {
      const cKey = getCanonicalCreativeKey(p);
      if (!cKey || !seenFreshRocketKeys.has(cKey)) {
        if (cKey) seenFreshRocketKeys.add(cKey);
        freshRocketCandidates.push(p);
      }
    }
    if (p.is_domainless_viral && hasGain) {
      domainlessViralTotalCount++;
    }
    const isVaultOnly = Boolean(
      p.is_vault_only === true ||
      (p.sources && p.sources.includes('vault_surge') && !p.sources.includes('active_serp')) ||
      (p.is_displaced === true && (!p.sources || !p.sources.includes('active_serp')))
    );
    if (p.is_hydrated_int === 1 && isVaultOnly && hasGain) {
      vaultSurgeTotalCount++;
      if (vaultSurgeCandidates.length < 150) {
        const vKey = getCanonicalCreativeKey(p);
        if (!vKey || !seenVaultKeys.has(vKey)) {
          if (vKey) seenVaultKeys.add(vKey);
          vaultSurgeCandidates.push(p);
        }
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
    if (p.is_hydrated_int !== 1 || !pinHasPositiveSaveGain(p)) continue;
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
    domainlessViralTotalCount,
    vaultSurgeTotalCount
  };
}
