/**
 * URL Global Saves Article Reconciliation & Workspace-Isolated DB Guards
 * (src/routes/urls-global-saves-guards.mjs)
 *
 * Layer-5 helper module re-exporting same-origin/rate-limit policy guards from
 * `./urls-global-saves-policy.mjs` and owning workspace-scoped article URL variant
 * discovery/reconciliation plus DB pre-read/write-back.
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../db/retry.mjs';
import { clampPgBigInt } from '../domain/pg-payload-guards.mjs';
import { redactSecrets } from '../http/security-and-response.mjs';
import { escapeSqlWildcards } from '../utils.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import {
  normalizeExactPinUrlForCount,
  canonicalizeArticleUrlForCount,
  fetchUrlGlobalSaves
} from '../core/pinterest/urls.mjs';
import { workspaceOwnsVisiblePinSql } from '../modules/workspaces/pin-admission-sql.mjs';
import {
  _resetBatchGlobalSavesRateLimitForTest,
  _getBatchGlobalSavesRateStoreStatsForTest,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit
} from './urls-global-saves-policy.mjs';

export {
  _resetBatchGlobalSavesRateLimitForTest,
  _getBatchGlobalSavesRateStoreStatsForTest,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit
};

const md5Hex = (str) => crypto.createHash('md5').update(String(str)).digest('hex');

function parseOptionalPositiveWid(workspaceId) {
  if (workspaceId === null || workspaceId === undefined || workspaceId === '') return null;
  const n = Number(workspaceId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function buildArticleBaseParts(rawUrl) {
  if (typeof rawUrl === 'string' && rawUrl.includes('%') && !safeDecodeUriParam(rawUrl).ok) return null;
  const canonical = canonicalizeArticleUrlForCount(rawUrl);
  if (!canonical) return null;
  try {
    const parsed = new URL(canonical);
    const noSlashPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '';
    const baseNoSlash = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${noSlashPath}`;
    return { canonical, baseNoSlash, baseWithSlash: `${baseNoSlash}/`, groupKey: `${baseNoSlash}${parsed.search}` };
  } catch (_) {
    const noSlash = canonical.replace(/\/+$/, '') || canonical;
    return { canonical, baseNoSlash: noSlash, baseWithSlash: `${noSlash}/`, groupKey: noSlash };
  }
}

function buildUrlPrefixRangeRows(roots, count = null) {
  const rows = [];
  for (const root of roots) {
    const b = root.slice(0, 1020);
    const esc = escapeSqlWildcards(root).slice(0, 1020);
    const extra = count !== null ? { count } : {};
    rows.push({ lo: `${b}?`, hi: `${b}@`, pat: `${esc}?%`, ...extra });
    rows.push({ lo: `${b}#`, hi: `${b}$`, pat: `${esc}#%`, ...extra });
  }
  return rows;
}

function makeSlashFoldedExactKey(exactUrl) {
  const raw = String(exactUrl || '');
  if (raw.includes('%') && !safeDecodeUriParam(raw).ok) return raw.replace(/\/+$/, '') || raw;
  try {
    const parsed = new URL(exactUrl);
    const foldedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/';
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${foldedPath}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return raw.replace(/\/+$/, '') || raw;
  }
}

async function discoverArticleUrlVariants(sql, rawUrl, { maxVariants = 6, extraExactUrls = [], workspaceId = null } = {}) {
  const cap = Math.max(1, Math.min(6, Number(maxVariants) || 6));
  const exactInput = normalizeExactPinUrlForCount(rawUrl);
  const base = buildArticleBaseParts(rawUrl);
  const variants = [];
  const seen = new Set();
  const pushVariant = (candidate) => {
    const norm = normalizeExactPinUrlForCount(candidate);
    if (!norm || seen.has(norm) || variants.length >= cap) return;
    seen.add(norm);
    variants.push(norm);
  };

  pushVariant(exactInput);
  for (const extra of (Array.isArray(extraExactUrls) ? extraExactUrls : [])) {
    if (variants.length >= cap) break;
    const extraBase = buildArticleBaseParts(extra);
    if (!base || !extraBase || extraBase.groupKey === base.groupKey) pushVariant(extra);
  }
  if (base?.canonical) pushVariant(base.canonical);

  if (typeof sql === 'function' && base && variants.length < cap) {
    try {
      const exactTargets = Array.from(new Set([base.baseNoSlash, base.baseWithSlash, base.canonical].filter(Boolean)));
      const exactMd5s = exactTargets.map(md5Hex);
      const pfxRows = buildUrlPrefixRangeRows([base.baseNoSlash, base.baseWithSlash]);
      const wid = parseOptionalPositiveWid(workspaceId);
      const wsOwnSql = wid ? sql`AND (${workspaceOwnsVisiblePinSql(sql, wid, 'ump')})` : sql``;
      const rows = await sql`
        WITH pfx AS (
          SELECT lo, hi, pat FROM unnest(
            ${pfxRows.map((p) => p.lo)}::text[],
            ${pfxRows.map((p) => p.hi)}::text[],
            ${pfxRows.map((p) => p.pat)}::text[]
          ) AS p(lo, hi, pat)
        ),
        matched AS (
          SELECT ump.destination_url, ump.url_global_saves, ump.save_count
          FROM universal_master_pins ump
          WHERE ump.destination_url IS NOT NULL AND ump.destination_url <> ''
            AND md5(ump.destination_url) = ANY(${exactMd5s}::text[])
            AND ump.destination_url = ANY(${exactTargets}::text[])
            ${wsOwnSql}
          UNION ALL
          SELECT ump.destination_url, ump.url_global_saves, ump.save_count
          FROM pfx
          JOIN universal_master_pins ump
            ON ump.destination_url IS NOT NULL AND ump.destination_url <> ''
           AND LEFT(ump.destination_url, 1024) ~>=~ pfx.lo
           AND LEFT(ump.destination_url, 1024) ~<~ pfx.hi
           AND LEFT(ump.destination_url, 1024) LIKE pfx.pat ESCAPE '\\'
           ${wsOwnSql}
        )
        SELECT destination_url
        FROM matched
        GROUP BY destination_url
        ORDER BY MAX(COALESCE(url_global_saves, 0)) DESC, MAX(COALESCE(save_count, 0)) DESC, destination_url ASC
        LIMIT 24;
      `;
      for (const r of (Array.isArray(rows) ? rows : [])) {
        if (variants.length >= cap) break;
        const candUrl = typeof r?.destination_url === 'string' ? r.destination_url : '';
        const candBase = candUrl ? buildArticleBaseParts(candUrl) : null;
        if (candBase && candBase.groupKey === base.groupKey) pushVariant(candUrl);
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[urls-global-saves] Variant discovery failed, using exact URL only:', redactSecrets(err?.message || String(err)));
    }
  }
  return { exactInput, base, variants };
}

/**
 * Reconciles article-level Pinterest URL global saves across the pin's exact raw outbound URL
 * and up to 6 distinct exact `destination_url` variants for the same canonical article base,
 * scoped to `options.workspaceId` whenever provided so no cross-workspace variants leak.
 */
