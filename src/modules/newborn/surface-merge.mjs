/**
 * src/modules/newborn/surface-merge.mjs
 *
 * Deterministic Newborn multi-surface candidate record merger (`< 145 LOC`).
 * Preserves L0 authentic title tiers, `pin_join` annotations, saves/repins & origin creator.
 */

import { decodeHtmlEntities, normalizeCanonicalCreationMethod } from '../../domain/normalizers.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';

const SURFACE_PRIORITY = Object.freeze([
  'board_more_ideas', 'pin_serp_capsules', 'ideas_feeds', 'home_feed',
  'related_pin_snowball', 'board_feed', 'growing_trends', 'zero_query_popular'
]);

const pickMaxNullable = (a, b) => {
  const numA = (a !== null && a !== undefined && a !== '') ? Number(a) : NaN;
  const numB = (b !== null && b !== undefined && b !== '') ? Number(b) : NaN;
  if (Number.isFinite(numA) && Number.isFinite(numB)) return Math.max(numA, numB);
  return Number.isFinite(numB) ? numB : (Number.isFinite(numA) ? numA : null);
};

function mergeBestTitle(base, incoming, preferText) {
  const bEval = extractAuthenticPinTitle(base, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true });
  const iEval = extractAuthenticPinTitle(incoming, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true });
  const bTier = Number.isFinite(Number(base.title_tier)) ? Number(base.title_tier) : bEval.title_tier;
  const iTier = Number.isFinite(Number(incoming.title_tier)) ? Number(incoming.title_tier) : iEval.title_tier;
  const autoAlt = iEval.auto_alt_text || bEval.auto_alt_text || incoming.auto_alt_text || base.auto_alt_text || null;
  if (iEval.title && iTier > bTier) return { title: iEval.title, title_tier: iTier, auto_alt_text: autoAlt };
  if (bEval.title && bTier > iTier) return { title: bEval.title, title_tier: bTier, auto_alt_text: autoAlt };
  const chosen = preferText(bEval.title, iEval.title);
  return { title: chosen, title_tier: chosen ? Math.max(bTier, iTier) : 0, auto_alt_text: autoAlt };
}

function mergeAnnotationsAndCapsules(base, incoming) {
  const annMap = new Map();
  for (const a of [...(base.visual_annotations || []), ...(incoming.visual_annotations || [])]) {
    if (!a) continue;
    const rawObj = typeof a === 'string' ? { name: a, url: null, idea_id: null } : a;
    const cleanName = decodeHtmlEntities(rawObj.name || '').trim();
    if (!cleanName) continue;
    const prev = annMap.get(cleanName.toLowerCase());
    if (!prev) annMap.set(cleanName.toLowerCase(), { ...rawObj, name: cleanName });
    else { if (!prev.url && rawObj.url) prev.url = rawObj.url; if (!prev.idea_id && rawObj.idea_id) prev.idea_id = rawObj.idea_id; }
  }
  const capMap = new Map();
  for (const c of [...(base.guided_capsules || []), ...(incoming.guided_capsules || [])]) {
    const term = c ? String(typeof c === 'string' ? c : (c.term || c.display || '')).trim() : '';
    if (term && !capMap.has(term.toLowerCase())) capMap.set(term.toLowerCase(), typeof c === 'string' ? { term, display: term } : c);
  }
  return { visual_annotations: Array.from(annMap.values()), guided_capsules: Array.from(capMap.values()) };
}

function resolveCreationMethod(base, incoming, mergedHydrated) {
  const isSpecific = (m) => Boolean(m && !['pinterest_platform', 'unhydrated_stub'].includes(String(m).trim().toLowerCase()));
  const incM = normalizeCanonicalCreationMethod(incoming.raw_creation_method, { isHydrated: mergedHydrated });
  const baseM = normalizeCanonicalCreationMethod(base.raw_creation_method, { isHydrated: mergedHydrated });
  if (isSpecific(incM)) return incM;
  if (isSpecific(baseM)) return baseM;
  if (incM === 'pinterest_platform' || baseM === 'pinterest_platform') return 'pinterest_platform';
  return normalizeCanonicalCreationMethod(incoming.raw_creation_method || base.raw_creation_method, { isHydrated: mergedHydrated });
}

