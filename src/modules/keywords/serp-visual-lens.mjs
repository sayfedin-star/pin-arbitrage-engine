/**
 * src/modules/keywords/serp-visual-lens.mjs
 *
 * Hybrid SERP Camera Lens Service (`fetchVisualSearchLens`, `< 310 LOC`).
 *
 * Resolution chain (eliminates broken `VisualLiveSearchResource` -> `BaseSearchResource` title fallback):
 *   1. Workspace-isolated `pin_visual_search_cache (workspace_id, pin_id)` (bypassed on `?refresh=true`)
 *   2. Persisted `candidate_graph_nodes` (`idx_cgn_seed_extracted`) fast preview (0 Pinterest requests!)
 *   3. Live page-1 `RelatedModulesResource/get` preview (Auth cookie -> Guest fallback), cached 7d
 *
 * Pairs fast preview results with on-demand `seed_deep` launch metadata (`/api/keywords/visual-search/seed-deep`).
 */

import {
  getCachedVisualSearchMatches,
  setCachedVisualSearchMatches,
  invalidateCachedVisualSearchMatches
} from './visual-lens-cache.mjs';
import {
  CircuitBreakerOpenError,
  extractPinFromHtml,
  PINTEREST_PAGE_HEADERS,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import {
  isWireDecoded,
  markWireDecoded,
  sanitizeHttpUrl,
  sanitizeWireMetadata,
  sanitizeWireAnnotations
} from '../../domain/wire-sanitizer.mjs';
import { extractPinTitle } from './analytics.mjs';
import { fetchLiveRelatedPinsPreview } from './visual-lens-live.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_RELATED_PIN_ENGINE_MODES,
  getWorkspaceSettings,
  normalizeRelatedPinEngineMode,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';

function isDbCacheCompatibleWithEngineMode(matches, requestedEngineMode) {
  if (!Array.isArray(matches) || matches.length === 0) return false;
  const hasDegradedFallback = matches.some(
    (m) => m?.provenance === 'related_modules_guest_fallback' || m?.degraded_fallback === true
  );
  if (hasDegradedFallback && (requestedEngineMode === 'seo_pure' || requestedEngineMode === 'both')) {
    return false;
  }
  const taggedMode = matches.find((m) => typeof m?.engine_mode === 'string' && m.engine_mode.trim())?.engine_mode;
  if (taggedMode) {
    return normalizeRelatedPinEngineMode(taggedMode, 'seo_pure') === requestedEngineMode;
  }
  const hasSeoOnlyTag = matches.some((m) => m?.provenance === 'related_pin_feed_seo_preview');
  const hasDualTag = matches.some((m) => m?.provenance === 'related_dual_merge_preview');
  const hasModTag = matches.some((m) => m?.provenance === 'related_modules_auth_preview' || m?.provenance === 'related_modules_guest_preview');
  if (hasSeoOnlyTag && requestedEngineMode !== 'seo_pure') return false;
  if (hasDualTag && requestedEngineMode !== 'both') return false;
  if (hasModTag && requestedEngineMode === 'both') return false;
  return true;
}

function sanitizeSeedPin(seed, { decodeText = true } = {}) {
  if (!seed || typeof seed !== 'object') return seed || null;
  const skip = !decodeText || isWireDecoded(seed);
  const out = {
    ...seed,
    title: seed.title != null ? (skip ? String(seed.title) : decodeHtmlEntities(String(seed.title))) : seed.title,
    image_url: seed.image_url ? (sanitizeHttpUrl(String(seed.image_url)) || null) : null
  };
  if ('destination_url' in out && out.destination_url != null) {
    out.destination_url = sanitizeHttpUrl(String(out.destination_url)) || '';
  }
  if ('metadata' in out && out.metadata != null) {
    out.metadata = sanitizeWireMetadata(out.metadata, { fallback: {}, decodeText });
  }
  if ('visual_annotations' in out && out.visual_annotations != null) {
    out.visual_annotations = sanitizeWireAnnotations(out.visual_annotations, 0, { decodeText });
  }
  return (decodeText || isWireDecoded(seed)) ? markWireDecoded(out) : out;
}

function sanitizeVisualMatches(matches, { decodeText = true } = {}) {
  if (!Array.isArray(matches)) return [];
  return matches.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const skip = !decodeText || isWireDecoded(m);
    const out = {
      ...m,
      title: m.title != null ? (skip ? String(m.title) : decodeHtmlEntities(String(m.title))) : m.title,
      image_url: m.image_url ? sanitizeHttpUrl(String(m.image_url)) : '',
      destination_url: m.destination_url ? sanitizeHttpUrl(String(m.destination_url)) : ''
    };
    if ('metadata' in out && out.metadata != null) {
      out.metadata = sanitizeWireMetadata(out.metadata, { fallback: {}, decodeText });
    }
    if ('visual_annotations' in out && out.visual_annotations != null) {
      out.visual_annotations = sanitizeWireAnnotations(out.visual_annotations, 0, { decodeText });
    }
    return decodeText ? markWireDecoded(out) : out;
  });
}

