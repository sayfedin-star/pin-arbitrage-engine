/**
 * Global 24-Hour Algorithmic Pulse Phase C N-Gram Formatter & Guided Capsule Crossovers
 * Extracted from src/modules/pulse/pulse-crossover-miner.mjs.
 *
 * Pure module depending only on ./pulse-normalizers.mjs.
 */

import {
  getCanonicalCreativeKey,
  safeNum,
  gainThenCountDescComparator,
  capsuleGroupSortComparator
} from './pulse-normalizers.mjs';

/**
 * Formats 1-Gram, 2-Pair, and 3-Triplet N-Gram crossovers with hard support floor >= 2.
 */
export function formatAnnotationCrossovers({
  singleTagMap,
  pairTagMap,
  tripletTagMap,
  formatMatrixPinSummary
}) {
  // Section 3: Format N-Gram Crossovers with Slicing FIRST & Hard Support Floor (pin_count >= 2) [Round 16]
  const singleAnnotations = Array.from(singleTagMap.values())
    .sort(gainThenCountDescComparator)
    .slice(0, 25)
    .map(t => {
      const matchingPins = (t.matchingPins || [])
        .slice(0, 3)
        .map(formatMatrixPinSummary);
      return {
        label: t.tag_display,
        tag_norm: t.tag_norm,
        pin_count: t.pin_count,
        keywords_count: t.kwIds.length,
        total_24h_gain: Number((t.total_24h_gain != null ? t.total_24h_gain : t.total_velocity).toFixed(2)),
        total_velocity: Number(t.total_velocity.toFixed(2)),
        avg_velocity: t.pin_count > 0 ? Number((t.total_velocity / t.pin_count).toFixed(2)) : 0,
        ...(t.total_repins_delta > 0 ? { total_repins_delta: t.total_repins_delta } : {}),
        total_saves: t.total_saves,
        matching_pins: matchingPins
      };
    });

  const pairCrossovers = Array.from(pairTagMap.values())
    .filter(p => p.pin_count >= 2) // [INVARIANT: HARD-SUPPORT-FLOOR-MIN-2: eliminate all count=1 rows]
    .sort(gainThenCountDescComparator)
    .slice(0, 25)
    .map(p => {
      const matchingPins = (p.matchingPins || [])
        .slice(0, 3)
        .map(formatMatrixPinSummary);
      return {
        label: p.crossover_label,
        pair: p.crossover_label,
        tag_a_norm: p.tag_a_norm,
        tag_b_norm: p.tag_b_norm,
        pin_count: p.pin_count,
        keywords_count: p.kwIds.length,
        total_24h_gain: Number((p.total_24h_gain != null ? p.total_24h_gain : p.total_velocity).toFixed(2)),
        total_velocity: Number(p.total_velocity.toFixed(2)),
        avg_velocity: p.pin_count > 0 ? Number((p.total_velocity / p.pin_count).toFixed(2)) : 0,
        ...(p.total_repins_delta > 0 ? { total_repins_delta: p.total_repins_delta } : {}),
        total_saves: p.total_saves,
        matching_pins: matchingPins
      };
    });

  const tripletCrossovers = Array.from(tripletTagMap.values())
    .filter(t => t.pin_count >= 2) // [INVARIANT: HARD-SUPPORT-FLOOR-MIN-2: eliminate all count=1 rows]
    .sort(gainThenCountDescComparator)
    .slice(0, 20)
    .map(t => {
      const matchingPins = (t.matchingPins || [])
        .slice(0, 3)
        .map(formatMatrixPinSummary);
      return {
        label: t.crossover_label,
        triplet: t.crossover_label,
        tag_a_norm: t.tag_a_norm,
        tag_b_norm: t.tag_b_norm,
        tag_c_norm: t.tag_c_norm,
        pin_count: t.pin_count,
        keywords_count: t.kwIds.length,
        total_24h_gain: Number((t.total_24h_gain != null ? t.total_24h_gain : t.total_velocity).toFixed(2)),
        total_velocity: Number(t.total_velocity.toFixed(2)),
        avg_velocity: t.pin_count > 0 ? Number((t.total_velocity / t.pin_count).toFixed(2)) : 0,
        ...(t.total_repins_delta > 0 ? { total_repins_delta: t.total_repins_delta } : {}),
        total_saves: t.total_saves,
        matching_pins: matchingPins
      };
    });

  return {
    singleAnnotations,
    pairCrossovers,
    tripletCrossovers
  };
}

