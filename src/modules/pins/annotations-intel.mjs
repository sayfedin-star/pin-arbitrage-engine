/**
 * Pin Annotations Intelligence Service (On-Demand / Lazy Inspector)
 *
 * Resolves official Pinterest Interest metrics (search volume, feed update time,
 * annotation ID, taxonomy category tree, and /ideas/ URL) for a pin's stored
 * visual_annotations + metadata.annotations_with_links using the cached zero-cookie
 * InterestResource lookup with bounded concurrency.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { classifyInterestHierarchy, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { fetchPinterestInterestVolume } from '../keywords/trends-service.mjs';
import { getWorkspaceSettings } from '../workspaces/context.mjs';
import {
  MAX_ANNOTATIONS_CAP,
  extractIdeaIdFromUrl,
  extractSlugFromIdeaUrl,
  extractStoredPinAnnotations,
  formatFeedUpdateTime,
  buildIdeasLink,
  runWithDeadlineSignal
} from './annotations-intel-helpers.mjs';

export {
  extractIdeaIdFromUrl,
  extractSlugFromIdeaUrl,
  extractStoredPinAnnotations,
  formatFeedUpdateTime,
  buildIdeasLink
};

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_OVERALL_TIMEOUT_MS = 10500;
const DEFAULT_PER_REQUEST_TIMEOUT_MS = 3500;

/**
 * Resolves InterestResource intelligence for a list of annotation descriptors
 * with bounded concurrency and an overall deadline budget (returning partial:true if exceeded),
 * sorting results descending by `search_volume`.
 */
