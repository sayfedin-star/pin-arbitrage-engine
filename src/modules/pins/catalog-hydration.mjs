/**
 * src/modules/pins/catalog-hydration.mjs
 *
 * Canonical Zero-Cookie PinResource Details Normalizer & Non-Destructive
 * Master Catalog (`universal_master_pins`) Batch Upsert Helper (`< 360 LOC`).
 * ZERO COOKIES, ZERO DDL, preserves non-null live velocities/deltas/gains.
 */

import { jsonbParam } from '../../db/client.mjs';
import {
  stripPgNulAndLoneSurrogates,
  clampPgVarchar,
  clampPgInt4,
  toSafePgIsoTimestamp,
  isValidNumericPinId
} from '../../domain/pg-payload-guards.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql, isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { extractImageSignature, normalizeCanonicalCreationMethod, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';
import { slimAnnotationsWithLinks } from '../../domain/pin-intelligence-slim.mjs';
import { FORBIDDEN_UMP_METADATA_KEYS, stripForbiddenPinMetadataKeys } from '../../domain/pin-intelligence-meta.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { extractDomainOfficialUser, normalizeDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { promoteUnresolvedGuestPinsBatch } from './batch-writer-joins.mjs';
import {
  extractIncomingMetricSignals,
  resolveReactionCount
} from './ingest-normalizer-metrics.mjs';
import {
  tombstoneMasterPins
} from './tombstone.mjs';

const PLACEHOLDER_PIN_TITLE_RE = /^Pin\s+#?\d+$/i;
const PLACEHOLDER_PIN_TITLE_SQL_RE = '^Pin[[:space:]]+#?[0-9]+$';
const AI_VISION_SQL_PREFILTER_RE =
  '(\\m(is|are)[[:space:]]+(shown|pictured|displayed|seen|arranged|placed)\\M|^(this[[:space:]]+is[[:space:]]+)?(an?[[:space:]]+)?(close[- ]?up[[:space:]]+|overhead[[:space:]]+|top[- ]?down[[:space:]]+)?(image|photo|picture|photograph|collage|screenshot|graphic|illustration|drawing|painting|poster|flyer|infographic|banner|sign|card|quote|meme|diagram|chart)[[:space:]]+(of|with|showing|featuring|depicting|containing|that[[:space:]]+says)\\M|^(may[[:space:]]+be|might[[:space:]]+be)[[:space:]]+(an?[[:space:]]+)?image\\M|^image[[:space:]]+may[[:space:]]+contain\\M|^(someone|a[[:space:]]+person|a[[:space:]]+woman|a[[:space:]]+man|a[[:space:]]+girl|a[[:space:]]+boy|a[[:space:]]+child|a[[:space:]]+hand|hands|people)[[:space:]]+(is[[:space:]]+|are[[:space:]]+)?(holding|wearing|standing|sitting|making|pouring|cooking|baking|cutting|eating|drinking|showing|pointing|looking)\\M|^someone[[:space:]]+is\\M|^there[[:space:]]+(is|are)[[:space:]]+(a|an|some|two|three|four|five|several|many)\\M|^(an?[[:space:]]+)?(close[- ]?up|view|shot)[[:space:]]+of\\M|text[[:space:]]+that[[:space:]]+says|words[[:space:]]+that[[:space:]]+say|text[[:space:]]+reading|^(an?[[:space:]]+)?(white|black|pink|blue|green|red|yellow|brown|beige|wooden|marble)[[:space:]]+(background|plate|bowl|cup|glass|mug|jar|table|surface|counter|board)[[:space:]]+with\\M)';
const HEX32_RE = /^[0-9a-f]{32}$/;

const toNonNegInt4 = (raw) => {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? clampPgInt4(Math.round(n), { fallback: null, min: 0 }) : null;
};
const maxNullable = (a, b) => (a === null || a === undefined ? (b ?? null) : (b === null || b === undefined ? a : Math.max(a, b)));
const isGenericMethod = (m) => !m || m === 'unhydrated_stub' || m === 'pinterest_platform';
const safeHexColor = (raw, fb = '#888888') => {
  const s = clampPgVarchar(toSafePrimitiveString(raw), 32, { trim: true });
  return /^#[0-9a-f]{3,8}$/i.test(s) ? s : fb;
};
const cleanStr = (raw, maxLen = 0) => {
  const s = stripPgNulAndLoneSurrogates(toSafePrimitiveString(raw || '')).trim();
  if (!s) return null;
  return maxLen > 0 ? (clampPgVarchar(s, maxLen) || null) : s;
};
const cleanImageSig = (raw) => { const s = cleanStr(raw, 32)?.toLowerCase(); return s && HEX32_RE.test(s) ? s : null; };

