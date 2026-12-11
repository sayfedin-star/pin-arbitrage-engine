/**
 * Global 24-Hour Algorithmic Pulse Normalizers, Comparators & Cross-Table Pin Merger
 * Extracted from src/modules/pulse/service.mjs
 *
 * Pure leaf module within src/modules/pulse/ (depends only on domain/pin-intelligence.mjs).
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  isSyntheticGarbageTitle,
  CORRUPTED_OBJECT_STRING_RE
} from '../../domain/pin-intelligence.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';

export const fastParseIsoDateMs = (val) => {
  if (!val) return NaN;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  if (typeof val !== 'string') return NaN;
  const s = val.trim();
  if (s.length === 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
    const t = Date.UTC(+s.slice(0, 4), (+s.slice(5, 7)) - 1, +s.slice(8, 10));
    if (!Number.isNaN(t)) return t;
  }
  return Date.parse(s);
};

export function getCanonicalCreativeKey(p) {
  if (!p) return '';
  if (p._cKey !== undefined) return p._cKey;
  const t = (p.title || '').trim().toLowerCase();
  const d = (p.domain || '').trim().toLowerCase();
  let key;
  if (t.length >= 8 && d && d !== 'uploaded by user' && !d.includes('pinterest.')) key = `td:${d}:${t}`;
  else if (p.image_url) {
    const url = String(p.image_url);
    const slashIdx = url.lastIndexOf('/');
    key = slashIdx >= 0 ? `img:${url.slice(slashIdx + 1).toLowerCase()}` : `img:${url}`;
  } else key = (t && d) ? `td:${d}:${t}` : `pid:${p.pin_id || ''}`;
  return (p._cKey = key);
}

const cleanAnnotationsCache = new WeakMap();

function extractCleanAnnotations(raw) {
  if (!raw) return [];
  if (typeof raw === 'object' && cleanAnnotationsCache.has(raw)) return cleanAnnotationsCache.get(raw);
  let arr = raw;
  if (typeof arr === 'string' && arr.trim()) {
    try { arr = JSON.parse(arr); } catch (_) { arr = arr.split(',').map(s => s.trim()); }
  }
  if (arr && typeof arr === 'object' && !Array.isArray(arr) && Array.isArray(arr.tags)) arr = arr.tags;
  if (!Array.isArray(arr)) return [];
  if (cleanAnnotationsCache.has(arr)) return cleanAnnotationsCache.get(arr);
  if (arr.length === 0) return [];
  const arrDecoded = isWireDecoded(raw) || isWireDecoded(arr);
  const cacheAndReturn = (list) => {
    markWireDecoded(list);
    cleanAnnotationsCache.set(arr, list);
    if (typeof raw === 'object' && raw !== arr) cleanAnnotationsCache.set(raw, list);
    return list;
  };
  if (typeof arr[0] === 'object' && arr[0]?.norm && arr[0]?.display) {
    const filtered = [];
    for (let i = 0; i < arr.length; i++) {
      const entry = arr[i];
      const itemDec = arrDecoded || isWireDecoded(entry);
      const disp = decodeWireTextOnce(toSafePrimitiveString(entry?.display), itemDec).trim();
      const norm = decodeWireTextOnce(toSafePrimitiveString(entry?.norm), itemDec).trim().toLowerCase();
      if (disp.length >= 2 && norm.length >= 2 && !CORRUPTED_OBJECT_STRING_RE.test(disp) && !CORRUPTED_OBJECT_STRING_RE.test(norm) && norm !== 'object object') {
        filtered.push(markWireDecoded({ norm, display: disp }));
      }
    }
    return cacheAndReturn(filtered);
  }
  const result = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    const rawLabel = typeof item === 'string'
      ? item
      : toSafePrimitiveString(item?.display || item?.name || item?.tag || item?.label || item?.display_label || item?.term || item?.norm || '');
    const label = decodeWireTextOnce(rawLabel, arrDecoded || isWireDecoded(item)).trim();
    if (!label || label.length < 2 || CORRUPTED_OBJECT_STRING_RE.test(label)) continue;
    const norm = label.toLowerCase().replace(/\s+/g, ' ');
    if (!norm || norm.length < 2 || norm === 'object object') continue;
    if (!result.some((r) => r.norm === norm)) result.push(markWireDecoded({ norm, display: label }));
  }
  return cacheAndReturn(result);
}

export function isPlaceholderColor(hex) {
  if (!hex || typeof hex !== 'string') return true;
  const clean = hex.trim().toLowerCase();
  return ['', '#888888', '#1e1e24', '#000000', '#18181b', 'none', 'null', 'undefined'].includes(clean);
}

export const safeNullableNum = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const posRank = (v) => { const n = safeNullableNum(v); return (n != null && n > 0) ? n : null; };
export function sortByRankAsc(a, b) {
  const aA = posRank(a?.rank_position); const bA = posRank(b?.rank_position);
  if (aA !== bA) return aA === null ? 1 : (bA === null ? -1 : aA - bA);
  const aG = posRank(a?.guest_rank_position); const bG = posRank(b?.guest_rank_position);
  if (aG !== bG) return aG === null ? 1 : (bG === null ? -1 : aG - bG);
  const aV = posRank(a?.last_known_rank); const bV = posRank(b?.last_known_rank);
  if (aV !== bV) return aV === null ? 1 : (bV === null ? -1 : aV - bV);
  return 0;
}
function syncPinRankSummary(p) {
  if (p.keywords.length > 1) p.keywords.sort(sortByRankAsc);
  const pk = p.keywords[0] || null;
  if (pk) {
    p.rank_position = pk.rank_position;
    p.prev_rank_position = pk.prev_rank_position;
    p.guest_rank_position = pk.guest_rank_position;
    p.prev_guest_rank_position = pk.prev_guest_rank_position;
    if (pk.last_known_rank != null && (p.last_known_rank == null || pk.last_known_rank < p.last_known_rank)) p.last_known_rank = pk.last_known_rank;
  }
  p.best_rank = p.rank_position ?? p.guest_rank_position ?? p.last_known_rank ?? null;
  p.best_prev_rank = p.rank_position != null ? p.prev_rank_position : (p.guest_rank_position != null ? p.prev_guest_rank_position : null);
  p.rank_delta = (p.rank_position != null && p.prev_rank_position != null)
    ? (p.prev_rank_position - p.rank_position)
    : ((p.guest_rank_position != null && p.prev_guest_rank_position != null) ? (p.prev_guest_rank_position - p.guest_rank_position) : null);
}

/**
 * Inline fast numeric validator (Anti-NaN Shield, Rule 3)
 */
