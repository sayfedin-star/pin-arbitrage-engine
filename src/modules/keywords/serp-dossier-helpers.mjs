/**
 * src/modules/keywords/serp-dossier-helpers.mjs
 *
 * Pure SERP read-row sanitization, domain-dossier flag stamping, lean expansion
 * taxonomy enrichment, and core anchor aggregation extracted from `serp-dossier-service.mjs`.
 */

import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { slimSerpPinMetadata, sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import { resolveTombstonedStatus } from './displaced-helpers.mjs';
import { getLeanInterestTaxonomyCacheEntries, isPgProgrammingError } from './trends-cache.mjs';

export function sanitizeSerpReadRow(p, { slimMetadata = false } = {}) {
  if (!p || typeof p !== 'object') return p;
  const isDeleted = isPinTombstoned(p);
  const deletedStatus = isDeleted ? resolveTombstonedStatus(p) : null;
  if (!isWireDecoded(p)) {
    p.destination_url = sanitizeHttpUrl(toSafePrimitiveString(p.destination_url));
    p.image_url = sanitizeHttpUrl(toSafePrimitiveString(p.image_url));
    if (p.title != null) p.title = decodeHtmlEntities(p.title);
    if (p.board_name != null) p.board_name = decodeHtmlEntities(p.board_name);
    if (p.description != null) p.description = decodeHtmlEntities(p.description);
    if (p.seo_alt_text != null) p.seo_alt_text = decodeHtmlEntities(p.seo_alt_text);
    if (p.alt_text != null) p.alt_text = decodeHtmlEntities(p.alt_text);
    if (Array.isArray(p.visual_annotations)) p.visual_annotations = sanitizeVisualAnnotationsWire(p.visual_annotations);
    if (Array.isArray(p.annotations)) p.annotations = sanitizeVisualAnnotationsWire(p.annotations);
  }
  p.is_deleted = isDeleted;
  p.deleted_status = deletedStatus;
  p.guest_seen_count = Number(p.guest_seen_count || 0);
  p.guest_rank_position = p.guest_rank_position != null ? Number(p.guest_rank_position) : null;
  p.prev_guest_rank_position = p.prev_guest_rank_position != null ? Number(p.prev_guest_rank_position) : null;
  p.last_known_guest_rank = p.last_known_guest_rank != null ? Number(p.last_known_guest_rank) : null;
  p.rank_position = p.rank_position != null ? Number(p.rank_position) : null;
  p.prev_rank_position = p.prev_rank_position != null ? Number(p.prev_rank_position) : null;
  p.last_known_rank = p.last_known_rank != null ? Number(p.last_known_rank) : null;
  if (isDeleted) {
    p.daily_save_velocity = null;
    p.daily_repin_velocity = null;
    p.delta_saves_24h = null;
    p.delta_repins_24h = null;
    if ('calculated_daily_velocity' in p) p.calculated_daily_velocity = null;
  } else {
    p.daily_save_velocity = p.daily_save_velocity != null ? Number(p.daily_save_velocity) : null;
    p.daily_repin_velocity = p.daily_repin_velocity != null ? Number(p.daily_repin_velocity) : null;
  }
  p.serp_presence = p.serp_presence || (
    p.rank_position != null && p.guest_rank_position != null ? 'dual'
      : (p.rank_position != null ? 'auth_only'
        : (p.guest_rank_position != null ? 'guest_only' : 'displaced'))
  );

  if (slimMetadata) {
    p.metadata = slimSerpPinMetadata(p.metadata);
  } else if (p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata) && !isWireDecoded(p.metadata)) {
    if (p.metadata.pinner && typeof p.metadata.pinner === 'object') {
      const pinnerDecoded = isWireDecoded(p.metadata.pinner);
      const pinner = { ...p.metadata.pinner };
      if (pinner.full_name) pinner.full_name = decodeWireTextOnce(pinner.full_name, pinnerDecoded);
      if (pinner.image_small_url) {
        const safeAvatar = sanitizeHttpUrl(toSafePrimitiveString(pinner.image_small_url));
        if (safeAvatar) pinner.image_small_url = safeAvatar;
        else delete pinner.image_small_url;
      }
      p.metadata = { ...p.metadata, pinner: markWireDecoded(pinner) };
    }
  }
  if (isDeleted) {
    const baseMeta = (p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)) ? p.metadata : {};
    p.metadata = markWireDecoded({ ...baseMeta, is_deleted: true, deleted_status: deletedStatus });
  }
  return markWireDecoded(p);
}