function normalizeAnnotationsList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of (Array.isArray(raw) ? raw : [])) {
    const label = typeof item === 'string' ? item.trim() : toSafePrimitiveString(item?.name || item?.label || item?.tag || item?.term).trim();
    if (!label || label.length < 2 || /^\[object\s+/i.test(label)) continue;
    const k = label.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(label.slice(0, 100));
    if (out.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
  }
  return out;
}

function normalizeNamedUserPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const username = cleanStr(raw.username, 128);
  if (!username) return null;
  const fullName = stripPgNulAndLoneSurrogates(toSafePrimitiveString(raw.full_name ?? raw.fullName ?? '')).trim();
  const followerCount = toNonNegInt4(raw.follower_count ?? raw.followerCount);
  const imageUrl = sanitizeHttpUrl(raw.image_url ?? raw.image_medium_url ?? raw.imageMediumUrl ?? raw.image_small_url ?? '', { allowRelative: false }) || null;
  return {
    username,
    ...(fullName ? { full_name: fullName } : {}),
    ...(followerCount !== null ? { follower_count: followerCount } : {}),
    ...(imageUrl ? { image_url: imageUrl } : {}),
    ...(raw.is_verified_merchant === true || raw.isVerifiedMerchant === true ? { is_verified_merchant: true } : {})
  };
}

function buildAttributionMetadataPatch(source = {}, basePatch = {}) {
  const patch = (basePatch && typeof basePatch === 'object' && !Array.isArray(basePatch)) ? { ...basePatch } : {};
  const officialUser = extractDomainOfficialUser(source) || normalizeDomainOfficialUser(patch.domain_official_user);
  if (officialUser) patch.domain_official_user = officialUser;
  else delete patch.domain_official_user;
  const pinner = normalizeNamedUserPatch(source.pinner || patch.pinner);
  if (pinner) patch.pinner = pinner;
  const nativeCreator = normalizeNamedUserPatch(source.native_creator || source.nativeCreator || patch.native_creator);
  if (nativeCreator) patch.native_creator = nativeCreator;
  const originPinner = normalizeNamedUserPatch(source.origin_pinner || source.originPinner || patch.origin_pinner);
  if (originPinner) patch.origin_pinner = originPinner;
  const verifiedMerchant = Boolean(
    source.creator_is_verified_merchant === true ||
    source.pinner?.is_verified_merchant === true ||
    source.pinner?.isVerifiedMerchant === true ||
    patch.creator_is_verified_merchant === true
  );
  if (verifiedMerchant) patch.creator_is_verified_merchant = true;
  const existingLinks = slimAnnotationsWithLinks(patch.annotations_with_links);
  const incomingLinks = slimAnnotationsWithLinks(source.annotations_with_links ?? source.annotationsWithLinks);
  const resolvedLinks = existingLinks || incomingLinks;
  if (resolvedLinks) patch.annotations_with_links = resolvedLinks;
  else delete patch.annotations_with_links;
  stripForbiddenPinMetadataKeys(patch);
  return { patch, officialUser, pinner, nativeCreator, originPinner, verifiedMerchant };
}

