/**
 * src/domain/pin-intelligence.mjs
 *
 * Single Source of Truth (SSOT) Domain Intelligence Facade (`< 200 LOC`):
 * - Domain normalization & lemmatization (`./pin-intelligence-domain.mjs`)
 * - Visual annotation cleaning & canonical 5-tier pin titles (`./pin-intelligence-titles.mjs`)
 * - 48-field metadata builder, 18h freshness gate & cluster detector (`./pin-intelligence-meta.mjs`)
 * - 1-Tag / 2-Tag / 3-Tag N-gram co-occurrence miner (`mineAnnotationNGrams`)
 */

import { toSafePrimitiveString } from './normalizers.mjs';
import { normalizeCleanDomain, normalizeWordLemma } from './pin-intelligence-domain.mjs';
import {
  CORRUPTED_OBJECT_STRING_RE,
  normalizeAnnotationTag,
  formatTagTitleCase,
  sanitizeVisualAnnotations,
  extractCanonicalAnnotations,
  isSyntheticGarbageTitle,
  resolveCanonicalPinTitle
} from './pin-intelligence-titles.mjs';
import {
  buildRichPinMetadataPayload,
  shouldSkipFreshPinEnrichment,
  isAggregatedClusterPin
} from './pin-intelligence-meta.mjs';

export {
  normalizeCleanDomain,
  normalizeWordLemma,
  CORRUPTED_OBJECT_STRING_RE,
  normalizeAnnotationTag,
  formatTagTitleCase,
  sanitizeVisualAnnotations,
  extractCanonicalAnnotations,
  isSyntheticGarbageTitle,
  resolveCanonicalPinTitle,
  buildRichPinMetadataPayload,
  shouldSkipFreshPinEnrichment,
  isAggregatedClusterPin
};

function safeNonNegNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? Math.max(0, val) : 0;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }
  return 0;
}

/**
 * Mines 1-Tag Power Leaders, 2-Tag Crossovers, and 3-Tag Triplets from a list of pins.
 * Guarantees consistent mathematical co-occurrence scoring across /pulse and /folders.
 */
