/**
 * src/lib/wire-budget-compactors.mjs
 *
 * Layer-0 Shared Campaign Room & Tier-1 Feed `< 65 KiB` Wire-Budget Compactors
 * (zero upward imports, zero re-export shims, `<= 418 NL`).
 */

import { WIRE_BUDGET_BYTES, enforceArrayWireBudget } from './wire-budget.mjs';

const SPARSE_PIN_FALSE_FLAGS = [
  'is_linkless', 'is_deleted', 'is_day1_blocked', 'has_active_rank', 'has_vault_rank',
  'is_tracked_pin', 'is_newborn_tracked', 'can_remove_tracked', 'is_repin'
];
const NULLABLE_CROSSOVER_KEYS = [
  'save_count', 'repin_count', 'daily_save_velocity', 'delta_saves_24h', 'delta_repins_24h',
  'gains_3d', 'repins_gains_3d', 'pin_age_days', 'min_rank', 'creation_method'
];
const omitKeys = (obj, keys) => { for (const k of keys) delete obj[k]; return obj; };
const capArr = (arr, max) => (Array.isArray(arr) && arr.length > max ? arr.slice(0, max) : arr);
const mapSynced = (p, primaryKey, aliasKey, fn) => {
  if (!Array.isArray(p?.[primaryKey])) return;
  p[primaryKey] = p[primaryKey].map(fn);
  if (aliasKey && Array.isArray(p[aliasKey])) p[aliasKey] = p[primaryKey];
};

function compactCrossoverPin(pin, trunc, { maxTitle, maxAnns, maxRank, maxTagChars = 0 }) {
  if (!pin || typeof pin !== 'object') return pin;
  const out = omitKeys({ ...pin }, ['provenance_sources', 'format', 'folder_age_days', 'domain_age_days']);
  for (const flag of SPARSE_PIN_FALSE_FLAGS) { if (out[flag] === false) delete out[flag]; }
  for (const nk of NULLABLE_CROSSOVER_KEYS) { if (out[nk] === null || out[nk] === undefined) delete out[nk]; }
  if (out.effective_velocity === out.daily_save_velocity || out.effective_velocity == null) delete out.effective_velocity;
  if (out.daily_repin_velocity === out.delta_repins_24h || out.daily_repin_velocity == null) delete out.daily_repin_velocity;
  if (Array.isArray(out.tracked_sources) && out.tracked_sources.length === 0) delete out.tracked_sources;
  if (out.creator_attribution && !out.creator_attribution.has_creator_studio
      && out.creator_attribution.profile_status !== 'personal' && out.creator_attribution.profile_status !== 'removed_404') {
    delete out.creator_attribution;
  }
  out.title = trunc(out.title, maxTitle);
  const rawAnns = Array.isArray(out.visual_annotations) ? out.visual_annotations.slice(0, maxAnns) : [];
  out.visual_annotations = maxTagChars > 0 ? rawAnns.map((v) => (typeof v === 'string' ? trunc(v, maxTagChars) : v)) : rawAnns;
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
    if (Array.isArray(p?.crossover?.all_pins)) p.crossover.all_pins = p.crossover.all_pins.map((pin) => compactCrossoverPin(pin, trunc, opts));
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
    auxTrimSteps: [10, 5, 0].map((cap) => (p) => {
      if (Array.isArray(p?.crossover?.top_creators) && p.crossover.top_creators.length > cap) {
        p.crossover.top_creators = p.crossover.top_creators.slice(0, cap);
      }
    })
  });
}

export function enforcePromotedAdsWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['promoted_pins'],
    compactSteps: [
      (p, { truncateText: trunc }) => {
        if (!Array.isArray(p?.promoted_pins)) return;
        p.promoted_pins = p.promoted_pins.map((ad) => (ad && typeof ad === 'object' ? {
          ...ad, title: trunc(ad.title, 100), advertiser_name: trunc(ad.advertiser_name, 80),
          matched_keywords: capArr(ad.matched_keywords, 5), metadata: {}
        } : ad));
      }
    ],
    auxTrimSteps: [40, 0].map((cap) => (p) => {
      if (Array.isArray(p?.domain_options) && p.domain_options.length > cap) p.domain_options = p.domain_options.slice(0, cap);
      if (Array.isArray(p?.keyword_options) && p.keyword_options.length > cap) p.keyword_options = p.keyword_options.slice(0, cap);
    })
  });
}

