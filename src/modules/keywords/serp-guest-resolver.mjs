/**
 * src/modules/keywords/serp-guest-resolver.mjs
 *
 * Guest (`_auth=0`) Dual-SERP `e1_*` Resolution, Multi-Signal Tie-Breaking,
 * `keyword_serp_guest_unresolved` Holding Pen & Guest Displacement Persistence (`< 450 LOC`).
 */

import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import {
  decodeHtmlEntities,
  extractImageSignature,
  isOrganicLinklessDomain,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/index.mjs';
import { resolveGuestPinsFourTier } from '../pins/guest-pin-resolver.mjs';
import { isCommercialOrAdPin, normalizeHostFromUrlOrDomain } from './displaced-helpers.mjs';
import { extractPinTitle } from './analytics.mjs';

const toFiniteOrNull = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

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
    const destinationUrl = rawLink ? (sanitizeDestinationUrl(rawLink) || null) : null;
    const rawDomain = toSafePrimitiveString(item.domain || '').trim() || null;
    const cleanDomain = normalizeHostFromUrlOrDomain(rawDomain, destinationUrl, { maxLen: 255 });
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
    const cleanDom = normalizeHostFromUrlOrDomain(item.domain, dest, { maxLen: 255 });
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

/**
 * Resolves Guest `e1_*` candidates deterministically via M1 4-Tier `resolveGuestPinsFourTier`:
 *  - Direct numeric + Tier 0 Auth dict + Tier 1 Nested ID + Tier 2 PG16 `image_signature` + Tier 3 Pidgets
 */
export async function resolveGuestCandidatesWithMultiSignal(sql, {
  workspaceId = 1,
  keywordId,
  guestCandidates = [],
  authSignatureDict = new Map(),
  ignoredPinSet = new Set(),
  excludeIgnoredPins = true,
  skipTier3Pidgets = false
} = {}) {
  const disableTier3Pidgets = Boolean(skipTier3Pidgets);
  const {
    resolvedPins,
    unresolvedPins,
    signatureToPinId,
    stats: tierStats
  } = await resolveGuestPinsFourTier(guestCandidates, {
    sql,
    workspaceId,
    keywordId,
    authSignatureDict,
    ignoredPinSet,
    excludeIgnoredPins,
    maxAgeDays: 0,
    allowPidgetsWithoutRouter: !disableTier3Pidgets,
    ...(disableTier3Pidgets ? { maxPidgetsCreators: 0 } : {})
  });

  let directNumeric = 0;
  const resolvedGuestPins = resolvedPins.map((p) => {
    const tier = p.resolution_tier;
    if (tier === 'direct_numeric') directNumeric += 1;
    const mappedTier = tier === 'tier0_auth_dict'
      ? 'auth_page1_sig'
      : (tier === 'tier2_ump_sig' ? 'ump_signature_index' : tier);
    const cleanedRawItem = tier === 'tier0_auth_dict' && p.raw_item
      ? stripPromotedAdMarkers(p.raw_item)
      : p.raw_item;
    return {
      ...p,
      raw_item: cleanedRawItem,
      resolution_tier: mappedTier
    };
  });

  return {
    resolvedGuestPins,
    unresolvedGuestPins: unresolvedPins,
    signatureToPinId,
    stats: {
      total_guest_organic: guestCandidates.length,
      direct_numeric: directNumeric,
      tier0_auth_dict_resolved: tierStats.tier0_auth_dict_resolved,
      tier1_nested_resolved: tierStats.tier1_nested_resolved,
      tier2_ump_sig_resolved: tierStats.tier2_ump_sig_resolved,
      tier3_pidgets_resolved: tierStats.tier3_pidgets_resolved,
      tier1_auth_sig_resolved: tierStats.tier0_auth_dict_resolved,
      tier2_db_sig_resolved: tierStats.tier2_ump_sig_resolved,
      resolved_count: resolvedGuestPins.length,
      unresolved_count: unresolvedPins.length
    }
  };
}