export function mineAnnotationNGrams(pins = [], { minPairPins = 2, minTripletPins = 2, maxResults = 60 } = {}) {
  const singleMap = new Map();
  const pairMap = new Map();
  const tripletMap = new Map();
  const parsedPins = [];

  for (const pin of (pins || [])) {
    if (!pin) continue;
    const rawTags = extractCanonicalAnnotations(pin, { lemmatizeDedupe: true, titleCase: false, limit: 8 });
    if (rawTags.length === 0) continue;

    const tagObjs = rawTags.map((raw) => ({
      raw,
      key: normalizeAnnotationTag(raw, { lemmatize: true }) || raw,
      display: formatTagTitleCase(raw)
    })).sort((a, b) => a.key.localeCompare(b.key));

    const vel = safeNonNegNum(pin.daily_save_velocity ?? pin.velocity ?? pin.gain ?? 0);
    const saves = safeNonNegNum(pin.save_count ?? pin.saves ?? 0);
    const kwList = Array.isArray(pin.keywords)
      ? pin.keywords
      : (pin.keyword ? [pin.keyword] : []);

    parsedPins.push({ pin, tagObjs, vel, saves, kwList });

    for (const t of tagObjs) {
      let entry = singleMap.get(t.key);
      if (!entry) {
        entry = {
          tag: t.display,
          raw_tag: t.raw,
          lemma_key: t.key,
          pin_count: 0,
          total_velocity: 0,
          total_saves: 0,
          keywords_set: new Set(),
          sample_pins: []
        };
        singleMap.set(t.key, entry);
      }
      entry.pin_count += 1;
      entry.total_velocity += vel;
      entry.total_saves += saves;
      for (const kw of kwList) {
        const cleanKw = toSafePrimitiveString(kw).trim();
        if (cleanKw) entry.keywords_set.add(cleanKw);
      }
      if (entry.sample_pins.length < 12) entry.sample_pins.push(pin);
    }
  }

  for (const { pin, tagObjs, vel, saves, kwList } of parsedPins) {
    if (tagObjs.length >= 2) {
      for (let i = 0; i < tagObjs.length; i++) {
        for (let j = i + 1; j < tagObjs.length; j++) {
          const t1 = tagObjs[i];
          const t2 = tagObjs[j];
          const key = `${t1.key}|||${t2.key}`;
          let entry = pairMap.get(key);
          if (!entry) {
            entry = {
              pair: `${t1.display} + ${t2.display}`,
              tags: [t1.display, t2.display],
              raw_tags: [t1.raw, t2.raw],
              pin_count: 0,
              total_velocity: 0,
              total_saves: 0,
              keywords_set: new Set(),
              sample_pins: []
            };
            pairMap.set(key, entry);
          }
          entry.pin_count += 1;
          entry.total_velocity += vel;
          entry.total_saves += saves;
          for (const kw of kwList) {
            const cleanKw = toSafePrimitiveString(kw).trim();
            if (cleanKw) entry.keywords_set.add(cleanKw);
          }
          if (entry.sample_pins.length < 12) entry.sample_pins.push(pin);
        }
      }
    }

    if (tagObjs.length >= 3) {
      const topTags = [...tagObjs]
        .sort((a, b) => {
          const sa = singleMap.get(a.key);
          const sb = singleMap.get(b.key);
          return ((sb?.pin_count || 0) - (sa?.pin_count || 0))
            || ((sb?.total_velocity || 0) - (sa?.total_velocity || 0))
            || a.key.localeCompare(b.key);
        })
        .slice(0, 6)
        .sort((a, b) => a.key.localeCompare(b.key));

      for (let i = 0; i < topTags.length; i++) {
        for (let j = i + 1; j < topTags.length; j++) {
          for (let k = j + 1; k < topTags.length; k++) {
            const t1 = topTags[i];
            const t2 = topTags[j];
            const t3 = topTags[k];
            const key = `${t1.key}|||${t2.key}|||${t3.key}`;
            let entry = tripletMap.get(key);
            if (!entry) {
              entry = {
                triplet: `${t1.display} + ${t2.display} + ${t3.display}`,
                tags: [t1.display, t2.display, t3.display],
                raw_tags: [t1.raw, t2.raw, t3.raw],
                pin_count: 0,
                total_velocity: 0,
                total_saves: 0,
                keywords_set: new Set(),
                sample_pins: []
              };
              tripletMap.set(key, entry);
            }
            entry.pin_count += 1;
            entry.total_velocity += vel;
            entry.total_saves += saves;
            for (const kw of kwList) {
              const cleanKw = toSafePrimitiveString(kw).trim();
              if (cleanKw) entry.keywords_set.add(cleanKw);
            }
            if (entry.sample_pins.length < 12) entry.sample_pins.push(pin);
          }
        }
      }
    }
  }

  const finalize = (map, minPins) =>
    Array.from(map.values())
      .filter((e) => e.pin_count >= minPins)
      .map((e) => ({
        ...e,
        total_velocity: Number(e.total_velocity.toFixed(1)),
        avg_velocity: Number((e.total_velocity / Math.max(1, e.pin_count)).toFixed(1)),
        keyword_count: e.keywords_set.size,
        keywords: Array.from(e.keywords_set).slice(0, 10),
        keywords_set: undefined
      }))
      .sort((a, b) => (b.total_velocity - a.total_velocity) || (b.pin_count - a.pin_count) || (b.total_saves - a.total_saves))
      .slice(0, maxResults);

  return {
    singleTags: finalize(singleMap, 1),
    tagPairs: finalize(pairMap, minPairPins),
    tagTriplets: finalize(tripletMap, minTripletPins)
  };
}
