/**
 * URL Global Saves Same-Origin, Rate-Limit & DB Pre-Read/Write-Back Guards
 * (src/routes/urls-global-saves-guards.mjs)
 *
 * Extracted L5 helper module keeping `urls-global-saves.mjs` and this module
 * well under `< 260 LOC` each. Owns the single process-local `batchGlobalSavesRateStore`.
 */

import crypto from 'node:crypto';
import { escapeSqlWildcards } from '../utils.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import { sanitizeRequestHost } from '../lib/validators.mjs';
import {
  normalizeExactPinUrlForCount,
  canonicalizeArticleUrlForCount,
  fetchUrlGlobalSaves
} from '../core/pinterest/urls.mjs';
import {
  timingSafeEqualStr,
  resolveRuntimeEnvMode
} from '../http/security-and-response.mjs';

const BATCH_GLOBAL_SAVES_WINDOW_MS = 60_000;
const BATCH_GLOBAL_SAVES_MAX_REQUESTS = 20;
export const BATCH_GLOBAL_SAVES_MAX_KEYS = 2000;
const batchGlobalSavesRateStore = new Map();

function md5Hex(str) {
  return crypto.createHash('md5').update(String(str)).digest('hex');
}

export function _resetBatchGlobalSavesRateLimit() {
  batchGlobalSavesRateStore.clear();
}

export function _getBatchGlobalSavesRateStoreStats() {
  let maxBucketLength = 0;
  for (const timestamps of batchGlobalSavesRateStore.values()) {
    if (Array.isArray(timestamps) && timestamps.length > maxBucketLength) {
      maxBucketLength = timestamps.length;
    }
  }
  return {
    size: batchGlobalSavesRateStore.size,
    maxKeys: BATCH_GLOBAL_SAVES_MAX_KEYS,
    maxTimestampsPerKey: BATCH_GLOBAL_SAVES_MAX_REQUESTS,
    maxBucketLength
  };
}

export function verifySameOriginBrowserOrApiRequest(request, env = {}) {
  const getHdr = (name) => {
    if (!request?.headers) return '';
    return typeof request.headers.get === 'function'
      ? (request.headers.get(name) || '')
      : (request.headers[name.toLowerCase()] || request.headers[name] || '');
  };

  const originHeader = String(getHdr('Origin')).trim();
  const secFetchSite = String(getHdr('Sec-Fetch-Site')).trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return { allowed: false, reason: 'Cross-site requests to batch-global-saves are forbidden.' };
  }

  if (originHeader) {
    try {
      const parsedOrigin = new URL(originHeader);
      if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
        return { allowed: false, reason: 'Invalid Origin scheme.' };
      }
      const originHost = parsedOrigin.host.toLowerCase();
      const callerOrigin = parsedOrigin.origin.toLowerCase();
      const rawHostHeader = String(getHdr('host')).trim();
      const reqProto = request?.protocol === 'https' ? 'https:' : 'http:';
      let normalizedReqHost = '';
      if (rawHostHeader) {
        const hostCheck = sanitizeRequestHost(rawHostHeader);
        if (!hostCheck.valid) return { allowed: false, reason: 'Malformed Host header.' };
        normalizedReqHost = hostCheck.host.toLowerCase().replace(reqProto === 'https:' ? /:443$/ : /:80$/, '');
      } else {
        normalizedReqHost = new URL(request.fullUrl || request.url || '', 'http://localhost').host.toLowerCase();
      }
      const allowedList = String(env?.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(s => Boolean(s) && s !== '*');
      const hostMatches = Boolean(normalizedReqHost) && (originHost === normalizedReqHost || (Boolean(rawHostHeader) && originHost === rawHostHeader.toLowerCase()));
      if (!hostMatches && !allowedList.includes(callerOrigin)) {
        return { allowed: false, reason: `Origin mismatch (${callerOrigin} !== ${normalizedReqHost || 'unknown'}).` };
      }
      return { allowed: true };
    } catch (_) {
      return { allowed: false, reason: 'Malformed Origin header.' };
    }
  }

  if (request?.authMode === 'session' || request?.authMode === 'api_key' || secFetchSite === 'same-origin') {
    return { allowed: true };
  }

  const apiKey = String(getHdr('x-api-key')).trim();
  const authHeader = String(getHdr('Authorization') || getHdr('authorization')).trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const candidateToken = apiKey || bearerToken;
  if (candidateToken) {
    const isTestOrLocalDev = resolveRuntimeEnvMode(env).isExplicitNonProd;
    const pickSecret = (src) => String(src?.API_SECRET_KEY || src?.ADMIN_KEY || src?.INTERNAL_INGEST_KEY || src?.PIN_ARBITRAGE_SECRET || '').trim();
    const expectedSecret = pickSecret(env) || ((!isTestOrLocalDev && typeof process !== 'undefined') ? pickSecret(process.env) : '');
    const expectedPrevSecret = String(env?.API_SECRET_KEY_PREV || '').trim() || ((!isTestOrLocalDev && typeof process !== 'undefined') ? String(process.env?.API_SECRET_KEY_PREV || '').trim() : '');
    if ((expectedSecret && timingSafeEqualStr(candidateToken, expectedSecret)) || (expectedPrevSecret && timingSafeEqualStr(candidateToken, expectedPrevSecret))) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'Invalid API credentials.' };
  }

  return { allowed: false, reason: 'Same-origin Origin header or valid API credentials required.' };
}

