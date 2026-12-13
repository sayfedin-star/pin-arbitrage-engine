/**
 * src/modules/keywords/folders-crossover-pins.mjs
 *
 * Extracted Dimension A (Multi-Ranking Super-Pins Overlap) + Creative Signature
 * Deduplication for `folders-crossover-builders.mjs` (`< 500 LOC`).
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  extractCanonicalAnnotations
} from '../../domain/pin-intelligence.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import {
  isSyntheticPinTitle,
  derivePinTitle,
  normalizeTagLemma,
  STOPWORDS,
  cleanExternalDomain,
  isLinklessVacuumDomain,
  extractAuthenticRowGains,
  parseUtcDateStr,
  resolveCanonicalMediaFormat,
  applyFailClosedPinAnchoring
} from './folders-crossover-helpers.mjs';

function safeNum(v, fallback = 0) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function nullableVelRank(p) {
  const raw = p?.effective_velocity ?? p?.daily_save_velocity;
  if (raw === null || raw === undefined) return -Infinity;
  const n = Number(raw);
  return Number.isFinite(n) ? n : -Infinity;
}

function parseRowRankings(row) {
  const rawRankings = row.rankings;
  if (Array.isArray(rawRankings) && rawRankings.length > 0) {
    return rawRankings
      .map((r) => {
        const isDisplaced = Boolean(r.is_displaced ?? r.is_vault);
        const effRankRaw = r.rank_position ?? r.guest_rank_position ?? r.last_known_rank ?? r.last_known_guest_rank;
        const rawRank = effRankRaw != null && effRankRaw !== '' ? Number(effRankRaw) : null;
        const rankPos = (rawRank != null && Number.isFinite(rawRank) && rawRank >= 1) ? rawRank : null;
        return { keyword_id: Number(r.keyword_id), keyword: r.keyword || r.keyword_text || '', rank_position: rankPos, is_displaced: isDisplaced };
      })
      .filter((r) => r.is_displaced || (r.rank_position != null && r.rank_position >= 1));
  }
  const isDisplaced = Boolean(row.is_displaced);
  const effRowRankRaw = row.rank_position ?? row.guest_rank_position ?? row.last_known_rank ?? row.last_known_guest_rank;
  const rawRank = effRowRankRaw != null && effRowRankRaw !== '' ? Number(effRowRankRaw) : null;
  const rankNum = (rawRank != null && Number.isFinite(rawRank) && rawRank >= 1) ? rawRank : null;
  if (!isDisplaced && rankNum == null) return [];
  return [{ keyword_id: row.keyword_id, keyword: row.keyword_text, rank_position: rankNum, is_displaced: isDisplaced }];
}

function extractVaDedupeKey(va) {
  return String((typeof va === 'object' && va !== null) ? (va.name || va.tag || va.label || va.term || '') : (va || '')).trim().toLowerCase();
}

function deduplicateCreativeClusterPins(pinsList) {
  const sorted = (pinsList || []).slice().sort((a, b) => {
    const aVel = nullableVelRank(a);
    const bVel = nullableVelRank(b);
    if (bVel !== aVel) return bVel - aVel;
    if ((b.save_count || 0) !== (a.save_count || 0)) return (b.save_count || 0) - (a.save_count || 0);
    return (b.overlap_count || 0) - (a.overlap_count || 0);
  });

  const byImg = new Map();
  const byTitleDom = new Map();
  const byLongTitle = new Map();
  const clusterMembers = new Map();
  const uniqueList = [];

  for (const p of sorted) {
    const rawImg = String(p.image_url || '').trim().toLowerCase().split('?')[0];
    const imgSeg = rawImg ? (rawImg.split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '') : '';
    const imgSig = imgSeg.length >= 8 ? `img:${imgSeg}` : '';

    const cleanDom = cleanExternalDomain(p.domain) || String(p.domain || '').toLowerCase().replace(/^www\./, '').trim();
    const normTitle = String(p._raw_title || p.title || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const hasRealTitle = normTitle.length >= 4 && normTitle !== 'untitled' && normTitle !== 'untitled pin' && !isSyntheticPinTitle(normTitle);
    const titleDomSig = (hasRealTitle && cleanDom) ? `td:${normTitle}|${cleanDom}` : '';
    const titleWordCount = hasRealTitle ? normTitle.split(' ').length : 0;
    const longTitleSig = (hasRealTitle && titleWordCount >= 3 && normTitle.length >= 14) ? `lt:${normTitle}` : '';

    const existing = (imgSig && byImg.get(imgSig)) || (titleDomSig && byTitleDom.get(titleDomSig)) || (longTitleSig && byLongTitle.get(longTitleSig)) || null;
    if (existing) {
      existing.repin_clones_count = (existing.repin_clones_count || 0) + 1;
      if (imgSig && !byImg.has(imgSig)) byImg.set(imgSig, existing);
      if (titleDomSig && !byTitleDom.has(titleDomSig)) byTitleDom.set(titleDomSig, existing);
      if (longTitleSig && !byLongTitle.has(longTitleSig)) byLongTitle.set(longTitleSig, existing);

      const seenKw = new Set((existing.rankings || []).map((r) => r.keyword));
      for (const r of (p.rankings || [])) {
        if (r.keyword && !seenKw.has(r.keyword)) { seenKw.add(r.keyword); existing.rankings.push(r); }
      }
      if ((!existing.dominant_color || existing.dominant_color === '#888888' || existing.dominant_color === '#000000') && p.dominant_color && p.dominant_color !== '#888888') {
        existing.dominant_color = p.dominant_color;
      }
      if (Array.isArray(p._canonical_tags) && p._canonical_tags.length > 0) {
        const mergedTags = new Set(existing._canonical_tags || []);
        for (const ct of p._canonical_tags) mergedTags.add(ct);
        existing._canonical_tags = Array.from(mergedTags);
      }
      if (Array.isArray(p.visual_annotations) && p.visual_annotations.length > 0) {
        const nextVa = Array.isArray(existing.visual_annotations) ? existing.visual_annotations.slice() : [];
        const seenVa = new Set(nextVa.map(extractVaDedupeKey).filter(Boolean));
        for (const item of p.visual_annotations) {
          const k = extractVaDedupeKey(item);
          if (k && !seenVa.has(k) && nextVa.length < MAX_VISUAL_ANNOTATION_TAGS) {
            seenVa.add(k);
            nextVa.push(item);
          }
        }
        existing.visual_annotations = nextVa;
      }
      const members = clusterMembers.get(existing);
      if (members) members.push(p);
      continue;
    }

    const cloned = {
      ...p,
      repin_clones_count: 0,
      rankings: Array.isArray(p.rankings) ? p.rankings.slice() : [],
      visual_annotations: Array.isArray(p.visual_annotations) ? p.visual_annotations.slice() : [],
      _canonical_tags: Array.isArray(p._canonical_tags) ? p._canonical_tags.slice() : []
    };
    clusterMembers.set(cloned, [p]);
    if (imgSig) byImg.set(imgSig, cloned);
    if (titleDomSig) byTitleDom.set(titleDomSig, cloned);
    if (longTitleSig) byLongTitle.set(longTitleSig, cloned);
    uniqueList.push(cloned);
  }
  for (const [rep, members] of clusterMembers.entries()) {
    const mergedTags = Array.isArray(rep._canonical_tags) ? rep._canonical_tags : [];
    const mergedVa = Array.isArray(rep.visual_annotations) ? rep.visual_annotations : [];
    for (const member of members) {
      member._canonical_tags = mergedTags.slice();
      if (members.length > 1) member.visual_annotations = mergedVa.slice();
    }
  }
  return uniqueList;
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
    const rowTrackedSources = Array.isArray(row.tracked_sources)
      ? row.tracked_sources.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const rowIsNewbornTracked = Boolean(row.is_newborn_tracked || rowTrackedSources.includes('newborn'));
    const rowIsTrackedPin = Boolean(row.is_tracked_pin || rowIsNewbornTracked || rowTrackedSources.length > 0);
    const rowNewbornSeedQuery = row.newborn_seed_query ? decodeHtmlEntities(String(row.newborn_seed_query).trim()) : null;
    const rowCreatorSourceRef = row.creator_source_ref ? String(row.creator_source_ref).trim().replace(/^@+/, '') : null;
    const rowRelatedSourceRef = row.related_source_ref ? String(row.related_source_ref).trim() : null;
    if (rowRankings.length === 0 && !rowIsTrackedPin) continue;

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
    const rowSaves = safeNum(row.save_count ?? meta.raw_saves ?? 0);
    const rowRepins = safeNum(row.repin_count);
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
        is_deleted: rowIsDeleted, deleted_status: rowDeletedStatus,
        seo_title: decodeHtmlEntities(row.seo_title || meta.seo_title || ''),
        image_url: safeImageUrl,
        domain: resolvedDomain, is_linkless: rowIsLinkless || isLinklessVacuumDomain(resolvedDomain),
        destination_url: sanitizeHttpUrl(String(row.destination_url || meta.destination_url || '')),
        domain_age_days: null, domain_age_years: null, save_count: rowSaves,
        is_vacuum_pin: Boolean(safeImageUrl) && (rowIsLinkless || isLinklessVacuumDomain(resolvedDomain)) && rowSaves >= 100,
        board_name: decodeHtmlEntities(row.board_name || meta.board_name || ''),
        visual_annotations: rowVisualAnnotations, dominant_color: row.dominant_color || meta.dominant_color || null,
        created_at_pinterest: row.created_at_pinterest || meta.created_at_pinterest || null,
        pin_first_seen_at: hasAuthenticFirstSeen ? row.pin_first_seen_at : null,
        _ws_anchor_date: rowWsAnchorDate,
        _first_discovered_at: rowFirstDiscoveredAt,
        tenure_source: hasAuthenticFirstSeen ? 'first_seen' : (folderAgeDays != null ? 'keyword_added' : null),
        alt_text: decodeHtmlEntities(row.alt_text || meta.alt_text || ''),
        description: decodeHtmlEntities(row.description || meta.description || ''),
        aspect_ratio: row.aspect_ratio || meta.aspect_ratio || '2:3',
        creation_method: row.creation_method || meta.creation_method || null,
        repin_count: rowRepins, comment_count: safeNum(row.comment_count),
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
      if (rowTrackedSources.length > 0) existingPin.tracked_sources = Array.from(new Set([...(existingPin.tracked_sources || []), ...rowTrackedSources]));
      const incomingTitle = decodeHtmlEntities(String(row.title || meta.title || '').trim());
      if (!existingPin._raw_title && !isSyntheticPinTitle(incomingTitle)) { existingPin._raw_title = incomingTitle; existingPin.title = incomingTitle; }
      if (!existingPin.seo_title && (row.seo_title || meta.seo_title)) existingPin.seo_title = decodeHtmlEntities(row.seo_title || meta.seo_title);
      if (!existingPin.image_url && (row.image_url || meta.image_url)) {
        existingPin.image_url = sanitizeHttpUrl(String(row.image_url || meta.image_url || ''));
      }
      if (!existingPin.destination_url && (row.destination_url || meta.destination_url)) {
        existingPin.destination_url = sanitizeHttpUrl(String(row.destination_url || meta.destination_url || ''));
      }
      if (!existingPin.board_name && (row.board_name || meta.board_name)) existingPin.board_name = decodeHtmlEntities(row.board_name || meta.board_name);
      if (!existingPin.alt_text && (row.alt_text || meta.alt_text)) existingPin.alt_text = decodeHtmlEntities(row.alt_text || meta.alt_text);
      if (!existingPin.description && (row.description || meta.description)) existingPin.description = decodeHtmlEntities(row.description || meta.description);
      const incomingColor = row.dominant_color || meta.dominant_color || null;
      if (incomingColor && (!existingPin.dominant_color || existingPin.dominant_color === '#888888' || existingPin.dominant_color === '#000000' || existingPin.dominant_color === '#1e1e24')) {
        existingPin.dominant_color = incomingColor;
      }
      if (!row.is_displaced && rowSaves > 0) existingPin.save_count = rowSaves;
      else if (!existingPin.save_count && rowSaves > 0) existingPin.save_count = rowSaves;
      if (!row.is_displaced && rowRepins > 0) existingPin.repin_count = rowRepins;
      else if (!existingPin.repin_count && rowRepins > 0) existingPin.repin_count = rowRepins;
      existingPin.comment_count = Math.max(existingPin.comment_count, safeNum(row.comment_count));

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
      else if (existingRk.is_displaced && !rk.is_displaced) { existingRk.rank_position = rk.rank_position; existingRk.is_displaced = false; }
      else if (existingRk.is_displaced === rk.is_displaced && rk.rank_position != null && (existingRk.rank_position == null || rk.rank_position < existingRk.rank_position)) {
        existingRk.rank_position = rk.rank_position;
      }
    }
  }

  const allPins = Array.from(pinMap.values());
  const primaryKeyword = folderKeywords[0]?.keyword || folder.name || 'Topic Cluster';
  const minSuperOverlap = totalKeywords > 1 ? 2 : 1;
  let vacuumPinsCount = 0;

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
      for (const rk of p.rankings) rk.is_displaced = true;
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
    p.can_remove_tracked = Boolean(!p.has_active_rank && (p.is_tracked_pin || p.is_newborn_tracked || (p.tracked_sources && p.tracked_sources.length > 0)));
    p.overlap_count = p.rankings.length;
    p.overlap_percentage = totalKeywords > 0 ? Math.round((p.overlap_count / safeTotalKeywords) * 100) : 0;
    p.is_super_pin = p.overlap_count >= minSuperOverlap && p.overlap_count >= 1 && p.rankings.every((r) => r.is_displaced || (Number.isFinite(r.rank_position) && r.rank_position >= 1));
    const numericRanks = p.rankings.map((r) => r.rank_position).filter((r) => r != null && Number.isFinite(r) && r >= 1);
    p.min_rank = numericRanks.length > 0 ? Math.min(...numericRanks) : null;
    p.avg_rank = numericRanks.length > 0 ? Number((numericRanks.reduce((sum, r) => sum + r, 0) / numericRanks.length).toFixed(1)) : null;
    p.rankings.sort((a, b) => {
      if (Boolean(a.is_displaced) !== Boolean(b.is_displaced)) return a.is_displaced ? 1 : -1;
      return (a.rank_position ?? Number.MAX_SAFE_INTEGER) - (b.rank_position ?? Number.MAX_SAFE_INTEGER);
    });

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
        for (const rk of p.rankings) rk.is_displaced = true;
      }
      p.has_active_rank = false;
      p.has_vault_rank = p.rankings.length > 0;
      p.can_remove_tracked = Boolean(p.is_tracked_pin || p.is_newborn_tracked || (p.tracked_sources && p.tracked_sources.length > 0));
    }
    for (const w of [5, 7, 10, 15]) {
      delete p[`gains_${w}d`];
      delete p[`repins_gains_${w}d`];
    }
    if (!p.aspect_ratio) p.aspect_ratio = '2:3';
    if (!p.title || isSyntheticPinTitle(p.title)) {
      const pinKw = p.rankings[0]?.keyword || primaryKeyword;
      p.title = derivePinTitle(p._raw_title || '', p.destination_url || p.domain || '', pinKw, p.board_name || '', p.visual_annotations || [], p.description || '', p.alt_text || '', p.seo_title || '');
    }
    delete p._raw_title;

    p.is_vacuum_pin = Boolean(p.image_url) && (p.is_linkless || isLinklessVacuumDomain(p.domain)) && safeNum(p.save_count) >= 100;
    if (p.is_vacuum_pin) vacuumPinsCount++;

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

  const superPins = allPins
    .filter((p) => p.is_super_pin)
    .sort((a, b) => {
      const aVel = nullableVelRank(a);
      const bVel = nullableVelRank(b);
      if (bVel !== aVel) return bVel - aVel;
      if (b.overlap_count !== a.overlap_count) return b.overlap_count - a.overlap_count;
      return (b.save_count || 0) - (a.save_count || 0);
    });

  const topRankedPins = superPins.length > 0
    ? []
    : allPins.slice().sort((a, b) => (nullableVelRank(b) - nullableVelRank(a)) || ((b.save_count || 0) - (a.save_count || 0))).slice(0, 30);

  const uniqueCreativePins = deduplicateCreativeClusterPins(allPins);
  return { allPins, superPins, topRankedPins, uniqueCreativePins, vacuumPinsCount, hasPerPinRepins };
}
