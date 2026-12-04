/**
 * src/modules/pins/dossier-builder.mjs
 *
 * Canonical Unified 4-Pillar Pin Dossier builder combining creative metadata,
 * L0 HTML entity decoding + post-decode destination URL sanitization,
 * algorithmic intelligence, campaign provenance, newborn overlay context,
 * creator-tracked pin state, and sanitized daily trajectories.
 */

import { sanitizeDossierTrajectory } from '../../lib/math.mjs';
import { normalizeCanonicalCreationMethod, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate, decodeSafeDestinationUrl, decodeSafeImageUrl, decodeSafeOptionalImageUrl,
  sanitizeWireUrlOrRelativePath, decodeOptionalText, normalizeMetadata, sanitizeDossierSnapMeta,
  normalizeVisualAnnotations, mergeLinkedAnnotations, resolveBestCanonicalMethod, synthesizeCanonicalMasterRecord
} from './dossier-normalizers.mjs';
import {
  buildDossierSnapshotsAndTrajectory,
  buildCreatorContextPayload
} from './dossier-trajectory.mjs';

export function buildUnifiedDossier({
  pin,
  trajectoryRows,
  serpRows,
  creatorProfile,
  trackedCampaignRows = [],
  newbornContextRow = null,
  watchlistRow = null,
  creatorTrackedRows = [],
  workspaceId = 1,
  dbError,
  cleanPinId
}) {
  let masterRecord = synthesizeCanonicalMasterRecord({ pin, newbornContextRow, cleanPinId });
  const decodedCreatorDisplayName = creatorProfile?.display_name
    ? decodeOptionalText(creatorProfile.display_name)
    : null;

  // Do NOT copy current universal_master_pins totals onto SERP position rows
  const masterDecoded = isWireDecoded(masterRecord);
  const hubSerpRows = serpRows.map((k) => markWireDecoded({
    ...k,
    pin_id: cleanPinId,
    ...(k.keyword_name ? { keyword_name: decodeOptionalText(k.keyword_name) } : {}),
    title: masterRecord?.title ? decodeWireTextOnce(masterRecord.title, masterDecoded) : decodeOptionalText(pin?.title || ''),
    domain: toSafePrimitiveString(masterRecord?.domain || pin?.domain || ''),
    destination_url: decodeSafeDestinationUrl(masterRecord?.destination_url || '') || decodeSafeDestinationUrl(pin?.destination_url || ''),
    image_url: decodeSafeImageUrl(masterRecord?.image_url || '') || decodeSafeImageUrl(pin?.image_url || ''),
    ...(k.metadata ? { metadata: sanitizeDossierSnapMeta(k.metadata) } : {}),
    creator_username: normalizePinterestUsername(masterRecord?.creator_username || pin?.creator_username || ''),
    board_name: masterRecord?.board_name ? decodeWireTextOnce(masterRecord.board_name, masterDecoded) : decodeOptionalText(pin?.board_name || ''),
    dominant_color: masterRecord?.dominant_color || pin?.dominant_color || null,
    visual_annotations: Array.isArray(masterRecord?.visual_annotations) ? masterRecord.visual_annotations : [],
    creation_method: masterRecord?.creation_method || pin?.creation_method || null,
    created_at_pinterest: masterRecord?.created_at_pinterest || pin?.created_at_pinterest || null,
    competitor_id: creatorProfile?.id ?? null,
    competitor_username: creatorProfile?.username ?? null,
    competitor_display_name: decodedCreatorDisplayName,
    competitor_active: creatorProfile?.is_active ?? null
  }));

  const masterMetaObj = normalizeMetadata(masterRecord?.metadata);
  const masterTags = normalizeVisualAnnotations(masterRecord?.visual_annotations);
  const unionSet = new Set();
  for (const tag of masterTags) {
    if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
  }
  if (unionSet.size === 0) {
    for (const tag of normalizeVisualAnnotations(newbornContextRow?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const tag of normalizeVisualAnnotations(masterMetaObj?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const rowItem of hubSerpRows) {
      for (const tag of normalizeVisualAnnotations(rowItem.visual_annotations)) {
        if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
      }
    }
  }

  if (!masterRecord) {
    if (hubSerpRows.length > 0 && (hubSerpRows[0].title || hubSerpRows[0].image_url || Number(hubSerpRows[0].save_count) > 0)) {
      const topRow = hubSerpRows[0];
      const resolvedHubMethod = resolveBestCanonicalMethod([topRow.creation_method], { isHydrated: true });
      masterRecord = markWireDecoded({
        pin_id: topRow.pin_id,
        title: topRow.title || '',
        domain: topRow.domain || '',
        destination_url: decodeSafeDestinationUrl(topRow.destination_url || ''),
        image_url: topRow.image_url,
        creator_username: topRow.creator_username || '',
        board_name: topRow.board_name || '',
        save_count: topRow.save_count ?? null,
        repin_count: topRow.repin_count ?? null,
        daily_save_velocity: topRow.daily_save_velocity ?? null,
        dominant_color: topRow.dominant_color || '#888888',
        alt_text: '',
        description: '',
        created_at_pinterest: topRow.created_at_pinterest || null,
        creation_method: resolvedHubMethod,
        visual_annotations: Array.from(unionSet),
        metadata: markWireDecoded({ creation_method: resolvedHubMethod, method: resolvedHubMethod })
      });
    }
  }

  if (masterRecord) {
    const metaDecoded = isWireDecoded(masterRecord.metadata);
    if (!masterRecord.board_name) {
      const hubBoard = hubSerpRows.find((r) => r?.board_name && toSafePrimitiveString(r.board_name).trim())?.board_name;
      masterRecord.board_name = hubBoard || decodeWireTextOnce(masterMetaObj.board_name || '', metaDecoded);
    }
    if (!masterRecord.alt_text) {
      masterRecord.alt_text = decodeWireTextOnce(masterMetaObj.alt_text || '', metaDecoded);
    }
    if (!masterRecord.description) {
      masterRecord.description = decodeWireTextOnce(masterMetaObj.description || '', metaDecoded);
    }
    if (!masterRecord.created_at_pinterest) {
      masterRecord.created_at_pinterest = masterMetaObj.created_at_pinterest || hubSerpRows[0]?.created_at_pinterest || null;
    }
    const resolvedBestMethod = resolveBestCanonicalMethod([
      masterRecord?.creation_method,
      masterMetaObj.creation_method,
      masterMetaObj.method,
      newbornContextRow?.raw_creation_method,
      hubSerpRows[0]?.creation_method
    ], { isHydrated: true, isCarousel: Boolean(masterMetaObj.is_carousel || newbornContextRow?.is_carousel) });
    masterRecord.creation_method = resolvedBestMethod;
    masterRecord.metadata = markWireDecoded({ ...sanitizeDossierSnapMeta(masterMetaObj), creation_method: resolvedBestMethod, method: resolvedBestMethod });
  }

  const finalVisualAnnotations = Array.from(unionSet)
    .map((t) => toSafePrimitiveString(t).trim())
    .filter((t) => t.length >= 2 && !/^not[\s-_]?given$/i.test(t))
    .slice(0, 15);

  const {
    snapshots,
    enrichedSnapshots,
    dailyTrajectory,
    rankingKeywordsFromMem
  } = buildDossierSnapshotsAndTrajectory({
    cleanPinId,
    masterRecord,
    trajectoryRows,
    hubSerpRows
  });

  if (!masterRecord && snapshots.length === 0 && rankingKeywordsFromMem.length === 0) {
    return { notFound: true, dbError };
  }

  const snapMeta = markWireDecoded({
    ...sanitizeDossierSnapMeta(hubSerpRows[0]?.metadata),
    ...sanitizeDossierSnapMeta(masterRecord?.metadata)
  });

  const creatorUsername = normalizePinterestUsername(masterRecord?.creator_username) || normalizePinterestUsername(hubSerpRows[0]?.creator_username) || normalizePinterestUsername(snapMeta.pinner?.username) || normalizePinterestUsername(snapMeta.domain_official_user?.username) || '';
  const boardName = toSafePrimitiveString(masterRecord?.board_name || hubSerpRows[0]?.board_name || snapMeta?.board_name || '');
  const boardSlug = toSafePrimitiveString(masterRecord?.board_slug) || (boardName ? boardName.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') : '');

  const {
    creatorTrackedPins,
    pillar1CreatorContext
  } = buildCreatorContextPayload({
    creatorProfile,
    creatorTrackedRows,
    creatorUsername,
    boardName,
    boardNameDecoded: true,
    boardSlug,
    snapMeta
  });

  const allMetas = [
    ...(masterRecord?.metadata ? [sanitizeDossierSnapMeta(masterRecord.metadata)] : []),
    ...(snapshots || []).map((s) => sanitizeDossierSnapMeta(s.metadata)).filter(Boolean),
    ...(hubSerpRows || []).map((s) => sanitizeDossierSnapMeta(s.metadata)).filter(Boolean)
  ];

  const safeCanonicalPinId = (v) => { const s = toSafePrimitiveString(v).trim(); return /^\d{10,30}$/.test(s) ? s : null; };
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

  if (masterRecord) {
    if (!masterRecord.description && snapMeta.description) masterRecord.description = toSafePrimitiveString(snapMeta.description);
    if (!masterRecord.alt_text && snapMeta.alt_text) masterRecord.alt_text = toSafePrimitiveString(snapMeta.alt_text);
    if (!masterRecord.created_at_pinterest && (snapMeta.created_at_pinterest || snapMeta.created_at)) {
      masterRecord.created_at_pinterest = snapMeta.created_at_pinterest || snapMeta.created_at;
    }
  }

  const resolvedCreationMethod = resolveBestCanonicalMethod([
    masterRecord?.creation_method,
    masterMetaObj.creation_method,
    masterMetaObj.method,
    newbornContextRow?.raw_creation_method,
    snapMeta.creation_method,
    snapMeta.method,
    hubSerpRows[0]?.creation_method
  ], { isHydrated: true, isCarousel: Boolean(snapMeta.is_carousel || newbornContextRow?.is_carousel) });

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

  const detailedAnnotations = finalVisualAnnotations.map((tag) => {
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

  const reactionsSum = Object.entries(reactionsBreakdownObj).reduce((acc, [k, v]) => {
    if (k === 'total') return acc;
    const n = Number(v);
    return acc + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
  }, 0);
  const resolvedReactionCount = Math.max(
    0,
    Number(masterRecord?.reaction_count || 0),
    Number(dailyTrajectory[0]?.reaction_count || 0),
    Number(hubSerpRows[0]?.reaction_count || 0),
    reactionsSum,
    legacyScalarReactions
  );

  const pickNullableNum = (...vals) => {
    const nums = vals.filter((v) => v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v))).map(Number);
    return nums.length > 0 ? Math.max(0, ...nums) : null;
  };
  const distinctDays = new Set(dailyTrajectory.map((d) => String(d.snapshot_date || '').slice(0, 10)).filter(Boolean)).size;
  const isDay1Baseline = distinctDays <= 1;
  const masterOrHubVel = Number(masterRecord?.daily_save_velocity || hubSerpRows[0]?.daily_save_velocity || 0);
  const latestSnapDateStr = dailyTrajectory[0]?.snapshot_date ? String(dailyTrajectory[0].snapshot_date).slice(0, 10) : null;
  const latestSnapMs = latestSnapDateStr ? new Date(`${latestSnapDateStr}T00:00:00Z`).getTime() : NaN;
  const refNowRaw = masterRecord?.updated_at || hubSerpRows[0]?.crawled_at || hubSerpRows[0]?.updated_at || null;
  const refNowMs = refNowRaw ? new Date(refNowRaw).getTime() : Date.now();
  const isTrajectoryStale24h = Boolean(
    Number.isFinite(latestSnapMs) && Number.isFinite(refNowMs) && ((refNowMs - latestSnapMs) / 86400000) > 2.5 && masterOrHubVel <= 0
  );
  const rawTrajVel24h = dailyTrajectory[0]?.window_24h_velocity ?? dailyTrajectory[0]?.daily_save_velocity ?? masterRecord?.daily_save_velocity ?? null;
  const trajVel24h = rawTrajVel24h !== null && rawTrajVel24h !== undefined && Number.isFinite(Number(rawTrajVel24h)) ? Number(rawTrajVel24h) : null;
  const resolvedDailySaveVelocity = rawTrajVel24h === null ? null : (isDay1Baseline || isTrajectoryStale24h ? 0 : (trajVel24h > 0 ? trajVel24h : 0));
  const rawRepinVel = masterRecord?.daily_repin_velocity ?? hubSerpRows[0]?.daily_repin_velocity ?? dailyTrajectory[0]?.daily_repin_velocity ?? null;
  const resolvedDailyRepinVelocity = rawRepinVel === null ? null : (isDay1Baseline ? 0 : Number(rawRepinVel || 0));

  const firstSavedAt = masterRecord?.first_saved_at || masterRecord?.first_discovered_at || null;
  const lastResavedAt = masterRecord?.last_resaved_at || masterRecord?.last_scraped_at || masterRecord?.updated_at || null;
  const isWatchlisted = Boolean(watchlistRow && watchlistRow.id != null);
  const watchlistItemId = isWatchlisted ? Number(watchlistRow.id) : null;

  const normalizedCampaigns = (Array.isArray(trackedCampaignRows) ? trackedCampaignRows : []).map((row) => {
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

  const dossierResult = {
    success: true,
    pin_id: cleanPinId,
    is_degraded: Boolean(dbError),
    is_watchlisted: isWatchlisted,
    watchlist_item_id: watchlistItemId,
    is_creator_tracked: creatorTrackedPins.length > 0,
    creator_tracked_pins: creatorTrackedPins,
    watchlist: {
      is_watchlisted: isWatchlisted,
      item_id: watchlistItemId,
      workspace_id: watchlistRow?.workspace_id != null ? Number(watchlistRow.workspace_id) : (Number(workspaceId) || 1)
    },
    first_saved_at: firstSavedAt,
    last_resaved_at: lastResavedAt,
    creative: {
      title: (masterRecord?.title || '') || `Pin ${cleanPinId}`,
      description: masterRecord?.description || '',
      alt_text: masterRecord?.alt_text || '',
      destination_url: safeCreativeDestUrl,
      utm_link: safeUtmLink,
      domain: toSafePrimitiveString(masterRecord?.domain) || 'pinterest.com',
      image_url: decodeSafeImageUrl(masterRecord?.image_url || ''),
      dominant_color: masterRecord?.dominant_color || '#888888',
      visual_annotations: finalVisualAnnotations,
      visual_annotations_detailed: detailedAnnotations,
      created_at_pinterest: masterRecord?.created_at_pinterest || snapMeta.created_at_pinterest || snapMeta.created_at || null,
      creation_method: resolvedCreationMethod,
      image_signature: algorithmicIntelligence.image_signature,
      canonical_pin_id: canonicalPinId,
      canonical_pin_url: canonicalPinUrl,
      is_canonical_root: isCanonicalRoot,
      first_discovered_at: masterRecord?.first_discovered_at || null,
      first_saved_at: firstSavedAt,
      last_scraped_at: masterRecord?.last_scraped_at || null,
      last_resaved_at: lastResavedAt,
      updated_at: masterRecord?.updated_at || null,
      save_count: pickNullableNum(masterRecord?.save_count, hubSerpRows[0]?.save_count, dailyTrajectory[0]?.save_count),
      repin_count: pickNullableNum(masterRecord?.repin_count, hubSerpRows[0]?.repin_count, dailyTrajectory[0]?.repin_count),
      daily_repin_velocity: resolvedDailyRepinVelocity,
      comment_count: Number(masterRecord?.comment_count || dailyTrajectory[0]?.comment_count || hubSerpRows[0]?.comment_count || 0),
      share_count: Number(masterRecord?.share_count || dailyTrajectory[0]?.share_count || hubSerpRows[0]?.share_count || 0),
      reaction_count: resolvedReactionCount,
      distinct_snapshot_days: distinctDays,
      is_day1_baseline: isDay1Baseline,
      daily_save_velocity: resolvedDailySaveVelocity,
      _trajectoryStale24h: isTrajectoryStale24h,
      first_discovered_pillar: masterRecord?.first_discovered_pillar || 'keyword',
      delta_saves_24h: isDay1Baseline || masterRecord?.delta_saves_24h == null ? null : Number(masterRecord.delta_saves_24h),
      delta_repins_24h: isDay1Baseline || masterRecord?.delta_repins_24h == null ? null : Number(masterRecord.delta_repins_24h),
      gains_5d: masterRecord?.gains_5d ?? null,
      gains_7d: masterRecord?.gains_7d ?? null,
      gains_10d: masterRecord?.gains_10d ?? null,
      gains_15d: masterRecord?.gains_15d ?? null,
      is_deleted: Boolean(masterRecord?.metadata?.is_deleted || (masterRecord?.metadata?.status === 'archived_404')),
      metadata: snapMeta
    },
    algorithmic_intelligence: algorithmicIntelligence,
    tracked_campaigns: normalizedCampaigns,
    campaigns: normalizedCampaigns,
    newborn_context: newbornContextRow ? {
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
    } : null,
    pillar_1_creator_context: pillar1CreatorContext,
    pillar_2_keywords_context: {
      ranking_keywords: rankingKeywordsFromMem,
      serp_impressions: rankingKeywordsFromMem.length,
      highest_rank: rankingKeywordsFromMem.reduce((min, k) => Math.min(min, k.rank || 999), 999)
    },
    pillar_3_related_pins_context: {
      seed_pin_id: cleanPinId,
      radar_url: `/api/keywords/visual-search?pin_id=${cleanPinId}`
    },
    daily_trajectory: dailyTrajectory,
    snapshots: enrichedSnapshots,
    serp_positions: hubSerpRows
  };

  if (dossierResult.creative.is_day1_baseline && Array.isArray(dossierResult.daily_trajectory)) {
    for (const dayRow of dossierResult.daily_trajectory) {
      dayRow.daily_save_velocity = dayRow.save_count === null ? null : 0;
      dayRow.window_24h_velocity = null;
      dayRow.window_24h_delta = null;
    }
  }

  return sanitizeDossierTrajectory(dossierResult);
}