export function enforceBatchGlobalSavesRateLimit(request, nowMs = Date.now(), maxRequests = BATCH_GLOBAL_SAVES_MAX_REQUESTS, maxKeys = BATCH_GLOBAL_SAVES_MAX_KEYS) {
  const safeMaxRequests = Math.max(1, Math.floor(Number(maxRequests) || BATCH_GLOBAL_SAVES_MAX_REQUESTS));
  const safeMaxKeys = Math.max(1, Math.floor(Number(maxKeys) || BATCH_GLOBAL_SAVES_MAX_KEYS));
  const clientKey = String(request?.ip || request?.socket?.remoteAddress || request?.raw?.socket?.remoteAddress || 'unknown').trim() || 'unknown';
  const recent = (batchGlobalSavesRateStore.get(clientKey) || []).filter(ts => nowMs - ts < BATCH_GLOBAL_SAVES_WINDOW_MS).slice(-safeMaxRequests);

  const touchLru = (timestamps) => {
    if (batchGlobalSavesRateStore.has(clientKey)) {
      batchGlobalSavesRateStore.delete(clientKey);
    } else if (batchGlobalSavesRateStore.size >= safeMaxKeys) {
      for (const [key, list] of batchGlobalSavesRateStore.entries()) {
        const active = list.filter(ts => nowMs - ts < BATCH_GLOBAL_SAVES_WINDOW_MS);
        if (active.length === 0) batchGlobalSavesRateStore.delete(key);
        else batchGlobalSavesRateStore.set(key, active.slice(-safeMaxRequests));
      }
      while (batchGlobalSavesRateStore.size >= safeMaxKeys) {
        const oldestKey = batchGlobalSavesRateStore.keys().next().value;
        if (oldestKey === undefined) break;
        batchGlobalSavesRateStore.delete(oldestKey);
      }
    }
    batchGlobalSavesRateStore.set(clientKey, timestamps.slice(-safeMaxRequests));
  };

  if (recent.length >= safeMaxRequests) {
    touchLru(recent);
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((BATCH_GLOBAL_SAVES_WINDOW_MS - (nowMs - recent[0])) / 1000)) };
  }

  recent.push(nowMs);
  touchLru(recent);
  return { limited: false, remaining: Math.max(0, safeMaxRequests - recent.length) };
}