/**
 * Groups and ranks Guided Search Capsules Crossovers across keywords using O(1) inverted indices.
 */
export function buildGuidedCapsuleCrossovers({
  guidedCapsuleRows,
  totalSavesVelocity,
  allActivePinsCount,
  keywordPinStats,
  tagNormToPinsMap,
  keywordIdToPinsMap,
  formatMatrixPinSummary
}) {
  // Section 4: Group Guided Search Capsules Crossovers (deduplicated by LOWER(TRIM(display_label)))
  const capsuleGroupMap = new Map();
  for (const c of guidedCapsuleRows) {
    const labelNorm = String(c.display_label || c.term || '').trim().toLowerCase();
    if (!labelNorm) continue;
    let cg = capsuleGroupMap.get(labelNorm);
    if (!cg) {
      cg = {
        term: c.term || c.display_label,
        display_label: c.display_label || c.term,
        label_norm: labelNorm,
        dominant_color: c.dominant_color || '#3b82f6',
        max_score: Number(c.score || 0),
        kwIds: [],
        keywords: []
      };
      capsuleGroupMap.set(labelNorm, cg);
    }
    const kid = Number(c.keyword_id);
    if (!cg.kwIds.includes(kid)) {
      cg.kwIds.push(kid);
      if (cg.keywords.length < 4) {
        cg.keywords.push({
          keyword_id: kid,
          keyword_text: c.keyword_text || '',
          keyword_category: c.keyword_category || 'General',
          score: Number(c.score || 0),
          display_order: Number(c.display_order || 10)
        });
      }
    }
    if (c.score > cg.max_score) cg.max_score = c.score;
  }

  let sharedCapsulesCount = 0;
  // Fast initial pass across all capsule groups (bounded to avoid O(N*M) string scans)
  const maxSystemVel = totalSavesVelocity > 0 ? totalSavesVelocity : Infinity;
  const maxSystemPins = allActivePinsCount > 0 ? allActivePinsCount : Infinity;
  for (const cg of capsuleGroupMap.values()) {
    let rawVel = 0;
    let rawPins = 0;
    const kwCap = Math.min(cg.kwIds.length, 15);
    for (let i = 0; i < kwCap; i++) {
      const stats = keywordPinStats.get(cg.kwIds[i]);
      if (stats) {
        rawVel += stats.total_velocity;
        rawPins += stats.active_pins_count;
      }
    }
    cg.keyword_count = cg.kwIds.length;
    cg.cross_serp_velocity = Math.round(Math.min(rawVel, maxSystemVel) * 100) / 100;
    cg.cross_serp_pins = Math.min(rawPins, maxSystemPins);
    if (cg.keyword_count >= 2) sharedCapsulesCount++;
  }

  // Strictly include true multi-keyword crossovers (keyword_count >= 2) matching sharedCapsulesCount
  const topCapsuleGroups = Array.from(capsuleGroupMap.values())
    .filter(cg => cg.keyword_count >= 2)
    .sort(capsuleGroupSortComparator)
    .slice(0, 12);

  // Compute exact deduplicated pin count/velocity and gather semantically matching pins ONLY for top 12 in O(1) time
  const guidedCapsuleCrossovers = topCapsuleGroups.map(cg => {
    const targetLabelNorm = (cg.label_norm || cg.display_label || cg.term || '').toLowerCase();
    const matchingPinsRaw = [];
    const fallbackPinsRaw = [];
    const seenCapsuleCreative = new Set();
    const seenPinIds = new Set();
    let dedupedVel = 0;
    let dedupedPinCount = 0;

    // 1. O(1) tag index lookup first (exact visual tag match)
    const tagPins = tagNormToPinsMap.get(targetLabelNorm);
    if (tagPins) {
      for (let pi = 0; pi < tagPins.length; pi++) {
        const p = tagPins[pi];
        if (!seenPinIds.has(p.pin_id)) {
          seenPinIds.add(p.pin_id);
          dedupedPinCount++;
          dedupedVel += (p.daily_save_velocity > 0 ? p.daily_save_velocity : p.effective_24h_gain);
        }
        const cKey = getCanonicalCreativeKey(p);
        if (!seenCapsuleCreative.has(cKey) && matchingPinsRaw.length < 6) {
          seenCapsuleCreative.add(cKey);
          matchingPinsRaw.push(p);
        }
      }
    }

    // 2. Scan indexed keyword pins for semantic match & deduplicated stats across cg.kwIds
    for (let ki = 0; ki < cg.kwIds.length; ki++) {
      const kid = cg.kwIds[ki];
      const kwPins = keywordIdToPinsMap.get(kid);
      if (!kwPins) continue;
      for (let pi = 0; pi < kwPins.length; pi++) {
        const p = kwPins[pi];
        const isNewPin = !seenPinIds.has(p.pin_id);
        if (isNewPin) {
          seenPinIds.add(p.pin_id);
          dedupedPinCount++;
          dedupedVel += (p.daily_save_velocity > 0 ? p.daily_save_velocity : p.effective_24h_gain);
        }
        if (!p.image_url) continue;
        const cKey = getCanonicalCreativeKey(p);
        if (seenCapsuleCreative.has(cKey)) continue;
        if (matchingPinsRaw.length < 6) {
          const titleLower = (p.title || '').toLowerCase();
          const kwLower = (p.keyword_text || '').toLowerCase();
          if (titleLower.includes(targetLabelNorm) || kwLower.includes(targetLabelNorm)) {
            seenCapsuleCreative.add(cKey);
            matchingPinsRaw.push(p);
          } else if (fallbackPinsRaw.length < 6) {
            fallbackPinsRaw.push(p);
          }
        }
      }
    }

    // 3. Fill remaining slots up to 6 from fallbackPinsRaw if needed
    if (matchingPinsRaw.length < 6 && fallbackPinsRaw.length > 0) {
      for (let fi = 0; fi < fallbackPinsRaw.length; fi++) {
        const p = fallbackPinsRaw[fi];
        const cKey = getCanonicalCreativeKey(p);
        if (!seenCapsuleCreative.has(cKey)) {
          seenCapsuleCreative.add(cKey);
          matchingPinsRaw.push(p);
          if (matchingPinsRaw.length >= 6) break;
        }
      }
    }

    const matchingPins = matchingPinsRaw.slice(0, 3).map(formatMatrixPinSummary);
    const effectivePinCount = dedupedPinCount > 0 ? dedupedPinCount : (cg.cross_serp_pins > 0 ? cg.cross_serp_pins : matchingPins.length);
    const effectiveVelocity = dedupedVel > 0 ? Number(dedupedVel.toFixed(2)) : cg.cross_serp_velocity;
    const effectiveScore = cg.max_score > 0
      ? Number(safeNum(cg.max_score).toFixed(2))
      : Number(safeNum(effectiveVelocity > 0 ? effectiveVelocity : (cg.keyword_count * 10 + effectivePinCount)).toFixed(2));

    return {
      term: cg.term,
      display_label: cg.display_label,
      dominant_color: cg.dominant_color,
      pin_count: effectivePinCount,
      score: effectiveScore,
      max_score: effectiveScore,
      avg_velocity: effectivePinCount > 0 ? Number((effectiveVelocity / effectivePinCount).toFixed(2)) : effectiveVelocity,
      keyword_text: cg.keywords[0]?.keyword_text || '',
      keyword_count: cg.keyword_count,
      cross_serp_velocity: effectiveVelocity,
      keywords: cg.keywords.slice(0, 2),
      matching_pins: matchingPins
    };
  });

  return {
    guidedCapsuleCrossovers,
    sharedCapsulesCount
  };
}
