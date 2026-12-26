/**
 * src/modules/keywords/scoped-taxonomy-pin-card.mjs
 *
 * Pure Layer-3 Pin Inspector card projector extracted from `scoped-taxonomy-sql.mjs`
 * (`<= 110 NL`, 0 SCCs, 0 DB calls).
 */

import { toIsoOrNull } from '../../utils.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  formatTagTitleCase
} from '../../domain/pin-intelligence-titles.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { resolveTaxonomyPinProvenance, sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';

const MAX_INSPECTOR_TAGS = MAX_VISUAL_ANNOTATION_TAGS;

/**
 * Formats a Pin Inspector card with Pin Creation Method, up to ALL 100 unique normalized pin tags
 * (zero 12-tag truncation), red "Removed · 404" tombstone flags, and accurate Last Synced timestamp.
 */
export function formatScopedTaxonomyPinCard(r, { fid = null, matchSlugSet = null, mode = 'all' } = {}) {
  const pid = String(r?.pin_id || '').trim();
  const isTombstoned = Boolean(r?.is_tombstoned || r?.is_deleted);
  const prov = resolveTaxonomyPinProvenance({ ...r, is_tombstoned: isTombstoned });
  const rawAnns = Array.isArray(r?.visual_annotations) ? r.visual_annotations : [];

  const uniqueTags = [];
  const seenTags = new Set();
  const matchingTags = [];
  const matchSlugsArr = mode === 'modifier' && matchSlugSet ? Array.from(matchSlugSet) : null;
  const seenMt = new Set();

  for (const a of rawAnns) {
    const rawTxt = typeof a === 'string'
      ? a.trim()
      : (a && typeof a === 'object' && !Array.isArray(a)
        ? (typeof a.name === 'string' ? a.name : (typeof a.label === 'string' ? a.label : (typeof a.term === 'string' ? a.term : ''))).trim()
        : '');
    if (!rawTxt) continue;
    const sl = slugifyInterestTerm(rawTxt);
    if (!sl) continue;
    const label = formatTagTitleCase(decodeHtmlEntities(rawTxt).trim() || rawTxt);
    if (!seenTags.has(sl) && uniqueTags.length < MAX_INSPECTOR_TAGS) {
      seenTags.add(sl);
      uniqueTags.push(label);
    }
    if (matchSlugSet && matchSlugSet.size > 0 && !seenMt.has(sl)) {
      const hit = matchSlugSet.has(sl) || Boolean(matchSlugsArr && matchSlugsArr.some((ms) => `-${sl}-`.includes(`-${ms}-`)));
      if (hit) { seenMt.add(sl); matchingTags.push(label); }
    }
  }

  const cleanDomain = sanitizeFallbackDomain(r?.domain || r?.clean_domain || '');
  const lastScrapedIso = toIsoOrNull(r?.last_scraped_at);
  const lastSyncedIso = lastScrapedIso || toIsoOrNull(r?.updated_at) || toIsoOrNull(r?.deleted_at) || null;
  const deletedStatus = isTombstoned ? (toSafePrimitiveString(r?.deleted_status || '').trim() || 'archived_404') : null;
  const deletedAt = isTombstoned ? (toIsoOrNull(r?.deleted_at) || lastSyncedIso) : null;
  const createdIso = toIsoOrNull(r?.created_at_pinterest);
  const createdMs = createdIso ? Date.parse(createdIso) : NaN;

  return {
    pin_id: pid,
    image_signature: toSafePrimitiveString(r?.image_signature || '').trim().toLowerCase() || null,
    title: r?.title != null ? decodeHtmlEntities(String(r.title)) : `Pin #${pid}`,
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r?.image_url || '')) || '',
    domain: cleanDomain,
    clean_domain: cleanDomain,
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(r?.destination_url || '')) || '',
    save_count: toNullableNumber(r?.save_count),
    repin_count: toNullableNumber(r?.repin_count),
    daily_save_velocity: isTombstoned ? null : toNullableNumber(r?.daily_save_velocity),
    is_day1_blocked: isTombstoned ? false : Boolean(r?.is_day1_blocked),
    is_tombstoned: isTombstoned,
    is_deleted: isTombstoned,
    deleted_status: deletedStatus,
    deleted_at: deletedAt,
    created_at_pinterest: createdIso,
    pin_age_days: Number.isFinite(createdMs) ? Math.max(0, Math.floor((Date.now() - createdMs) / 86400000)) : null,
    last_scraped_at: lastScrapedIso,
    last_synced_at: lastSyncedIso,
    creator_username: toSafePrimitiveString(r?.creator_username || '').trim() || null,
    is_video: Boolean(r?.is_video),
    is_product: Boolean(r?.is_product),
    creation_method: toSafePrimitiveString(r?.creation_method || '').trim() || 'pinterest_platform',
    rank_position: prov.rank_position,
    guest_rank_position: prov.guest_rank_position,
    displaced_rank: prov.displaced_rank,
    last_known_rank: prov.last_known_rank,
    last_known_guest_rank: prov.last_known_guest_rank,
    displaced_origin: prov.displaced_origin,
    surface_badge: prov.surface_badge,
    surfaces: prov.surfaces,
    matching_tags: matchingTags,
    visual_annotations: uniqueTags,
    has_dossier: true,
    internal_pin_href: fid ? `/pin/${pid}?folder_id=${fid}` : `/pin/${pid}`
  };
}
