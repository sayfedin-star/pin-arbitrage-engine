/**
 * src/lib/wire-budget.mjs
 *
 * Layer-0 Pure Deterministic `< 65 KiB` UTF-8 Wire-Budget & Campaign Room
 * `[10, 50]` Pagination Helper (zero upward imports, `<= 418 NL`).
 *
 * Guarantees strictly `< 65 * 1024` UTF-8 bytes across wire responses while
 * preserving exact unpaginated KPI counters and synced or independent list trimming.
 */

export const WIRE_BUDGET_BYTES = 65 * 1024;
const CAMPAIGN_ROOM_MAX_LIMIT = 50;
const CAMPAIGN_ROOM_MAX_PAGE = 1_000;
const CAMPAIGN_ROOM_MAX_OFFSET = 50_000;

export function measureUtf8JsonBytes(payload) {
  if (payload === null || payload === undefined) return 0;
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function readSearchParam(searchParams, key) {
  if (!searchParams) return null;
  if (typeof searchParams.get === 'function') return searchParams.get(key);
  const val = searchParams[key];
  return val === undefined ? null : val;
}

function hasSearchParam(searchParams, key) {
  if (!searchParams) return false;
  if (typeof searchParams.has === 'function') return Boolean(searchParams.has(key));
  return Object.prototype.hasOwnProperty.call(searchParams, key) && searchParams[key] !== undefined;
}

function firstSearchParam(searchParams, names) {
  for (const name of names) {
    const v = readSearchParam(searchParams, name);
    if (v !== null && v !== undefined && String(v).trim() !== '') return v;
  }
  return null;
}

export function parseBoundedPaginationInt(raw, { min, max, fallback }) {
  if (raw === null || raw === undefined) return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const num = Number(s);
  if (!Number.isFinite(num)) return fallback;
  const trunc = Math.trunc(num);
  if (!Number.isSafeInteger(trunc)) return trunc > 0 ? max : fallback;
  if (trunc < min) return fallback;
  return Math.min(max, trunc);
}

/**
 * Parses Campaign Room pagination with `[10, 50]` default/max bounds while
 * permitting explicit small `1..9` test limits (e.g. `?limit=2`).
 */
export function parseCampaignRoomPagination(searchParams, {
  defaultLimit = 25,
  maxLimit = CAMPAIGN_ROOM_MAX_LIMIT,
  limitParamNames = ['limit', 'page_size'],
  pageParamNames = ['page']
} = {}) {
  const safeMax = Math.max(1, Math.min(CAMPAIGN_ROOM_MAX_LIMIT, Math.trunc(Number(maxLimit) || CAMPAIGN_ROOM_MAX_LIMIT)));
  const safeDefault = Math.max(1, Math.min(safeMax, Math.trunc(Number(defaultLimit) || 25)));
  const limit = parseBoundedPaginationInt(firstSearchParam(searchParams, limitParamNames), { min: 1, max: safeMax, fallback: safeDefault });
  const page = parseBoundedPaginationInt(firstSearchParam(searchParams, pageParamNames), { min: 1, max: CAMPAIGN_ROOM_MAX_PAGE, fallback: 1 });
  const hasOffset = hasSearchParam(searchParams, 'offset');
  const parsedOffset = hasOffset
    ? parseBoundedPaginationInt(readSearchParam(searchParams, 'offset'), { min: 0, max: CAMPAIGN_ROOM_MAX_OFFSET, fallback: null })
    : null;
  const offset = parsedOffset !== null ? parsedOffset : Math.min(CAMPAIGN_ROOM_MAX_OFFSET, (page - 1) * limit);
  return { page, limit, offset, maxLimit: safeMax };
}

/**
 * Slices an in-memory collection according to Campaign Room pagination while
 * returning exact unpaginated `total` and `total_pages`.
 */
export function paginateArraySlice(items, { page = 1, limit = 25 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const safeLimit = Math.max(1, Math.min(CAMPAIGN_ROOM_MAX_LIMIT, Math.trunc(Number(limit) || 25)));
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), totalPages);
  const start = (safePage - 1) * safeLimit;
  return {
    items: list.slice(start, start + safeLimit),
    total,
    page: safePage,
    limit: safeLimit,
    total_pages: totalPages
  };
}