export function normalizePinResourceDetails(formatted) {
  if (!formatted || typeof formatted !== 'object') return null;
  const pinId = String(formatted.pin_id || formatted.id || '').trim();
  if (!isValidNumericPinId(pinId)) return null;

  const sig = extractIncomingMetricSignals(formatted, formatted.metadata);
  const saves = sig.saveCount;
  const repins = sig.repinCount;
  const reactions = (formatted.reactions && typeof formatted.reactions === 'object' && !Array.isArray(formatted.reactions))
    ? formatted.reactions
    : ((formatted.reaction_counts && typeof formatted.reaction_counts === 'object' && !Array.isArray(formatted.reaction_counts)) ? formatted.reaction_counts : {});
  const reactionCount = resolveReactionCount(formatted, { reactions });

  const titleInfo = extractAuthenticPinTitle(formatted, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true });
  const destinationUrl = sanitizeDestinationUrl(formatted.destination_url || formatted.link || '') || '';
  const cleanDomain = clampPgVarchar(normalizeExternalDomain(formatted.clean_domain || formatted.domain || formatted.link_domain || '', { fallbackUrl: destinationUrl }), 256, { trim: true });
  const annotations = normalizeAnnotationsList(formatted.visual_annotations ?? formatted.annotations ?? formatted.tags);
  const createdIso = toSafePgIsoTimestamp(formatted.created_at_pinterest || formatted.created_at);
  const creationMethod = normalizeCanonicalCreationMethod(formatted.creation_method || formatted.method || '', { isHydrated: true }) || 'pinterest_platform';
  const attr = buildAttributionMetadataPatch(formatted, formatted.metadata_patch);
  const imageUrl = sanitizeHttpUrl(formatted.image_url || '', { allowRelative: false }) || '';
  const imageSignature = cleanImageSig(formatted.image_signature) || cleanImageSig(extractImageSignature(formatted, imageUrl));

  return {
    id: pinId, pin_id: pinId,
    title: titleInfo.title || null, title_tier: titleInfo.title_tier, auto_alt_text: titleInfo.auto_alt_text || null,
    description: toSafePrimitiveString(formatted.description || '').trim(),
    alt_text: toSafePrimitiveString(formatted.alt_text || '').trim(),
    annotations, visual_annotations: annotations, creation_method: creationMethod,
    image_url: imageUrl,
    dominant_color: safeHexColor(formatted.dominant_color),
    creator_username: cleanStr(formatted.creator_username, 128), pinner_username: cleanStr(formatted.pinner_username, 128),
    origin_creator_username: cleanStr(formatted.origin_creator_username, 128),
    ...(attr.pinner ? { pinner: attr.pinner } : {}),
    ...(attr.nativeCreator ? { native_creator: attr.nativeCreator } : {}),
    ...(attr.originPinner ? { origin_pinner: attr.originPinner } : {}),
    domain_official_user: attr.officialUser,
    creator_is_verified_merchant: attr.verifiedMerchant,
    metadata_patch: attr.patch,
    board_id: cleanStr(formatted.board_id, 64), board_name: cleanStr(formatted.board_name),
    board_slug: cleanStr(formatted.board_slug, 256),
    board_url: sanitizeHttpUrl(formatted.board_url || '', { allowRelative: true, pinterestBase: true }) || null,
    is_video: Boolean(formatted.is_video), is_carousel: Boolean(formatted.is_carousel),
    is_product: Boolean(formatted.is_product), is_repin: Boolean(formatted.is_repin),
    has_explicit_repin_flag: Boolean(typeof formatted.is_repin === 'boolean' || typeof formatted.isRepin === 'boolean' || formatted.has_explicit_repin_flag === true),
    pin_status: 'live',
    image_signature: imageSignature,
    destination_url: destinationUrl, domain: cleanDomain, is_linkless: !destinationUrl && !cleanDomain,
    pin_created_at: createdIso, created_at_pinterest: createdIso,
    saves, repins,
    comment_count: toNonNegInt4(formatted.comment_count ?? formatted.comments),
    share_count: toNonNegInt4(formatted.share_count ?? formatted.shares),
    reactions, reaction_count: reactionCount,
    is_hydrated: saves !== null
  };
}

