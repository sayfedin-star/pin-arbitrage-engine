/**
 * src/modules/pins/dossier-assembly-helpers.mjs
 *
 * Extracted assembly helpers for `dossier-builder.mjs` (`< 260 LOC`):
 * - Canonical / SEO metadata extraction
 * - Algorithmic intelligence & detailed annotations builders
 * - Campaign provenance & newborn overlay payload normalizers
 * - Day-1 baseline & velocity resolution
 */

import { normalizeCanonicalCreationMethod, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  repoSafeIsoDate,
  decodeSafeDestinationUrl,
  decodeSafeOptionalImageUrl,
  sanitizeWireUrlOrRelativePath,
  decodeOptionalText,
  sanitizeDossierSnapMeta,
  normalizeVisualAnnotations,
  mergeLinkedAnnotations
} from './dossier-normalizers.mjs';

export function extractCanonicalAndSeoMetadata({ cleanPinId, masterRecord, snapshots, hubSerpRows }) {
  const allMetas = [
    ...(masterRecord?.metadata ? [sanitizeDossierSnapMeta(masterRecord.metadata)] : []),
    ...(snapshots || []).map((s) => sanitizeDossierSnapMeta(s.metadata)).filter(Boolean),
    ...(hubSerpRows || []).map((s) => sanitizeDossierSnapMeta(s.metadata)).filter(Boolean)
  ];

  const safeCanonicalPinId = (v) => {
    const s = toSafePrimitiveString(v).trim();
    return /^\d{10,30}$/.test(s) ? s : null;
  };
  let canonicalPinId = safeCanonicalPinId(masterRecord?.canonical_pin_id);
  let canonicalPinUrl = null;
  let seoCanonicalUrl = '';
  let seoRelatedInterests = [];

  for (const m of allMetas) {
    if (!canonicalPinId) canonicalPinId = safeCanonicalPinId(m.canonical_pin_id) || safeCanonicalPinId(m.canonical_pin?.entity_id);
    if (!canonicalPinUrl && m.canonical_pin_url) canonicalPinUrl = sanitizeWireUrlOrRelativePath(m.canonical_pin_url);
    if (!seoCanonicalUrl && m.seo_canonical_url) seoCanonicalUrl = sanitizeWireUrlOrRelativePath(m.seo_canonical_url) || '';
    if (seoRelatedInterests.length === 0 && Array.isArray(m.seo_related_interests) && m.seo_related_interests.length > 0) {
      seoRelatedInterests = m.seo_related_interests;
    }
  }

  if (!canonicalPinId && seoCanonicalUrl) {
    const urlMatch = String(seoCanonicalUrl).match(/\/pin\/(\d{10,30})\b/);
    if (urlMatch) canonicalPinId = urlMatch[1];
  }
  if (!canonicalPinUrl && canonicalPinId) canonicalPinUrl = `https://www.pinterest.com/pin/${canonicalPinId}/`;
  if (!seoCanonicalUrl && canonicalPinId) seoCanonicalUrl = `/pin/${canonicalPinId}/`;
  const isCanonicalRoot = !canonicalPinId || String(canonicalPinId) === String(cleanPinId);

  return { canonicalPinId, canonicalPinUrl, seoCanonicalUrl, seoRelatedInterests, isCanonicalRoot };
}