export const fastNum = (v) => {
  if (typeof v === 'number') return (v === v && v !== Infinity && v !== -Infinity) ? v : 0;
  if (!v) return 0;
  const n = +v;
  return (n === n && n !== Infinity && n !== -Infinity) ? n : 0;
};

/**
 * Static module-level comparators for high-frequency sorting (zero closure allocation)
 */
export const SKELETON_REPIN_MIN_THRESHOLD = 15;

const compareNullableDesc = (aVal, bVal) => {
  const aNull = aVal === null || aVal === undefined || !Number.isFinite(aVal);
  const bNull = bVal === null || bVal === undefined || !Number.isFinite(bVal);
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return bVal - aVal;
};

export const activePinSortComparator = (a, b) => {
  const hydDiff = (b?.is_hydrated_int ?? 1) - (a?.is_hydrated_int ?? 1);
  if (hydDiff !== 0) return hydDiff;
  const gainDiff = compareNullableDesc(a?.effective_24h_gain ?? a?.daily_save_velocity, b?.effective_24h_gain ?? b?.daily_save_velocity);
  if (gainDiff !== 0) return gainDiff;
  const velDiff = compareNullableDesc(a?.daily_save_velocity, b?.daily_save_velocity);
  return velDiff !== 0 ? velDiff : (b?.save_count || 0) - (a?.save_count || 0);
};

export function makeActivePinSortComparator(windowParam = '24h') {
  if (String(windowParam || '24h').toLowerCase() === '24h') return activePinSortComparator;
  return (a, b) => {
    const hydDiff = (b?.is_hydrated_int ?? 1) - (a?.is_hydrated_int ?? 1);
    if (hydDiff !== 0) return hydDiff;
    const winDiff = compareNullableDesc(
      a?.window_saves_gain ?? a?.gains_3d ?? a?.effective_24h_gain ?? a?.daily_save_velocity,
      b?.window_saves_gain ?? b?.gains_3d ?? b?.effective_24h_gain ?? b?.daily_save_velocity
    );
    if (winDiff !== 0) return winDiff;
    return activePinSortComparator(a, b);
  };
}