export async function resolveAnnotationsIntel({
  annotations = [],
  fetchInterestFn = fetchPinterestInterestVolume,
  concurrency = DEFAULT_CONCURRENCY,
  force = false,
  overallTimeoutMs = DEFAULT_OVERALL_TIMEOUT_MS,
  perRequestTimeoutMs = DEFAULT_PER_REQUEST_TIMEOUT_MS,
  env = null,
  sql = null,
  refreshDays = undefined
} = {}) {
  const list = Array.isArray(annotations) ? annotations.slice(0, MAX_ANNOTATIONS_CAP) : [];
  if (list.length === 0) {
    return {
      annotations: [],
      total_search_volume: 0,
      checked_count: 0,
      resolved_count: 0,
      partial: false
    };
  }

  const deadlineMs = Math.max(50, Math.min(14000, Number(overallTimeoutMs) || DEFAULT_OVERALL_TIMEOUT_MS));
  const requestTimeoutMs = Math.max(50, Math.min(deadlineMs, Number(perRequestTimeoutMs) || DEFAULT_PER_REQUEST_TIMEOUT_MS));
  const deadlineController = new AbortController();
  let timedOut = false;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    deadlineController.abort(new Error(`Annotations intel overall timeout (${deadlineMs}ms)`));
  }, deadlineMs);
  if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

  const workerCount = Math.max(1, Math.min(Number(concurrency) || DEFAULT_CONCURRENCY, list.length));
  const results = new Array(list.length);
  let cursor = 0;

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < list.length && !deadlineController.signal.aborted) {
      const idx = cursor++;
      const item = list[idx];
      const fetchOpts = {
        force: Boolean(force),
        signal: deadlineController.signal,
        timeoutMs: requestTimeoutMs,
        env,
        ...(sql ? { sql, persistExpansions: false } : {}),
        ...(refreshDays !== undefined ? { refreshDays } : {})
      };
      const outcome = await runWithDeadlineSignal(
        () => fetchInterestFn(item.name, fetchOpts),
        deadlineController.signal
      );

      if (outcome.aborted) {
        timedOut = true;
        break;
      }

      const details = outcome.value;
      const isResolved = Boolean(details && details.success);
      const rawVolCandidate = details?.internal_search_count !== undefined
        ? details.internal_search_count
        : details?.search_volume;
      let searchVolume = null;
      let hasExplicitVolume = false;
      if (rawVolCandidate !== null && rawVolCandidate !== undefined && !(typeof rawVolCandidate === 'string' && rawVolCandidate.trim() === '')) {
        const parsedVol = Number(rawVolCandidate);
        if (Number.isFinite(parsedVol) && parsedVol >= 0) {
          const rounded = Math.round(parsedVol);
          if (rounded > 0) {
            searchVolume = rounded;
            hasExplicitVolume = true;
          } else if (rounded === 0 && details?.has_explicit_volume === true) {
            searchVolume = 0;
            hasExplicitVolume = true;
          }
        }
      }

      const rawInterestId = details?.id && String(details.id).trim() !== '0' ? String(details.id).trim() : null;
      const fallbackId = item.idea_id || extractIdeaIdFromUrl(item.url) || null;
      const annotationId = rawInterestId || fallbackId;

      const rawCrumbLinks = normalizeTaxonomyBreadcrumbLinks(
        details?.seo_breadcrumb_links || [],
        details?.seo_breadcrumbs || []
      );
      const hierarchy = isResolved
        ? classifyInterestHierarchy({
            slug: details?.url_name || '',
            label: details?.name || details?.key || item.name,
            interestId: rawInterestId,
            canonicalUrl: details?.canonical_url || null,
            mapped: true,
            links: rawCrumbLinks
          })
        : { is_standalone: false, category_tree: '', parent_branch: '', standalone_url: null };
      const breadcrumbs = hierarchy.is_standalone ? [] : rawCrumbLinks.map((c) => decodeHtmlEntities(c.name).trim()).filter(Boolean);
      const categoryTreeText = hierarchy.is_standalone ? '' : (hierarchy.category_tree || breadcrumbs.join(' > '));

      const rawFeedUpdate = details?.feed_update_time ?? null;
      const lastUpdated = (rawFeedUpdate && !String(rawFeedUpdate).includes('1970')) ? rawFeedUpdate : null;
      const lastUpdatedDisplay = formatFeedUpdateTime(lastUpdated);

      const link = buildIdeasLink({
        urlName: details?.url_name,
        annotationId,
        fallbackUrl: item.url,
        term: item.name
      });

      results[idx] = {
        annotation: item.name,
        search_volume: searchVolume,
        has_explicit_volume: hasExplicitVolume,
        last_updated: lastUpdated,
        last_updated_display: lastUpdatedDisplay,
        annotation_id: annotationId,
        category_tree: breadcrumbs,
        category_tree_text: categoryTreeText,
        is_standalone: Boolean(hierarchy.is_standalone),
        standalone_url: hierarchy.standalone_url || null,
        link,
        resolved: isResolved,
        _order: idx
      };
    }
  });

  try {
    await Promise.all(workers);
  } finally {
    clearTimeout(deadlineTimer);
  }

  const completed = results.filter(Boolean);
  const isPartial = Boolean(timedOut || completed.length < list.length);

  completed.sort((a, b) => {
    const volA = a.search_volume === null ? -1 : a.search_volume;
    const volB = b.search_volume === null ? -1 : b.search_volume;
    if (volB !== volA) {
      return volB - volA;
    }
    if (a.resolved !== b.resolved) {
      return a.resolved ? -1 : 1;
    }
    return a._order - b._order;
  });

  let totalSearchVolume = 0;
  let resolvedCount = 0;
  const cleanRows = completed.map(({ _order, ...row }) => {
    if (typeof row.search_volume === 'number' && Number.isFinite(row.search_volume) && row.search_volume > 0) {
      totalSearchVolume += row.search_volume;
    }
    if (row.resolved) resolvedCount++;
    return row;
  });

  return {
    annotations: cleanRows,
    total_search_volume: totalSearchVolume,
    checked_count: cleanRows.length,
    resolved_count: resolvedCount,
    partial: isPartial
  };
}

