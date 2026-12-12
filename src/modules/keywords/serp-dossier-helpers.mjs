/**
 * src/modules/keywords/serp-dossier-helpers.mjs
 *
 * Pure SERP read-row sanitization, domain-dossier flag stamping, discovery pin merging,
 * and taxonomy slug/tag frequency helpers extracted from `serp-dossier-service.mjs`.
 */

import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { slimSerpPinMetadata, sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';

export function sanitizeSerpReadRow(p, { slimMetadata = false } = {}) {
  if (!p || typeof p !== 'object') return p;
  const isDeleted = isPinTombstoned(p);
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
  p.deleted_status = isDeleted ? 'archived_404' : null;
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
    p.metadata = markWireDecoded({ ...baseMeta, is_deleted: true, deleted_status: 'archived_404' });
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

export function buildKeywordDiscoveryPins(currentPins = [], droppedOutPins = [], newbornPins = []) {
  const byId = new Map();
  const add = (p) => { const pid = String(p?.pin_id || '').trim(); if (pid && !byId.has(pid)) byId.set(pid, p); };
  for (const p of (Array.isArray(currentPins) ? currentPins : [])) add(p);
  for (const p of (Array.isArray(droppedOutPins) ? droppedOutPins : [])) add(p);
  for (const p of (Array.isArray(newbornPins) ? newbornPins : [])) {
    if (String(p?.stage || '').toLowerCase() === 'discarded' || p?.is_repin === true) continue;
    add(p);
  }
  return Array.from(byId.values());
}

export function collectKeywordTaxonomySlugs(keywordText, discoveryPins, expansions) {
  const slugs = new Set();
  const seedSlug = slugifyInterestTerm(keywordText || '');
  if (seedSlug) slugs.add(seedSlug);
  for (const exp of (Array.isArray(expansions) ? expansions : [])) {
    const s = slugifyInterestTerm(exp?.expanded_term || exp?.display_label || '');
    if (s) slugs.add(s);
  }
  const perPinCapped = [];
  for (const p of (Array.isArray(discoveryPins) ? discoveryPins : [])) {
    const raw = p.visual_annotations || p.annotations || p.metadata?.visual_annotations || [];
    if (!Array.isArray(raw)) continue;
    const pinTags = [];
    for (const t of raw) {
      const str = typeof t === 'string' ? t.trim() : (t?.name || t?.label || t?.term || '').trim();
      const s = str.length >= 2 ? slugifyInterestTerm(str) : '';
      if (s) { slugs.add(s); if (pinTags.length < 8) pinTags.push({ str, s }); }
    }
    if (pinTags.length >= 2) perPinCapped.push(pinTags);
  }
  for (const capped of perPinCapped) {
    for (let i = 0; i < capped.length && slugs.size < 2500; i++) {
      for (let j = i + 1; j < capped.length && slugs.size < 2500; j++) {
        const comb = slugifyInterestTerm(`${capped[i].str} ${capped[j].str}`);
        if (comb) slugs.add(comb);
      }
    }
    if (slugs.size >= 2500) break;
  }
  return Array.from(slugs);
}

export function computeSerpTagFrequencies(pins = []) {
  const tagFrequencies = {};
  for (const p of pins) {
    const raw = p.metadata?.visual_annotations || p.annotations || p.visual_annotations || [];
    if (!Array.isArray(raw)) continue;
    const seenForPin = new Set();
    for (const t of raw) {
      const str = typeof t === 'string' ? t.trim() : (t?.name || t?.label || t?.term || '').trim();
      if (str && str.length >= 2) {
        const lower = str.toLowerCase();
        if (!seenForPin.has(lower)) {
          seenForPin.add(lower);
          tagFrequencies[lower] = (tagFrequencies[lower] || 0) + 1;
        }
      }
    }
  }
  const coreAnchors = Object.entries(tagFrequencies)
    .filter(([, count]) => count >= 3)
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count);
  return { tagFrequencies, coreAnchors };
}