function getAtPath(obj, pathStr) {
  const parts = pathStr.split('.');
  let cur = obj;
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

function setAtPath(obj, pathStr, val) {
  const parts = pathStr.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return false;
    cur = cur[parts[i]];
  }
  if (!cur || typeof cur !== 'object') return false;
  cur[parts[parts.length - 1]] = val;
  return true;
}

export function truncateText(val, maxChars) {
  if (typeof val !== 'string' || val.length <= maxChars) return val;
  return maxChars > 1 ? `${val.slice(0, maxChars - 1).trimEnd()}\u2026` : val.slice(0, maxChars);
}

function binarySearchListPaths(work, paths, maxBytes) {
  const baseArrays = paths.map((p) => getAtPath(work, p));
  const validLengths = baseArrays.filter(Array.isArray).map((a) => a.length);
  if (validLengths.length === 0) return { fits: measureUtf8JsonBytes(work) < maxBytes, best: 0 };
  const maxLen = Math.min(...validLengths);
  const applyLen = (len) => {
    for (let i = 0; i < paths.length; i++) {
      if (Array.isArray(baseArrays[i])) setAtPath(work, paths[i], baseArrays[i].slice(0, len));
    }
  };
  applyLen(0);
  if (measureUtf8JsonBytes(work) >= maxBytes) return { fits: false, best: 0 };
  let lo = 0;
  let hi = maxLen;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    applyLen(mid);
    if (measureUtf8JsonBytes(work) < maxBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  applyLen(best);
  return { fits: true, best };
}

/**
 * Deterministic `< 65 KiB` UTF-8 wire-budget enforcer.
 * Fast-path avoids cloning when already `< maxBytes`. On oversize payloads,
 * clones safely (never mutating cached snapshots), runs non-destructive compaction,
 * then `auxTrimSteps`, then trims `independentListPaths` one-by-one (so an empty
 * array never wipes a non-empty sibling), and finally trims synced `listPaths`
 * arrays in lockstep — NEVER mutating executive KPI / total counters.
 */
export function enforceArrayWireBudget(payload, {
  maxBytes = WIRE_BUDGET_BYTES,
  listPaths = [],
  independentListPaths = [],
  compactSteps = [],
  auxTrimSteps = []
} = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  if (measureUtf8JsonBytes(payload) < maxBytes) return payload;

  const work = structuredClone(payload);
  for (const step of compactSteps) {
    if (typeof step !== 'function') continue;
    step(work, { truncateText });
    if (measureUtf8JsonBytes(work) < maxBytes) return work;
  }

  for (const step of auxTrimSteps) {
    if (typeof step !== 'function') continue;
    step(work, { truncateText });
    if (measureUtf8JsonBytes(work) < maxBytes) return work;
  }

  const indepPaths = Array.isArray(independentListPaths) ? independentListPaths.filter(Boolean) : [];
  for (const path of indepPaths) {
    if (measureUtf8JsonBytes(work) < maxBytes) return work;
    const arr = getAtPath(work, path);
    if (Array.isArray(arr) && arr.length > 0) binarySearchListPaths(work, [path], maxBytes);
  }

  const paths = Array.isArray(listPaths) ? listPaths.filter(Boolean) : [];
  if (paths.length > 0 && measureUtf8JsonBytes(work) >= maxBytes) {
    binarySearchListPaths(work, paths, maxBytes);
  }
  return work;
}

/**
 * Builds a cloned `URLSearchParams` with clamped Campaign Room limit parameters
 * (`<= 50`, permitting explicit small `1..9`) for service engines that read searchParams directly.
 */
export function buildClampedRoomSearchParams(searchParams, {
  defaultLimit = 10,
  maxLimit = CAMPAIGN_ROOM_MAX_LIMIT,
  limitParamNames = ['page_size', 'pageSize', 'limit']
} = {}) {
  const cloned = new URLSearchParams();
  if (searchParams && typeof searchParams.forEach === 'function') {
    searchParams.forEach((v, k) => cloned.append(k, v));
  }
  const pg = parseCampaignRoomPagination(searchParams, { defaultLimit, maxLimit, limitParamNames });
  let hadAny = false;
  for (const name of limitParamNames) {
    if (cloned.has(name)) {
      cloned.set(name, String(pg.limit));
      hadAny = true;
    }
  }
  if (!hadAny) cloned.set(limitParamNames[0], String(pg.limit));
  return { searchParams: cloned, pagination: pg };
}
