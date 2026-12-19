/**
 * src/modules/keywords/serp-crawler-deep-dna.mjs
 *
 * Extracted Top-10 & Breakout PinResource Deep-DNA Enrichment (`< 150 LOC`).
 * Invoked by `serp-crawler-enrich.mjs` after batch Pidgets pre-enrichment.
 */

import { Semaphore } from '../../utils.mjs';
import { isPinTombstoned, buildCanonicalTombstoneMetadata } from '../../lib/live-pin-sql.mjs';
import { evaluateLivePinMetricAcceptance } from '../../lib/math-hydration.mjs';
import { fetchPinHybrid } from '../../core/pinterest/index.mjs';
import { isSyntheticPinTitle } from './folders-crossover-helpers.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import {
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch
} from '../workspaces/settings-helpers.mjs';

const DEEP_DNA_METADATA_KEYS = [
  'seo_title', 'seo_description', 'canonical_pin_id', 'canonical_pin_url', 'seo_canonical_url',
  'aggregated_pin_data_id', 'board_order_modified_at', 'board_cover_url', 'board_thumbnail_url',
  'image_dimensions', 'rich_metadata', 'article_published_at', 'golden_set_interest'
];

export async function enrichSerpPinsDeepDna({
  preparedPins,
  baselineMap,
  baselineSnapshotDate,
  masterCacheMap,
  recomputeVelocityAfterEnrich,
  emptyAnnotationRetryEnabled = true,
  emptyAnnotationRetryDays = 7,
  fetchPinHybridFn = fetchPinHybrid
}) {
  const nowEnrichMs = Date.now();
  const isCachedDeleted = (cached) => isPinTombstoned(cached);
  const hasFreshCachedDeepDna = (pinId) => {
    const cached = masterCacheMap.get(String(pinId));
    if (!cached || !cached.created_at_pinterest || !cached.is_hydrated) return false;
    const hasAnns = sanitizeVisualAnnotations(cached.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }).length > 0;
    return isStage1AnnotationCheckSatisfied(cached, {
      hasAnnotations: hasAnns,
      enabled: emptyAnnotationRetryEnabled,
      retryDays: emptyAnnotationRetryDays,
      nowMs: nowEnrichMs
    });
  };

  // Stage-1 Zero-Cookie PinResource across ALL discovered numeric pins missing structural DNA
  // (no artificial top-10 cap; already-satisfied or archived_404 pins reuse/skip at 0 HTTP cost).
  const pinsToEnrich = (Array.isArray(preparedPins) ? preparedPins : []).filter((p) => {
    const pid = String(p?.pin_id || '').trim();
    if (!/^[0-9]{10,30}$/.test(pid)) return false;
    const cached = masterCacheMap?.get?.(pid);
    if (isPinTombstoned(p) || isCachedDeleted(cached)) {
      const deletedAt = cached?.metadata?.deleted_at || p.metadata?.deleted_at || new Date().toISOString();
      p.is_deleted = true;
      p.is_hydrated = false;
      p._uncataloged_404 = !masterCacheMap?.has?.(pid);
      p.save_count = null;
      p.repin_count = null;
      p.daily_save_velocity = null;
      p.daily_repin_velocity = null;
      p.delta_saves_24h = null;
      p.delta_repins_24h = null;
      p.gains_5d = null;
      p.gains_7d = null;
      p.gains_10d = null;
      p.gains_15d = null;
      p.metadata = buildCanonicalTombstoneMetadata(p.metadata, deletedAt);
      return false;
    }
    if (!hasFreshCachedDeepDna(pid)) return true;
    if (cached) {
      if (!p.created_at_pinterest && cached.created_at_pinterest) p.created_at_pinterest = cached.created_at_pinterest;
      if ((!Array.isArray(p.visual_annotations) || p.visual_annotations.length === 0) && cached.visual_annotations.length > 0) {
        p.visual_annotations = sanitizeVisualAnnotations(cached.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
      }
      if (typeof cached.is_repin === 'boolean') {
        p.is_repin = cached.is_repin;
        p.has_explicit_repin_flag = Boolean(cached.root_age_verified === true || cached.is_repin === true);
      }
      if (cached.root_pin_id) {
        const safeRoot = resolveNonSelfRootPinId(cached.root_pin_id, pid);
        if (safeRoot) p.root_pin_id = safeRoot;
      }
      if (typeof cached.root_age_verified === 'boolean') p.root_age_verified = cached.root_age_verified;
      if (p.metadata) {
        p.metadata.is_deep_hydrated = true;
        if (cached.metadata?.deep_dna_checked_at) p.metadata.deep_dna_checked_at = cached.metadata.deep_dna_checked_at;
        if (cached.metadata?.empty_annotation_retried_at) p.metadata.empty_annotation_retried_at = cached.metadata.empty_annotation_retried_at;
        if (typeof cached.root_age_verified === 'boolean') p.metadata.root_age_verified = cached.root_age_verified;
        const retainedOfficial = extractDomainOfficialUser(p) || extractDomainOfficialUser(cached);
        if (retainedOfficial) {
          p.domain_official_user = retainedOfficial;
          p.metadata.domain_official_user = retainedOfficial;
        }
        if (!p.native_creator && cached.metadata?.native_creator) {
          p.native_creator = cached.metadata.native_creator;
          p.metadata.native_creator = cached.metadata.native_creator;
        }
        if (!p.origin_pinner && cached.metadata?.origin_pinner) {
          p.origin_pinner = cached.metadata.origin_pinner;
          p.metadata.origin_pinner = cached.metadata.origin_pinner;
        }
      }
    }
    return false;
  });

  if (pinsToEnrich.length === 0) return;

  const enrichSem = new Semaphore(5);
  await Promise.allSettled(pinsToEnrich.map((p) => enrichSem.run(async () => {
    try {
      const detail = await fetchPinHybridFn(p.pin_id);
      const statusNum = Number(detail?.status);
      const isConfirmed404 = Boolean(
        detail?.ok === false &&
        !detail?.rate_limited &&
        !detail?.is_transient_error &&
        (detail?.confirmed_deleted === true || statusNum === 404 || statusNum === 410)
      );
      if (isConfirmed404) {
        const deletedAt = p.metadata?.deleted_at || new Date().toISOString();
        p.is_deleted = true;
        p._uncataloged_404 = !masterCacheMap?.has?.(String(p.pin_id));
        p.was_live_scraped = false;
        p.is_hydrated = false;
        p.save_count = null;
        p.repin_count = null;
        p.comment_count = null;
        p.share_count = null;
        p.daily_save_velocity = null;
        p.daily_repin_velocity = null;
        p.delta_saves_24h = null;
        p.delta_repins_24h = null;
        p.gains_5d = null;
        p.gains_7d = null;
        p.gains_10d = null;
        p.gains_15d = null;
        p.has_explicit_saves = false;
        p.metadata = buildCanonicalTombstoneMetadata(p.metadata, deletedAt);
        return;
      }
      if (detail?.ok === false) return;
      const scraped = detail?.pin || detail?.data || detail;
      if (!scraped || !(scraped.pin_id || scraped.id || scraped.title || scraped.saves !== undefined || scraped.save_count !== undefined)) return;

      const nowIso = new Date().toISOString();
      p.crawled_at = nowIso;
      const cachedPrev = masterCacheMap?.get?.(String(p.pin_id));
      const pinResourceChecked = Boolean(
        detail?.pinResourceChecked === true ||
        scraped.pin_resource_checked === true ||
        scraped._pin_resource_checked === true ||
        scraped._source === 'PinResource'
      );
      const scrapedAnns = Array.isArray(scraped.visual_annotations) && scraped.visual_annotations.length > 0
        ? scraped.visual_annotations
        : [];
      const dnaPatch = buildStage1DeepDnaMetaPatch({
        pinResourceChecked,
        hadAnnotations: scrapedAnns.length > 0,
        prevDeepDnaCheckedAt: cachedPrev?.metadata?.deep_dna_checked_at ?? p.metadata?.deep_dna_checked_at ?? null,
        prevEmptyAnnotationRetriedAt: cachedPrev?.metadata?.empty_annotation_retried_at ?? p.metadata?.empty_annotation_retried_at ?? null,
        nowIso
      });
      if (p.metadata) {
        if (dnaPatch.deep_dna_checked_at) p.metadata.deep_dna_checked_at = dnaPatch.deep_dna_checked_at;
        if (dnaPatch.empty_annotation_retried_at) p.metadata.empty_annotation_retried_at = dnaPatch.empty_annotation_retried_at;
      }

      const baseEntry = baselineMap?.get?.(String(p.pin_id));
      const baseSaves = (baseEntry && typeof baseEntry === 'object') ? baseEntry.saves : baseEntry;
      const baseRepins = (baseEntry && typeof baseEntry === 'object') ? baseEntry.repins : null;
      const pickPrevMax = (vals) => vals
        .map((v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null))
        .filter((v) => v !== null && v >= 0)
        .reduce((acc, v) => (acc === null ? v : Math.max(acc, v)), null);
      const acceptance = evaluateLivePinMetricAcceptance(scraped, {
        prevSaves: pickPrevMax([p.save_count, cachedPrev?.save_count, baseSaves]),
        prevRepins: pickPrevMax([p.repin_count, cachedPrev?.repin_count, baseRepins])
      });
      const enrichedCommentsNum = (scraped.comments ?? scraped.comment_count) != null ? Number(scraped.comments ?? scraped.comment_count) : null;
      const enrichedShares = Math.max(0, Number(scraped.shares ?? scraped.share_count ?? 0) || 0);

      if (acceptance.acceptedSaves) {
        p.save_count = acceptance.saveCount;
        p.has_explicit_saves = true;
      }
      if (acceptance.acceptedRepins) {
        p.repin_count = acceptance.repinCount;
        p.has_explicit_repins = true;
      }
      p.was_live_scraped = Boolean(p.was_live_scraped || acceptance.acceptedSaves);
      if (enrichedCommentsNum !== null && Number.isFinite(enrichedCommentsNum) && enrichedCommentsNum >= 0) p.comment_count = enrichedCommentsNum;
      p.share_count = enrichedShares;
      const scrapedTitle = String(scraped.title || scraped.seo_title || '').trim();
      if (scrapedTitle && !isSyntheticPinTitle(scrapedTitle) && (!p.title || isSyntheticPinTitle(p.title))) p.title = scrapedTitle;
      if (scraped.created_at_pinterest || scraped.created_at) p.created_at_pinterest = scraped.created_at_pinterest || scraped.created_at;
      if (scraped.method || scraped.creation_method) {
        p.creation_method = scraped.method || scraped.creation_method;
      }
      if (scraped.board_url && !p.board_url) p.board_url = scraped.board_url;
      if (scraped.image_signature && !p.image_signature) p.image_signature = scraped.image_signature;
      if (scraped.dominant_color) p.dominant_color = scraped.dominant_color;
      if (Array.isArray(scraped.visual_annotations) && scraped.visual_annotations.length > 0) {
        p.visual_annotations = sanitizeVisualAnnotations(scraped.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
      }
      if (typeof scraped.is_repin === 'boolean') {
        p.is_repin = scraped.is_repin;
        p.has_explicit_repin_flag = scraped.has_explicit_repin_flag ?? true;
      }
      if (scraped.root_pin_id) {
        const safeRoot = resolveNonSelfRootPinId(scraped.root_pin_id, p.pin_id);
        if (safeRoot) p.root_pin_id = safeRoot;
      }
      if (typeof scraped.root_age_verified === 'boolean') p.root_age_verified = scraped.root_age_verified;
      if (scraped.origin_pinner) {
        p.origin_pinner = scraped.origin_pinner;
        const originUser = typeof scraped.origin_pinner === 'string' ? scraped.origin_pinner : (scraped.origin_pinner?.username || '');
        if (originUser) p.origin_creator_username = originUser;
      }
      if (p.metadata) {
        p.metadata.is_deep_hydrated = true;
        if (typeof scraped.root_age_verified === 'boolean') p.metadata.root_age_verified = scraped.root_age_verified;
        if (scraped.origin_pinner) {
          p.metadata.origin_pinner = scraped.origin_pinner;
          const originUser = typeof scraped.origin_pinner === 'string' ? scraped.origin_pinner : (scraped.origin_pinner?.username || '');
          if (originUser) p.metadata.origin_creator_username = originUser;
        }
        if (scraped.alt_text || scraped.seo_alt_text) { p.alt_text = scraped.alt_text || scraped.seo_alt_text; p.metadata.alt_text = p.alt_text; }
        if (scraped.description) { p.description = String(scraped.description).slice(0, 1000); p.metadata.description = p.description; }
        for (const k of DEEP_DNA_METADATA_KEYS) {
          if (scraped[k]) p.metadata[k] = scraped[k];
        }
        const scrapedOfficial = extractDomainOfficialUser(scraped) || extractDomainOfficialUser(p);
        if (scrapedOfficial) {
          p.domain_official_user = scrapedOfficial;
          p.metadata.domain_official_user = scrapedOfficial;
        }
        if (scraped.native_creator?.username) {
          p.native_creator = scraped.native_creator;
          p.metadata.native_creator = scraped.native_creator;
        }
        if (scraped.creator_is_verified_merchant === true || scraped.pinner?.is_verified_merchant === true) {
          p.creator_is_verified_merchant = true;
          p.metadata.creator_is_verified_merchant = true;
        }
        if (scraped.board_pin_count) p.metadata.board_pin_count = Number(scraped.board_pin_count);
        if (Array.isArray(scraped.seo_related_interests) && scraped.seo_related_interests.length > 0) p.metadata.seo_related_interests = scraped.seo_related_interests;
        if (Array.isArray(scraped.category_breadcrumbs) && scraped.category_breadcrumbs.length > 0) p.metadata.category_breadcrumbs = scraped.category_breadcrumbs;
        if (Array.isArray(scraped.visual_objects) && scraped.visual_objects.length > 0) p.metadata.visual_objects = scraped.visual_objects;
      }
      recomputeVelocityAfterEnrich(p, baselineMap, baselineSnapshotDate, true);
    } catch (_) {}
  })));
}
