/**
 * src/modules/keywords/trends-related-interests.mjs
 *
 * Uncapped Pinterest Related Interests & Ideas Pivots Fan-Out Resolver (`< 250 LOC`).
 * Pure leaf imported by `src/modules/keywords/trends-interest.mjs` (0 cycles).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { Semaphore } from '../../utils.mjs';
import { relatedInterestsCache } from '../../lib/cache-registry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { persistInterestExpansions } from './expansion-engine.mjs';

export const PINTEREST_FANOUT_CONCURRENCY = 4;

export function clearRelatedInterestsCache() {
  relatedInterestsCache.clear();
}

function formatUpdateDate(dateStr) {
  if (!dateStr || String(dateStr).includes('1970')) return 'Recent';
  try {
    return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  } catch (_) {
    return 'Recent';
  }
}

function resolveInterestVolumeWire(details) {
  const raw = details?.internal_search_count !== undefined ? details.internal_search_count : details?.search_volume;
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { search_volume: null, formatted_volume: '—' };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { search_volume: null, formatted_volume: '—' };
  const rounded = Math.round(n);
  if (rounded === 0 && details?.has_explicit_volume !== true) {
    return { search_volume: null, formatted_volume: '—' };
  }
  return { search_volume: rounded, formatted_volume: rounded.toLocaleString() };
}

function decodeInterestItemWire(item) {
  if (!item || typeof item !== 'object') return item;
  const crumbs = Array.isArray(item.breadcrumbs)
    ? item.breadcrumbs.map((b) => decodeHtmlEntities(String(b || ''))).filter(Boolean)
    : [];
  return {
    ...item,
    annotation: item.annotation != null ? decodeHtmlEntities(String(item.annotation)) : item.annotation,
    breadcrumbs: crumbs,
    category_tree: crumbs.join(' > ')
  };
}

/**
 * Fetches complete Related Interests and Sub-Niche Additions/Pivots for a keyword (UNCAPPED)
 * using the injected `fetchInterestVolumeFn` from `trends-interest.mjs`.
 */
