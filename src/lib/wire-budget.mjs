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

function parseBoundedPaginationInt(raw, { min, max, fallback }) {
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
 * then runs `auxTrimSteps` BEFORE truncating primary `listPaths` arrays (preserving
 * synced keys in lockstep) — NEVER mutating executive KPI / total counters.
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

  for (const step of auxTrimSteps) {
    if (typeof step !== 'function') continue;
    step(work, { truncateText });
    if (measureUtf8JsonBytes(work) < maxBytes) return work;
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

/**
 * Shared compactors for Campaign Room wire-budget enforcement (keeps route files lean).
 */
const SPARSE_PIN_FALSE_FLAGS = [
  'is_linkless', 'is_deleted', 'is_day1_blocked', 'is_breakout_baby_domain', 'is_vacuum_pin',
  'has_active_rank', 'has_vault_rank', 'is_super_pin', 'is_tracked_pin', 'is_newborn_tracked',
  'can_remove_tracked', 'is_repin'
];

function compactCrossoverPin(pin, trunc, { maxTitle, maxAnns, maxRank, maxTagChars = 0 }) {
  if (!pin || typeof pin !== 'object') return pin;
  const out = { ...pin };
  delete out.provenance_sources;
  delete out.format;
  delete out.folder_age_days;
  delete out.domain_age_days;
  for (const flag of SPARSE_PIN_FALSE_FLAGS) { if (out[flag] === false) delete out[flag]; }
  for (const nk of ['save_count', 'repin_count', 'daily_save_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_3d', 'repins_gains_3d', 'pin_age_days', 'min_rank', 'creation_method']) {
    if (out[nk] === null || out[nk] === undefined) delete out[nk];
  }
  if (out.effective_velocity === out.daily_save_velocity || out.effective_velocity == null) delete out.effective_velocity;
  if (out.daily_repin_velocity === out.delta_repins_24h || out.daily_repin_velocity == null) delete out.daily_repin_velocity;
  if (Array.isArray(out.tracked_sources) && out.tracked_sources.length === 0) delete out.tracked_sources;
  if (out.creator_attribution && !out.creator_attribution.has_creator_studio
      && out.creator_attribution.profile_status !== 'personal' && out.creator_attribution.profile_status !== 'removed_404') {
    delete out.creator_attribution;
  }
  out.title = trunc(out.title, maxTitle);
  const rawAnns = Array.isArray(out.visual_annotations) ? out.visual_annotations.slice(0, maxAnns) : [];
  out.visual_annotations = maxTagChars > 0
    ? rawAnns.map((v) => (typeof v === 'string' ? trunc(v, maxTagChars) : v))
    : rawAnns;
  out.rankings = Array.isArray(out.rankings)
    ? out.rankings.slice(0, maxRank).map((r) => {
        if (!r || typeof r !== 'object') return r;
        const { is_displaced: disp, ...rest } = r;
        return disp ? { ...rest, is_displaced: true } : rest;
      })
    : [];
  return out;
}

export function enforceCrossoverWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  const slimPins = (p, trunc, opts) => {
    if (!Array.isArray(p?.crossover?.all_pins)) return;
    p.crossover.all_pins = p.crossover.all_pins.map((pin) => compactCrossoverPin(pin, trunc, opts));
  };
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['crossover.all_pins'],
    compactSteps: [
      (p, { truncateText: t }) => slimPins(p, t, { maxTitle: 110, maxAnns: 9, maxRank: 4 }),
      (p, { truncateText: t }) => slimPins(p, t, { maxTitle: 80, maxAnns: 9, maxRank: 2, maxTagChars: 32 }),
      (p, { truncateText: t }) => slimPins(p, t, { maxTitle: 60, maxAnns: 6, maxRank: 1, maxTagChars: 24 }),
      (p, { truncateText: t }) => slimPins(p, t, { maxTitle: 48, maxAnns: 2, maxRank: 1, maxTagChars: 20 })
    ],
    auxTrimSteps: [
      (p) => { if (Array.isArray(p?.crossover?.top_creators) && p.crossover.top_creators.length > 10) p.crossover.top_creators = p.crossover.top_creators.slice(0, 10); },
      (p) => { if (Array.isArray(p?.crossover?.top_creators) && p.crossover.top_creators.length > 5) p.crossover.top_creators = p.crossover.top_creators.slice(0, 5); },
      (p) => { if (p?.crossover && Array.isArray(p.crossover.top_creators)) p.crossover.top_creators = []; }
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
