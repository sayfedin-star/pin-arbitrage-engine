/**
 * src/modules/keywords/trends-popular-pins-resolvers.mjs
 *
 * Guest `e1_*` Resolution (UMP `image_signature` lookup, bounded Zero-Cookie Pidgets
 * creator feed fallback, Zero-Cookie SSR HTML extraction), raw popular-pin entry builder,
 * and 736x collage backfill helpers (`< 260 LOC`).
 * Pure helper leaf imported by `src/modules/keywords/trends-popular-pins.mjs`.
 */

import {
  PINTEREST_PAGE_HEADERS,
  globalPidgetsCircuitBreaker,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { Semaphore } from '../../utils.mjs';
import { extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';

const SAFE_CREATOR_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;
const RESERVED_PIDGETS_HANDLES = new Set([
  'pin', 'pins', 'search', 'ideas', 'resource', 'resources', 'settings',
  'today', 'explore', 'business', 'categories', 'topics', 'v3', 'pidgets',
  'users', 'boards', 'api', 'login', 'logout', 'auth', 'oauth', 'account'
]);
const MAX_TRENDS_PIDGETS_CREATORS = 6;
const SNOWFLAKE_PIN_ID_RE = /^\d{10,30}$/;
const PINIMG_SIZE_RE = /\/(?:236|237|474|564)x\//;

function to736xImageUrl(rawUrl) {
  const safe = sanitizeHttpUrl(toSafePrimitiveString(rawUrl));
  if (!safe) return '';
  return safe.includes('pinimg.com/') ? safe.replace(PINIMG_SIZE_RE, '/736x/') : safe;
}

export function backfillCollageImagesFromPopularPins(collageImages = [], popularPins = [], maxCount = 12) {
  const existing = (Array.isArray(collageImages) ? collageImages : [])
    .map((u) => sanitizeHttpUrl(toSafePrimitiveString(u)))
    .filter(Boolean);
  if (existing.length > 0) return existing;
  if (!Array.isArray(popularPins) || popularPins.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const pin of popularPins) {
    const img = to736xImageUrl(pin?.image_url);
    if (!img || seen.has(img)) continue;
    seen.add(img);
    out.push(img);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function buildEffectivePopularPins(popularPins = [], collageImages = [], term = '') {
  if (Array.isArray(popularPins) && popularPins.length > 0) return popularPins;
  const cleanTerm = toSafePrimitiveString(term).trim();
  const seen = new Set();
  const fallback = [];
  for (const rawImg of (Array.isArray(collageImages) ? collageImages : [])) {
    const img = to736xImageUrl(rawImg);
    if (!img || seen.has(img)) continue;
    seen.add(img);
    fallback.push({
      pin_id: '', title: cleanTerm ? `${cleanTerm} Trend Pin` : 'Pinterest Trend Pin',
      image_url: img, link: '', domain: '', saves: 0, save_count: 0
    });
    if (fallback.length >= 12) break;
  }
  return fallback;
}

export function extractSafePinnerUsername(item) {
  const raw = toSafePrimitiveString(
    item?.pinner?.username || item?.creator?.username || item?.native_creator?.username || ''
  ).replace(/^@+/, '').trim().toLowerCase();
  if (!raw || raw.includes('..') || RESERVED_PIDGETS_HANDLES.has(raw)) return null;
  return SAFE_CREATOR_RE.test(raw) ? raw : null;
}

export function buildPopularPinEntry(item, pinId, cleanTerm) {
  const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || item.image_url || '';
  const img = sanitizeHttpUrl(String(rawImg));
  if (!img) return null;
  const safeLink = sanitizeHttpUrl(String(item.link || '')) || `https://www.pinterest.com/pin/${pinId}/`;
  let rawTitle = toSafePrimitiveString(item.title || item.grid_title || item.seo_alt_text || '').trim();
  if (!rawTitle && safeLink) {
    const slug = safeLink.split('/').filter(Boolean).pop() || '';
    rawTitle = slug.replace(/[-_]+/g, ' ').replace(/\.[a-z]+$/i, '').trim();
  }
  const rawSaves = item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count ?? item.saves ?? 0;
  const saves = Number.isFinite(Number(rawSaves)) ? Math.max(0, Number(rawSaves)) : 0;
  return {
    pin_id: pinId, title: rawTitle || `${cleanTerm} Pin`, image_url: img, link: safeLink,
    domain: toSafePrimitiveString(item.domain || '').trim(), saves, save_count: saves
  };
}

export async function resolveE1CandidatesViaPidgetsZeroCookie(
  candidates,
  { fetchImpl, pidgetsBreaker = globalPidgetsCircuitBreaker, seenIds, cleanTerm, popularPins }
) {
  if (!Array.isArray(candidates) || candidates.length === 0 || pidgetsBreaker?.isOpen?.()) return 0;
  const byCreator = new Map();
  for (const cand of candidates) {
    if (!cand?.creator_username || !cand?.image_signature) continue;
    const list = byCreator.get(cand.creator_username);
    if (list) list.push(cand);
    else if (byCreator.size < MAX_TRENDS_PIDGETS_CREATORS) byCreator.set(cand.creator_username, [cand]);
  }
  if (byCreator.size === 0) return 0;

  let resolvedCount = 0;
  const sem = new Semaphore(3);
  await Promise.all(Array.from(byCreator.entries()).map(([username, entries]) => sem.run(async () => {
    if (pidgetsBreaker?.isOpen?.()) return;
    let pRes;
    try {
      const pUrl = `https://widgets.pinterest.com/v3/pidgets/users/${encodeURIComponent(username)}/pins/`;
      pRes = await fetchImpl(pUrl, {
        zone: 'ZERO_COOKIE', headers: { ...PINTEREST_PAGE_HEADERS }, timeoutMs: 4500, circuitBreaker: pidgetsBreaker
      });
      if (!pRes?.ok) return;
      const pData = await pRes.json().catch(() => null);
      const creatorPins = Array.isArray(pData?.data?.pins) ? pData.data.pins : [];
      const sigMap = new Map();
      for (const cp of creatorPins) {
        const cpid = toSafePrimitiveString(cp?.id ?? '').trim();
        if (!SNOWFLAKE_PIN_ID_RE.test(cpid)) continue;
        const cpImg = toSafePrimitiveString(
          cp?.images?.['564x']?.url || cp?.images?.['736x']?.url || cp?.images?.orig?.url
          || cp?.images?.['474x']?.url || cp?.images?.['237x']?.url || cp?.images?.['236x']?.url || cp?.image_url || ''
        );
        const cpSig = extractImageSignature(cp, cpImg);
        if (cpSig && IMAGE_SIG_RE.test(cpSig) && !sigMap.has(cpSig.toLowerCase())) {
          sigMap.set(cpSig.toLowerCase(), { pinId: cpid, rawPidgetPin: cp });
        }
      }
      for (const cand of entries) {
        const hit = sigMap.get(cand.image_signature);
        if (!hit || seenIds.has(hit.pinId)) continue;
        const pidgetExplicitSaves = hit.rawPidgetPin?.aggregated_pin_data?.aggregated_stats?.saves;
        const mergedItem = {
          ...cand.item,
          ...(pidgetExplicitSaves != null && Number.isFinite(Number(pidgetExplicitSaves)) && !cand.item?.aggregated_pin_data?.aggregated_stats?.saves
            ? { save_count: Math.max(0, Number(pidgetExplicitSaves)) }
            : {})
        };
        const entry = buildPopularPinEntry(mergedItem, hit.pinId, cleanTerm);
        if (entry) {
          seenIds.add(hit.pinId);
          popularPins.push(entry);
          resolvedCount++;
        }
      }
    } catch (_) {
    } finally {
      if (pRes?.body && !pRes.bodyUsed) await pRes.body.cancel().catch(() => {});
    }
  })));
  return resolvedCount;
}

export async function resolveE1PopularPinCandidates(sql, candidates = []) {
  if (typeof sql !== 'function' || !Array.isArray(candidates) || candidates.length === 0) return new Map();
  const payload = candidates
    .filter((c) => c?.image_signature && IMAGE_SIG_RE.test(c.image_signature))
    .map((c) => ({
      image_signature: c.image_signature,
      clean_domain: String(c.domain || '').toLowerCase().replace(/^www\./, ''),
      destination_url: String(c.link || '')
    }))
    .sort((a, b) => a.image_signature.localeCompare(b.image_signature));
  if (payload.length === 0) return new Map();

  try {
    const rows = await sql`
      SELECT DISTINCT ON (g.image_signature) g.image_signature, ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(sql, payload)}) AS g(image_signature text, clean_domain text, destination_url text)
      JOIN universal_master_pins ump
        ON ump.image_signature = g.image_signature AND ump.image_signature IS NOT NULL AND ump.image_signature <> ''
      ORDER BY
        g.image_signature ASC,
        (g.clean_domain <> '' AND LOWER(COALESCE(ump.clean_domain, '')) = g.clean_domain) DESC,
        (g.destination_url <> '' AND ump.destination_url IS NOT NULL AND ump.destination_url = g.destination_url) DESC,
        COALESCE(ump.save_count, -1) DESC, ump.is_hydrated DESC, ump.pin_id ASC;
    `;
    return new Map((rows || []).map((r) => [String(r.image_signature).toLowerCase(), String(r.pin_id)]));
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn('[trends-popular-pins] E1 signature lookup failed:', redactSecrets(err?.message || String(err)));
    return new Map();
  }
}

export function extractNumericPinsFromSsrHtml(html, cleanTerm, seenIds, maxCount = 12) {
  if (!html || typeof html !== 'string') return [];
  const found = [];
  const pushCandidate = (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || found.length >= maxCount || isCommercialOrAdPin(node)) return;
    const pid = extractCanonicalNumericPinId(node);
    if (pid && !seenIds.has(pid) && (node.images || node.image_url)) {
      const entry = buildPopularPinEntry(node, pid, cleanTerm);
      if (entry) { seenIds.add(pid); found.push(entry); }
    }
  };
  const walk = (node, depth = 0) => {
    if (depth > 9 || !node || typeof node !== 'object' || found.length >= maxCount) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    pushCandidate(node);
    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') walk(val, depth + 1);
      if (found.length >= maxCount) break;
    }
  };
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null && found.length < maxCount) {
    const body = match[1]?.trim();
    if (!body || body.length < 40 || (!body.startsWith('{') && !body.startsWith('['))) continue;
    if (!body.includes('images') && !body.includes('pinimg.com')) continue;
    try { walk(JSON.parse(body), 0); } catch (_) {}
  }
  return found;
}