function classifyMatchSimilarity(domain, titleText, seedRow, seedWords) {
  const isSameDomain = Boolean(domain && seedRow?.domain && domain.toLowerCase() === String(seedRow.domain).toLowerCase());
  const itemWords = String(titleText || '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);
  const overlap = seedWords.filter((w) => itemWords.includes(w)).length;
  const isTemplateMatch = !isSameDomain && seedWords.length > 0 && (overlap / seedWords.length) >= 0.4;
  return {
    similarity_type: isSameDomain ? 'DOMAIN_CLONE' : (isTemplateMatch ? 'TEMPLATE_CLONE' : 'RELATED_GRAPH_MATCH'),
    similarity_badge: isSameDomain ? 'Competitor Clone' : (isTemplateMatch ? 'Template Match' : 'Related Pin')
  };
}

const VISUAL_CACHE_MAX = 500;
const VISUAL_TTL_MS = 15 * 60 * 1000;
const visualSearchCache = new TtlSingleflightCache({
  maxEntries: VISUAL_CACHE_MAX,
  defaultTtlMs: VISUAL_TTL_MS
});

async function lookupSeedPinRow(sql, cleanPin) {
  if (!sql) return null;
  try {
    const [row] = await sql`
      SELECT pin_id, title, image_url, clean_domain AS domain, save_count
      FROM universal_master_pins
      WHERE pin_id = ${cleanPin}
      LIMIT 1;
    `;
    return row || null;
  } catch (err) {
    console.warn(`[fetchVisualSearchLens] Seed pin lookup warning for ${cleanPin}:`, err?.message || err);
    return null;
  }
}

async function loadExistingRelatedGraphPreview(sql, cleanPin, seedRow, wid, limit = 24) {
  if (!sql || typeof sql !== 'function') return { total: 0, matches: [] };
  const numericWid = parsePositiveWorkspaceId(wid) || DEFAULT_WORKSPACE_ID;
  const wsSeedGateSql = sql`
    (
      EXISTS (
        SELECT 1 FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.workspace_id = ${numericWid}
          AND cpgs.seed_pin_id = cgn.seed_pin_id
          AND (cpgs.status = 'crawled' OR cpgs.last_crawled_at IS NOT NULL)
      )
      OR EXISTS (
        SELECT 1 FROM competitor_seed_pins csp
        WHERE csp.workspace_id = ${numericWid}
          AND csp.pin_id = cgn.seed_pin_id
          AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at)
      )
    )
  `;
  try {
    const [rows, countRows] = await Promise.all([
      sql`
        SELECT
          cgn.candidate_pin_id,
          COALESCE(ump.title, cgn.title) AS title,
          COALESCE(ump.image_url, cgn.image_url) AS image_url,
          COALESCE(ump.clean_domain, cgn.domain, '') AS domain,
          COALESCE(ump.destination_url, cgn.destination_url, '') AS destination_url,
          COALESCE(ump.save_count, cgn.saves) AS save_count,
          COALESCE(ump.repin_count, cgn.repins) AS repin_count,
          cgn.provenance_engine
        FROM candidate_graph_nodes cgn
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        WHERE cgn.seed_pin_id = ${cleanPin}
          AND ${wsSeedGateSql}
        ORDER BY cgn.extracted_at DESC NULLS LAST, COALESCE(ump.save_count, cgn.saves) DESC NULLS LAST
        LIMIT ${limit};
      `,
      sql`
        SELECT COUNT(*)::int AS total
        FROM candidate_graph_nodes cgn
        WHERE cgn.seed_pin_id = ${cleanPin}
          AND ${wsSeedGateSql};
      `
    ]);
    const total = Number(countRows?.[0]?.total || 0);
    if (!Array.isArray(rows) || rows.length === 0) return { total, matches: [] };

    const seedWords = (seedRow?.title || '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);
    const matches = rows.map((r) => {
      const rawTitle = String(r.title || '');
      const decodedTitle = decodeHtmlEntities(rawTitle);
      const cls = classifyMatchSimilarity(r.domain || '', decodedTitle, seedRow, seedWords);
      return {
        pin_id: String(r.candidate_pin_id),
        title: rawTitle,
        image_url: sanitizeHttpUrl(String(r.image_url || '')) || '',
        domain: r.domain || '',
        destination_url: sanitizeHttpUrl(String(r.destination_url || '')) || '',
        save_count: r.save_count != null ? Number(r.save_count) : null,
        repin_count: r.repin_count != null ? Number(r.repin_count) : null,
        provenance_engine: r.provenance_engine || 'P2P_TWO_TOWER',
        ...cls,
        provenance: 'candidate_graph_nodes'
      };
    });
    return { total, matches };
  } catch (err) {
    console.warn(`[fetchVisualSearchLens] candidate_graph_nodes preview warning for ${cleanPin}:`, err?.message || err);
    return { total: 0, matches: [] };
  }
}

export async function fetchVisualSearchLens(
  sql,
  pinId,
  cookie = null,
  env = null,
  options = {}
) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) throw new Error('Pin ID is required for Visual Lens');
  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? options?.workspace_id ?? env?.workspaceId) || DEFAULT_WORKSPACE_ID;
  const refresh = Boolean(options?.refresh === true || options?.force === true);
  let resolvedEngineMode = options?.engineMode ?? options?.engine_mode ?? null;
  if (!resolvedEngineMode && typeof sql === 'function') {
    const ws = await getWorkspaceSettings(sql, wid);
    resolvedEngineMode = ws?.pin_graph_rules?.engine_mode || 'seo_pure';
  }
  const effectiveCookie = cookie || '';
  const engineMode = normalizeRelatedPinEngineMode(resolvedEngineMode, 'seo_pure');
  const cacheKey = `ws:${wid}:${engineMode}:${cleanPin}`;
  const wsOpts = { workspaceId: wid };

  const hybridEnvelope = (payload, extra = {}) => ({
    ...payload,
    engine_mode: engineMode,
    seed_deep_launch_url: `/api/pins/${cleanPin}/related-pins/crawl`,
    related_pins_url: `/api/pins/${cleanPin}/related-pins`,
    ...extra
  });

  if (refresh) {
    for (const m of VALID_RELATED_PIN_ENGINE_MODES) {
      visualSearchCache.delete?.(`ws:${wid}:${m}:${cleanPin}`);
    }
    await invalidateCachedVisualSearchMatches(sql, cleanPin, wsOpts);
  }

  if (!refresh) {
    const l1Hit = visualSearchCache.get(cacheKey);
    if (l1Hit) {
      return hybridEnvelope({
        success: true,
        pin_id: cleanPin,
        matches: sanitizeVisualMatches(l1Hit.matches),
        seed_pin: sanitizeSeedPin(l1Hit.seed_pin),
        source_mode: l1Hit.source_mode || 'visual_cache',
        related_graph_count: Number(l1Hit.related_graph_count || 0),
        cached: true
      });
    }

    const dbCached = await getCachedVisualSearchMatches(sql, cleanPin, wsOpts);
    if (dbCached && isDbCacheCompatibleWithEngineMode(dbCached.matches, engineMode)) {
      const seedPin = dbCached.seed_pin || await lookupSeedPinRow(sql, cleanPin);
      const rawSeedPin = sanitizeSeedPin(seedPin, { decodeText: false });
      const rawMatches = sanitizeVisualMatches(dbCached.matches, { decodeText: false });
      const graphMeta = await loadExistingRelatedGraphPreview(sql, cleanPin, seedPin, wid, 1);
      visualSearchCache.set(cacheKey, {
        matches: rawMatches,
        seed_pin: rawSeedPin,
        source_mode: 'visual_cache',
        related_graph_count: graphMeta.total
      });
      return hybridEnvelope({
        success: true,
        pin_id: cleanPin,
        matches: sanitizeVisualMatches(rawMatches),
        seed_pin: sanitizeSeedPin(rawSeedPin),
        source_mode: 'visual_cache',
        related_graph_count: graphMeta.total,
        cached: true
      });
    }
  }

  const { value, cached } = await visualSearchCache.getOrFetchWithMeta(
    cacheKey,
    async () => {
      let pinRow = await lookupSeedPinRow(sql, cleanPin);
      if (!pinRow?.title) {
        let pinRes;
        try {
          pinRes = await pinterestFetch(`https://www.pinterest.com/pin/${cleanPin}/`, {
            headers: PINTEREST_PAGE_HEADERS,
            signal: AbortSignal.timeout(6000)
          });
          if (pinRes.ok) {
            const html = await pinRes.text();
            const ext = extractPinFromHtml(html, cleanPin);
            if (ext) {
              pinRow = markWireDecoded({
                pin_id: cleanPin,
                title: ext.title || ext.seo_title || ext.alt_text || '',
                domain: ext.domain || '',
                image_url: ext.image_url || null,
                save_count: Number(ext.saves || 0)
              });
            }
          }
        } catch (err) {
          console.warn(`[fetchVisualSearchLens] Fallback pin HTML fetch warning for pin ${cleanPin}:`, err.message);
        } finally {
          if (pinRes?.body && !pinRes.bodyUsed) await pinRes.body.cancel().catch(() => {});
        }
      }

      // Stage 2: Reuse persisted `candidate_graph_nodes` when available (0 Pinterest requests, workspace-gated)
      const graphPreview = await loadExistingRelatedGraphPreview(sql, cleanPin, pinRow, wid, 24);
      if (!refresh && graphPreview.matches.length > 0) {
        const rawSeedPin = sanitizeSeedPin(pinRow, { decodeText: false });
        const rawMatches = sanitizeVisualMatches(graphPreview.matches, { decodeText: false });
        await setCachedVisualSearchMatches(sql, cleanPin, rawMatches, 7, wsOpts, rawSeedPin);
        return {
          success: true,
          pin_id: cleanPin,
          seed_pin: rawSeedPin,
          matches: rawMatches,
          source_mode: 'candidate_graph_nodes',
          related_graph_count: graphPreview.total
        };
      }

      // Stage 3: Live Page-1 Related Pins preview honoring `pin_graph_rules.engine_mode` (`seo_pure` | `personalized` | `both`)
      const { items: rawPins, sourceMode } = await fetchLiveRelatedPinsPreview(cleanPin, {
        cookie: effectiveCookie,
        engineMode,
        ...(typeof options?.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {})
      });

      try {
        const matches = [];
        const seen = new Set([cleanPin]);
        const seedWords = (pinRow?.title || '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);

        for (const item of rawPins) {
          if (!item || item.format === 'Related Interests') continue;
          const cleanMatchId = extractCanonicalNumericPinId(item);
          if (!cleanMatchId || seen.has(cleanMatchId)) continue;
          seen.add(cleanMatchId);

          const rawTitle = String(extractPinTitle(item) || '');
          const decodedTitleForMatch = decodeHtmlEntities(rawTitle);
          if (decodedTitleForMatch === 'Explore featured boards') continue;
          const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || null;
          const img = sanitizeHttpUrl(String(rawImg || ''));
          if (!img) continue;
          let domain = item.domain || item.link_domain?.id || '';
          if (!domain && item.link) {
            try { domain = new URL(item.link).hostname; } catch (_) {}
          }

          const rawSaves = item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count ?? null;
          const saves = rawSaves !== null && Number.isFinite(Number(rawSaves)) ? Math.max(0, Math.round(Number(rawSaves))) : null;
          const cls = classifyMatchSimilarity(domain, decodedTitleForMatch, pinRow, seedWords);

          const isDegradedGuestFallback = sourceMode === 'related_modules_guest_fallback';
          matches.push({
            pin_id: cleanMatchId,
            title: rawTitle,
            image_url: img,
            domain,
            destination_url: sanitizeHttpUrl(String(item.link || '')),
            save_count: saves,
            provenance_engine: item._preview_provenance_engine || (engineMode === 'seo_pure' && !isDegradedGuestFallback ? 'P2P_SEO_PURE' : 'P2P_TWO_TOWER'),
            engine_mode: isDegradedGuestFallback ? 'personalized' : engineMode,
            ...(isDegradedGuestFallback ? { degraded_fallback: true } : {}),
            ...cls,
            provenance: sourceMode
          });
        }

        const effectiveMatches = matches.length > 0 ? matches : graphPreview.matches;
        const effectiveSource = matches.length > 0 ? sourceMode : (graphPreview.matches.length > 0 ? 'candidate_graph_nodes' : sourceMode);
        const isDegradedResult = effectiveSource === 'related_modules_guest_fallback' || effectiveSource === 'related_pin_feed_auth_required';
        const rawSeedPin = sanitizeSeedPin(pinRow, { decodeText: false });
        const rawMatches = sanitizeVisualMatches(effectiveMatches, { decodeText: false });
        if (rawMatches.length > 0 && !isDegradedResult) {
          await setCachedVisualSearchMatches(sql, cleanPin, rawMatches, 7, wsOpts, rawSeedPin);
        }
        return {
          success: true,
          pin_id: cleanPin,
          seed_pin: rawSeedPin,
          matches: rawMatches,
          source_mode: effectiveSource,
          related_graph_count: graphPreview.total,
          ...(isDegradedResult ? { degraded_fallback: true } : {})
        };
      } catch (err) {
        if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') {
          throw err;
        }
        console.warn(`[!] fetchVisualSearchLens error for pin ${cleanPin}:`, err.message);
        return { success: false, pin_id: cleanPin, matches: [], error: err.message };
      }
    },
    { shouldCache: (val) => Boolean(val?.success && !val?.degraded_fallback && Array.isArray(val.matches) && val.matches.length > 0) }
  );

  if (!value?.success) return value;
  return hybridEnvelope({
    ...value,
    seed_pin: sanitizeSeedPin(value.seed_pin),
    matches: sanitizeVisualMatches(value.matches),
    cached
  });
}