export async function stampPinDomainDossierFlags(sql, wid, pinGroups) {
  const allPins = pinGroups.flatMap((g) => (Array.isArray(g) ? g : []));
  if (allPins.length === 0) return;
  const candidateDomains = Array.from(new Set(
    allPins.map((p) => normalizeExternalDomain(p?.clean_domain || p?.domain || '')).filter(Boolean)
  ));
  const dossierSet = candidateDomains.length > 0
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
        .catch((err) => { if (isPgProgrammingError(err)) throw err; return new Set(); })
    : new Set();
  for (const p of allPins) {
    const normDom = normalizeExternalDomain(p?.clean_domain || p?.domain || '');
    p.has_domain_dossier = Boolean(normDom && dossierSet.has(normDom));
  }
}

function extractLeanCacheScalars(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.mapped === false) {
    return { searchVolume: null, interestId: null, ideaUrl: null };
  }
  const rawVol = payload.search_volume !== undefined ? payload.search_volume : payload.internal_search_count;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0)
    ? Math.round(Number(rawVol))
    : null;
  const searchVolume = (parsedVol === 0 && payload.has_explicit_volume !== true) ? null : parsedVol;
  const rawId = toSafePrimitiveString(payload.interest_id || payload.id || '').trim();
  const interestId = rawId && rawId !== '0' ? rawId : null;
  const rawCanonical = sanitizeHttpUrl(toSafePrimitiveString(payload.canonical_url || payload.idea_url || ''), { pinterestBase: true });
  const ideaUrl = (rawCanonical && /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i.test(rawCanonical))
    ? rawCanonical
    : null;
  return { searchVolume, interestId, ideaUrl };
}

export async function enrichKeywordExpansionsLean(sql, { keyword = null, rawExpansions = [] } = {}) {
  const list = Array.isArray(rawExpansions) ? rawExpansions : [];
  const seedSlug = slugifyInterestTerm(keyword?.keyword || '');
  const expSlugs = list.map((exp) => slugifyInterestTerm(exp?.expanded_term || exp?.display_label || ''));
  const lookupSlugs = Array.from(new Set([seedSlug, ...expSlugs].filter(Boolean)));
  const taxonomyMap = lookupSlugs.length > 0
    ? await getLeanInterestTaxonomyCacheEntries(sql, lookupSlugs, { country: 'US' })
    : new Map();

  let maxUpdatedMs = 0;
  const trackTs = (val) => {
    if (!val) return;
    const ms = val instanceof Date ? val.getTime() : Date.parse(val);
    if (Number.isFinite(ms) && ms > maxUpdatedMs) maxUpdatedMs = ms;
  };
  trackTs(keyword?.taxonomy_checked_at);
  for (const entry of taxonomyMap.values()) {
    trackTs(entry?.updated_at);
  }

  const expansions = list.map((exp, idx) => {
    if (!exp || typeof exp !== 'object') return exp;
    const slug = expSlugs[idx];
    const cached = slug ? extractLeanCacheScalars(taxonomyMap.get(slug)?.payload) : null;
    const hasVol = exp.search_volume !== null && exp.search_volume !== undefined && exp.search_volume !== '' && Number.isFinite(Number(exp.search_volume));
    return {
      ...exp,
      search_volume: hasVol ? Number(exp.search_volume) : (cached?.searchVolume ?? null),
      interest_id: exp.interest_id || cached?.interestId || null,
      idea_url: exp.idea_url || cached?.ideaUrl || null
    };
  });

  return {
    expansions,
    taxonomyUpdatedAt: maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null
  };
}

export function computeSerpCoreAnchors(pins = []) {
  const counts = new Map();
  for (const p of (Array.isArray(pins) ? pins : [])) {
    const raw = p?.metadata?.visual_annotations || p?.annotations || p?.visual_annotations || [];
    if (!Array.isArray(raw)) continue;
    const seenForPin = new Set();
    for (const t of raw) {
      const str = typeof t === 'string' ? t.trim() : toSafePrimitiveString(t?.name || t?.label || t?.term || '').trim();
      if (str && str.length >= 2) {
        const lower = str.toLowerCase();
        if (!seenForPin.has(lower)) {
          seenForPin.add(lower);
          counts.set(lower, (counts.get(lower) || 0) + 1);
        }
      }
    }
  }
  return Array.from(counts.entries())
    .filter(([, count]) => count >= 3)
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count);
}
