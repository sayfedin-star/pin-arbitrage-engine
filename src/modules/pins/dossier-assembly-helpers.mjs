/**
 * src/modules/pins/dossier-assembly-helpers.mjs
 *
 * Extracted assembly helpers for `dossier-builder.mjs` (`< 210 LOC`):
 * - Zero-redundancy creative/SEO metadata resolution (`extractCreativeAndSeoFields`)
 * - Detailed visual annotations builder (`buildDetailedAnnotations`)
 * - Campaign provenance & newborn overlay payload normalizers
 */

import { normalizeCanonicalCreationMethod, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isRedundantOrTruncatedSeoDescription, stripLeadingSeoDatePrefix } from '../../domain/pin-title-engine.mjs';
import { isWireDecoded, sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate,
  sanitizeWireUrlOrRelativePath,
  decodeOptionalText,
  sanitizeDossierSnapMeta,
  normalizeVisualAnnotations,
  mergeLinkedAnnotations
} from './dossier-normalizers.mjs';

function safeCanonicalPinId(v) {
  const s = toSafePrimitiveString(v).trim();
  return /^\d{10,30}$/.test(s) ? s : null;
}

function normalizeCategoryBreadcrumbs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    let text = '';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (item && typeof item === 'object') {
      text = toSafePrimitiveString(item.name || item.title || item.label || item.value || '').trim();
    }
    if (text && !/^\[object\s+object\]$/i.test(text)) out.push(text);
  }
  return out;
}

/**
 * Extracts canonical SEO, link dedup (`tracked_link = null` when identical to `destination_url`,
 * `seo_title`/`seo_description = null` when identical to creative), reactions, and flags.
 */
