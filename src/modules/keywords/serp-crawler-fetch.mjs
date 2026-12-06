/**
 * src/modules/keywords/serp-crawler-fetch.mjs
 *
 * Extracted `BaseSearchResource/get` pagination & historical baseline loader (`< 500 LOC`).
 */

import {
  getStandardPinterestHeaders,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { isCommercialOrAdPin, extractPromotedPinRecord } from './ad-filter.mjs';
import { extractRankedGuidesFromSearchResponse } from './expansion-engine.mjs';

export async function fetchSerpSearchPages({
  query,
  rawCookie,
  targetCount,
  maxPages,
  excludePromoted,
  excludeBoardsAndSuggestions,
  excludeIgnoredPins,
  ignoredPinSet,
  skipTopEnrich = false,
  onHeartbeat = null
}) {
  const cleanCookie = typeof rawCookie === 'string' ? rawCookie.trim() : '';
  const hasAuthCookie = Boolean(cleanCookie);
  let activeZone = hasAuthCookie ? 'AUTH_COOKIE' : 'ZERO_COOKIE';
  const guestHeaders = getStandardPinterestHeaders({
    zone: 'ZERO_COOKIE',
    referer: `https://www.pinterest.com/search/pins/?q=${query}`,
    extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
  });
  let headers = hasAuthCookie
    ? getStandardPinterestHeaders({
        zone: 'AUTH_COOKIE',
        cookie: cleanCookie,
        referer: `https://www.pinterest.com/search/pins/?q=${query}`,
        extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
      })
    : guestHeaders;

  const rawResults = [];
  const promotedPins = [];
  let bookmark = null;
  let page = 1;
  let preparedGuides = [];
  const seenPagingIds = new Set();
  const seenPromotedKeys = new Set();
  let organicPinsCollected = 0;
  let totalSlotCursor = 0;
  let paginationAbortedByHttp = false;
  let lastHeartbeatTime = Date.now();

  while (organicPinsCollected < targetCount && page <= maxPages) {
    const optionsObj = { query: decodeURIComponent(query), scope: 'pins', page_size: 50 };
    if (bookmark) optionsObj.bookmarks = [bookmark];
    const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=%2Fsearch%2Fpins%2F%3Fq%3D${query}&data=${encodeURIComponent(JSON.stringify({ options: optionsObj, context: {} }))}`;

    let res;
    try {
      res = await pinterestFetch(url, {
        zone: activeZone,
        cookie: activeZone === 'AUTH_COOKIE' ? cleanCookie : '',
        headers,
        signal: AbortSignal.timeout(8000)
      });
      if (res.status === 401 || res.status === 412) {
        if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
        if (activeZone === 'AUTH_COOKIE') {
          activeZone = 'ZERO_COOKIE';
          headers = guestHeaders;
          res = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers: guestHeaders, signal: AbortSignal.timeout(8000) });
        }
      } else if (res.status === 403 || res.status === 429) {
        if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, 2500 + Math.floor(Math.random() * 1500)));
        res = await pinterestFetch(url, {
          zone: activeZone,
          cookie: activeZone === 'AUTH_COOKIE' ? cleanCookie : '',
          headers,
          signal: AbortSignal.timeout(8000)
        });
      }

      if (!res.ok) {
        if (page === 1) throw new Error(`Pinterest Search API returned HTTP ${res.status}`);
        paginationAbortedByHttp = true;
        break;
      }

      const data = await res.json();
      const rr = data?.resource_response || {};
      const pageItems = rr?.data?.results || [];

      if (page === 1) preparedGuides = extractRankedGuidesFromSearchResponse(rr);
      if (pageItems.length === 0) break;
      rawResults.push(...pageItems);

      for (const it of pageItems) {
        if (!it || typeof it !== 'object') continue;
        if (excludeBoardsAndSuggestions && (it.format === 'Related Interests' || it.format === 'board' || it.type === 'board' || it.type === 'interstitial')) continue;
        const isAd = isCommercialOrAdPin(it);
        if (!isAd && it.type !== 'pin') continue;
        totalSlotCursor++;
        if (excludePromoted && isAd) {
          const adRec = extractPromotedPinRecord(it, {
            slot: totalSlotCursor,
            mode: activeZone === 'AUTH_COOKIE' ? 'auth' : 'guest'
          });
          if (adRec && !seenPromotedKeys.has(adRec.ad_identity_key)) {
            seenPromotedKeys.add(adRec.ad_identity_key);
            promotedPins.push(adRec);
          }
          continue;
        }
        if (it.type !== 'pin') continue;
        const pid = extractCanonicalNumericPinId(it);
        if (!pid) continue;
        if (excludeIgnoredPins && ignoredPinSet.has(pid)) continue;
        if (!seenPagingIds.has(pid)) {
          seenPagingIds.add(pid);
          organicPinsCollected++;
        }
      }

      const nextBookmark = rr.bookmark || (Array.isArray(rr.bookmarks) ? rr.bookmarks[0] : null) || rr.data?.bookmark || null;
      if (!nextBookmark || nextBookmark === '-end-' || nextBookmark === bookmark) break;
      bookmark = nextBookmark;
      page++;

      if (organicPinsCollected < targetCount && page <= maxPages) {
        const jitter = skipTopEnrich ? (800 + Math.floor(Math.random() * 600)) : (2500 + Math.floor(Math.random() * 1500));
        await new Promise((r) => setTimeout(r, jitter));
      }
      if (onHeartbeat && Date.now() - lastHeartbeatTime > 25000) {
        await onHeartbeat();
        lastHeartbeatTime = Date.now();
      }
    } catch (fetchErr) {
      if (page === 1) throw fetchErr;
      console.warn(`[crawlKeywordSERP] Pagination aborted on page ${page}:`, fetchErr?.message);
      paginationAbortedByHttp = true;
      break;
    } finally {
      if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
    }
  }

  return { rawResults, promotedPins, preparedGuides, seenPagingIds, paginationAbortedByHttp };
}

export async function loadSerpBaselines(sql, { kid, workspaceId = 1, seenPagingIds, todayIsoDate }) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const immediateSnapshots = await sql`
    SELECT
      ksp.pin_id, ksp.rank_position, ksp.prev_rank_position,
      ump.save_count, ump.repin_count, ump.comment_count, ksp.crawled_at,
      ump.created_at_pinterest, ump.creation_method, ump.is_hydrated AS is_deep_hydrated,
      ump.title, ump.image_url, COALESCE(ump.clean_domain, '') AS domain,
      ump.destination_url, ump.creator_username, ump.board_name,
      COALESCE(ump.metadata, '{}'::jsonb) AS metadata,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced = FALSE;
  `;

  const immediateMap = new Map();
  const baselineMap = new Map();
  let baselineSnapshotDate = null;

  for (const s of (immediateSnapshots || [])) {
    const pid = String(s.pin_id);
    immediateMap.set(pid, {
      snapshotId: null,
      rank: Number(s.rank_position || 0),
      saves: s.save_count != null ? Number(s.save_count) : null,
      repins: s.repin_count != null ? Number(s.repin_count) : null,
      comments: Number(s.comment_count || 0),
      title: s.title || '',
      imageUrl: s.image_url || null,
      domain: s.domain || '',
      destinationUrl: s.destination_url || '',
      creatorUsername: s.creator_username || '',
      visualAnnotations: s.visual_annotations || [],
      snapshotDate: s.crawled_at,
      createdAt: s.crawled_at,
      created_at_pinterest: s.created_at_pinterest,
      creation_method: s.creation_method,
      is_deep_hydrated: Boolean(s.is_deep_hydrated)
    });
    const snapDateStr = s.crawled_at instanceof Date ? s.crawled_at.toISOString().slice(0, 10) : (s.crawled_at ? String(s.crawled_at).slice(0, 10) : todayIsoDate);
    if (snapDateStr && snapDateStr < todayIsoDate && s.save_count != null) {
      baselineMap.set(pid, { saves: Number(s.save_count), repins: s.repin_count != null ? Number(s.repin_count) : null, date: snapDateStr, is_hydrated: Boolean(s.is_deep_hydrated) });
      if (!baselineSnapshotDate) baselineSnapshotDate = new Date(snapDateStr);
    }
  }

  const existingDisplacedRows = await sql`SELECT pin_id, last_known_rank FROM keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kid} AND is_displaced = TRUE;`;
  const existingDisplacedMap = new Map((existingDisplacedRows || []).map((d) => [String(d.pin_id), d]));

  const discoveredPids = Array.from(seenPagingIds);
  const globalSavesMap = new Map();
  const globalRepinsMap = new Map();
  const masterCacheMap = new Map();

  if (discoveredPids.length > 0) {
    const [priorMetricRows, masterRows] = await Promise.all([
      sql`
        SELECT DISTINCT ON (pin_id) pin_id, recorded_date::text AS snapshot_date, save_count, repin_count, is_hydrated
        FROM pins_daily_metrics
        WHERE pin_id = ANY(${discoveredPids}) AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date AND save_count IS NOT NULL
        ORDER BY pin_id, recorded_date DESC;
      `,
      sql`
        SELECT pin_id, save_count, repin_count, created_at_pinterest, is_hydrated, visual_annotations, is_repin, root_pin_id, root_age_verified, metadata
        FROM universal_master_pins WHERE pin_id = ANY(${discoveredPids});
      `
    ]);
    for (const r of (masterRows || [])) {
      const pid = String(r.pin_id);
      if (r.save_count != null && (globalSavesMap.get(pid) === undefined || Number(r.save_count) > globalSavesMap.get(pid))) globalSavesMap.set(pid, Number(r.save_count));
      if (r.repin_count != null && (globalRepinsMap.get(pid) === undefined || Number(r.repin_count) > globalRepinsMap.get(pid))) globalRepinsMap.set(pid, Number(r.repin_count));
      masterCacheMap.set(pid, {
        created_at_pinterest: r.created_at_pinterest || null,
        is_hydrated: Boolean(r.is_hydrated),
        visual_annotations: Array.isArray(r.visual_annotations) ? r.visual_annotations : [],
        is_repin: typeof r.is_repin === 'boolean' ? r.is_repin : undefined,
        root_pin_id: r.root_pin_id || null,
        root_age_verified: typeof r.root_age_verified === 'boolean' ? r.root_age_verified : undefined,
        metadata: r.metadata && typeof r.metadata === 'object' ? r.metadata : {}
      });
    }
    for (const pm of (priorMetricRows || [])) {
      const pid = String(pm.pin_id);
      const pmDateStr = String(pm.snapshot_date || '').slice(0, 10);
      if (pmDateStr && pmDateStr < todayIsoDate) {
        baselineMap.set(pid, {
          saves: pm.save_count != null ? Number(pm.save_count) : null,
          repins: pm.repin_count != null ? Number(pm.repin_count) : null,
          date: pmDateStr,
          is_hydrated: Boolean(pm.is_hydrated),
          fromDailyMetrics: true
        });
        if (!baselineSnapshotDate) baselineSnapshotDate = new Date(pmDateStr);
      }
    }
  }

  return { immediateSnapshots, immediateMap, baselineMap, baselineSnapshotDate, existingDisplacedMap, globalSavesMap, globalRepinsMap, masterCacheMap };
}