export function buildAlgorithmicIntelligencePayload({
  masterRecord,
  snapMeta,
  hubSerpRows,
  resolvedCreationMethod,
  canonicalPinId,
  canonicalPinUrl,
  isCanonicalRoot,
  seoCanonicalUrl,
  seoRelatedInterests
}) {
  const safeMasterDestUrl = decodeSafeDestinationUrl(masterRecord?.destination_url || '');
  const safeTrackedLink = decodeSafeDestinationUrl(snapMeta.tracked_link || '') || safeMasterDestUrl;
  const safeUtmLink = decodeSafeDestinationUrl(snapMeta.utm_link || '') || safeMasterDestUrl;
  const safeCreativeDestUrl = safeMasterDestUrl || safeTrackedLink || safeUtmLink || decodeSafeDestinationUrl(hubSerpRows[0]?.destination_url || '');
  const isGoLinkless = Boolean(snapMeta.is_go_linkless || snapMeta.go_linkless || !safeCreativeDestUrl);

  const reactionsBreakdownObj = (snapMeta.reactions && typeof snapMeta.reactions === 'object' && !Array.isArray(snapMeta.reactions))
    ? snapMeta.reactions
    : {};
  const legacyScalarReactions = typeof snapMeta.reactions === 'number' && Number.isFinite(snapMeta.reactions)
    ? Math.max(0, Math.round(snapMeta.reactions))
    : (Number.isFinite(Number(snapMeta.reaction_count)) ? Math.max(0, Math.round(Number(snapMeta.reaction_count))) : 0);

  const algorithmicIntelligence = {
    is_repin: Boolean(masterRecord?.is_repin ?? snapMeta.is_repin ?? false),
    origin_pinner: snapMeta.origin_pinner || null,
    origin_pinner_followers: snapMeta.origin_pinner_followers ?? snapMeta.origin_pinner?.follower_count ?? null,
    domain_official_user: snapMeta.domain_official_user || null,
    creator_is_verified_merchant: Boolean(snapMeta.creator_is_verified_merchant ?? false),
    image_signature: toSafePrimitiveString(masterRecord?.image_signature) || toSafePrimitiveString(snapMeta.image_signature) || '',
    image_dimensions: snapMeta.image_dimensions || snapMeta.imageDimensions || null,
    seo_noindex_reason: masterRecord?.seo_noindex_reason || snapMeta.seo_noindex_reason || null,
    is_indexed_google: !(masterRecord?.seo_noindex_reason || snapMeta.seo_noindex_reason),
    is_go_linkless: isGoLinkless,
    is_arbitrage_active: !isGoLinkless,
    category_breadcrumbs: Array.isArray(snapMeta.category_breadcrumbs) ? snapMeta.category_breadcrumbs : [],
    board_metrics: {
      pin_count: Number(snapMeta.board_pin_count || 0),
      order_modified_at: snapMeta.board_order_modified_at || null,
      board_url: sanitizeWireUrlOrRelativePath(snapMeta.board_url),
      cover_url: decodeSafeOptionalImageUrl(snapMeta.board_cover_url),
      thumbnail_url: decodeSafeOptionalImageUrl(snapMeta.board_thumbnail_url)
    },
    creation_method: resolvedCreationMethod,
    seo_title: snapMeta.seo_title || masterRecord?.title || '',
    seo_description: snapMeta.seo_description || masterRecord?.description || '',
    seo_canonical_url: sanitizeWireUrlOrRelativePath(seoCanonicalUrl || snapMeta.seo_canonical_url) || '',
    seo_canonical_domain: toSafePrimitiveString(snapMeta.seo_canonical_domain) || toSafePrimitiveString(masterRecord?.domain) || '',
    canonical_pin_id: canonicalPinId,
    canonical_pin_url: canonicalPinUrl,
    is_canonical_root: isCanonicalRoot,
    seo_related_interests: (seoRelatedInterests.length > 0 ? seoRelatedInterests : (Array.isArray(snapMeta.seo_related_interests) ? snapMeta.seo_related_interests : [])),
    rich_metadata: snapMeta.rich_metadata || null,
    visual_objects: Array.isArray(snapMeta.visual_objects) ? snapMeta.visual_objects : [],
    reactions: reactionsBreakdownObj,
    utm_link: safeUtmLink,
    tracked_link: safeTrackedLink,
    is_product: Boolean(masterRecord?.is_product || snapMeta.is_product || snapMeta.isProduct || (Array.isArray(snapMeta.shopping_flags) && snapMeta.shopping_flags.includes('is_product'))),
    is_video: Boolean(masterRecord?.is_video || snapMeta.is_video || snapMeta.isVideo || snapMeta.video_url),
    shopping_data: snapMeta.shopping_data || snapMeta.shoppingData || null
  };

  return { algorithmicIntelligence, safeCreativeDestUrl, safeUtmLink, reactionsBreakdownObj, legacyScalarReactions };
}