export function extractCreativeAndSeoFields({
  cleanPinId,
  masterRecord,
  snapMeta,
  hubSerpRows,
  creativeTitle,
  creativeDescription
}) {
  const resolveMeta = (m) => (m && typeof m === 'object' && !Array.isArray(m) && isWireDecoded(m) ? m : sanitizeDossierSnapMeta(m));
  const allMetas = [
    ...(masterRecord?.metadata ? [resolveMeta(masterRecord.metadata)] : []),
    ...(hubSerpRows || []).map((s) => (s?.metadata ? resolveMeta(s.metadata) : null)).filter(Boolean)
  ];

  let canonicalPinId = safeCanonicalPinId(masterRecord?.canonical_pin_id);
  let seoCanonicalUrl = '';
  let seoRelatedInterests = [];

  for (const m of allMetas) {
    if (!canonicalPinId) canonicalPinId = safeCanonicalPinId(m.canonical_pin_id) || safeCanonicalPinId(m.canonical_pin?.entity_id);
    if (!seoCanonicalUrl && m.seo_canonical_url) seoCanonicalUrl = sanitizeWireUrlOrRelativePath(m.seo_canonical_url, { pinterestBase: true }) || '';
    if (seoRelatedInterests.length === 0 && Array.isArray(m.seo_related_interests) && m.seo_related_interests.length > 0) {
      seoRelatedInterests = m.seo_related_interests;
    }
  }

  if (!canonicalPinId && seoCanonicalUrl) {
    const urlMatch = String(seoCanonicalUrl).match(/\/pin\/(\d{10,30})\b/);
    if (urlMatch) canonicalPinId = urlMatch[1];
  }
  if (!seoCanonicalUrl && canonicalPinId) seoCanonicalUrl = `https://www.pinterest.com/pin/${canonicalPinId}/`;
  const isCanonicalRoot = !canonicalPinId || String(canonicalPinId) === String(cleanPinId);

  const snapDecoded = isWireDecoded(snapMeta);
  const safeMasterDestUrl = isWireDecoded(masterRecord)
    ? toSafePrimitiveString(masterRecord?.destination_url)
    : sanitizeDestinationUrl(masterRecord?.destination_url || '');
  const safeRawTracked = snapDecoded
    ? toSafePrimitiveString(snapMeta.tracked_link)
    : sanitizeDestinationUrl(snapMeta.tracked_link || '');
  const safeRawUtm = snapDecoded
    ? toSafePrimitiveString(snapMeta.utm_link)
    : sanitizeDestinationUrl(snapMeta.utm_link || '');
  const safeHubDestUrl = isWireDecoded(hubSerpRows?.[0])
    ? toSafePrimitiveString(hubSerpRows[0]?.destination_url)
    : sanitizeDestinationUrl(hubSerpRows?.[0]?.destination_url || '');
  const safeCreativeDestUrl = safeMasterDestUrl || safeRawTracked || safeRawUtm || safeHubDestUrl;
  const candidateTracked = safeRawTracked || safeRawUtm || '';
  const dedupTrackedLink = (candidateTracked && candidateTracked !== safeCreativeDestUrl) ? candidateTracked : null;

  const reactionsBreakdownObj = (snapMeta.reactions && typeof snapMeta.reactions === 'object' && !Array.isArray(snapMeta.reactions))
    ? snapMeta.reactions
    : {};
  const legacyScalarReactions = typeof snapMeta.reactions === 'number' && Number.isFinite(snapMeta.reactions)
    ? Math.max(0, Math.round(snapMeta.reactions))
    : (Number.isFinite(Number(snapMeta.reaction_count)) ? Math.max(0, Math.round(Number(snapMeta.reaction_count))) : 0);

  const noindexReason = masterRecord?.seo_noindex_reason || snapMeta.seo_noindex_reason || null;
  const rawSeoTitle = toSafePrimitiveString(snapMeta.seo_title || '').trim();
  const rawSeoDesc = toSafePrimitiveString(snapMeta.seo_description || '').trim();
  const cleanTitle = toSafePrimitiveString(creativeTitle || '').trim();
  const cleanDesc = toSafePrimitiveString(creativeDescription || '').trim();

  const categoryBreadcrumbs = normalizeCategoryBreadcrumbs(snapMeta.category_breadcrumbs);

  const seo = {
    is_indexed_google: !noindexReason,
    noindex_reason: noindexReason,
    canonical_url: seoCanonicalUrl || sanitizeWireUrlOrRelativePath(snapMeta.seo_canonical_url, { pinterestBase: true }) || null,
    seo_title: (rawSeoTitle && rawSeoTitle !== cleanTitle) ? rawSeoTitle : null,
    seo_description: (rawSeoDesc && !isRedundantOrTruncatedSeoDescription(rawSeoDesc, cleanDesc)) ? stripLeadingSeoDatePrefix(rawSeoDesc) || null : null,
    category_breadcrumbs: categoryBreadcrumbs,
    related_interests: seoRelatedInterests.length > 0
      ? seoRelatedInterests
      : (Array.isArray(snapMeta.seo_related_interests) ? snapMeta.seo_related_interests : []),
    visual_objects: Array.isArray(snapMeta.visual_objects) ? snapMeta.visual_objects : []
  };

  return {
    canonicalPinId,
    isCanonicalRoot,
    safeCreativeDestUrl,
    dedupTrackedLink,
    reactionsBreakdownObj,
    legacyScalarReactions,
    imageSignature: toSafePrimitiveString(masterRecord?.image_signature) || toSafePrimitiveString(snapMeta.image_signature) || '',
    imageDimensions: snapMeta.image_dimensions || snapMeta.imageDimensions || null,
    isRepin: Boolean(masterRecord?.is_repin ?? snapMeta.is_repin ?? false),
    isProduct: Boolean(masterRecord?.is_product || snapMeta.is_product || snapMeta.isProduct || (Array.isArray(snapMeta.shopping_flags) && snapMeta.shopping_flags.includes('is_product'))),
    isVideo: Boolean(masterRecord?.is_video || snapMeta.is_video || snapMeta.isVideo || snapMeta.video_url),
    seo
  };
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
  const allLinkedAnnotations = (isWireDecoded(snapMeta) && Array.isArray(snapMeta.annotations_with_links))
    ? snapMeta.annotations_with_links
    : mergeLinkedAnnotations(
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
    const surfaceType = toSafePrimitiveString(row.surface_type).trim().toLowerCase();
    const sourceType = (toSafePrimitiveString(row.source_type) || 'manual').trim().toLowerCase();
    const stage = row.stage ? toSafePrimitiveString(row.stage).trim().toLowerCase() : null;
    const parentSeedPinId = (row.parent_seed_pin_id || row.seed_pin_id)
      ? toSafePrimitiveString(row.parent_seed_pin_id || row.seed_pin_id).trim()
      : null;
    const rawMemType = toSafePrimitiveString(row.membership_type).trim().toLowerCase();
    let membershipType = rawMemType;
    if (!membershipType) {
      if (surfaceType === 'active_serp' || surfaceType === 'displaced_vault') membershipType = 'cluster_serp';
      else if (surfaceType === 'newborn') membershipType = stage === 'promoted' ? 'newborn_promoted' : 'newborn';
      else if (surfaceType === 'related') membershipType = parentSeedPinId ? 'related_child' : 'related_seed';
      else membershipType = 'tracked';
    }
    const canRemove = row.can_remove !== undefined && row.can_remove !== null
      ? Boolean(row.can_remove)
      : membershipType !== 'cluster_serp';
    const rawQuery = row.seed_query ?? row.keyword ?? null;
    const seedQuery = rawQuery ? decodeOptionalText(rawQuery).trim() : null;
    const discoverySurface = row.discovery_surface
      ? toSafePrimitiveString(row.discovery_surface).trim()
      : (surfaceType === 'newborn' && row.source_ref ? toSafePrimitiveString(row.source_ref).trim() : null);
    return {
      folder_id: Number(row.folder_id),
      folder_name: row.folder_name ? decodeOptionalText(row.folder_name) : `Campaign #${row.folder_id}`,
      folder_color: row.folder_color || null,
      source_type: sourceType,
      source_ref: row.source_ref ? toSafePrimitiveString(row.source_ref).trim() : null,
      source_query: seedQuery,
      membership_type: membershipType,
      can_remove: canRemove,
      keyword_count: row.keyword_count != null ? Number(row.keyword_count) : 0,
      best_rank: row.best_rank != null ? Number(row.best_rank) : null,
      seed_query: seedQuery,
      discovery_surface: discoverySurface,
      parent_seed_pin_id: parentSeedPinId,
      stage,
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
    anchor_baseline_saves: newbornContextRow.anchor_baseline_saves != null ? Number(newbornContextRow.anchor_baseline_saves) : null,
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