export async function fetchKeywordRelatedInterestsWith(fetchInterestVolumeFn, term, mode = 'both', options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm || cleanTerm.length < 2) {
    return { success: false, error: 'Query term must be at least 2 characters' };
  }

  const cacheKey = `${cleanTerm}_${mode}`;
  const fetchOpts = {
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
    env: options?.env,
    force: options?.force,
    ...(options?.sql ? { sql: options.sql, persistExpansions: false } : {}),
    ...(options?.refreshDays !== undefined ? { refreshDays: options.refreshDays } : {}),
    ...(options?.skipCacheWrite !== undefined ? { skipCacheWrite: options.skipCacheWrite } : {})
  };

  const payload = await relatedInterestsCache.getOrFetch(
    cacheKey,
    async () => {
      const main = await fetchInterestVolumeFn(cleanTerm, fetchOpts);
      const mainId = normalizePinterestInterestId(main?.id ?? main?.interest_id);
      if (!main || !mainId) {
        return {
          success: false,
          term: cleanTerm,
          error: `No official Pinterest Interest Annotation found for "${cleanTerm}". Pinterest has not indexed this term as a taxonomy node yet.`,
          main: null,
          related_interests: [],
          additions: [],
          all: []
        };
      }

      const mainVol = resolveInterestVolumeWire(main);
      const mainRow = {
        annotation: main.key,
        search_volume: mainVol.search_volume,
        formatted_volume: mainVol.formatted_volume,
        last_updated: formatUpdateDate(main.feed_update_time),
        annotation_id: mainId,
        category_tree: main.seo_breadcrumbs.join(' > '),
        breadcrumbs: main.seo_breadcrumbs,
        link: `https://www.pinterest.com/ideas/${main.url_name}/${mainId}/`,
        type: 'main'
      };

      const interestSem = new Semaphore(PINTEREST_FANOUT_CONCURRENCY);
      const relatedPromises = [];
      const additionPromises = [];

      if (mode === 'both' || mode === 'related') {
        const relatedList = Array.isArray(main.seo_related_objects) ? main.seo_related_objects : [];
        for (const item of relatedList) {
          if (!item?.name) continue;
          relatedPromises.push(interestSem.run(async () => {
            const details = await fetchInterestVolumeFn(item.name, fetchOpts);
            const vol = resolveInterestVolumeWire(details);
            const safeAnnoId = normalizePinterestInterestId(details?.id ?? details?.interest_id)
              || normalizePinterestInterestId(item.id)
              || '';
            const breadcrumbs = details?.seo_breadcrumbs || main.seo_breadcrumbs.slice(0, -1);
            const urlName = slugifyInterestTerm(details?.url_name || item.name) || encodeURIComponent(String(item.name || '').replace(/[\s_]+/g, '-'));
            const link = safeAnnoId
              ? `https://www.pinterest.com/ideas/${urlName}/${safeAnnoId}/`
              : `https://www.pinterest.com/ideas/${urlName}/`;

            return {
              annotation: details?.key || item.name,
              search_volume: vol.search_volume,
              formatted_volume: vol.formatted_volume,
              last_updated: formatUpdateDate(details?.feed_update_time),
              annotation_id: safeAnnoId,
              category_tree: breadcrumbs.join(' > '),
              breadcrumbs,
              link,
              type: 'related'
            };
          }));
        }
      }

      if (mode === 'both' || mode === 'additions') {
        const pivotsList = Array.isArray(main.ideas_pivots) ? main.ideas_pivots : [];
        for (const pivot of pivotsList) {
          const pivotTerm = pivot?.full_name || pivot?.label || '';
          if (!pivotTerm) continue;
          additionPromises.push(interestSem.run(async () => {
            const details = await fetchInterestVolumeFn(pivotTerm, fetchOpts);
            const vol = resolveInterestVolumeWire(details);
            const safeAnnoId = normalizePinterestInterestId(details?.id ?? details?.interest_id)
              || normalizePinterestInterestId(pivot.id)
              || '';
            const breadcrumbs = details?.seo_breadcrumbs || [...main.seo_breadcrumbs, pivot.label].filter(Boolean);
            const safePivotUrl = sanitizeHttpUrl(String(pivot.url || ''), { allowRelative: true });
            const link = safePivotUrl
              ? (safePivotUrl.startsWith('/') ? `https://www.pinterest.com${safePivotUrl}` : safePivotUrl)
              : (safeAnnoId ? `https://www.pinterest.com/ideas/${encodeURIComponent(slugifyInterestTerm(pivotTerm) || 'ideas')}/${safeAnnoId}/` : '');

            return {
              annotation: pivotTerm,
              search_volume: vol.search_volume,
              formatted_volume: vol.formatted_volume,
              last_updated: formatUpdateDate(details?.feed_update_time),
              annotation_id: safeAnnoId,
              category_tree: breadcrumbs.join(' > '),
              breadcrumbs,
              link,
              type: 'addition'
            };
          }));
        }
      }

      const [settledRelated, settledAdditions] = await Promise.all([
        Promise.allSettled(relatedPromises),
        Promise.allSettled(additionPromises)
      ]);

      for (const r of settledRelated) {
        if (r.status === 'rejected' && isFatalPgSqlError(r.reason)) throw r.reason;
      }
      for (const r of settledAdditions) {
        if (r.status === 'rejected' && isFatalPgSqlError(r.reason)) throw r.reason;
      }

      const relatedInterests = settledRelated
        .filter((r) => r.status === 'fulfilled' && r.value)
        .map((r) => r.value)
        .sort((a, b) => (b.search_volume ?? -1) - (a.search_volume ?? -1));

      const additions = settledAdditions
        .filter((r) => r.status === 'fulfilled' && r.value)
        .map((r) => r.value)
        .sort((a, b) => (b.search_volume ?? -1) - (a.search_volume ?? -1));

      return {
        success: true,
        term: cleanTerm,
        main: mainRow,
        related_interests: relatedInterests,
        additions,
        all: [mainRow, ...relatedInterests, ...additions]
      };
    },
    { forceRefresh: Boolean(options?.force), shouldCache: (val) => Boolean(val?.success) }
  );

  if (payload?.success && typeof options?.sql === 'function') {
    await persistInterestExpansions(options.sql, {
      workspaceId: options.workspaceId || 1,
      folderId: options.folderId ?? null,
      seedKeywordId: options.seedKeywordId ?? null,
      seedTerm: cleanTerm,
      relatedInterests: (payload.related_interests || []).map((r) => ({
        name: r.annotation,
        id: r.annotation_id,
        url: r.link,
        score: r.search_volume
      })),
      ideasPivots: (payload.additions || []).map((p) => ({
        name: p.annotation,
        id: p.annotation_id,
        url: p.link,
        score: p.search_volume
      })),
      hopDepth: options.hopDepth ?? 1,
      country: options.country || 'US'
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[trends-interest] persistInterestExpansions (related) failed:', redactSecrets(err?.message || String(err)));
    });
  }

  if (!payload?.success) return payload;
  const wireMain = decodeInterestItemWire(payload.main);
  const wireRelated = (payload.related_interests || []).map(decodeInterestItemWire);
  const wireAdditions = (payload.additions || []).map(decodeInterestItemWire);
  return {
    ...payload,
    main: wireMain,
    related_interests: wireRelated,
    additions: wireAdditions,
    all: [wireMain, ...wireRelated, ...wireAdditions].filter(Boolean)
  };
}
