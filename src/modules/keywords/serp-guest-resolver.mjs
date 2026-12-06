/**
 * src/modules/keywords/serp-guest-resolver.mjs
 *
 * Guest (`_auth=0`) Dual-SERP `e1_*` Resolution, Multi-Signal Tie-Breaking,
 * `keyword_serp_guest_unresolved` Holding Pen & Guest Displacement Persistence (`< 450 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import {
  decodeHtmlEntities,
  extractImageSignature,
  isOrganicLinklessDomain,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/index.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
import { extractPinTitle } from './analytics.mjs';

const IMAGE_SIG_RE = /^[0-9a-f]{32}$/;

const toFiniteOrNull = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

function normalizeCleanDomain(rawDomain, destUrl) {
  for (const raw of [rawDomain, destUrl]) {
    const s = toSafePrimitiveString(raw).trim();
    if (!s) continue;
    const host = s
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[/?#:].*$/, '')
      .replace(/\.+$/, '')
      .replace(/^www\./, '')
      .trim();
    if (host && !isOrganicLinklessDomain(host)) return host.slice(0, 255);
  }
  return null;
}

/**
 * Extracts ordered Page-1 Guest organic candidates from `BaseSearchResource` results,
 * retaining both numeric Snowflake IDs AND `e1_*` obfuscated guest tokens via 32-hex `image_signature`.
 */
