/**
 * src/modules/keywords/folders-crossover-pins.mjs
 *
 * Extracted Dimension A (Multi-Ranking Super-Pins Overlap) + Creative Signature
 * Deduplication for `folders-crossover-builders.mjs` (`< 500 LOC`).
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, extractCanonicalAnnotations } from '../../domain/pin-intelligence-titles.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import {
  isSyntheticPinTitle,
  derivePinTitle,
  normalizeTagLemma,
  STOPWORDS,
  isLinklessVacuumDomain,
  extractAuthenticRowGains,
  parseUtcDateStr,
  resolveCanonicalMediaFormat,
  applyFailClosedPinAnchoring
} from './folders-crossover-helpers.mjs';
import { deduplicateCreativeClusterPins } from './folders-crossover-pin-dedupe.mjs';

function safeNum(v, fallback = 0) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parsePosRankVal(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return (Number.isFinite(n) && n >= 1) ? Math.trunc(n) : null;
}

function minPosRank(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Math.min(a, b);
}

function computeRankingDisplacedOrigin(rk) {
  return deriveDisplacedOrigin({
    is_displaced: true,
    last_known_rank: rk.last_known_rank,
    last_known_guest_rank: rk.last_known_guest_rank,
    auth_last_seen_at: rk._auth_last_seen_at ?? rk.auth_last_seen_at ?? null,
    guest_last_seen_at: rk._guest_last_seen_at ?? rk.guest_last_seen_at ?? null,
    best_auth_rank: rk._best_auth_rank ?? null,
    best_guest_rank: rk._best_guest_rank ?? null,
    guest_seen_count: rk._guest_seen_count ?? null
  });
}

function buildRankingEntry(r, fallback = {}) {
  const isDisplaced = Boolean(r.is_displaced ?? r.is_vault ?? fallback.is_displaced);
  const activeAuth = isDisplaced ? null : parsePosRankVal(r.rank_position);
  const activeGuest = isDisplaced ? null : parsePosRankVal(r.guest_rank_position);
  const lastAuth = parsePosRankVal(r.last_known_rank ?? (isDisplaced ? r.rank_position : null));
  const lastGuest = parsePosRankVal(r.last_known_guest_rank ?? (isDisplaced ? r.guest_rank_position : null));
  const rawPres = typeof r.serp_presence === 'string' ? r.serp_presence.trim().toLowerCase() : '';
  const isGrace = !isDisplaced && activeAuth == null && activeGuest == null && (rawPres === 'grace' || lastAuth != null || lastGuest != null);
  const serpPresence = isDisplaced
    ? (rawPres === 'guest_unresolved' ? 'guest_unresolved' : 'displaced')
    : (isGrace ? 'grace' : (rawPres && rawPres !== 'displaced' && rawPres !== 'grace'
      ? rawPres : (activeAuth != null && activeGuest != null ? 'dual' : (activeAuth != null ? 'auth_only' : (activeGuest != null ? 'guest_only' : null)))));
  const entry = {
    keyword_id: Number(r.keyword_id ?? fallback.keyword_id),
    keyword: r.keyword || r.keyword_text || fallback.keyword || '',
    rank_position: activeAuth,
    guest_rank_position: activeGuest,
    last_known_rank: lastAuth,
    last_known_guest_rank: lastGuest,
    serp_presence: serpPresence,
    is_displaced: isDisplaced,
    displaced_origin: null,
    _auth_last_seen_at: r.auth_last_seen_at ?? null,
    _guest_last_seen_at: r.guest_last_seen_at ?? null,
    _best_auth_rank: r.best_auth_rank ?? null,
    _best_guest_rank: r.best_guest_rank ?? null,
    _guest_seen_count: r.guest_seen_count ?? null
  };
  if (isDisplaced) entry.displaced_origin = computeRankingDisplacedOrigin(entry);
  return entry;
}

function demoteRankingToDisplaced(rk) {
  rk.last_known_rank = parsePosRankVal(rk.last_known_rank ?? rk.rank_position);
  rk.last_known_guest_rank = parsePosRankVal(rk.last_known_guest_rank ?? rk.guest_rank_position);
  rk.rank_position = null;
  rk.guest_rank_position = null;
  rk.serp_presence = 'displaced';
  rk.is_displaced = true;
  rk.displaced_origin = computeRankingDisplacedOrigin(rk);
}

function effectiveRankingSortPos(r) {
  if (r.is_displaced) return minPosRank(r.last_known_rank, r.last_known_guest_rank);
  return minPosRank(r.rank_position, r.guest_rank_position) ?? minPosRank(r.last_known_rank, r.last_known_guest_rank);
}

function isRetainedRanking(r) {
  return Boolean(r.is_displaced || r.rank_position != null || r.guest_rank_position != null || r.serp_presence === 'grace' || r.last_known_rank != null || r.last_known_guest_rank != null);
}

function parseRowRankings(row) {
  if (Array.isArray(row.rankings) && row.rankings.length > 0) {
    return row.rankings.map((r) => buildRankingEntry(r)).filter(isRetainedRanking);
  }
  const entry = buildRankingEntry(row, { keyword_id: row.keyword_id, keyword: row.keyword_text });
  return isRetainedRanking(entry) ? [entry] : [];
}

export function buildNormalizedCatalogPins({
  folder,
  folderKeywords,
  totalKeywords,
  pinRows,
  displacedRows,
  repinWindowRows,
  repinWindowDegraded = false,
  todayUtcDate = null
}) {
  const combinedCatalogRows = [...pinRows, ...displacedRows];
  const pinMap = new Map();
  const nowMs = Date.now();
  const folderCreatedMs = folder.created_at ? new Date(folder.created_at).getTime() : null;

  for (const row of combinedCatalogRows) {
    const pid = String(row.pin_id).trim();
    if (!pid) continue;

    const rowRankings = parseRowRankings(row);
    const rowSurfaces = Array.isArray(row.surfaces) ? row.surfaces.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [];
    const rowTrackedSources = Array.isArray(row.tracked_sources) ? row.tracked_sources.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [];
    const rowIsNewbornTracked = Boolean(row.is_newborn_tracked || rowTrackedSources.includes('newborn') || rowSurfaces.includes('newborn'));
    const rowIsTrackedPin = Boolean(row.is_tracked_pin || rowIsNewbornTracked || rowTrackedSources.length > 0 || rowSurfaces.some((s) => s === 'newborn' || s === 'related' || s === 'tracked'));
    const rowNewbornSeedQuery = row.newborn_seed_query ? decodeHtmlEntities(String(row.newborn_seed_query).trim()) : null;
    const rowCreatorSourceRef = row.creator_source_ref ? String(row.creator_source_ref).trim().replace(/^@+/, '') : null;
    const rowRelatedSourceRef = row.related_source_ref ? String(row.related_source_ref).trim() : null;
    if (rowRankings.length === 0 && !rowIsTrackedPin && rowSurfaces.length === 0) continue;

    const meta = typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {};
    const rawVisualAnnotations = Array.isArray(row.visual_annotations) && row.visual_annotations.length > 0
      ? row.visual_annotations
      : (Array.isArray(meta.visual_annotations) ? meta.visual_annotations : []);
    const rowVisualAnnotations = sanitizeVisualAnnotationsWire(rawVisualAnnotations);

    const pinCreatedMs = row.created_at_pinterest ? new Date(row.created_at_pinterest).getTime() : null;
    const pinAgeDays = (pinCreatedMs && !isNaN(pinCreatedMs)) ? Math.max(0, Math.floor((nowMs - pinCreatedMs) / 86400000)) : null;

    const firstSeenMs = row.pin_first_seen_at ? new Date(row.pin_first_seen_at).getTime() : null;
    const hasAuthenticFirstSeen = Boolean(firstSeenMs && !isNaN(firstSeenMs));
    const folderAddedMs = row.folder_added_at ? new Date(row.folder_added_at).getTime() : folderCreatedMs;
    const rawTenureMs = hasAuthenticFirstSeen ? firstSeenMs : folderAddedMs;
    const folderAgeDays = (rawTenureMs && !isNaN(rawTenureMs)) ? Math.max(0, Math.floor((nowMs - rawTenureMs) / 86400000)) : null;

    const vel = safeNum(row.daily_save_velocity, null);
    const rowSaves = safeNum(row.save_count ?? meta.raw_saves, null);
    const rowRepins = safeNum(row.repin_count, null);
    const rowComments = safeNum(row.comment_count, null);
    const rowGains = extractAuthenticRowGains(row, safeNum);
    const delta24h = (rowGains.gains_24h != null) ? rowGains.gains_24h : vel;
    const rowDeltaRepins24h = safeNum(row.delta_repins_24h, null);
    const rowWsAnchorDate = parseUtcDateStr(row.ws_anchor_date || row.pin_first_seen_at);
    const rowFirstDiscoveredAt = row.first_discovered_at || meta.first_discovered_at || null;
    const rowIsLinkless = row.is_linkless === true;
    const rowIsDeleted = Boolean(row.is_deleted === true || isPinTombstoned(row) || isPinTombstoned(meta));
    const rowDeletedStatus = row.deleted_status || meta.deleted_status || (rowIsDeleted ? 'archived_404' : null);

    if (!pinMap.has(pid)) {
      const pinner = meta.pinner || {};
      const candidateRawTitle = decodeHtmlEntities(String(row.title || meta.title || '').trim());
      const authenticTitle = !isSyntheticPinTitle(candidateRawTitle) ? candidateRawTitle : '';
      const resolvedDomain = rowIsLinkless ? '' : (row.domain || meta.domain || '');
      const safeImageUrl = sanitizeHttpUrl(String(row.image_url || meta.image_url || ''));
      pinMap.set(pid, {
        pin_id: pid, _raw_title: authenticTitle, title: authenticTitle,
        image_signature: row.image_signature || meta.image_signature || null,
        is_repin: row.is_repin === true, surfaces: rowSurfaces,
        is_deleted: rowIsDeleted, deleted_status: rowDeletedStatus,
        seo_title: decodeHtmlEntities(row.seo_title || meta.seo_title || ''),
        image_url: safeImageUrl,
        domain: resolvedDomain, is_linkless: rowIsLinkless || isLinklessVacuumDomain(resolvedDomain),
        destination_url: sanitizeHttpUrl(String(row.destination_url || meta.destination_url || '')),
        save_count: rowSaves,
        board_name: decodeHtmlEntities(row.board_name || meta.board_name || ''),
        visual_annotations: rowVisualAnnotations, dominant_color: row.dominant_color || meta.dominant_color || null,
        created_at_pinterest: row.created_at_pinterest || meta.created_at_pinterest || null,
        pin_first_seen_at: hasAuthenticFirstSeen ? row.pin_first_seen_at : null,
        _ws_anchor_date: rowWsAnchorDate, _first_discovered_at: rowFirstDiscoveredAt,
        tenure_source: hasAuthenticFirstSeen ? 'first_seen' : (folderAgeDays != null ? 'keyword_added' : null),
        alt_text: decodeHtmlEntities(row.alt_text || meta.alt_text || ''),
        description: decodeHtmlEntities(row.description || meta.description || ''),
        aspect_ratio: row.aspect_ratio || meta.aspect_ratio || '2:3',
        creation_method: row.creation_method || meta.creation_method || null,
        repin_count: rowRepins, comment_count: rowComments,
        daily_save_velocity: vel, effective_velocity: vel, is_day1_blocked: Boolean(row.is_day1_blocked),
        velocity_source: (vel != null && vel > 0) ? 'saves' : ((rowDeltaRepins24h != null && rowDeltaRepins24h > 0) ? 'repins' : 'saves'),
        creator_username: row.creator_username || pinner.username || '',
        creator_name: decodeHtmlEntities(pinner.full_name || row.creator_username || ''),
        format: resolveCanonicalMediaFormat(row, meta),
        crawled_at: row.crawled_at, pin_age_days: pinAgeDays, folder_age_days: folderAgeDays,
        delta_saves_24h: delta24h, delta_repins_24h: rowDeltaRepins24h,
        daily_repin_velocity: safeNum(row.daily_repin_velocity, null),
        gains_3d: rowGains.gains_3d, repins_gains_3d: null,
        is_tracked_pin: rowIsTrackedPin, tracked_sources: rowTrackedSources, is_newborn_tracked: rowIsNewbornTracked,
        newborn_seed_query: rowNewbornSeedQuery, creator_source_ref: rowCreatorSourceRef, related_source_ref: rowRelatedSourceRef,
        rankings: []
      });
    } else {
      const existingPin = pinMap.get(pid);
      if (rowIsDeleted) {
        existingPin.is_deleted = true;
        if (!existingPin.deleted_status && rowDeletedStatus) existingPin.deleted_status = rowDeletedStatus;
      }
      if (rowIsTrackedPin) existingPin.is_tracked_pin = true;
      if (rowIsNewbornTracked) existingPin.is_newborn_tracked = true;
      if (!existingPin.newborn_seed_query && rowNewbornSeedQuery) existingPin.newborn_seed_query = rowNewbornSeedQuery;
      if (!existingPin.creator_source_ref && rowCreatorSourceRef) existingPin.creator_source_ref = rowCreatorSourceRef;
      if (!existingPin.related_source_ref && rowRelatedSourceRef) existingPin.related_source_ref = rowRelatedSourceRef;
      if (rowSurfaces.length > 0) existingPin.surfaces = Array.from(new Set([...(existingPin.surfaces || []), ...rowSurfaces]));
      if (rowTrackedSources.length > 0) existingPin.tracked_sources = Array.from(new Set([...(existingPin.tracked_sources || []), ...rowTrackedSources]));
      const incomingTitle = decodeHtmlEntities(String(row.title || meta.title || '').trim());
      if (!existingPin._raw_title && !isSyntheticPinTitle(incomingTitle)) { existingPin._raw_title = incomingTitle; existingPin.title = incomingTitle; }
      if (!existingPin.seo_title && (row.seo_title || meta.seo_title)) existingPin.seo_title = decodeHtmlEntities(row.seo_title || meta.seo_title);
      if (!existingPin.image_url && (row.image_url || meta.image_url)) existingPin.image_url = sanitizeHttpUrl(String(row.image_url || meta.image_url || ''));
      if (!existingPin.destination_url && (row.destination_url || meta.destination_url)) existingPin.destination_url = sanitizeHttpUrl(String(row.destination_url || meta.destination_url || ''));
      if (!existingPin.board_name && (row.board_name || meta.board_name)) existingPin.board_name = decodeHtmlEntities(row.board_name || meta.board_name);
      if (!existingPin.alt_text && (row.alt_text || meta.alt_text)) existingPin.alt_text = decodeHtmlEntities(row.alt_text || meta.alt_text);
      if (!existingPin.description && (row.description || meta.description)) existingPin.description = decodeHtmlEntities(row.description || meta.description);
      const incomingColor = row.dominant_color || meta.dominant_color || null;
      if (incomingColor && (!existingPin.dominant_color || existingPin.dominant_color === '#888888' || existingPin.dominant_color === '#000000' || existingPin.dominant_color === '#1e1e24')) {
        existingPin.dominant_color = incomingColor;
      }
      if (rowSaves != null && ((!row.is_displaced && rowSaves > 0) || existingPin.save_count == null || (existingPin.save_count === 0 && rowSaves > 0))) existingPin.save_count = rowSaves;
      if (rowRepins != null && ((!row.is_displaced && rowRepins > 0) || existingPin.repin_count == null || (existingPin.repin_count === 0 && rowRepins > 0))) existingPin.repin_count = rowRepins;
      if (rowComments != null) existingPin.comment_count = existingPin.comment_count == null ? rowComments : Math.max(existingPin.comment_count, rowComments);

      const existingCrawlMs = existingPin.crawled_at ? new Date(existingPin.crawled_at).getTime() : 0;
      const rowCrawlMs = row.crawled_at ? new Date(row.crawled_at).getTime() : 0;
      if (rowCrawlMs > existingCrawlMs && row.crawled_at) {
        existingPin.crawled_at = row.crawled_at;
        existingPin.daily_save_velocity = vel;
        existingPin.delta_saves_24h = delta24h;
        existingPin.delta_repins_24h = rowDeltaRepins24h;
        existingPin.effective_velocity = vel;
        existingPin.velocity_source = (vel != null && vel > 0) ? 'saves' : ((rowDeltaRepins24h != null && rowDeltaRepins24h > 0) ? 'repins' : 'saves');
      } else if (existingCrawlMs === 0 || rowCrawlMs === existingCrawlMs) {
        if (existingPin.daily_save_velocity == null || existingPin.daily_save_velocity === 0 || (vel != null && vel > 0 && vel !== existingPin.daily_save_velocity)) {
          existingPin.daily_save_velocity = vel;
          existingPin.delta_saves_24h = delta24h;
        }
        if (rowDeltaRepins24h != null && (existingPin.delta_repins_24h == null || rowDeltaRepins24h > existingPin.delta_repins_24h)) {
          existingPin.delta_repins_24h = rowDeltaRepins24h;
        }
        if (row.daily_repin_velocity != null && (existingPin.daily_repin_velocity == null || Number(row.daily_repin_velocity) > Number(existingPin.daily_repin_velocity))) {
          existingPin.daily_repin_velocity = safeNum(row.daily_repin_velocity, null);
        }
        existingPin.effective_velocity = existingPin.daily_save_velocity;
        existingPin.velocity_source = 'saves';
      }
      if (rowWsAnchorDate && (!existingPin._ws_anchor_date || rowWsAnchorDate < existingPin._ws_anchor_date)) {
        existingPin._ws_anchor_date = rowWsAnchorDate;
      }
      if (rowFirstDiscoveredAt && !existingPin._first_discovered_at) {
        existingPin._first_discovered_at = rowFirstDiscoveredAt;
      }
      if (rowGains.gains_3d != null && (existingPin.gains_3d == null || rowGains.gains_3d > existingPin.gains_3d)) existingPin.gains_3d = rowGains.gains_3d;

      if (!existingPin.created_at_pinterest && row.created_at_pinterest) {
        existingPin.created_at_pinterest = row.created_at_pinterest;
        existingPin.pin_age_days = pinAgeDays;
      }
      if (hasAuthenticFirstSeen && (!existingPin.pin_first_seen_at || new Date(row.pin_first_seen_at).getTime() < new Date(existingPin.pin_first_seen_at).getTime())) {
        existingPin.pin_first_seen_at = row.pin_first_seen_at;
        existingPin.tenure_source = 'first_seen';
        existingPin.folder_age_days = folderAgeDays;
      } else if (!existingPin.pin_first_seen_at && folderAgeDays != null && (existingPin.folder_age_days == null || folderAgeDays > existingPin.folder_age_days)) {
        existingPin.folder_age_days = folderAgeDays;
      }
      if (!existingPin.creator_username && row.creator_username) existingPin.creator_username = row.creator_username;
      if (rowVisualAnnotations.length > existingPin.visual_annotations.length) existingPin.visual_annotations = rowVisualAnnotations;
    }

    const pinRecord = pinMap.get(pid);
    for (const rk of rowRankings) {
      const existingRk = pinRecord.rankings.find((r) => r.keyword_id === rk.keyword_id);
      if (!existingRk) pinRecord.rankings.push(rk);
      else if (existingRk.is_displaced && !rk.is_displaced) Object.assign(existingRk, rk);
      else if (existingRk.is_displaced === rk.is_displaced) {
        existingRk.rank_position = minPosRank(existingRk.rank_position, rk.rank_position);
        existingRk.guest_rank_position = minPosRank(existingRk.guest_rank_position, rk.guest_rank_position);
        existingRk.last_known_rank = minPosRank(existingRk.last_known_rank, rk.last_known_rank);
        existingRk.last_known_guest_rank = minPosRank(existingRk.last_known_guest_rank, rk.last_known_guest_rank);
        if (!existingRk.is_displaced) {
          if (existingRk.rank_position != null || existingRk.guest_rank_position != null) {
            existingRk.serp_presence = (existingRk.rank_position != null && existingRk.guest_rank_position != null) ? 'dual' : (existingRk.rank_position != null ? 'auth_only' : 'guest_only');
          } else if (rk.serp_presence === 'grace') existingRk.serp_presence = 'grace';
        }
        if (!existingRk._auth_last_seen_at && rk._auth_last_seen_at) existingRk._auth_last_seen_at = rk._auth_last_seen_at;
        if (!existingRk._guest_last_seen_at && rk._guest_last_seen_at) existingRk._guest_last_seen_at = rk._guest_last_seen_at;
        if (existingRk.is_displaced) existingRk.displaced_origin = computeRankingDisplacedOrigin(existingRk);
      }
    }
  }

  const allPins = Array.from(pinMap.values());
  const primaryKeyword = folderKeywords[0]?.keyword || folder.name || 'Topic Cluster';

  const hasPerPinRepins = Array.isArray(repinWindowRows) && repinWindowRows.some((r) => r && r.pin_id != null);
  const repinByPinMap = new Map();
  if (hasPerPinRepins) {
    for (const rr of repinWindowRows) {
      if (rr && rr.pin_id != null) repinByPinMap.set(String(rr.pin_id).trim(), rr);
    }
  }

  const safeTotalKeywords = Math.max(1, Number(totalKeywords) || 0);
  const todayStr = parseUtcDateStr(todayUtcDate) || new Date(nowMs).toISOString().slice(0, 10);
  for (const p of allPins) {
    if (p.is_deleted === true && p.rankings.length > 0) {
      for (const rk of p.rankings) demoteRankingToDisplaced(rk);
    }
    p.has_active_rank = !p.is_deleted && p.rankings.some((r) => !r.is_displaced);
    p.has_vault_rank = p.rankings.some((r) => r.is_displaced) || (Boolean(p.is_deleted) && p.rankings.length > 0);
    const provenanceSources = [];
    if (p.has_active_rank) provenanceSources.push('organic_serp');
    if (p.has_vault_rank) provenanceSources.push('vault');
    if (p.is_newborn_tracked || (p.tracked_sources || []).includes('newborn')) provenanceSources.push('newborn');
    if ((p.tracked_sources || []).includes('related')) provenanceSources.push('related');
    if ((p.tracked_sources || []).includes('search') || (p.tracked_sources || []).includes('manual')) provenanceSources.push('manual');
    p.provenance_sources = provenanceSources;
    const derivedSurfaces = new Set(Array.isArray(p.surfaces) ? p.surfaces : []);
    if (p.has_active_rank) derivedSurfaces.add('active_serp');
    if (p.has_vault_rank) derivedSurfaces.add('displaced_vault');
    if (p.is_newborn_tracked || (p.tracked_sources || []).includes('newborn')) derivedSurfaces.add('newborn');
    if ((p.tracked_sources || []).includes('related')) derivedSurfaces.add('related');
    if ((p.tracked_sources || []).includes('search') || (p.tracked_sources || []).includes('manual')) derivedSurfaces.add('tracked');
    p.surfaces = Array.from(derivedSurfaces);
    p.can_remove_tracked = Boolean(!p.has_active_rank && (p.has_vault_rank || p.is_tracked_pin || p.is_newborn_tracked || (p.tracked_sources && p.tracked_sources.length > 0) || p.surfaces.some((s) => s !== 'active_serp')));
    p.overlap_count = p.rankings.length;
    p.overlap_percentage = totalKeywords > 0 ? Math.round((p.overlap_count / safeTotalKeywords) * 100) : 0;
    const numericRanks = p.rankings.map(effectiveRankingSortPos).filter((r) => r != null && Number.isFinite(r) && r >= 1);
    p.min_rank = numericRanks.length > 0 ? Math.min(...numericRanks) : null;
    p.avg_rank = numericRanks.length > 0 ? Number((numericRanks.reduce((sum, r) => sum + r, 0) / numericRanks.length).toFixed(1)) : null;
    const rankTier = (r) => (r.is_displaced ? 2 : (r.rank_position != null || r.guest_rank_position != null ? 0 : 1));
    p.rankings.sort((a, b) => (rankTier(a) - rankTier(b)) || ((effectiveRankingSortPos(a) ?? Number.MAX_SAFE_INTEGER) - (effectiveRankingSortPos(b) ?? Number.MAX_SAFE_INTEGER)));

    if (p.pin_age_days == null && p.created_at_pinterest) {
      const pinCreatedMs = new Date(p.created_at_pinterest).getTime();
      if (!isNaN(pinCreatedMs)) p.pin_age_days = Math.max(0, Math.floor((nowMs - pinCreatedMs) / 86400000));
    }
    if (p.pin_age_days != null && p.folder_age_days != null && p.folder_age_days > p.pin_age_days) {
      if (p.tenure_source === 'first_seen') p.folder_age_days = p.pin_age_days;
      else { p.folder_age_days = null; p.tenure_source = null; }
    }
    const rr = hasPerPinRepins ? repinByPinMap.get(p.pin_id) : null;
    applyFailClosedPinAnchoring(p, { rr, repinWindowDegraded, todayStr, safeNum });
    if (p.is_deleted === true) {
      if (p.rankings.length > 0) {
        for (const rk of p.rankings) demoteRankingToDisplaced(rk);
      }
      p.has_active_rank = false;
      p.has_vault_rank = p.rankings.length > 0;
      p.can_remove_tracked = Boolean(p.is_tracked_pin || p.is_newborn_tracked || (p.tracked_sources && p.tracked_sources.length > 0));
    }
    for (const rk of p.rankings) {
      for (const k of ['_auth_last_seen_at', '_guest_last_seen_at', '_best_auth_rank', '_best_guest_rank', '_guest_seen_count']) delete rk[k];
    }
    delete p.gains_7d;
    delete p.repins_gains_7d;
    if (!p.aspect_ratio) p.aspect_ratio = '2:3';
    if (!p.title || isSyntheticPinTitle(p.title)) {
      const pinKw = p.rankings[0]?.keyword || primaryKeyword;
      p.title = derivePinTitle(p._raw_title || '', p.destination_url || p.domain || '', pinKw, p.board_name || '', p.visual_annotations || [], p.description || '', p.alt_text || '', p.seo_title || '');
    }
    delete p._raw_title;

    const rawTags = new Set();
    const canonicalTags = extractCanonicalAnnotations(p.visual_annotations, { lemmatizeDedupe: true, titleCase: false, limit: MAX_VISUAL_ANNOTATION_TAGS });
    for (const rawTag of canonicalTags) {
      if (rawTag && rawTag.length >= 3 && !STOPWORDS.has(rawTag)) {
        const lemma = normalizeTagLemma(rawTag);
        if (lemma && lemma.length >= 3 && !STOPWORDS.has(lemma)) rawTags.add(lemma);
      }
    }
    p._canonical_tags = Array.from(rawTags);
  }

  const uniqueCreativePins = deduplicateCreativeClusterPins(allPins);
  return { allPins, uniqueCreativePins, hasPerPinRepins };
}