function buildArticleBaseParts(rawUrl) {
  if (typeof rawUrl === 'string' && rawUrl.includes('%') && !safeDecodeUriParam(rawUrl).ok) return null;
  const canonical = canonicalizeArticleUrlForCount(rawUrl);
  if (!canonical) return null;
  try {
    const parsed = new URL(canonical);
    const noSlashPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '';
    const baseOriginPath = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${noSlashPath}`;
    const baseWithSlash = `${baseOriginPath}/`;
    const groupKey = `${baseOriginPath}${parsed.search}`;
    return { canonical, baseNoSlash: baseOriginPath, baseWithSlash, groupKey };
  } catch (_) {
    const noSlash = canonical.replace(/\/+$/, '') || canonical;
    return { canonical, baseNoSlash: noSlash, baseWithSlash: `${noSlash}/`, groupKey: noSlash };
  }
}

function makeSlashFoldedExactKey(exactUrl) {
  const raw = String(exactUrl || '');
  if (raw.includes('%') && !safeDecodeUriParam(raw).ok) {
    return raw.replace(/\/+$/, '') || raw;
  }
  try {
    const parsed = new URL(exactUrl);
    const foldedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/';
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${foldedPath}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return String(exactUrl || '').replace(/\/+$/, '') || String(exactUrl || '');
  }
}

async function discoverArticleUrlVariants(sql, rawUrl, { maxVariants = 6, extraExactUrls = [] } = {}) {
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
    if (!base || !extraBase || extraBase.groupKey === base.groupKey) {
      pushVariant(extra);
    }
  }
  if (base?.canonical) pushVariant(base.canonical);

  if (typeof sql === 'function' && base && variants.length < cap) {
    try {
      const exactTargets = Array.from(new Set([base.baseNoSlash, base.baseWithSlash, base.canonical].filter(Boolean)));
      const exactMd5s = exactTargets.map(md5Hex);
      const b1 = base.baseNoSlash.slice(0, 1020);
      const b2 = base.baseWithSlash.slice(0, 1020);
      const e1 = escapeSqlWildcards(base.baseNoSlash).slice(0, 1020);
      const e2 = escapeSqlWildcards(base.baseWithSlash).slice(0, 1020);
      const pLo = [`${b1}?`, `${b1}#`, `${b2}?`, `${b2}#`];
      const pHi = [`${b1}@`, `${b1}$`, `${b2}@`, `${b2}$`];
      const pLike = [`${e1}?%`, `${e1}#%`, `${e2}?%`, `${e2}#%`];
      const rows = await sql`
        WITH pfx AS (
          SELECT lo, hi, pat FROM unnest(${pLo}::text[], ${pHi}::text[], ${pLike}::text[]) AS p(lo, hi, pat)
        ),
        matched AS (
          SELECT destination_url, url_global_saves, save_count
          FROM universal_master_pins
          WHERE destination_url IS NOT NULL AND destination_url <> ''
            AND md5(destination_url) = ANY(${exactMd5s}::text[])
            AND destination_url = ANY(${exactTargets}::text[])
          UNION ALL
          SELECT ump.destination_url, ump.url_global_saves, ump.save_count
          FROM pfx
          JOIN universal_master_pins ump
            ON ump.destination_url IS NOT NULL AND ump.destination_url <> ''
           AND LEFT(ump.destination_url, 1024) ~>=~ pfx.lo
           AND LEFT(ump.destination_url, 1024) ~<~ pfx.hi
           AND LEFT(ump.destination_url, 1024) LIKE pfx.pat ESCAPE '\\'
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
        if (!candUrl) continue;
        const candBase = buildArticleBaseParts(candUrl);
        if (candBase && candBase.groupKey === base.groupKey) pushVariant(candUrl);
      }
    } catch (err) {
      console.warn('[urls-global-saves] Variant discovery failed, using exact URL only:', err?.message || err);
    }
  }

  return { exactInput, base, variants };
}

/**
 * Reconciles article-level Pinterest URL global saves across the pin's exact raw outbound URL
 * and up to 6 distinct exact `destination_url` variants for the same canonical article base.
 * Avoids double-counting identical echoed URLs or trailing-slash-only duplicates returning identical counts.
 */
export async function reconcileArticleUrlGlobalSaves(sql, rawUrl, options = {}) {
  const { exactInput, base, variants } = await discoverArticleUrlVariants(sql, rawUrl, {
    maxVariants: options.maxVariants || 6,
    extraExactUrls: options.extraExactUrls || []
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
      const cnt = Math.max(0, Number(outcome.value.count || 0));
      const echoed = outcome.value.echoed_url ? (normalizeExactPinUrlForCount(outcome.value.echoed_url) || outcome.value.echoed_url) : v;
      const prev = echoedBuckets.get(echoed);
      if (prev === undefined || cnt > prev) {
        echoedBuckets.set(echoed, cnt);
      }
    } else if (!firstError) {
      firstError = outcome.status === 'fulfilled' ? (outcome.value?.error || 'fetch_failed') : (outcome.reason?.message || 'fetch_failed');
    }
  }

  if (!anyOk) {
    return {
      ok: false,
      url: exactInput,
      canonical_url: base?.canonical || exactInput,
      count: 0,
      variants: [],
      queried_urls: variants,
      error: firstError || 'fetch_failed'
    };
  }

  let totalCount = 0;
  const countedVariants = [];
  const seenSlashCount = new Set();
  for (const [bucketUrl, bucketCount] of echoedBuckets.entries()) {
    const slashKey = makeSlashFoldedExactKey(bucketUrl);
    const dedupSig = `${slashKey}|${bucketCount}`;
    if (seenSlashCount.has(dedupSig)) continue;
    seenSlashCount.add(dedupSig);
    totalCount += bucketCount;
    countedVariants.push({ url: bucketUrl, count: bucketCount });
  }

  if (options.persist === true && typeof sql === 'function' && totalCount > 0) {
    await persistUrlGlobalSavesWriteBack(sql, [{
      url: base?.canonical || exactInput,
      exactUrls: variants,
      count: totalCount
    }]);
  }

  return {
    ok: true,
    url: exactInput,
    canonical_url: base?.canonical || exactInput,
    count: totalCount,
    variants: countedVariants,
    queried_urls: variants
  };
}

export async function queryDbCachedUrlGlobalSaves(sql, cleanUrls, canonicalToRawMap) {
  const dbCachedMap = new Map();
  if (!sql) return dbCachedMap;
  try {
    const candidateKeys = [];
    for (const u of cleanUrls) {
      const noSlash = u.replace(/\/+$/, '');
      candidateKeys.push(u, noSlash, `${noSlash}/`);
      for (const rawAlias of (canonicalToRawMap.get(u) || [])) {
        candidateKeys.push(rawAlias);
      }
    }
    const uniqueCandidates = Array.from(new Set(candidateKeys.filter(Boolean)));
    const md5List = Array.from(new Set(uniqueCandidates.map(md5Hex)));
    if (md5List.length === 0) return dbCachedMap;
    const dbRows = await sql`
      SELECT ump.destination_url, MAX(ump.url_global_saves)::bigint AS url_global_saves
      FROM universal_master_pins ump
      WHERE ump.destination_url IS NOT NULL
        AND ump.destination_url <> ''
        AND ump.url_global_saves IS NOT NULL
        AND ump.url_global_saves > 0
        AND md5(ump.destination_url) = ANY(${md5List}::text[])
        AND ump.destination_url = ANY(${uniqueCandidates}::text[])
      GROUP BY ump.destination_url;
    `;
    for (const r of (dbRows || [])) {
      const val = Number(r?.url_global_saves || 0);
      if (val > 0 && r?.destination_url) {
        const base = buildArticleBaseParts(r.destination_url);
        const mapKey = base?.groupKey || (r.destination_url.replace(/\/+$/, '') || r.destination_url);
        const prev = dbCachedMap.get(mapKey) || 0;
        if (val > prev) dbCachedMap.set(mapKey, val);
      }
    }
  } catch (err) {
    console.warn('[urls-global-saves] DB pre-read failed, falling back to live fetch:', err?.message || err);
  }
  return dbCachedMap;
}

export async function persistUrlGlobalSavesWriteBack(sql, writeBackEntries) {
  if (!sql) return { updatedCount: 0, pinIds: [] };
  const exactMap = new Map();
  const prefixRows = [];
  for (const e of (Array.isArray(writeBackEntries) ? writeBackEntries : [])) {
    const count = Math.round(Number(e?.count || 0));
    if (!Number.isFinite(count) || count <= 0 || !e?.url) continue;
    const base = buildArticleBaseParts(e.url);
    const cleanNoSlash = base?.baseNoSlash || String(e.url).replace(/\/+$/, '');
    const cleanWithSlash = base?.baseWithSlash || `${cleanNoSlash}/`;
    for (const rawExact of [cleanNoSlash, cleanWithSlash, e.url, ...(Array.isArray(e.exactUrls) ? e.exactUrls : [])]) {
      const normExact = normalizeExactPinUrlForCount(rawExact) || (typeof rawExact === 'string' ? rawExact.trim() : '');
      if (!normExact) continue;
      if (count > (exactMap.get(normExact) || 0)) exactMap.set(normExact, count);
    }
    for (const root of [cleanNoSlash, cleanWithSlash]) {
      const b = root.slice(0, 1020);
      const esc = escapeSqlWildcards(root).slice(0, 1020);
      prefixRows.push({ lo: `${b}?`, hi: `${b}@`, pat: `${esc}?%`, count });
      prefixRows.push({ lo: `${b}#`, hi: `${b}$`, pat: `${esc}#%`, count });
    }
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
        ${prefixRows.map(p => p.lo)}::text[],
        ${prefixRows.map(p => p.hi)}::text[],
        ${prefixRows.map(p => p.pat)}::text[],
        ${prefixRows.map(p => p.count)}::bigint[]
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
      SELECT pin_id, MAX(count)::bigint AS max_count
      FROM matched_pins
      GROUP BY pin_id
    )
    UPDATE universal_master_pins ump
    SET url_global_saves = GREATEST(COALESCE(ump.url_global_saves, 0), dm.max_count)
    FROM dedup_matches dm
    WHERE ump.pin_id = dm.pin_id
      AND COALESCE(ump.url_global_saves, 0) < dm.max_count
    RETURNING ump.pin_id;
  `;
  const rows = Array.isArray(updatedRows) ? updatedRows : [];
  const pinIds = Array.from(new Set(
    rows
      .map((r) => (r?.pin_id !== undefined && r?.pin_id !== null ? String(r.pin_id).trim() : ''))
      .filter(Boolean)
  ));
  const numericCount = Number(updatedRows?.count);
  const updatedCount = pinIds.length > 0
    ? pinIds.length
    : (Number.isInteger(numericCount) && numericCount > 0 ? numericCount : rows.length);
  return { updatedCount, pinIds };
}
