/**
 * src/lib/wire-budget.mjs
 *
 * Layer-1 Pure Deterministic `< 65 KiB` UTF-8 Wire-Budget & Campaign Room
 * `[10, 50]` Pagination Helper (zero upward imports, `<= 418 NL`).
 *
 * Guarantees strictly `< 65 * 1024` UTF-8 bytes across all 8 Campaign rooms
 * while preserving exact unpaginated KPI counters for `evaluateCampaignHeaderRoomParity`.
 */

export const WIRE_BUDGET_BYTES = 65 * 1024;
const CAMPAIGN_ROOM_MAX_LIMIT = 50;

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

  let rawLimit = null;
  for (const name of limitParamNames) {
    const v = readSearchParam(searchParams, name);
    if (v !== null && v !== undefined && String(v).trim() !== '') {
      rawLimit = v;
      break;
    }
  }
  const parsedLimit = rawLimit !== null ? Number.parseInt(String(rawLimit), 10) : NaN;
  const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1
    ? Math.min(safeMax, parsedLimit)
    : safeDefault;

  let rawPage = null;
  for (const name of pageParamNames) {
    const v = readSearchParam(searchParams, name);
    if (v !== null && v !== undefined && String(v).trim() !== '') {
      rawPage = v;
      break;
    }
  }
  const parsedPage = rawPage !== null ? Number.parseInt(String(rawPage), 10) : NaN;
  const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  const hasOffset = hasSearchParam(searchParams, 'offset');
  const rawOffset = hasOffset ? Number.parseInt(String(readSearchParam(searchParams, 'offset') || '0'), 10) : NaN;
  const offset = hasOffset && Number.isInteger(rawOffset) && rawOffset >= 0
    ? rawOffset
    : (page - 1) * limit;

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