function ratchetDualRanks(target, authRank, prevAuthRank, guestRank, prevGuestRank) {
  if (authRank != null && (target.rank_position == null || authRank < target.rank_position)) {
    target.rank_position = authRank;
    if (prevAuthRank != null) target.prev_rank_position = prevAuthRank;
  } else if (target.prev_rank_position == null && prevAuthRank != null) target.prev_rank_position = prevAuthRank;
  if (guestRank != null && (target.guest_rank_position == null || guestRank < target.guest_rank_position)) {
    target.guest_rank_position = guestRank;
    if (prevGuestRank != null) target.prev_guest_rank_position = prevGuestRank;
  } else if (target.prev_guest_rank_position == null && prevGuestRank != null) target.prev_guest_rank_position = prevGuestRank;
}

function normalizeCreationMethodValue(raw) {
  const s = toSafePrimitiveString(raw).trim();
  return (!s || s.toLowerCase() === 'unhydrated_stub') ? '' : s;
}
function isSpecificCreationMethod(method) {
  const low = String(method || '').trim().toLowerCase();
  return Boolean(low && low !== 'pinterest_platform' && low !== 'unhydrated_stub' && low !== 'scraped');
}
function collectTrackedSources(row) {
  const out = [];
  for (const raw of (Array.isArray(row?.tracked_sources) ? row.tracked_sources : [])) {
    const s = toSafePrimitiveString(raw).trim().toLowerCase();
    if (s && !out.includes(s)) out.push(s);
  }
  const single = toSafePrimitiveString(row?.source_type).trim().toLowerCase();
  if (single && !out.includes(single)) out.push(single);
  return out;
}

/**
 * Merges and ratchets a pin row into pinMap across Active SERP, Displaced Vault, and Creator Viral feeds.
 * Ensures highest save_count, velocities, longest non-synthetic title, alt_text, description, and unioned annotations.
 */