export async function upsertMasterCatalogNonDestructiveTx(tx, rawRows = [], { dryRun = false, skipGuestPromotion = false } = {}) {
  const dedup = new Map();
  const tombstoneById = new Map();
  for (const r of (Array.isArray(rawRows) ? rawRows : [])) {
    const pid = String(r?.pin_id || r?.id || r?.candidate_pin_id || '').trim();
    if (!isValidNumericPinId(pid)) continue;
    const rawHttp = Number(r?.status ?? r?.http_status ?? r?.statusCode ?? r?.metadata?.http_status ?? 0);
    if (isPinTombstoned(r) || isPinTombstoned(r?.metadata_patch) || r?.confirmed_deleted === true || rawHttp === 404 || rawHttp === 410) {
      dedup.delete(pid);
      tombstoneById.set(pid, { ...r, pin_id: pid });
      continue;
    }
    if (tombstoneById.has(pid)) continue;
    const destUrl = sanitizeDestinationUrl(r.destination_url || r.link || '') || null;
    const cleanDomain = clampPgVarchar(normalizeExternalDomain(r.clean_domain || r.domain || '', { fallbackUrl: destUrl || '' }), 256, { trim: true }) || null;
    const rawTitle = stripPgNulAndLoneSurrogates(toSafePrimitiveString(r.title || '')).trim();
    const safeTitle = rawTitle && !isAiVisionCaptionTitle(rawTitle) && !PLACEHOLDER_PIN_TITLE_RE.test(rawTitle) ? clampPgVarchar(rawTitle, 240) : null;
    const anns = normalizeAnnotationsList(r.visual_annotations ?? r.annotations ?? r.tags);
    const sig = extractIncomingMetricSignals(r, r.metadata_patch || r.metadata);
    const createdIso = toSafePgIsoTimestamp(r.created_at_pinterest ?? r.pin_created_at);
    const rawMethod = toSafePrimitiveString(r.creation_method || '').trim();
    const creationMethod = rawMethod ? (normalizeCanonicalCreationMethod(rawMethod, { isHydrated: true }) || 'pinterest_platform') : 'pinterest_platform';
    const prevRow = dedup.get(pid);
    const prevPatch = (prevRow?.metadata_patch && typeof prevRow.metadata_patch === 'object') ? prevRow.metadata_patch : {};
    const incPatch = (r.metadata_patch && typeof r.metadata_patch === 'object' && !Array.isArray(r.metadata_patch)) ? r.metadata_patch : {};
    const mergedBasePatch = { ...prevPatch };
    for (const [k, v] of Object.entries(incPatch)) {
      if (v !== undefined && v !== null && v !== '') mergedBasePatch[k] = v;
    }
    const attrPatch = buildAttributionMetadataPatch(r, mergedBasePatch).patch;
    if (!attrPatch.domain_official_user) {
      const prevOfficial = normalizeDomainOfficialUser(prevPatch.domain_official_user);
      if (prevOfficial) attrPatch.domain_official_user = prevOfficial;
    }
    const hasExplicitRepinFlag = Boolean(
      (typeof r.is_repin === 'boolean' || typeof r.isRepin === 'boolean' || r.has_explicit_repin_flag === true)
      && r.has_explicit_repin_flag !== false
    );
    const imageUrl = sanitizeHttpUrl(r.image_url || '', { allowRelative: false }) || null;
    const resolvedSig = cleanImageSig(r.image_signature)
      || cleanImageSig(extractImageSignature(r, imageUrl || r.image_url || ''))
      || prevRow?.image_signature
      || null;
    const mergedSaves = maxNullable(prevRow?.save_count ?? null, sig.saveCount);
    const mergedRepins = maxNullable(prevRow?.repin_count ?? null, sig.repinCount);
    const mergedComments = maxNullable(prevRow?.comment_count ?? null, toNonNegInt4(r.comment_count ?? r.comments));
    const mergedShares = maxNullable(prevRow?.share_count ?? null, toNonNegInt4(r.share_count ?? r.shares));
    const mergedReactions = maxNullable(prevRow?.reaction_count ?? null, resolveReactionCount(r, mergedBasePatch));
    const mergedDestUrl = prevRow?.destination_url || destUrl;
    const mergedCleanDomain = prevRow?.clean_domain || cleanDomain;
    const incColor = safeHexColor(r.dominant_color, null);
    const mergedColor = (prevRow?.dominant_color && prevRow.dominant_color !== '#888888') ? prevRow.dominant_color : incColor;
    const mergedMethod = !isGenericMethod(prevRow?.creation_method)
      ? prevRow.creation_method
      : (!isGenericMethod(creationMethod) ? creationMethod : (prevRow?.creation_method || creationMethod));
    const mergedExplicitRepinFlag = Boolean(prevRow?.has_explicit_repin_flag || hasExplicitRepinFlag);
    const mergedIsRepin = hasExplicitRepinFlag
      ? Boolean(r.is_repin ?? r.isRepin)
      : (prevRow?.has_explicit_repin_flag ? Boolean(prevRow.is_repin) : Boolean(prevRow?.is_repin || r.is_repin || r.isRepin));
    dedup.set(pid, {
      pin_id: pid,
      title: prevRow?.title || safeTitle,
      description: prevRow?.description || cleanStr(r.description),
      visual_annotations: (Array.isArray(prevRow?.visual_annotations) && prevRow.visual_annotations.length > 0) ? prevRow.visual_annotations : anns,
      save_count: mergedSaves, repin_count: mergedRepins, comment_count: mergedComments,
      share_count: mergedShares, reaction_count: mergedReactions,
      created_at_pinterest: prevRow?.created_at_pinterest || createdIso,
      creation_method: mergedMethod,
      clean_domain: mergedCleanDomain, destination_url: mergedDestUrl, is_linkless: !mergedDestUrl && !mergedCleanDomain,
      image_url: prevRow?.image_url || imageUrl, dominant_color: mergedColor,
      creator_username: prevRow?.creator_username || cleanStr(r.creator_username, 128),
      pinner_username: prevRow?.pinner_username || cleanStr(r.pinner_username, 128),
      origin_creator_username: prevRow?.origin_creator_username || cleanStr(r.origin_creator_username, 128),
      board_id: prevRow?.board_id || cleanStr(r.board_id, 64),
      board_name: prevRow?.board_name || cleanStr(r.board_name),
      board_slug: prevRow?.board_slug || cleanStr(r.board_slug, 256),
      board_url: prevRow?.board_url || sanitizeHttpUrl(r.board_url || '', { allowRelative: true, pinterestBase: true }) || null,
      image_signature: resolvedSig,
      is_video: Boolean(prevRow?.is_video || r.is_video),
      is_carousel: Boolean(prevRow?.is_carousel || r.is_carousel),
      is_product: Boolean(prevRow?.is_product || r.is_product),
      is_repin: mergedIsRepin, has_explicit_repin_flag: mergedExplicitRepinFlag,
      is_hydrated: mergedSaves !== null,
      metadata_patch: attrPatch
    });
  }
  const rows = Array.from(dedup.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  const tombstoneRows = Array.from(tombstoneById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if ((rows.length === 0 && tombstoneRows.length === 0) || dryRun) return 0;

  let totalUpserted = 0;
  if (tombstoneRows.length > 0) {
    const tombRes = await tombstoneMasterPins(tx, tombstoneRows, {
      inTransaction: true,
      displaceSerp: true,
      chunkSize: 250
    });
    totalUpserted += tombRes.tombstonedCount;
  }
  const baseStripKeys = Array.from(new Set([
    'rich_metadata', 'story_pin_data', 'carousel_data', 'embed_data', 'native_pin_stats',
    'pin_join_annotations', 'shopping_data', 'videos', 'images', 'raw_pin',
    ...FORBIDDEN_UMP_METADATA_KEYS
  ]));
  const stripMetaFrag = makeRawSqlFragment(tx, `ARRAY[${baseStripKeys.map((k) => `'${k}'`).join(',')}]::text[]`);
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const res = await tx`
      WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(
          pin_id text, title text, description text, visual_annotations jsonb,
          save_count bigint, repin_count bigint, comment_count integer, share_count integer, reaction_count integer,
          created_at_pinterest text, creation_method text, clean_domain text, destination_url text, is_linkless boolean,
          image_url text, dominant_color text, creator_username text, pinner_username text, origin_creator_username text,
          board_id text, board_name text, board_url text, image_signature text,
          is_video boolean, is_carousel boolean, is_product boolean, is_repin boolean, has_explicit_repin_flag boolean,
          is_hydrated boolean, metadata_patch jsonb
        ) ORDER BY pin_id ASC
      ),
      upserted AS (
        INSERT INTO universal_master_pins (
          pin_id, title, description, visual_annotations, save_count, repin_count, comment_count, share_count, reaction_count,
          created_at_pinterest, creation_method, domain, clean_domain, destination_url, is_linkless,
          image_url, dominant_color, creator_username, pinner_username, origin_creator_username,
          board_id, board_name, board_url, image_signature,
          is_video, is_carousel, is_product, is_repin, is_hydrated, first_discovered_pillar, first_discovered_at, updated_at, pin_status, metadata
        )
        SELECT
          pin_id, COALESCE(title, ''), COALESCE(description, ''), COALESCE(visual_annotations, '[]'::jsonb),
          save_count, repin_count, comment_count, share_count, reaction_count,
          NULLIF(BTRIM(created_at_pinterest), '')::timestamptz, COALESCE(NULLIF(BTRIM(creation_method), ''), 'pinterest_platform'),
          clean_domain, clean_domain, destination_url, COALESCE(is_linkless, TRUE),
          COALESCE(image_url, ''), COALESCE(dominant_color, '#888888'),
          creator_username, pinner_username, origin_creator_username, board_id, board_name, board_url, image_signature,
          COALESCE(is_video, FALSE), COALESCE(is_carousel, FALSE), COALESCE(is_product, FALSE),
          COALESCE(is_repin, FALSE), (COALESCE(is_hydrated, FALSE) AND save_count IS NOT NULL), 'related', NOW(), NOW(), 'live',
          ((COALESCE(metadata_patch, '{}'::jsonb) - ${stripMetaFrag}) - CASE WHEN COALESCE(is_hydrated, FALSE) AND save_count IS NOT NULL THEN 'hydration_attempted_utc' ELSE '' END)
        FROM incoming
        ON CONFLICT (pin_id) DO UPDATE SET
          title = CASE WHEN NULLIF(BTRIM(EXCLUDED.title), '') IS NOT NULL AND (NULLIF(BTRIM(universal_master_pins.title), '') IS NULL OR universal_master_pins.title ~* ${AI_VISION_SQL_PREFILTER_RE} OR BTRIM(universal_master_pins.title) ~* ${PLACEHOLDER_PIN_TITLE_SQL_RE}) THEN EXCLUDED.title ELSE universal_master_pins.title END,
          description = CASE WHEN NULLIF(BTRIM(universal_master_pins.description), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.description), '') IS NOT NULL THEN EXCLUDED.description ELSE universal_master_pins.description END,
          visual_annotations = CASE WHEN jsonb_array_length(COALESCE(universal_master_pins.visual_annotations, '[]'::jsonb)) = 0 AND jsonb_array_length(COALESCE(EXCLUDED.visual_annotations, '[]'::jsonb)) > 0 THEN EXCLUDED.visual_annotations ELSE universal_master_pins.visual_annotations END,
          save_count = COALESCE(universal_master_pins.save_count, EXCLUDED.save_count),
          repin_count = COALESCE(universal_master_pins.repin_count, EXCLUDED.repin_count),
          comment_count = GREATEST(universal_master_pins.comment_count, EXCLUDED.comment_count),
          share_count = GREATEST(universal_master_pins.share_count, EXCLUDED.share_count),
          reaction_count = GREATEST(universal_master_pins.reaction_count, EXCLUDED.reaction_count),
          created_at_pinterest = COALESCE(universal_master_pins.created_at_pinterest, EXCLUDED.created_at_pinterest),
          creation_method = CASE WHEN COALESCE(NULLIF(BTRIM(universal_master_pins.creation_method), ''), 'unhydrated_stub') IN ('unhydrated_stub', 'pinterest_platform') AND NULLIF(BTRIM(EXCLUDED.creation_method), '') IS NOT NULL AND EXCLUDED.creation_method NOT IN ('unhydrated_stub', 'pinterest_platform') THEN EXCLUDED.creation_method ELSE COALESCE(NULLIF(BTRIM(universal_master_pins.creation_method), ''), EXCLUDED.creation_method) END,
          domain = COALESCE(NULLIF(BTRIM(universal_master_pins.domain), ''), EXCLUDED.domain),
          clean_domain = COALESCE(NULLIF(BTRIM(universal_master_pins.clean_domain), ''), EXCLUDED.clean_domain),
          destination_url = COALESCE(NULLIF(BTRIM(universal_master_pins.destination_url), ''), EXCLUDED.destination_url),
          is_linkless = CASE WHEN COALESCE(NULLIF(BTRIM(universal_master_pins.clean_domain), ''), EXCLUDED.clean_domain) IS NOT NULL OR COALESCE(NULLIF(BTRIM(universal_master_pins.destination_url), ''), EXCLUDED.destination_url) IS NOT NULL THEN FALSE ELSE COALESCE(universal_master_pins.is_linkless, EXCLUDED.is_linkless) END,
          image_url = COALESCE(NULLIF(BTRIM(universal_master_pins.image_url), ''), EXCLUDED.image_url),
          dominant_color = CASE WHEN COALESCE(NULLIF(BTRIM(universal_master_pins.dominant_color), ''), '#888888') = '#888888' AND COALESCE(NULLIF(BTRIM(EXCLUDED.dominant_color), ''), '#888888') <> '#888888' THEN EXCLUDED.dominant_color ELSE universal_master_pins.dominant_color END,
          creator_username = COALESCE(NULLIF(BTRIM(universal_master_pins.creator_username), ''), EXCLUDED.creator_username),
          pinner_username = COALESCE(NULLIF(BTRIM(universal_master_pins.pinner_username), ''), EXCLUDED.pinner_username),
          origin_creator_username = COALESCE(NULLIF(BTRIM(universal_master_pins.origin_creator_username), ''), EXCLUDED.origin_creator_username),
          board_id = COALESCE(NULLIF(BTRIM(universal_master_pins.board_id), ''), EXCLUDED.board_id),
          board_name = COALESCE(NULLIF(BTRIM(universal_master_pins.board_name), ''), EXCLUDED.board_name),
          board_url = COALESCE(NULLIF(BTRIM(universal_master_pins.board_url), ''), EXCLUDED.board_url),
          image_signature = COALESCE(NULLIF(BTRIM(universal_master_pins.image_signature), ''), EXCLUDED.image_signature),
          is_video = COALESCE(universal_master_pins.is_video, FALSE) OR COALESCE(EXCLUDED.is_video, FALSE),
          is_carousel = COALESCE(universal_master_pins.is_carousel, FALSE) OR COALESCE(EXCLUDED.is_carousel, FALSE),
          is_product = COALESCE(universal_master_pins.is_product, FALSE) OR COALESCE(EXCLUDED.is_product, FALSE),
          is_repin = CASE
            WHEN EXISTS (SELECT 1 FROM incoming inc WHERE inc.pin_id = EXCLUDED.pin_id AND inc.has_explicit_repin_flag IS TRUE) THEN COALESCE(EXCLUDED.is_repin, FALSE)
            ELSE COALESCE(universal_master_pins.is_repin, FALSE) OR COALESCE(EXCLUDED.is_repin, FALSE)
          END,
          is_hydrated = (
            (COALESCE(universal_master_pins.is_hydrated, FALSE) AND universal_master_pins.save_count IS NOT NULL)
            OR (COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL)
          ),
          metadata = (
            ((CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END) - ${stripMetaFrag})
            || ((CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END) - ${stripMetaFrag})
            || CASE
                 WHEN jsonb_typeof(universal_master_pins.metadata->'annotations_with_links') = 'array'
                   AND jsonb_array_length(universal_master_pins.metadata->'annotations_with_links') > 0
                 THEN jsonb_build_object('annotations_with_links', universal_master_pins.metadata->'annotations_with_links')
                 ELSE '{}'::jsonb
               END
          ) - CASE
                WHEN COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL THEN 'hydration_attempted_utc'
                WHEN COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL THEN 'hydration_attempted_utc'
                ELSE ''
              END,
          updated_at = NOW()
        WHERE ${liveMasterPinPredicateSql(tx, 'universal_master_pins', { hasVelocityColumn: false })}
          AND ((NULLIF(BTRIM(EXCLUDED.title), '') IS NOT NULL AND (NULLIF(BTRIM(universal_master_pins.title), '') IS NULL OR universal_master_pins.title ~* ${AI_VISION_SQL_PREFILTER_RE} OR BTRIM(universal_master_pins.title) ~* ${PLACEHOLDER_PIN_TITLE_SQL_RE}))
           OR (NULLIF(BTRIM(universal_master_pins.description), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.description), '') IS NOT NULL)
           OR (jsonb_array_length(COALESCE(universal_master_pins.visual_annotations, '[]'::jsonb)) = 0 AND jsonb_array_length(COALESCE(EXCLUDED.visual_annotations, '[]'::jsonb)) > 0)
           OR (universal_master_pins.save_count IS NULL AND EXCLUDED.save_count IS NOT NULL)
           OR (universal_master_pins.repin_count IS NULL AND EXCLUDED.repin_count IS NOT NULL)
           OR (EXCLUDED.comment_count IS NOT NULL AND (universal_master_pins.comment_count IS NULL OR EXCLUDED.comment_count > universal_master_pins.comment_count))
           OR (EXCLUDED.share_count IS NOT NULL AND (universal_master_pins.share_count IS NULL OR EXCLUDED.share_count > universal_master_pins.share_count))
           OR (EXCLUDED.reaction_count IS NOT NULL AND (universal_master_pins.reaction_count IS NULL OR EXCLUDED.reaction_count > universal_master_pins.reaction_count))
           OR (universal_master_pins.created_at_pinterest IS NULL AND EXCLUDED.created_at_pinterest IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.clean_domain), '') IS NULL AND EXCLUDED.clean_domain IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.destination_url), '') IS NULL AND EXCLUDED.destination_url IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.image_url), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.image_url), '') IS NOT NULL)
           OR (COALESCE(NULLIF(BTRIM(universal_master_pins.dominant_color), ''), '#888888') = '#888888' AND COALESCE(NULLIF(BTRIM(EXCLUDED.dominant_color), ''), '#888888') <> '#888888')
           OR (NULLIF(BTRIM(universal_master_pins.image_signature), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.image_signature), '') IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.creator_username), '') IS NULL AND EXCLUDED.creator_username IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.pinner_username), '') IS NULL AND EXCLUDED.pinner_username IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.origin_creator_username), '') IS NULL AND EXCLUDED.origin_creator_username IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.board_id), '') IS NULL AND EXCLUDED.board_id IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.board_name), '') IS NULL AND EXCLUDED.board_name IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.board_url), '') IS NULL AND EXCLUDED.board_url IS NOT NULL)
           OR (COALESCE(universal_master_pins.is_video, FALSE) = FALSE AND COALESCE(EXCLUDED.is_video, FALSE) = TRUE)
           OR (COALESCE(universal_master_pins.is_carousel, FALSE) = FALSE AND COALESCE(EXCLUDED.is_carousel, FALSE) = TRUE)
           OR (COALESCE(universal_master_pins.is_product, FALSE) = FALSE AND COALESCE(EXCLUDED.is_product, FALSE) = TRUE)
           OR (COALESCE(universal_master_pins.is_repin, FALSE) = FALSE AND COALESCE(EXCLUDED.is_repin, FALSE) = TRUE)
           OR (COALESCE(universal_master_pins.is_repin, FALSE) = TRUE AND COALESCE(EXCLUDED.is_repin, FALSE) = FALSE AND EXISTS (SELECT 1 FROM incoming inc WHERE inc.pin_id = EXCLUDED.pin_id AND inc.has_explicit_repin_flag IS TRUE))
           OR ((COALESCE(NULLIF(BTRIM(universal_master_pins.creation_method), ''), 'unhydrated_stub') IN ('unhydrated_stub', 'pinterest_platform') AND NULLIF(BTRIM(EXCLUDED.creation_method), '') IS NOT NULL AND EXCLUDED.creation_method NOT IN ('unhydrated_stub', 'pinterest_platform')) OR (NULLIF(BTRIM(universal_master_pins.creation_method), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.creation_method), '') IS NOT NULL))
           OR (COALESCE(universal_master_pins.is_hydrated, FALSE) = FALSE AND COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL)
           OR (COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NULL AND EXCLUDED.save_count IS NULL)
           OR (((COALESCE(EXCLUDED.is_hydrated, FALSE) AND EXCLUDED.save_count IS NOT NULL) OR (COALESCE(universal_master_pins.is_hydrated, FALSE) = TRUE AND universal_master_pins.save_count IS NOT NULL)) AND (universal_master_pins.metadata ? 'hydration_attempted_utc'))
           OR ((jsonb_typeof(universal_master_pins.metadata->'annotations_with_links') <> 'array' OR jsonb_array_length(universal_master_pins.metadata->'annotations_with_links') = 0) AND jsonb_typeof(EXCLUDED.metadata->'annotations_with_links') = 'array' AND jsonb_array_length(EXCLUDED.metadata->'annotations_with_links') > 0)
           OR (NULLIF(EXCLUDED.metadata->>'deep_dna_checked_at', '') IS NOT NULL AND EXCLUDED.metadata->>'deep_dna_checked_at' IS DISTINCT FROM universal_master_pins.metadata->>'deep_dna_checked_at')
           OR (NULLIF(EXCLUDED.metadata->>'empty_annotation_retried_at', '') IS NOT NULL AND EXCLUDED.metadata->>'empty_annotation_retried_at' IS DISTINCT FROM universal_master_pins.metadata->>'empty_annotation_retried_at')
           OR (EXCLUDED.metadata->'domain_official_user' IS DISTINCT FROM universal_master_pins.metadata->'domain_official_user' AND EXCLUDED.metadata->'domain_official_user' IS NOT NULL))
        RETURNING pin_id
      ) SELECT COUNT(*)::int AS cnt FROM upserted;
    `;
    totalUpserted += Number(res?.[0]?.cnt || 0);
  }
  if (!skipGuestPromotion) {
    const promoRows = rows.filter((r) => Boolean(r.image_signature));
    if (promoRows.length > 0) {
      await promoteUnresolvedGuestPinsBatch(tx, promoRows);
    }
  }
  return totalUpserted;
}