export async function reconcileArticleUrlGlobalSaves(sql, rawUrl, options = {}) {
  const { exactInput, base, variants } = await discoverArticleUrlVariants(sql, rawUrl, {
    maxVariants: options.maxVariants || 6,
    extraExactUrls: options.extraExactUrls || [],
    workspaceId: options.workspaceId ?? null
  });
  if (!exactInput || variants.length === 0) {
    return { ok: false, url: '', canonical_url: '', count: 0, variants: [], queried_urls: [], error: 'invalid_url' };
  }

  const fetchOpts = {
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
    ...(options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {}),
    ...(options.bypassCache ? { bypassCache: true } : {})
  };
  const settled = await Promise.allSettled(variants.map((v) => fetchUrlGlobalSaves(v, fetchOpts)));

  let anyOk = false;
  let firstError = null;
  const echoedBuckets = new Map();
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const outcome = settled[i];
    if (outcome.status === 'fulfilled' && outcome.value?.ok) {
      anyOk = true;
      const cnt = clampPgBigInt(outcome.value.count, { fallback: 0, min: 0 });
      const echoed = outcome.value.echoed_url ? (normalizeExactPinUrlForCount(outcome.value.echoed_url) || outcome.value.echoed_url) : v;
      if (echoedBuckets.get(echoed) === undefined || cnt > echoedBuckets.get(echoed)) echoedBuckets.set(echoed, cnt);
    } else if (!firstError) {
      firstError = outcome.status === 'fulfilled' ? (outcome.value?.error || 'fetch_failed') : (outcome.reason?.message || 'fetch_failed');
    }
  }

  if (!anyOk) {
    return {
      ok: false, url: exactInput, canonical_url: base?.canonical || exactInput,
      count: 0, variants: [], queried_urls: variants, error: firstError || 'fetch_failed'
    };
  }

  let totalCount = 0;
  const countedVariants = [];
  const seenSlashCount = new Set();
  for (const [bucketUrl, bucketCount] of echoedBuckets.entries()) {
    const dedupSig = `${makeSlashFoldedExactKey(bucketUrl)}|${bucketCount}`;
    if (seenSlashCount.has(dedupSig)) continue;
    seenSlashCount.add(dedupSig);
    totalCount = clampPgBigInt(totalCount + bucketCount, { fallback: totalCount, min: 0 });
    countedVariants.push({ url: bucketUrl, count: bucketCount });
  }

  if (options.persist === true && typeof sql === 'function' && totalCount > 0) {
    await persistUrlGlobalSavesWriteBack(sql, [{ url: base?.canonical || exactInput, exactUrls: variants, count: totalCount }]);
  }
  return { ok: true, url: exactInput, canonical_url: base?.canonical || exactInput, count: totalCount, variants: countedVariants, queried_urls: variants };
}