function resolveVerifiedDate(base, incoming) {
  const incVer = incoming.root_age_verified, baseVer = base.root_age_verified;
  const root_age_verified = baseVer === true ? true : (incVer !== undefined && incVer !== null ? incVer : (baseVer ?? null));
  if (baseVer === true && base.created_at_pinterest && incVer !== true) return { root_age_verified, created_at_pinterest: base.created_at_pinterest, age_days: base.age_days ?? incoming.age_days ?? null };
  if (root_age_verified === false) return { root_age_verified, created_at_pinterest: null, age_days: null };
  if (incVer === true && incoming.created_at_pinterest) return { root_age_verified, created_at_pinterest: incoming.created_at_pinterest, age_days: incoming.age_days ?? base.age_days ?? null };
  return { root_age_verified, created_at_pinterest: incoming.created_at_pinterest || base.created_at_pinterest || null, age_days: incoming.age_days ?? base.age_days ?? null };
}

export function mergeCandidatePinRecords(base, incoming) {
  if (!base) return incoming;
  if (!incoming) return base;

  const surfaces = Array.from(new Set([...(base.discovered_surfaces || []), ...(incoming.discovered_surfaces || [])]
    .map((s) => String(s || '').trim()).filter((s) => s && s.toLowerCase() !== 'pin_resource')));
  const cleanSurf = (s) => (s && String(s).toLowerCase() !== 'pin_resource' ? s : null);
  const firstSurface = surfaces.length > 0
    ? (SURFACE_PRIORITY.find((p) => surfaces.includes(p)) || surfaces[0])
    : (cleanSurf(base.first_surface) || cleanSurf(incoming.first_surface) || 'pin_serp_capsules');

  const pinnerUser = incoming.pinner_username || base.pinner_username || null;
  const originUser = incoming.origin_creator_username || base.origin_creator_username || null;
  const pinnerFollowers = pickMaxNullable(base.pinner_followers, incoming.pinner_followers);
  const pinnerPinCount = pickMaxNullable(base.pinner_pin_count, incoming.pinner_pin_count);
  const originFollowers = pickMaxNullable(base.origin_creator_followers, incoming.origin_creator_followers);
  const saveCount = pickMaxNullable(base.save_count, incoming.save_count);
  const repinCount = pickMaxNullable(base.repin_count, incoming.repin_count);
  const destinationUrl = incoming.destination_url || base.destination_url || null;
  const cleanDomain = incoming.clean_domain || base.clean_domain || null;
  const baseOfficial = extractDomainOfficialUser(base);
  const incomingOfficial = extractDomainOfficialUser(incoming);
  const domainOfficialUser = (incomingOfficial && baseOfficial)
    ? ((incoming.is_hydrated && !base.is_hydrated) || incomingOfficial.follower_count >= baseOfficial.follower_count ? incomingOfficial : baseOfficial)
    : (incomingOfficial || baseOfficial || null);
  const preferText = (bVal, iVal) => {
    const b = decodeHtmlEntities(bVal || '').trim(), inc = decodeHtmlEntities(iVal || '').trim();
    return (incoming.is_hydrated && inc) ? inc : ((base.is_hydrated && !incoming.is_hydrated && b) ? b : (inc || b || ''));
  };
  const bHop = Number.isFinite(Number(base.snowball_hop)) ? Number(base.snowball_hop) : 0;
  const iHop = Number.isFinite(Number(incoming.snowball_hop)) ? Number(incoming.snowball_hop) : 0;

  const selfPinId = incoming.pin_id || base.pin_id;

  return {
    ...base, ...incoming,
    ...mergeAnnotationsAndCapsules(base, incoming),
    ...mergeBestTitle(base, incoming, preferText),
    ...resolveVerifiedDate(base, incoming),
    origin_pin_id: incoming.origin_pin_id || base.origin_pin_id || null, canonical_pin_id: resolveNonSelfRootPinId(incoming.canonical_pin_id || base.canonical_pin_id, selfPinId),
    aggregated_pin_data_id: incoming.aggregated_pin_data_id || base.aggregated_pin_data_id || null, root_pin_id: resolveNonSelfRootPinId(incoming.root_pin_id || base.root_pin_id, selfPinId),
    first_surface: firstSurface, discovered_surfaces: surfaces, seed_query: base.seed_query || incoming.seed_query || null,
    matched_queries: Array.from(new Set([...(base.matched_queries || []), ...(base.seed_query ? [base.seed_query] : []), ...(incoming.matched_queries || []), ...(incoming.seed_query ? [incoming.seed_query] : [])].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean))),
    snowball_parent_pin_id: base.snowball_parent_pin_id || incoming.snowball_parent_pin_id || null, snowball_hop: (bHop > 0 && iHop > 0) ? Math.min(bHop, iHop) : Math.max(bHop, iHop),
    description: preferText(base.description, incoming.description), alt_text: preferText(base.alt_text, incoming.alt_text),
    image_url: incoming.image_url || base.image_url || '', image_signature: incoming.image_signature || base.image_signature || null,
    dominant_color: (incoming.dominant_color && incoming.dominant_color !== '#888888') ? incoming.dominant_color : (base.dominant_color || '#888888'),
    destination_url: destinationUrl, clean_domain: cleanDomain, is_linkless: !destinationUrl || !cleanDomain || Boolean(/(^|\.)(pinterest\.|pin\.it)/i.test(String(cleanDomain))),
    domain_official_user: domainOfficialUser,
    pinner_username: pinnerUser, pinner_full_name: preferText(base.pinner_full_name, incoming.pinner_full_name) || null, pinner_followers: pinnerFollowers, pinner_pin_count: pinnerPinCount,
    origin_creator_username: originUser, origin_creator_full_name: preferText(base.origin_creator_full_name, incoming.origin_creator_full_name) || null, origin_creator_followers: originFollowers,
    effective_creator_username: originUser || pinnerUser || incoming.effective_creator_username || base.effective_creator_username || null,
    effective_creator_followers: originUser ? (originFollowers ?? pinnerFollowers) : (pinnerFollowers ?? originFollowers ?? incoming.effective_creator_followers ?? base.effective_creator_followers ?? null),
    creator_monthly_reach: pickMaxNullable(base.creator_monthly_reach, incoming.creator_monthly_reach), creator_profile_views: pickMaxNullable(base.creator_profile_views, incoming.creator_profile_views),
    creator_pin_count: pickMaxNullable(base.creator_pin_count, incoming.creator_pin_count ?? pinnerPinCount),
    is_repin: Boolean(base.is_repin || incoming.is_repin || (originUser && pinnerUser && originUser !== pinnerUser)),
    board_id: incoming.board_id || base.board_id || null, discovery_board_name: base.discovery_board_name || incoming.discovery_board_name || null,
    discovery_board_url: formatPinterestBoardUrl(base.discovery_board_url || incoming.discovery_board_url || '') || null,
    pin_board_name: preferText(base.pin_board_name, incoming.pin_board_name) || null, pin_board_url: formatPinterestBoardUrl(incoming.pin_board_url || base.pin_board_url || '') || null,
    board_name: base.discovery_board_name || incoming.discovery_board_name || preferText(base.pin_board_name || base.board_name, incoming.pin_board_name || incoming.board_name) || null,
    board_url: formatPinterestBoardUrl(base.discovery_board_url || incoming.discovery_board_url || incoming.pin_board_url || incoming.board_url || base.pin_board_url || base.board_url || '') || null,
    board_pin_count: pickMaxNullable(base.board_pin_count, incoming.board_pin_count), board_follower_count: pickMaxNullable(base.board_follower_count, incoming.board_follower_count),
    board_order_modified_at: incoming.board_order_modified_at || base.board_order_modified_at || null,
    raw_creation_method: resolveCreationMethod(base, incoming, Boolean(base.is_hydrated || incoming.is_hydrated || saveCount !== null)),
    has_ai_disclosure: Boolean(base.has_ai_disclosure || incoming.has_ai_disclosure), is_video: Boolean(base.is_video || incoming.is_video),
    is_carousel: Boolean(base.is_carousel || incoming.is_carousel), is_product: Boolean(base.is_product || incoming.is_product), is_idea_pin: Boolean(base.is_idea_pin || incoming.is_idea_pin),
    save_count: saveCount, has_explicit_saves: saveCount !== null, repin_count: repinCount, has_explicit_repins: repinCount !== null,
    has_pidgets_repins: Boolean(base.has_pidgets_repins || incoming.has_pidgets_repins),
    comment_count: pickMaxNullable(base.comment_count, incoming.comment_count), share_count: pickMaxNullable(base.share_count, incoming.share_count),
    reaction_count: pickMaxNullable(base.reaction_count, incoming.reaction_count), is_hydrated: Boolean(base.is_hydrated || incoming.is_hydrated)
  };
}