export function mergePinIntoMap(pinMap, row, sourceTag, keywordFoldersMap = null) {
  const pid = String(row.pin_id);

  if (row.created_at_pinterest instanceof Date) {
    row.created_at_pinterest = row.created_at_pinterest.toISOString();
  }

  const rowHydrated = typeof row.is_hydrated === 'boolean'
    ? row.is_hydrated
    : (typeof row.db_is_hydrated === 'boolean' ? row.db_is_hydrated : null);

  const rawSaves = row.save_count ?? row.saves;
  const isNullUnhydratedSaves = (rawSaves === null || rawSaves === undefined || rawSaves === '') && rowHydrated !== true;
  const rowSaves = isNullUnhydratedSaves ? null : ((typeof rawSaves === 'number') ? rawSaves : fastNum(rawSaves));
  const rawRepins = row.repin_count ?? row.repins;
  const rowRepins = (typeof rawRepins === 'number') ? rawRepins : fastNum(rawRepins);
  const rawVel = row.daily_save_velocity ?? row.velocity;
  const rowVel = safeNullableNum(rawVel);
  const rowDeltaSaves = safeNullableNum(row.delta_saves_24h);
  const rawDeltaRepins = safeNullableNum(row.delta_repins_24h);
  let rowDeltaRepins = rawDeltaRepins;
  const rowVelNum = rowVel ?? 0;
  const rowDeltaSavesNum = rowDeltaSaves ?? 0;
  // [INVARIANT: ANTI-HYDRATION-SPIKE-REPINS]
  // Protect against unhydrated 0-repin or skeleton repin baselines jumping to full lifetime repins
  const isSkeletonRepinJump = rowDeltaRepins !== null && (
    (rowRepins >= 15 && rowDeltaRepins >= rowRepins && rowVelNum === 0 && rowDeltaSavesNum === 0) ||
    (
      rowRepins >= 200 &&
      rowDeltaRepins >= 150 &&
      (rowRepins - rowDeltaRepins) <= Math.max(60, rowRepins * 0.05) &&
      rowVelNum < rowDeltaRepins * 0.15 &&
      rowDeltaSavesNum < rowDeltaRepins * 0.15
    )
  );
  if (isSkeletonRepinJump) {
    rowDeltaRepins = 0;
  }

  const rowGains3d = safeNullableNum(row.gains_3d);
  const rowIsDay1 = row.is_day1_blocked === true || (rowVel === null && rowDeltaSaves === null && rowGains3d === null);
  const rowUrlGlobalSaves = (typeof row.url_global_saves === 'number') ? row.url_global_saves : (row.url_global_saves ? fastNum(row.url_global_saves) : 0);

  const rawAnns = row.visual_annotations || row.annotations;
  const rowCleanAnns = (rawAnns && rawAnns.length > 0) ? extractCleanAnnotations(rawAnns) : null;

  const alreadyDecoded = isWireDecoded(row);
  const cleanTitle = decodeWireTextOnce(row.title || '', alreadyDecoded);
  const cleanDestUrl = alreadyDecoded ? toSafePrimitiveString(row.destination_url || row.link || '') : (sanitizeDestinationUrl(toSafePrimitiveString(row.destination_url || row.link || '')) || '');
  const cleanImgUrl = alreadyDecoded ? toSafePrimitiveString(row.image_url || '') : (sanitizeHttpUrl(toSafePrimitiveString(row.image_url || ''), { allowRelative: false }) || '');
  const cleanBoardName = decodeWireTextOnce(row.board_name || '', alreadyDecoded);
  const cleanDesc = decodeWireTextOnce(row.description || '', alreadyDecoded);
  const cleanAlt = decodeWireTextOnce(row.alt_text || '', alreadyDecoded);
  const rowMethod = normalizeCreationMethodValue(row.creation_method);
  const rowTrackedSources = collectTrackedSources(row);
  const rawSurface = toSafePrimitiveString(row.discovery_surface).trim().toLowerCase();
  const rowSurface = (rawSurface === 'newborn' || rawSurface === 'related' || rawSurface === 'vault') ? rawSurface : null;
  const rowSeedKeyword = (!row.keyword_id && (row.keyword_text || row.seed_query))
    ? decodeWireTextOnce(row.keyword_text || row.seed_query || '', alreadyDecoded).trim()
    : '';
  const isVaultRow = sourceTag === 'vault_surge' || row.is_displaced === true;
  const authRank = isVaultRow ? null : posRank(row.rank_position);
  const prevAuthRank = isVaultRow ? null : posRank(row.prev_rank_position);
  const guestRank = isVaultRow ? null : posRank(row.guest_rank_position);
  const prevGuestRank = isVaultRow ? null : posRank(row.prev_guest_rank_position);
  const vaultRank = posRank(row.last_known_rank) ?? posRank(row.last_known_guest_rank);

  let p = pinMap.get(pid);
  if (!p) {
    p = markWireDecoded({
      pin_id: pid, title: cleanTitle, domain: row.domain || '',
      clean_domain: row.clean_domain != null && String(row.clean_domain).trim() ? String(row.clean_domain).trim().toLowerCase() : null,
      is_linkless: typeof row.is_linkless === 'boolean' ? row.is_linkless : null,
      is_repin: row.is_repin === true,
      destination_url: cleanDestUrl, image_url: cleanImgUrl,
      creator_username: row.creator_username || row.account_username || '',
      board_name: cleanBoardName, dominant_color: row.dominant_color || '#888888',
      save_count: rowSaves, repin_count: rowRepins, daily_save_velocity: rowVel,
      delta_saves_24h: rowDeltaSaves, delta_repins_24h: rowDeltaRepins,
      gains_3d: rowGains3d, is_day1_blocked: rowIsDay1,
      url_global_saves: rowUrlGlobalSaves, description: cleanDesc, alt_text: cleanAlt,
      cleanAnnotations: rowCleanAnns || [],
      created_at_pinterest: row.created_at_pinterest || null,
      creation_method: rowMethod || 'pinterest_platform', crawled_at: row.crawled_at || null,
      keywords: [], _kwMap: new Map(), folderList: [], sources: [sourceTag],
      tracked_sources: rowTrackedSources, discovery_surface: rowSurface, seed_keyword_text: rowSeedKeyword,
      db_is_hydrated: rowHydrated,
      rank_position: authRank, prev_rank_position: prevAuthRank,
      guest_rank_position: guestRank, prev_guest_rank_position: prevGuestRank,
      last_known_rank: vaultRank, best_rank: null, best_prev_rank: null, rank_delta: null
    });
    pinMap.set(pid, p);
  } else {
    if (!p.sources.includes(sourceTag)) {
      p.sources.push(sourceTag);
    }
    // Ratchet telemetry
    if (typeof rowHydrated === 'boolean') {
      p.db_is_hydrated = p.db_is_hydrated === true || rowHydrated === true;
    }
    if (rowSaves !== null && (p.save_count === null || rowSaves > p.save_count)) p.save_count = rowSaves;
    if (rowRepins > p.repin_count) p.repin_count = rowRepins;
    if (rowVel !== null && (p.daily_save_velocity === null || rowVel > p.daily_save_velocity)) {
      p.daily_save_velocity = rowVel;
      p.is_day1_blocked = false;
    }
    if (rowDeltaSaves !== null && (p.delta_saves_24h === null || rowDeltaSaves > p.delta_saves_24h)) {
      p.delta_saves_24h = rowDeltaSaves;
      p.is_day1_blocked = false;
    }
    const isPrimaryPin = p.sources.includes('active_serp') || p.sources.includes('vault_surge') || p.sources.includes('campaign_tracked');
    const isIncomingSecondary = sourceTag === 'creator_feed' || sourceTag === 'pinarchive_winner';
    if (rowDeltaRepins !== null && (p.delta_repins_24h === null || rowDeltaRepins > p.delta_repins_24h) && !(isPrimaryPin && isIncomingSecondary)) {
      p.delta_repins_24h = rowDeltaRepins;
    }
    if (rowGains3d !== null && (p.gains_3d === null || rowGains3d > p.gains_3d)) {
      p.gains_3d = rowGains3d;
      p.is_day1_blocked = false;
    }
    if (rowUrlGlobalSaves > p.url_global_saves) p.url_global_saves = rowUrlGlobalSaves;

    // Prefer longest, non-empty, non-synthetic title
    if ((!p.title || isSyntheticGarbageTitle(p.title)) && cleanTitle && !isSyntheticGarbageTitle(cleanTitle)) {
      p.title = cleanTitle;
    } else if (cleanTitle && !isSyntheticGarbageTitle(cleanTitle) && cleanTitle.length > (p.title || '').length) {
      p.title = cleanTitle;
    }

    if (!p.image_url && cleanImgUrl) p.image_url = cleanImgUrl;
    if (!p.domain && row.domain) p.domain = row.domain;
    if (!p.clean_domain && row.clean_domain && String(row.clean_domain).trim()) {
      p.clean_domain = String(row.clean_domain).trim().toLowerCase();
    }
    if (p.is_linkless === null && typeof row.is_linkless === 'boolean') {
      p.is_linkless = row.is_linkless;
    }
    if (row.is_repin === true) p.is_repin = true;
    if (!p.destination_url && cleanDestUrl) p.destination_url = cleanDestUrl;
    if (!p.creator_username && row.creator_username) p.creator_username = row.creator_username;
    if (!p.board_name && cleanBoardName) p.board_name = cleanBoardName;
    if (!p.description && cleanDesc) p.description = cleanDesc;
    else if (cleanDesc && cleanDesc.length > (p.description || '').length) p.description = cleanDesc;
    if (!p.alt_text && cleanAlt) p.alt_text = cleanAlt;
    else if (cleanAlt && cleanAlt.length > (p.alt_text || '').length) p.alt_text = cleanAlt;

    if (p.dominant_color === '#888888' && row.dominant_color && row.dominant_color !== '#888888') {
      p.dominant_color = row.dominant_color;
    }

    if (!p.created_at_pinterest && row.created_at_pinterest) p.created_at_pinterest = row.created_at_pinterest;
    if (p.created_at_pinterest instanceof Date) p.created_at_pinterest = p.created_at_pinterest.toISOString();
    if (rowMethod && (!p.creation_method || (!isSpecificCreationMethod(p.creation_method) && isSpecificCreationMethod(rowMethod)))) p.creation_method = rowMethod;
    if (!Array.isArray(p.tracked_sources)) p.tracked_sources = [];
    for (const ts of rowTrackedSources) { if (!p.tracked_sources.includes(ts)) p.tracked_sources.push(ts); }
    if (!p.discovery_surface && rowSurface) p.discovery_surface = rowSurface;
    if (!p.seed_keyword_text && rowSeedKeyword) p.seed_keyword_text = rowSeedKeyword;

    // Union clean annotations (zero Set allocation)
    if (rowCleanAnns && rowCleanAnns.length > 0) {
      for (let i = 0; i < rowCleanAnns.length; i++) {
        const ann = rowCleanAnns[i];
        let exists = false;
        for (let j = 0; j < p.cleanAnnotations.length; j++) {
          if (p.cleanAnnotations[j].norm === ann.norm) { exists = true; break; }
        }
        if (!exists) {
          p.cleanAnnotations.push(ann);
        }
      }
    }
  }

  const kid = row.keyword_id ? fastNum(row.keyword_id) : null;
  const fallbackFolderId = safeNullableNum(row.folder_id);
  const fList = (Array.isArray(row.folders) && row.folders.length > 0)
    ? row.folders
    : (kid && keywordFoldersMap?.get(kid))
      || (fallbackFolderId != null && row.folder_name
        ? [{ folder_id: fallbackFolderId, folder_name: row.folder_name }]
        : null);
  if (fList && fList.length > 0) {
    for (let i = 0; i < fList.length; i++) {
      const f = fList[i];
      const fid = safeNullableNum(f?.folder_id);
      if (fid != null) {
        let seenFolder = false;
        for (let fi = 0; fi < p.folderList.length; fi++) {
          if (p.folderList[fi].folder_id === fid) { seenFolder = true; break; }
        }
        if (!seenFolder) {
          p.folderList.push(f && typeof f === 'object'
            ? markWireDecoded({ ...f, folder_name: decodeWireTextOnce(f.folder_name || '', alreadyDecoded || isWireDecoded(f)) })
            : f);
        }
      }
    }
  }

  if (vaultRank != null && (p.last_known_rank == null || vaultRank < p.last_known_rank)) p.last_known_rank = vaultRank;
  if (row.keyword_id && row.keyword_text) {
    if (!p._kwMap) p._kwMap = new Map(p.keywords.map((k) => [k.keyword_id, k]));
    const existingKw = p._kwMap.get(kid);
    const rawFolderName = (fList && fList.length > 0) ? (fList[0]?.folder_name || '') : '';
    const folderName = decodeWireTextOnce(rawFolderName, alreadyDecoded || isWireDecoded(fList?.[0]));
    const cleanKwText = decodeWireTextOnce(row.keyword_text || '', alreadyDecoded);
    const kwSlug = toSafePrimitiveString(row.keyword_slug).trim();
    if (!existingKw) {
      const kwEntry = markWireDecoded({
        keyword_id: kid, keyword_text: cleanKwText, keyword_slug: kwSlug,
        keyword_category: row.keyword_category || 'General',
        rank_position: authRank, prev_rank_position: prevAuthRank,
        guest_rank_position: guestRank, prev_guest_rank_position: prevGuestRank,
        last_known_rank: vaultRank, folder_name: folderName
      });
      p._kwMap.set(kid, kwEntry);
      p.keywords.push(kwEntry);
    } else {
      if (!existingKw.folder_name && folderName) existingKw.folder_name = folderName;
      if (!existingKw.keyword_slug && kwSlug) existingKw.keyword_slug = kwSlug;
      ratchetDualRanks(existingKw, authRank, prevAuthRank, guestRank, prevGuestRank);
      if (vaultRank != null && (existingKw.last_known_rank == null || vaultRank < existingKw.last_known_rank)) existingKw.last_known_rank = vaultRank;
    }
  } else if (p.keywords.length === 0) {
    ratchetDualRanks(p, authRank, prevAuthRank, guestRank, prevGuestRank);
  }
  syncPinRankSummary(p);
  return p;
}