export function buildDetailedAnnotations({ finalVisualAnnotations, masterTags, newbornContextRow, snapMeta, hubSerpRows, pin }) {
  const latestLiveAnnotations = new Set(
    (masterTags.length > 0
      ? masterTags
      : normalizeVisualAnnotations(newbornContextRow?.visual_annotations || snapMeta.visual_annotations || hubSerpRows[0]?.metadata?.visual_annotations))
      .map((t) => String(t || '').trim())
      .filter(Boolean)
  );
  const linkedAnnotationLookup = new Map();
  const allLinkedAnnotations = mergeLinkedAnnotations(
    snapMeta.annotations_with_links,
    newbornContextRow?.visual_annotations,
    pin?.visual_annotations
  );
  for (const item of allLinkedAnnotations) {
    if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
      linkedAnnotationLookup.set(item.name.trim().toLowerCase(), {
        idea_id: item.idea_id || null,
        url: item.url || null
      });
    }
  }
  return finalVisualAnnotations.map((tag) => {
    const linked = linkedAnnotationLookup.get(String(tag || '').trim().toLowerCase()) || null;
    const isLive = latestLiveAnnotations.size > 0 ? latestLiveAnnotations.has(tag) : true;
    return {
      name: tag,
      is_live: isLive,
      status: isLive ? 'live' : 'historical',
      label: isLive ? 'Live Active' : 'Historical Crawl',
      ...(linked?.idea_id ? { idea_id: linked.idea_id } : {}),
      ...(linked?.url ? { url: linked.url } : {})
    };
  });
}

export function normalizeCampaignRows(trackedCampaignRows = []) {
  return (Array.isArray(trackedCampaignRows) ? trackedCampaignRows : []).map((row) => {
    const membershipType = (toSafePrimitiveString(row.membership_type) || 'tracked').trim().toLowerCase();
    const canRemove = row.can_remove !== undefined && row.can_remove !== null
      ? Boolean(row.can_remove)
      : membershipType !== 'cluster_serp';
    const seedQuery = row.seed_query ? decodeOptionalText(row.seed_query).trim() : null;
    return {
      folder_id: Number(row.folder_id),
      folder_name: row.folder_name ? decodeOptionalText(row.folder_name) : `Campaign #${row.folder_id}`,
      folder_color: row.folder_color || null,
      source_type: (toSafePrimitiveString(row.source_type) || 'manual').trim().toLowerCase(),
      source_query: seedQuery,
      membership_type: membershipType,
      can_remove: canRemove,
      keyword_count: row.keyword_count != null ? Number(row.keyword_count) : 0,
      best_rank: row.best_rank != null ? Number(row.best_rank) : null,
      seed_query: seedQuery,
      added_at: repoSafeIsoDate(row.added_at),
      notes: row.notes ? decodeOptionalText(row.notes) : null
    };
  });
}

export function buildNewbornContextPayload(newbornContextRow, cleanPinId) {
  if (!newbornContextRow) return null;
  return {
    pin_id: toSafePrimitiveString(newbornContextRow.pin_id) || cleanPinId,
    seed_query: newbornContextRow.seed_query ? decodeOptionalText(newbornContextRow.seed_query).trim() : null,
    stage: (toSafePrimitiveString(newbornContextRow.stage) || 'discovered').trim().toLowerCase(),
    qualified: newbornContextRow.qualified != null ? Boolean(newbornContextRow.qualified) : null,
    discovery_surface: newbornContextRow.discovery_surface || null,
    discovered_surfaces: Array.isArray(newbornContextRow.discovered_surfaces) ? newbornContextRow.discovered_surfaces : [],
    folder_id: newbornContextRow.folder_id != null ? Number(newbornContextRow.folder_id) : null,
    folder_name: newbornContextRow.folder_name ? decodeOptionalText(newbornContextRow.folder_name).trim() : null,
    folder_color: newbornContextRow.folder_color || null,
    first_seen_at: repoSafeIsoDate(newbornContextRow.first_seen_at),
    promoted_at: repoSafeIsoDate(newbornContextRow.promoted_at),
    anchor_active: Boolean(newbornContextRow.anchor_active),
    anchor_baseline_saves: newbornContextRow.anchor_baseline_saves != null ? Number(newbornContextRow.anchor_baseline_saves) : null,
    anchor_last_crawled_at: repoSafeIsoDate(newbornContextRow.anchor_last_crawled_at),
    golden_score: newbornContextRow.golden_score != null ? Number(newbornContextRow.golden_score) : null,
    is_golden_pin: Boolean(newbornContextRow.is_golden_pin),
    is_rookie_outlier: Boolean(newbornContextRow.is_rookie_outlier),
    outlier_ratio: newbornContextRow.outlier_ratio != null ? Number(newbornContextRow.outlier_ratio) : null,
    upload_provenance: newbornContextRow.upload_provenance || null,
    raw_creation_method: newbornContextRow.raw_creation_method
      ? normalizeCanonicalCreationMethod(newbornContextRow.raw_creation_method, { isHydrated: Boolean(newbornContextRow.is_hydrated) })
      : null
  };
}