export function enforceCandidatesWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['candidates'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'candidates', null, (c) => (c && typeof c === 'object'
        ? omitKeys({
            ...c, metadata: {}, title: trunc(c.title, 120), description: trunc(c.description, 160),
            alt_text: trunc(c.alt_text, 100), visual_annotations: capArr(c.visual_annotations, 6)
          }, ['crossover_blueprint'])
        : c)),
      (p, { truncateText: trunc }) => mapSynced(p, 'candidates', null, (c) => (c && typeof c === 'object'
        ? omitKeys({ ...c, title: trunc(c.title, 80), visual_annotations: Array.isArray(c.visual_annotations) ? c.visual_annotations.slice(0, 2) : [] }, ['description', 'alt_text', 'creator_attribution'])
        : c))
    ]
  });
}

export function enforceCampaignDomainsWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['domains'],
    compactSteps: [
      (p) => mapSynced(p, 'domains', null, (d) => (d && typeof d === 'object'
        ? { ...d, sample_accounts: capArr(d.sample_accounts, 3), ad_network_history: capArr(d.ad_network_history, 2) }
        : d))
    ],
    auxTrimSteps: [30, 0].map((cap) => (p) => {
      if (Array.isArray(p?.missing_age_domains) && p.missing_age_domains.length > cap) p.missing_age_domains = p.missing_age_domains.slice(0, cap);
      if (Array.isArray(p?.missing_ad_domains) && p.missing_ad_domains.length > cap) p.missing_ad_domains = p.missing_ad_domains.slice(0, cap);
    })
  });
}

/**
 * Deterministic `< 65 KiB` UTF-8 wire-budget enforcer for real Campaign Taxonomy Studio payloads
 * trimming each independent array without coupling lengths or mutating `telemetry` / `surface_counts`.
 */
export function enforceTaxonomyRoomWireBudget(payload, { tab = '', pairsMode = 'pairs', maxBytes = WIRE_BUDGET_BYTES } = {}) {
  const cleanTab = String(tab || '').trim().toLowerCase();
  const isTriplets = cleanTab === 'triplets' || (cleanTab === 'pairs' && String(pairsMode || '').toLowerCase() === 'triplets');
  const trimOrder = isTriplets
    ? ['tabs.hierarchy_tree.roots', 'category_capsules', 'tabs.top_interests', 'tabs.pairs_triplets.pairs', 'tabs.pairs_triplets.triplets']
    : cleanTab === 'pairs'
      ? ['tabs.hierarchy_tree.roots', 'category_capsules', 'tabs.top_interests', 'tabs.pairs_triplets.triplets', 'tabs.pairs_triplets.pairs']
      : ['tabs.hierarchy_tree.roots', 'category_capsules', 'tabs.pairs_triplets.triplets', 'tabs.pairs_triplets.pairs', 'tabs.top_interests'];
  return enforceArrayWireBudget(payload, {
    maxBytes,
    independentListPaths: trimOrder,
    auxTrimSteps: [
      ...[10, 5, 0].map((cap) => (work) => {
        const t = work.tabs;
        if (!t) return;
        if (!isTriplets && Array.isArray(t.pairs_triplets?.triplets) && t.pairs_triplets.triplets.length > cap) t.pairs_triplets.triplets = t.pairs_triplets.triplets.slice(0, cap);
        if ((cleanTab !== 'pairs' || isTriplets) && Array.isArray(t.pairs_triplets?.pairs) && t.pairs_triplets.pairs.length > cap) t.pairs_triplets.pairs = t.pairs_triplets.pairs.slice(0, cap);
        if (cleanTab !== 'top' && Array.isArray(t.top_interests) && t.top_interests.length > cap) t.top_interests = t.top_interests.slice(0, cap);
      }),
      (work) => {
        if (Array.isArray(work.tabs?.hierarchy_tree?.roots)) {
          work.tabs.hierarchy_tree = { ...work.tabs.hierarchy_tree, roots: work.tabs.hierarchy_tree.roots.slice(0, 20).map(({ children: _c, ...r }) => r) };
        }
      },
      (work) => { if (Array.isArray(work.category_capsules) && work.category_capsules.length > 15) work.category_capsules = work.category_capsules.slice(0, 15); }
    ]
  });
}

export function enforceKeywordNewbornWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: Array.isArray(payload?.items) ? ['pins', 'items'] : ['pins'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'pins', 'items', (pin) => (pin && typeof pin === 'object'
        ? omitKeys({
            ...pin, metadata: {}, title: trunc(pin.title, 120), description: trunc(pin.description, 140),
            board_name: trunc(pin.board_name, 80), visual_annotations: capArr(pin.visual_annotations, 6)
          }, ['crossover_blueprint'])
        : pin)),
      (p, { truncateText: trunc }) => mapSynced(p, 'pins', 'items', (pin) => (pin && typeof pin === 'object'
        ? omitKeys({
            ...pin, title: trunc(pin.title, 80), visual_annotations: Array.isArray(pin.visual_annotations) ? pin.visual_annotations.slice(0, 2) : [],
            discovered_surfaces: capArr(pin.discovered_surfaces, 4)
          }, ['description', 'creator_attribution'])
        : pin))
    ]
  });
}

