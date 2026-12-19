/**
 * Global 24-Hour Algorithmic Pulse Normalizers & Comparators (`< 120 LOC`)
 * Extracted from src/modules/pulse/service.mjs.
 */

import { isOrganicLinklessDomain } from '../../domain/normalizers-linkless.mjs';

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
  if (t.length >= 8 && d && !isOrganicLinklessDomain(d)) key = `td:${d}:${t}`;
  else if (p.image_url) {
    const url = String(p.image_url);
    const slashIdx = url.lastIndexOf('/');
    key = slashIdx >= 0 ? `img:${url.slice(slashIdx + 1).toLowerCase()}` : `img:${url}`;
  } else key = (t && d) ? `td:${d}:${t}` : `pid:${p.pin_id || ''}`;
  return (p._cKey = key);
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

const compareNullableDesc = (aVal, bVal) => {
  const aNull = aVal === null || aVal === undefined || !Number.isFinite(aVal);
  const bNull = bVal === null || bVal === undefined || !Number.isFinite(bVal);
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return bVal - aVal;
};

const activePinSortComparator = (a, b) => {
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