function truncateText(val, maxChars) {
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
 * binary-searches primary array lengths (preserving synced keys in lockstep),
 * and only runs auxiliary trims if still `>= maxBytes` (then restores as many
 * primary items as fit) — NEVER mutating executive KPI / total counters.
 */
export function enforceArrayWireBudget(payload, {
  maxBytes = WIRE_BUDGET_BYTES,
  listPaths = [],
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

  const paths = Array.isArray(listPaths) ? listPaths.filter(Boolean) : [];
  const fullArrays = paths.map((p) => getAtPath(work, p));
  const restoreFull = () => {
    for (let i = 0; i < paths.length; i++) {
      if (Array.isArray(fullArrays[i])) setAtPath(work, paths[i], fullArrays[i]);
    }
  };

  if (paths.length > 0) {
    const res = binarySearchListPaths(work, paths, maxBytes);
    if (res.fits && (res.best > 0 || auxTrimSteps.length === 0)) return work;
  }

  for (const step of auxTrimSteps) {
    if (typeof step !== 'function') continue;
    step(work, { truncateText });
    restoreFull();
    if (measureUtf8JsonBytes(work) < maxBytes) return work;
    if (paths.length > 0) {
      const res = binarySearchListPaths(work, paths, maxBytes);
      if (res.fits && res.best > 0) return work;
    }
  }

  if (paths.length > 0 && measureUtf8JsonBytes(work) >= maxBytes) {
    restoreFull();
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

/**
 * Shared compactors for Campaign Room wire-budget enforcement (keeps route files lean).
 */
export function enforceCrossoverWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  const slimPins = (p, trunc, maxTitle, maxAnns, maxRank) => {
    if (!Array.isArray(p?.crossover?.all_pins)) return;
    p.crossover.all_pins = p.crossover.all_pins.map((pin) => (pin && typeof pin === 'object' ? {
      ...pin,
      title: trunc(pin.title, maxTitle),
      visual_annotations: Array.isArray(pin.visual_annotations) ? pin.visual_annotations.slice(0, maxAnns) : [],
      rankings: Array.isArray(pin.rankings) ? pin.rankings.slice(0, maxRank) : []
    } : pin));
  };
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['crossover.all_pins'],
    compactSteps: [
      (p, { truncateText: t }) => slimPins(p, t, 100, 6, 5),
      (p, { truncateText: t }) => slimPins(p, t, 60, 2, 2)
    ],
    auxTrimSteps: [
      (p) => {
        if (Array.isArray(p?.crossover?.top_creators) && p.crossover.top_creators.length > 10) p.crossover.top_creators = p.crossover.top_creators.slice(0, 10);
        if (Array.isArray(p?.crossover?.folder?.items) && p.crossover.folder.items.length > 60) p.crossover.folder.items = p.crossover.folder.items.slice(0, 60);
      },
      (p) => {
        if (Array.isArray(p?.crossover?.top_creators)) p.crossover.top_creators = p.crossover.top_creators.slice(0, 5);
        if (Array.isArray(p?.crossover?.folder?.items) && p.crossover.folder.items.length > 20) p.crossover.folder.items = p.crossover.folder.items.slice(0, 20);
        if (p?.crossover?.seasonality && typeof p.crossover.seasonality === 'object') {
          p.crossover.seasonality = { ...p.crossover.seasonality, composite_wave: [], rolling_months: [] };
        }
      },
      (p) => {
        if (!p?.crossover) return;
        p.crossover.top_creators = [];
        if (p.crossover.folder && Array.isArray(p.crossover.folder.items)) p.crossover.folder.items = [];
        if (p.crossover.summary && Array.isArray(p.crossover.summary.keyword_counts)) p.crossover.summary = { ...p.crossover.summary, keyword_counts: [] };
      }
    ]
  });
}

export function enforcePromotedAdsWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['promoted_pins'],
    compactSteps: [
      (p, { truncateText: trunc }) => {
        if (Array.isArray(p?.promoted_pins)) {
          p.promoted_pins = p.promoted_pins.map((ad) => (ad && typeof ad === 'object' ? {
            ...ad,
            title: trunc(ad.title, 100),
            advertiser_name: trunc(ad.advertiser_name, 80),
            matched_keywords: Array.isArray(ad.matched_keywords) ? ad.matched_keywords.slice(0, 5) : ad.matched_keywords,
            metadata: {}
          } : ad));
        }
      }
    ],
    auxTrimSteps: [
      (p) => {
        if (Array.isArray(p?.domain_options) && p.domain_options.length > 40) p.domain_options = p.domain_options.slice(0, 40);
        if (Array.isArray(p?.keyword_options) && p.keyword_options.length > 40) p.keyword_options = p.keyword_options.slice(0, 40);
      },
      (p) => {
        if (Array.isArray(p?.domain_options)) p.domain_options = [];
        if (Array.isArray(p?.keyword_options)) p.keyword_options = [];
      }
    ]
  });
}

export function enforceCandidatesWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['candidates'],
    compactSteps: [
      (p, { truncateText: trunc }) => {
        if (Array.isArray(p?.candidates)) {
          p.candidates = p.candidates.map((c) => {
            if (!c || typeof c !== 'object') return c;
            const out = { ...c };
            delete out.crossover_blueprint;
            out.metadata = {};
            out.title = trunc(out.title, 120);
            out.description = trunc(out.description, 160);
            out.alt_text = trunc(out.alt_text, 100);
            if (Array.isArray(out.visual_annotations) && out.visual_annotations.length > 6) {
              out.visual_annotations = out.visual_annotations.slice(0, 6);
            }
            return out;
          });
        }
      },
      (p, { truncateText: trunc }) => {
        if (Array.isArray(p?.candidates)) {
          p.candidates = p.candidates.map((c) => {
            if (!c || typeof c !== 'object') return c;
            const out = { ...c };
            delete out.description;
            delete out.alt_text;
            delete out.creator_attribution;
            out.title = trunc(out.title, 80);
            out.visual_annotations = Array.isArray(out.visual_annotations) ? out.visual_annotations.slice(0, 2) : [];
            return out;
          });
        }
      }
    ]
  });
}