export function enforceNewbornClustersListWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['clusters'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'clusters', null, (c) => {
        if (!c || typeof c !== 'object') return c;
        const out = omitKeys({
          ...c, seed_keyword: trunc(c.seed_keyword, 120), include_terms: trunc(c.include_terms, 120), exclude_terms: trunc(c.exclude_terms, 120)
        }, ['keywords', 'idea_page', 'discovered_accounts']);
        if (out.metadata && typeof out.metadata === 'object') {
          const { remaining_unenriched_count, failed_volume_count, last_enriched_at, capsule_mode, build_ms, phase1_rate_limited, sources_used } = out.metadata;
          out.metadata = { remaining_unenriched_count, failed_volume_count, last_enriched_at, capsule_mode, build_ms, phase1_rate_limited, sources_used };
        }
        return out;
      }),
      (p, { truncateText: trunc }) => mapSynced(p, 'clusters', null, (c) => (c && typeof c === 'object' ? { ...c, seed_keyword: trunc(c.seed_keyword, 80), metadata: {} } : c))
    ]
  });
}

export function enforceLaunchpadWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  const trimList = (arr, cap, trunc) => arr.slice(0, cap).map((item) => (
    typeof item === 'string' ? trunc(item, 80) : (item && typeof item === 'object' ? { ...item, term: trunc(item.term, 80), label: trunc(item.label, 80) } : item)
  ));
  return enforceArrayWireBudget(payload, {
    maxBytes,
    independentListPaths: ['recent_seeds', 'ideas_for_you_terms', 'popular_terms', 'trends'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'trends', null, (t) => (t && typeof t === 'object'
        ? omitKeys({
            ...t, term: trunc(t.term, 120), keyword: trunc(t.keyword, 120), title: trunc(t.title, 120),
            description: trunc(t.description, 120), top_pins: capArr(t.top_pins, 3), sample_pins: capArr(t.sample_pins, 3)
          }, ['raw', 'metadata'])
        : t)),
      (p, { truncateText: trunc }) => {
        mapSynced(p, 'trends', null, (t) => (t && typeof t === 'object'
          ? omitKeys({ ...t, term: trunc(t.term, 80), keyword: trunc(t.keyword, 80) }, ['top_pins', 'sample_pins', 'pins', 'time_series', 'forecast_series', 'sparkline', 'description'])
          : t));
        if (p?.router_telemetry && typeof p.router_telemetry === 'object') p.router_telemetry = { cookie_mode: p.router_telemetry.cookie_mode ?? null };
      }
    ],
    auxTrimSteps: [
      (p, { truncateText: trunc }) => {
        if (Array.isArray(p?.popular_terms) && p.popular_terms.length > 30) p.popular_terms = trimList(p.popular_terms, 30, trunc);
        if (Array.isArray(p?.ideas_for_you_terms) && p.ideas_for_you_terms.length > 30) p.ideas_for_you_terms = trimList(p.ideas_for_you_terms, 30, trunc);
        if (Array.isArray(p?.recent_seeds) && p.recent_seeds.length > 10) p.recent_seeds = p.recent_seeds.slice(0, 10);
      }
    ]
  });
}

export function enforceIdeaIntelligenceWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  const slimItem = (item, trunc, deep) => {
    if (typeof item === 'string') return trunc(item, deep ? 64 : 100);
    if (!item || typeof item !== 'object') return item;
    if (!deep) {
      const out = omitKeys({ ...item }, ['metadata', 'pins']);
      for (const k of ['name', 'term', 'label', 'full_name', 'key']) {
        if (typeof out[k] === 'string') out[k] = trunc(out[k], 100);
      }
      return out;
    }
    const out = {};
    for (const k of ['id', 'interest_id', 'name', 'term', 'label', 'full_name', 'key', 'slug', 'url', 'search_volume']) {
      if (item[k] !== undefined) out[k] = typeof item[k] === 'string' ? trunc(item[k], 80) : item[k];
    }
    return out;
  };
  return enforceArrayWireBudget(payload, {
    maxBytes,
    independentListPaths: ['ideas_pivots', 'related_interests', 'seo_breadcrumbs'],
    compactSteps: [
      (p, { truncateText: trunc }) => {
        if (typeof p.description === 'string') p.description = trunc(p.description, 240);
        if (Array.isArray(p.related_interests)) p.related_interests = p.related_interests.map((x) => slimItem(x, trunc, false));
        if (Array.isArray(p.ideas_pivots)) p.ideas_pivots = p.ideas_pivots.map((x) => slimItem(x, trunc, false));
        if (Array.isArray(p.top_pins) && p.top_pins.length > 6) p.top_pins = p.top_pins.slice(0, 6);
        if (Array.isArray(p.sample_pins) && p.sample_pins.length > 6) p.sample_pins = p.sample_pins.slice(0, 6);
      },
      (p, { truncateText: trunc }) => {
        omitKeys(p, ['top_pins', 'sample_pins', 'metadata', 'raw_html']);
        if (typeof p.description === 'string') p.description = trunc(p.description, 120);
        if (Array.isArray(p.related_interests)) p.related_interests = p.related_interests.map((x) => slimItem(x, trunc, true));
        if (Array.isArray(p.ideas_pivots)) p.ideas_pivots = p.ideas_pivots.map((x) => slimItem(x, trunc, true));
      }
    ]
  });
}

export function enforceKeywordDisplacedWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: ['pins'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'pins', null, (pin) => (pin && typeof pin === 'object'
        ? {
            ...pin, metadata: {}, title: trunc(pin.title, 120), description: trunc(pin.description, 120),
            alt_text: trunc(pin.alt_text, 100), seo_alt_text: trunc(pin.seo_alt_text, 100), board_name: trunc(pin.board_name, 80),
            annotations: capArr(pin.annotations, 6), visual_annotations: capArr(pin.visual_annotations, 6)
          }
        : pin)),
      (p, { truncateText: trunc }) => mapSynced(p, 'pins', null, (pin) => (pin && typeof pin === 'object'
        ? omitKeys({ ...pin, title: trunc(pin.title, 80), annotations: capArr(pin.annotations, 2), visual_annotations: capArr(pin.visual_annotations, 2) }, ['description', 'alt_text', 'seo_alt_text', 'metadata'])
        : pin))
    ]
  });
}

export function enforceKeywordExpansionsWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: Array.isArray(payload?.items) ? ['expansions', 'items'] : ['expansions'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'expansions', 'items', (r) => (r && typeof r === 'object'
        ? { ...r, metadata: {}, expanded_term: trunc(r.expanded_term, 120), display_label: trunc(r.display_label, 120), seed_term: trunc(r.seed_term, 100) }
        : r)),
      (p, { truncateText: trunc }) => mapSynced(p, 'expansions', 'items', (r) => (r && typeof r === 'object'
        ? omitKeys({ ...r, expanded_term: trunc(r.expanded_term, 80), display_label: trunc(r.display_label, 80) }, ['metadata', 'image_url', 'idea_url'])
        : r))
    ]
  });
}

export function enforceRelatedPinsWireBudget(payload, maxBytes = WIRE_BUDGET_BYTES) {
  return enforceArrayWireBudget(payload, {
    maxBytes,
    listPaths: Array.isArray(payload?.related_pins) ? ['nodes', 'related_pins'] : ['nodes'],
    compactSteps: [
      (p, { truncateText: trunc }) => mapSynced(p, 'nodes', 'related_pins', (n) => (n && typeof n === 'object'
        ? { ...n, title: trunc(n.title, 120), ocr_text: trunc(n.ocr_text, 100), tracked_campaigns: capArr(n.tracked_campaigns, 4) }
        : n)),
      (p, { truncateText: trunc }) => mapSynced(p, 'nodes', 'related_pins', (n) => (n && typeof n === 'object'
        ? omitKeys({ ...n, title: trunc(n.title, 80) }, ['ocr_text', 'tracked_campaigns'])
        : n))
    ],
    auxTrimSteps: [
      (p, { truncateText: trunc }) => {
        if (Array.isArray(p?.reverse_edges) && p.reverse_edges.length > 20) {
          p.reverse_edges = p.reverse_edges.slice(0, 20).map((e) => (e && typeof e === 'object' ? { ...e, seed_title: trunc(e.seed_title, 80), ocr_text: trunc(e.ocr_text, 60) } : e));
        }
        if (Array.isArray(p?.live_preview?.matches) && p.live_preview.matches.length > 20) {
          p.live_preview = { ...p.live_preview, matches: p.live_preview.matches.slice(0, 20) };
        }
      },
      (p) => {
        if (Array.isArray(p?.reverse_edges)) p.reverse_edges = [];
        if (Array.isArray(p?.live_preview?.matches)) p.live_preview = { ...p.live_preview, matches: [] };
      }
    ]
  });
}
