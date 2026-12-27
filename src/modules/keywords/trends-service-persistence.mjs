/**
 * src/modules/keywords/trends-service-persistence.mjs
 *
 * Extracted DB cache hydration, taxonomy sync, popular-pins history sync,
 * and keyword expansion persistence helpers for `trends-service.mjs`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { setTrendsCacheEntry } from './trends-cache.mjs';
import { persistInterestExpansions, persistTrendsExpansions } from './expansion-engine.mjs';
import { buildCanonicalTaxonomyChain } from './taxonomy-service.mjs';
import { fetchPinterestTrendsCollage } from './trends-interest.mjs';
import {
  backfillCollageImagesFromPopularPins,
  syncPopularPinsHistory,
  loadKeywordPopularPinsHistory
} from './trends-popular-pins.mjs';

function warnNonFatalPg(label, err) {
  console.warn(`[trends-service] ${label}:`, redactSecrets(err?.message || String(err)));
}

export async function hydrateDbCachedTrendsPayload(sql, {
  payload,
  cleanTerm,
  safeCountry,
  includeCollage,
  skipCacheWrite,
  readOnly,
  options = {}
}) {
  let cachedPayload = { ...payload };
  const existingCollage = Array.isArray(cachedPayload.collage_images)
    ? backfillCollageImagesFromPopularPins(cachedPayload.collage_images, [], 9)
    : [];
  if (existingCollage.length === 0 && includeCollage) {
    const healedRaw = await fetchPinterestTrendsCollage(cleanTerm, safeCountry, {
      sql,
      force: false,
      skipCacheWrite: skipCacheWrite || readOnly,
      signal: options?.signal || null
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('trends_collage heal failed', err); return []; });
    const healedImages = backfillCollageImagesFromPopularPins(healedRaw, [], 9);
    if (healedImages.length > 0) {
      cachedPayload = { ...cachedPayload, collage_images: healedImages };
      if (!skipCacheWrite && !readOnly) {
        await setTrendsCacheEntry(sql, {
          cacheKind: 'term_trends', country: safeCountry, filterKey: cleanTerm, payload: cachedPayload, ttlSeconds: 21600
        }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('trends_cache collage heal failed', err); });
      }
    }
  }
  if (options?.seedKeywordId && Array.isArray(cachedPayload.collage_images) && cachedPayload.collage_images.length > 0 && !readOnly && !skipCacheWrite) {
    await syncPopularPinsHistory(sql, {
      keywordId: options.seedKeywordId, term: cleanTerm, country: safeCountry, collageImages: cachedPayload.collage_images, workspaceId: options.workspaceId ?? null
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('popular pins history sync failed', err); });
  }
  if (options?.seedKeywordId) {
    const histPins = await loadKeywordPopularPinsHistory(sql, {
      keywordId: options.seedKeywordId, country: safeCountry, term: cachedPayload.term || cleanTerm, workspaceId: options.workspaceId ?? null
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('popular pins history load failed', err); return []; });
    if (Array.isArray(histPins) && histPins.length > 0) cachedPayload = { ...cachedPayload, popular_pins: histPins };
  }
  return cachedPayload;
}

export async function persistTrendsFetchSideEffects(sql, {
  value: initialValue,
  cleanTerm,
  safeCountry,
  skipCacheWrite,
  readOnly,
  shouldPersistExpansions,
  options = {}
}) {
  let value = initialValue;
  let trendsExpansionsUpserted = 0;

  if (!skipCacheWrite) {
    await setTrendsCacheEntry(sql, {
      cacheKind: 'term_trends', country: safeCountry, filterKey: cleanTerm, payload: value, ttlSeconds: 21600
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('trends_cache write failed', err); });
    if (!readOnly && Array.isArray(value.collage_images) && value.collage_images.length > 0) {
      await syncPopularPinsHistory(sql, {
        keywordId: options.seedKeywordId ?? null,
        term: value.term || cleanTerm,
        country: safeCountry,
        collageImages: value.collage_images,
        workspaceId: options.workspaceId ?? null
      }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('popular pins history sync failed', err); });
    }
  }
  if (options?.seedKeywordId) {
    const histPins = await loadKeywordPopularPinsHistory(sql, {
      keywordId: options.seedKeywordId, country: safeCountry, term: value.term || cleanTerm, workspaceId: options.workspaceId ?? null
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('popular pins history load failed', err); return []; });
    if (Array.isArray(histPins) && histPins.length > 0) {
      value = { ...value, popular_pins: histPins };
    }
  }

  const syncedVol = Math.round(Number(value.exact_volume || 0));
  if (value.interest_found && syncedVol > 0 && !readOnly && !skipCacheWrite) {
    try {
      const rawCrumbs = Array.isArray(value.category_tree_links) && value.category_tree_links.length > 0
        ? value.category_tree_links
        : (Array.isArray(value.category_tree) ? value.category_tree : []);
      const chain = buildCanonicalTaxonomyChain(rawCrumbs, {
        keyword: value.term || cleanTerm,
        interestId: value.annotation_id || null,
        searchVolume: syncedVol
      });
      await sql`
        UPDATE tracked_keywords
        SET
          search_volume = ${syncedVol},
          interest_id = COALESCE(${value.annotation_id || null}, interest_id),
          seo_breadcrumbs = CASE
            WHEN ${chain.length > 0} THEN ${jsonbParam(sql, chain)}
            ELSE seo_breadcrumbs
          END,
          taxonomy_checked_at = NOW(),
          updated_at = NOW()
        WHERE LOWER(BTRIM(keyword)) = ${cleanTerm};
      `;
    } catch (syncErr) {
      if (isFatalPgSqlError(syncErr)) throw syncErr;
      console.warn('[trends-service] tracked_keywords volume sync warning:', redactSecrets(syncErr?.message || String(syncErr)));
    }
  }

  if (shouldPersistExpansions && Array.isArray(value.related_trends) && value.related_trends.length > 0) {
    const trUp = await persistTrendsExpansions(sql, {
      workspaceId: options.workspaceId || 1,
      folderId: options.folderId ?? null,
      seedKeywordId: options.seedKeywordId ?? null,
      seedTerm: cleanTerm,
      items: value.related_trends.map((rt) => ({
        term: rt.term,
        expansion_score: Array.isArray(rt.counts) && rt.counts.length > 0 ? Number(rt.counts[rt.counts.length - 1] || 0) : 0
      })),
      sourceType: 'trends_related',
      country: safeCountry
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('persistTrendsExpansions failed', err); return { upserted_count: 0 }; });
    trendsExpansionsUpserted += Number(trUp?.upserted_count || 0);
  }

  const interestObjects = Array.isArray(value.related_interest_objects) && value.related_interest_objects.length > 0
    ? value.related_interest_objects
    : (value.related_interests || []);
  if (shouldPersistExpansions && (interestObjects.length > 0 || (Array.isArray(value.ideas_pivots) && value.ideas_pivots.length > 0))) {
    const intUp = await persistInterestExpansions(sql, {
      workspaceId: options.workspaceId || 1,
      folderId: options.folderId ?? null,
      seedKeywordId: options.seedKeywordId ?? null,
      seedTerm: cleanTerm,
      relatedInterests: interestObjects,
      ideasPivots: (value.ideas_pivots || []).map((p) => ({ name: p.full_name || p.label, id: p.id, url: p.url })),
      country: safeCountry
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; warnNonFatalPg('persistInterestExpansions failed', err); return { upserted_count: 0 }; });
    trendsExpansionsUpserted += Number(intUp?.upserted_count || 0);
  }

  return { value, trendsExpansionsUpserted };
}