/**
 * Loads a pin's stored annotations from PostgreSQL (`universal_master_pins` +
 * optional `workspace_newborn_pins` overlay metadata) and resolves on-demand
 * Pinterest Interest metrics (0 DB writes, 0 cookies).
 */
export async function fetchPinAnnotationsIntel({
  sql,
  pinId,
  workspaceId = null,
  force = false,
  concurrency = DEFAULT_CONCURRENCY,
  maxItems = MAX_ANNOTATIONS_CAP,
  overallTimeoutMs = DEFAULT_OVERALL_TIMEOUT_MS,
  perRequestTimeoutMs = DEFAULT_PER_REQUEST_TIMEOUT_MS,
  env = null,
  refreshDays = undefined,
  fetchInterestFn = fetchPinterestInterestVolume
}) {
  const cleanPinId = String(pinId || '').trim();
  const parsedWid = Number(workspaceId);
  const cleanWid = Number.isInteger(parsedWid) && parsedWid > 0 ? parsedWid : null;
  const rows = await sql`
    SELECT
      ump.pin_id,
      ump.visual_annotations,
      COALESCE(ump.metadata, '{}'::jsonb) AS metadata,
      COALESCE(wnp.metadata, '{}'::jsonb) AS newborn_metadata
    FROM universal_master_pins ump
    LEFT JOIN workspace_newborn_pins wnp
      ON wnp.pin_id = ump.pin_id
      AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
    WHERE ump.pin_id = ${cleanPinId}
    LIMIT 1;
  `;

  const rowList = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (rowList.length === 0) {
    return {
      found: false,
      payload: null
    };
  }

  const safeCap = Math.max(1, Math.min(Number(maxItems) || MAX_ANNOTATIONS_CAP, MAX_ANNOTATIONS_CAP));
  const mergedByKey = new Map();
  const addItems = (items) => {
    for (const item of items) {
      const key = item.name.toLowerCase();
      const existing = mergedByKey.get(key);
      if (!existing) {
        mergedByKey.set(key, { ...item });
      } else {
        mergedByKey.set(key, {
          name: existing.name || item.name,
          idea_id: existing.idea_id || item.idea_id || null,
          url: existing.url || item.url || null
        });
      }
    }
  };

  for (const row of rowList) {
    addItems(extractStoredPinAnnotations(row, { maxItems: MAX_ANNOTATIONS_CAP }).items);
    if (row.newborn_metadata) {
      addItems(extractStoredPinAnnotations({ visual_annotations: [], metadata: row.newborn_metadata }, { maxItems: MAX_ANNOTATIONS_CAP }).items);
    }
  }

  const allMerged = Array.from(mergedByKey.values());
  const extracted = {
    items: allMerged.slice(0, safeCap),
    totalStoredCount: allMerged.length,
    capped: allMerged.length > safeCap
  };
  let resolvedRefreshDays = refreshDays;
  if (resolvedRefreshDays === undefined && sql && typeof sql === 'function' && cleanWid) {
    const wsSettings = await getWorkspaceSettings(sql, cleanWid).catch(() => null);
    if (wsSettings && wsSettings.default_taxonomy_refresh_days !== undefined) {
      resolvedRefreshDays = wsSettings.default_taxonomy_refresh_days;
    }
  }
  const resolved = await resolveAnnotationsIntel({
    annotations: extracted.items,
    fetchInterestFn,
    concurrency,
    force,
    overallTimeoutMs,
    perRequestTimeoutMs,
    env,
    sql,
    refreshDays: resolvedRefreshDays
  });

  return {
    found: true,
    payload: {
      success: true,
      pin_id: cleanPinId,
      partial: Boolean(resolved.partial),
      annotations: resolved.annotations,
      total_search_volume: resolved.total_search_volume,
      checked_count: resolved.checked_count,
      resolved_count: resolved.resolved_count,
      total_stored_count: extracted.totalStoredCount,
      capped: extracted.capped,
      fetched_at: new Date().toISOString()
    }
  };
}