export function extractGuestOrganicCandidates(rawResults = [], {
  targetCount = 25,
  excludeBoardsAndSuggestions = true,
  excludePromoted = true,
  excludeIgnoredPins = true,
  ignoredPinSet = new Set(),
  keywordText = ''
} = {}) {
  const candidates = [];
  const seenKeys = new Set();
  let e1TokenCount = 0;
  let numericCount = 0;
  let rank = 1;

  for (const item of (Array.isArray(rawResults) ? rawResults : [])) {
    if (!item || typeof item !== 'object') continue;
    if (excludeBoardsAndSuggestions && (
      item.format === 'Related Interests' || item.format === 'board'
      || item.type === 'board' || item.type === 'interstitial'
    )) continue;
    if (excludePromoted && isCommercialOrAdPin(item)) continue;
    if (item.type !== 'pin') continue;

    const numericPinId = extractCanonicalNumericPinId(item);
    const rawId = toSafePrimitiveString(item.id || item.pin_id || item.entityId || '').trim();
    const isE1 = !numericPinId && /^e1_/i.test(rawId);
    const rawImageUrl = toSafePrimitiveString(
      item.images?.['736x']?.url
      || item.images?.orig?.url
      || item.images?.['474x']?.url
      || item.images?.['236x']?.url
      || item.image_url
      || ''
    ).trim();
    const imageUrl = rawImageUrl ? (sanitizeHttpUrl(rawImageUrl) || null) : null;
    const imageSignature = extractImageSignature(item, imageUrl || rawImageUrl);

    if (!numericPinId && !imageSignature) {
      if (isE1) e1TokenCount++;
      continue;
    }
    if (numericPinId && excludeIgnoredPins && ignoredPinSet.has(numericPinId)) continue;

    const dedupKey = numericPinId ? `id:${numericPinId}` : `sig:${imageSignature}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    if (candidates.length >= targetCount) break;
    if (isE1) e1TokenCount++;
    if (numericPinId) numericCount++;

    const rawLink = toSafePrimitiveString(item.link || item.destination_url || '').trim();
    const destinationUrl = rawLink ? (sanitizeDestinationUrl(decodeHtmlEntities(rawLink)) || null) : null;
    const rawDomain = toSafePrimitiveString(item.domain || '').trim() || null;
    const cleanDomain = normalizeCleanDomain(rawDomain, destinationUrl);
    const title = extractPinTitle(item, keywordText) || null;
    const creatorUsername = toSafePrimitiveString(item.pinner?.username || item.creator?.username || '')
      .replace(/^@+/, '').trim().toLowerCase() || null;
    const boardName = decodeHtmlEntities(toSafePrimitiveString(item.board?.name || '')).trim() || null;
    const saveCount = toFiniteOrNull(item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count);
    const repinCount = toFiniteOrNull(item.repin_count);
    const rawColor = toSafePrimitiveString(item.dominant_color || '').trim();
    const dominantColor = /^#[0-9a-f]{3,8}$/i.test(rawColor) ? rawColor : '#888888';

    candidates.push({
      guest_rank_position: rank,
      numeric_pin_id: numericPinId,
      raw_id: rawId || null,
      is_e1_token: isE1,
      image_signature: imageSignature || null,
      title,
      domain: cleanDomain || (rawDomain && !isOrganicLinklessDomain(rawDomain) ? rawDomain.slice(0, 255) : null),
      clean_domain: cleanDomain,
      destination_url: destinationUrl,
      image_url: imageUrl,
      creator_username: creatorUsername ? creatorUsername.slice(0, 128) : null,
      board_name: boardName,
      save_count: saveCount !== null ? Math.max(0, Math.round(saveCount)) : null,
      repin_count: repinCount !== null ? Math.max(0, Math.round(repinCount)) : null,
      dominant_color: dominantColor,
      raw_item: item
    });
    rank++;
  }

  return { candidates, e1TokenCount, numericCount };
}

/**
 * Builds an in-memory `image_signature -> { pin_id, clean_domain, creator_username, destination_url, save_count, raw_item }`
 * dictionary from the Auth SERP pass raw result list (zero extra HTTP cost).
 */
export function buildAuthSignatureDictionary(rawAuthResults = []) {
  const bySig = new Map();
  for (const item of (Array.isArray(rawAuthResults) ? rawAuthResults : [])) {
    if (!item || typeof item !== 'object' || item.type !== 'pin') continue;
    const pid = extractCanonicalNumericPinId(item);
    if (!pid) continue;
    const imgUrl = toSafePrimitiveString(
      item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.image_url || ''
    );
    const sig = extractImageSignature(item, imgUrl);
    if (!sig || !IMAGE_SIG_RE.test(sig)) continue;
    const dest = toSafePrimitiveString(item.link || item.destination_url || '').trim();
    const cleanDom = normalizeCleanDomain(item.domain, dest);
    const creator = toSafePrimitiveString(item.pinner?.username || '').replace(/^@+/, '').trim().toLowerCase();
    const saves = toFiniteOrNull(item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count) ?? -1;
    const entry = {
      pin_id: pid,
      image_signature: sig,
      clean_domain: cleanDom || '',
      creator_username: creator || '',
      destination_url: dest || '',
      save_count: saves,
      raw_item: item
    };
    const list = bySig.get(sig);
    if (list) {
      if (!list.some((x) => x.pin_id === pid)) list.push(entry);
    } else {
      bySig.set(sig, [entry]);
    }
  }
  return bySig;
}

function stripPromotedAdMarkers(rawItem) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const cleaned = {
    ...rawItem,
    is_promoted: false,
    isPromoted: false,
    promoted: false,
    is_sponsored: false,
    isSponsored: false,
    is_ad: false,
    ad: false,
    shopping_ad: false,
    promoted_is_removable: false,
    promoted_lead_form: null,
    sponsorship: null,
    ad_match_reason: null,
    adMatchReason: null,
    ad_destination_url: null,
    advertiser_name: null,
    advertiserName: null,
    promoter: null,
    tracking_params: null,
    trackingParams: null
  };
  if (cleaned.pinner && typeof cleaned.pinner === 'object') {
    cleaned.pinner = { ...cleaned.pinner, is_advertiser: false, isAdvertiser: false };
  }
  if (cleaned.attribution && typeof cleaned.attribution === 'object' && cleaned.attribution.provider_name === 'ad') {
    cleaned.attribution = { ...cleaned.attribution, provider_name: null };
  }
  if (typeof cleaned.type === 'string' && ['ad', 'promoted_pin'].includes(cleaned.type.trim().toLowerCase())) {
    cleaned.type = 'pin';
  }
  return cleaned;
}

function pickBestAuthMatch(matches, candidate) {
  if (!Array.isArray(matches) || matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const candDom = String(candidate.clean_domain || '').toLowerCase();
  const candCreator = String(candidate.creator_username || '').toLowerCase();
  const candDest = String(candidate.destination_url || '');
  const ranked = [...matches].sort((a, b) => {
    const aDomCr = (candDom && candCreator && a.clean_domain === candDom && a.creator_username === candCreator) ? 1 : 0;
    const bDomCr = (candDom && candCreator && b.clean_domain === candDom && b.creator_username === candCreator) ? 1 : 0;
    if (aDomCr !== bDomCr) return bDomCr - aDomCr;
    const aDest = (candDest && a.destination_url === candDest) ? 1 : 0;
    const bDest = (candDest && b.destination_url === candDest) ? 1 : 0;
    if (aDest !== bDest) return bDest - aDest;
    if (a.save_count !== b.save_count) return b.save_count - a.save_count;
    return a.pin_id.localeCompare(b.pin_id);
  });
  return ranked[0];
}

/**
 * Resolves Guest `e1_*` candidates deterministically:
 *  - Tier 1: Auth pass in-memory signature dictionary (0 HTTP, 0 SQL; preserves `numeric_pin_id` + `raw_item`)
 *  - Tier 2: Indexed `universal_master_pins(image_signature)` lookup with multi-signal tie-breaking
 *  - Tier 3: Residual unmatched 32-hex signatures staged in `keyword_serp_guest_unresolved`
 */
export async function resolveGuestCandidatesWithMultiSignal(sql, {
  workspaceId = 1,
  keywordId,
  guestCandidates = [],
  authSignatureDict = new Map(),
  ignoredPinSet = new Set(),
  excludeIgnoredPins = true
} = {}) {
  const resolvedGuestPins = [];
  const unresolvedGuestPins = [];
  const signatureToPinId = new Map();
  const needsDbLookup = [];
  const resolvedByPinId = new Set();

  let tier1Resolved = 0;
  let tier2Resolved = 0;
  let directNumeric = 0;

  for (const cand of guestCandidates) {
    if (cand.numeric_pin_id) {
      if (excludeIgnoredPins && ignoredPinSet.has(cand.numeric_pin_id)) continue;
      if (!resolvedByPinId.has(cand.numeric_pin_id)) {
        resolvedByPinId.add(cand.numeric_pin_id);
        resolvedGuestPins.push({ ...cand, pin_id: cand.numeric_pin_id, resolution_tier: 'direct_numeric' });
        if (cand.image_signature) signatureToPinId.set(cand.image_signature, cand.numeric_pin_id);
        directNumeric++;
      }
      continue;
    }

    const sig = cand.image_signature;
    if (sig && authSignatureDict instanceof Map && authSignatureDict.has(sig)) {
      const best = pickBestAuthMatch(authSignatureDict.get(sig), cand);
      if (best && !(excludeIgnoredPins && ignoredPinSet.has(best.pin_id)) && !resolvedByPinId.has(best.pin_id)) {
        resolvedByPinId.add(best.pin_id);
        const resolvedRawItem = best.raw_item
          ? stripPromotedAdMarkers(best.raw_item)
          : (cand.raw_item ? { ...cand.raw_item, id: best.pin_id } : null);
        resolvedGuestPins.push({
          ...cand,
          pin_id: best.pin_id,
          numeric_pin_id: best.pin_id,
          raw_item: resolvedRawItem,
          resolution_tier: 'auth_page1_sig'
        });
        signatureToPinId.set(sig, best.pin_id);
        tier1Resolved++;
        continue;
      }
    }
    if (sig && IMAGE_SIG_RE.test(sig)) {
      needsDbLookup.push(cand);
    }
  }

  if (needsDbLookup.length > 0 && typeof sql === 'function') {
    const lookupPayload = needsDbLookup
      .map((c) => ({
        image_signature: c.image_signature,
        clean_domain: c.clean_domain || '',
        creator_username: c.creator_username || '',
        destination_url: c.destination_url || ''
      }))
      .sort((a, b) => a.image_signature.localeCompare(b.image_signature));

    const dbMatches = await sql`
      SELECT DISTINCT ON (g.image_signature)
        g.image_signature,
        ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(sql, lookupPayload)}) AS g(
        image_signature text,
        clean_domain text,
        creator_username text,
        destination_url text
      )
      JOIN universal_master_pins ump
        ON ump.image_signature = g.image_signature
      LEFT JOIN keyword_serp_positions ksp_cur
        ON ksp_cur.workspace_id = ${workspaceId}
       AND ksp_cur.keyword_id = ${keywordId}
       AND ksp_cur.pin_id = ump.pin_id
      ORDER BY
        g.image_signature ASC,
        (ksp_cur.pin_id IS NOT NULL) DESC,
        (g.clean_domain <> '' AND LOWER(COALESCE(ump.clean_domain, '')) = LOWER(g.clean_domain)
          AND g.creator_username <> '' AND LOWER(COALESCE(ump.creator_username, '')) = LOWER(g.creator_username)) DESC,
        (g.destination_url <> '' AND ump.destination_url IS NOT NULL AND ump.destination_url = g.destination_url) DESC,
        COALESCE(ump.save_count, -1) DESC,
        ump.is_hydrated DESC,
        ump.pin_id ASC;
    `;

    const dbSigMap = new Map((dbMatches || []).map((r) => [String(r.image_signature).toLowerCase(), String(r.pin_id)]));
    for (const cand of needsDbLookup) {
      const matchedPid = dbSigMap.get(cand.image_signature);
      if (matchedPid) {
        if (excludeIgnoredPins && ignoredPinSet.has(matchedPid)) continue;
        if (!resolvedByPinId.has(matchedPid)) {
          resolvedByPinId.add(matchedPid);
          resolvedGuestPins.push({ ...cand, pin_id: matchedPid, resolution_tier: 'ump_signature_index' });
          signatureToPinId.set(cand.image_signature, matchedPid);
          tier2Resolved++;
        }
      } else {
        unresolvedGuestPins.push(cand);
      }
    }
  } else {
    for (const cand of needsDbLookup) unresolvedGuestPins.push(cand);
  }

  return {
    resolvedGuestPins,
    unresolvedGuestPins,
    signatureToPinId,
    stats: {
      total_guest_organic: guestCandidates.length,
      direct_numeric: directNumeric,
      tier1_auth_sig_resolved: tier1Resolved,
      tier2_db_sig_resolved: tier2Resolved,
      resolved_count: resolvedGuestPins.length,
      unresolved_count: unresolvedGuestPins.length
    }
  };
}