export function enforceCampaignDomainsWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['domains'],
    compactSteps: [
      (p) => {
        if (Array.isArray(p?.domains)) {
          p.domains = p.domains.map((d) => (d && typeof d === 'object' ? {
            ...d,
            sample_accounts: Array.isArray(d.sample_accounts) ? d.sample_accounts.slice(0, 3) : d.sample_accounts,
            ad_network_history: Array.isArray(d.ad_network_history) ? d.ad_network_history.slice(0, 2) : d.ad_network_history
          } : d));
        }
      }
    ],
    auxTrimSteps: [
      (p) => {
        if (Array.isArray(p?.missing_age_domains) && p.missing_age_domains.length > 30) p.missing_age_domains = p.missing_age_domains.slice(0, 30);
        if (Array.isArray(p?.missing_ad_domains) && p.missing_ad_domains.length > 30) p.missing_ad_domains = p.missing_ad_domains.slice(0, 30);
      },
      (p) => {
        if (Array.isArray(p?.missing_age_domains)) p.missing_age_domains = [];
        if (Array.isArray(p?.missing_ad_domains)) p.missing_ad_domains = [];
      }
    ]
  });
}

/**
 * Deterministic `< 65 KiB` UTF-8 wire-budget enforcer for real Campaign Taxonomy Studio payloads
 * (`tabs.top_interests`, `tabs.pairs_triplets.{pairs,triplets}`, `tabs.hierarchy_tree.roots`, `category_capsules`)
 * trimming each independent array without coupling lengths or mutating `telemetry` / `surface_counts`.
 */
export function enforceTaxonomyRoomWireBudget(payload, { tab = '', pairsMode = 'pairs', maxBytes = WIRE_BUDGET_BYTES } = {}) {
  if (!payload || typeof payload !== 'object' || measureUtf8JsonBytes(payload) < maxBytes) return payload;
  const work = structuredClone(payload);
  const over = () => measureUtf8JsonBytes(work) >= maxBytes;
  const cleanTab = String(tab || '').trim().toLowerCase();
  const isTriplets = cleanTab === 'triplets' || (cleanTab === 'pairs' && String(pairsMode || '').toLowerCase() === 'triplets');
  const t = work.tabs;
  for (const cap of [10, 5, 0]) {
    if (!over() || !t) break;
    if (!isTriplets && Array.isArray(t.pairs_triplets?.triplets) && t.pairs_triplets.triplets.length > cap) t.pairs_triplets.triplets = t.pairs_triplets.triplets.slice(0, cap);
    if ((cleanTab !== 'pairs' || isTriplets) && Array.isArray(t.pairs_triplets?.pairs) && t.pairs_triplets.pairs.length > cap) t.pairs_triplets.pairs = t.pairs_triplets.pairs.slice(0, cap);
    if (cleanTab !== 'top' && Array.isArray(t.top_interests) && t.top_interests.length > cap) t.top_interests = t.top_interests.slice(0, cap);
  }
  if (over() && Array.isArray(t?.hierarchy_tree?.roots)) {
    t.hierarchy_tree = { ...t.hierarchy_tree, roots: t.hierarchy_tree.roots.slice(0, 20).map(({ children: _c, ...r }) => r) };
  }
  if (over() && Array.isArray(work.category_capsules) && work.category_capsules.length > 15) {
    work.category_capsules = work.category_capsules.slice(0, 15);
  }
  const trimOrder = isTriplets
    ? ['tabs.hierarchy_tree.roots', 'category_capsules', 'tabs.top_interests', 'tabs.pairs_triplets.pairs', 'tabs.pairs_triplets.triplets']
    : cleanTab === 'pairs'
      ? ['tabs.hierarchy_tree.roots', 'category_capsules', 'tabs.top_interests', 'tabs.pairs_triplets.triplets', 'tabs.pairs_triplets.pairs']
      : ['tabs.hierarchy_tree.roots', 'category_capsules', 'tabs.pairs_triplets.triplets', 'tabs.pairs_triplets.pairs', 'tabs.top_interests'];
  for (const path of trimOrder) {
    if (!over()) return work;
    const arr = getAtPath(work, path);
    if (Array.isArray(arr) && arr.length > 0) binarySearchListPaths(work, [path], maxBytes);
  }
  return work;
}