export async function queryDbCachedUrlGlobalSaves(sql, cleanUrls, canonicalToRawMap, { workspaceId = null } = {}) {
  const dbCachedMap = new Map();
  if (!sql) return dbCachedMap;
  try {
    const candidateKeys = [];
    for (const u of cleanUrls) {
      const noSlash = u.replace(/\/+$/, '');
      candidateKeys.push(u, noSlash, `${noSlash}/`, ...(canonicalToRawMap.get(u) || []));
    }
    const uniqueCandidates = Array.from(new Set(candidateKeys.filter(Boolean)));
    const md5List = Array.from(new Set(uniqueCandidates.map(md5Hex)));
    if (md5List.length === 0) return dbCachedMap;
    const wid = parseOptionalPositiveWid(workspaceId);
    const wsOwnSql = wid ? sql`AND (${workspaceOwnsVisiblePinSql(sql, wid, 'ump')})` : sql``;
    const dbRows = await sql`
      SELECT ump.destination_url, MAX(ump.url_global_saves)::bigint AS url_global_saves
      FROM universal_master_pins ump
      WHERE ump.destination_url IS NOT NULL AND ump.destination_url <> ''
        AND ump.url_global_saves IS NOT NULL AND ump.url_global_saves > 0
        AND md5(ump.destination_url) = ANY(${md5List}::text[])
        AND ump.destination_url = ANY(${uniqueCandidates}::text[])
        ${wsOwnSql}
      GROUP BY ump.destination_url;
    `;
    for (const r of (dbRows || [])) {
      const val = Number(r?.url_global_saves || 0);
      if (val > 0 && r?.destination_url) {
        const base = buildArticleBaseParts(r.destination_url);
        const mapKey = base?.groupKey || (r.destination_url.replace(/\/+$/, '') || r.destination_url);
        if (val > (dbCachedMap.get(mapKey) || 0)) dbCachedMap.set(mapKey, val);
      }
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[urls-global-saves] DB pre-read failed, falling back to live fetch:', redactSecrets(err?.message || String(err)));
  }
  return dbCachedMap;
}

export async function persistUrlGlobalSavesWriteBack(sql, writeBackEntries) {
  if (!sql) return { updatedCount: 0, pinIds: [] };
  const exactMap = new Map();
  const prefixRows = [];
  for (const e of (Array.isArray(writeBackEntries) ? writeBackEntries : [])) {
    const rawCount = (e?.count !== null && e?.count !== undefined && typeof e?.count !== 'boolean') ? Math.round(Number(e.count)) : NaN;
    const count = (Number.isFinite(rawCount) && rawCount > 0) ? clampPgBigInt(rawCount, { fallback: null, min: 1 }) : null;
    if (count === null || !e?.url) continue;
    const base = buildArticleBaseParts(e.url);
    const cleanNoSlash = base?.baseNoSlash || String(e.url).replace(/\/+$/, '');
    const cleanWithSlash = base?.baseWithSlash || `${cleanNoSlash}/`;
    for (const rawExact of [cleanNoSlash, cleanWithSlash, e.url, ...(Array.isArray(e.exactUrls) ? e.exactUrls : [])]) {
      const normExact = normalizeExactPinUrlForCount(rawExact) || (typeof rawExact === 'string' ? rawExact.trim() : '');
      if (normExact && count > (exactMap.get(normExact) || 0)) exactMap.set(normExact, count);
    }
    prefixRows.push(...buildUrlPrefixRangeRows([cleanNoSlash, cleanWithSlash], count));
  }
  if (exactMap.size === 0) return { updatedCount: 0, pinIds: [] };
  const exactSorted = Array.from(exactMap.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  prefixRows.sort((a, b) => a.lo.localeCompare(b.lo));
  const updatedRows = await sql`
    WITH exact_inputs AS (
      SELECT exact_url, exact_md5, count
      FROM unnest(
        ${exactSorted.map(([u]) => u)}::text[],
        ${exactSorted.map(([u]) => md5Hex(u))}::text[],
        ${exactSorted.map(([, c]) => c)}::bigint[]
      ) AS ex(exact_url, exact_md5, count)
    ),
    prefix_inputs AS (
      SELECT lo, hi, pat, count
      FROM unnest(
        ${prefixRows.map((p) => p.lo)}::text[],
        ${prefixRows.map((p) => p.hi)}::text[],
        ${prefixRows.map((p) => p.pat)}::text[],
        ${prefixRows.map((p) => p.count)}::bigint[]
      ) AS px(lo, hi, pat, count)
    ),
    matched_pins AS (
      SELECT ump.pin_id, ex.count
      FROM exact_inputs ex
      JOIN universal_master_pins ump
        ON ump.destination_url IS NOT NULL AND ump.destination_url <> ''
       AND md5(ump.destination_url) = ex.exact_md5 AND ump.destination_url = ex.exact_url
      UNION ALL
      SELECT ump.pin_id, px.count
      FROM prefix_inputs px
      JOIN universal_master_pins ump
        ON ump.destination_url IS NOT NULL AND ump.destination_url <> ''
       AND LEFT(ump.destination_url, 1024) ~>=~ px.lo
       AND LEFT(ump.destination_url, 1024) ~<~ px.hi
       AND LEFT(ump.destination_url, 1024) LIKE px.pat ESCAPE '\\'
    ),
    dedup_matches AS (
      SELECT pin_id, MAX(count)::bigint AS max_count FROM matched_pins GROUP BY pin_id
    )
    UPDATE universal_master_pins ump
    SET url_global_saves = GREATEST(COALESCE(ump.url_global_saves, 0), dm.max_count)
    FROM dedup_matches dm
    WHERE ump.pin_id = dm.pin_id AND COALESCE(ump.url_global_saves, 0) < dm.max_count
    RETURNING ump.pin_id;
  `;
  const rows = Array.isArray(updatedRows) ? updatedRows : [];
  const pinIds = Array.from(new Set(
    rows.map((r) => (r?.pin_id !== undefined && r?.pin_id !== null ? String(r.pin_id).trim() : '')).filter(Boolean)
  ));
  const numericCount = Number(updatedRows?.count);
  const updatedCount = pinIds.length > 0 ? pinIds.length : (Number.isInteger(numericCount) && numericCount > 0 ? numericCount : rows.length);
  return { updatedCount, pinIds };
}
