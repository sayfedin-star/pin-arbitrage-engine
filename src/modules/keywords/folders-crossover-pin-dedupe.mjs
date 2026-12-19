/**
 * src/modules/keywords/folders-crossover-pin-dedupe.mjs
 *
 * Extracted Creative Signature Deduplication and velocity ranking comparator
 * for `folders-crossover-pins.mjs`.
 */

import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';

function nullableVelRank(p) {
  const raw = p?.effective_velocity ?? p?.daily_save_velocity;
  if (raw === null || raw === undefined) return -Infinity;
  const n = Number(raw);
  return Number.isFinite(n) ? n : -Infinity;
}

function extractVaDedupeKey(va) {
  return String((typeof va === 'object' && va !== null) ? (va.name || va.tag || va.label || va.term || '') : (va || '')).trim().toLowerCase();
}

export function comparePinsByVel(a, b, overlapFirst = false) {
  const diff = nullableVelRank(b) - nullableVelRank(a);
  if (diff !== 0) return diff;
  if (overlapFirst && (b.overlap_count || 0) !== (a.overlap_count || 0)) {
    return (b.overlap_count || 0) - (a.overlap_count || 0);
  }
  const saveDiff = (b.save_count || 0) - (a.save_count || 0);
  if (saveDiff !== 0) return saveDiff;
  return (b.overlap_count || 0) - (a.overlap_count || 0);
}

export function deduplicateCreativeClusterPins(pinsList) {
  const sorted = (pinsList || []).slice().sort((a, b) => comparePinsByVel(a, b, false));

  const byImg = new Map();
  const clusterMembers = new Map();
  const uniqueList = [];

  for (const p of sorted) {
    const cleanSig = String(p.image_signature || '').trim().toLowerCase();
    const rawImg = String(p.image_url || '').trim().toLowerCase().split('?')[0];
    const imgSeg = rawImg ? (rawImg.split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '') : '';
    const imgSig = /^[0-9a-f]{32}$/.test(cleanSig) ? `sig:${cleanSig}` : (imgSeg.length >= 8 ? `img:${imgSeg}` : '');

    const existing = (imgSig && byImg.get(imgSig)) || null;
    if (existing) {
      existing.repin_clones_count = (existing.repin_clones_count || 0) + 1;
      if (imgSig && !byImg.has(imgSig)) byImg.set(imgSig, existing);

      const seenKw = new Set((existing.rankings || []).map((r) => r.keyword));
      for (const r of (p.rankings || [])) {
        if (r.keyword && !seenKw.has(r.keyword)) { seenKw.add(r.keyword); existing.rankings.push(r); }
      }
      if ((!existing.dominant_color || existing.dominant_color === '#888888' || existing.dominant_color === '#000000') && p.dominant_color && p.dominant_color !== '#888888') {
        existing.dominant_color = p.dominant_color;
      }
      if (Array.isArray(p._canonical_tags) && p._canonical_tags.length > 0) {
        const mergedTags = new Set(existing._canonical_tags || []);
        for (const ct of p._canonical_tags) mergedTags.add(ct);
        existing._canonical_tags = Array.from(mergedTags);
      }
      if (Array.isArray(p.visual_annotations) && p.visual_annotations.length > 0) {
        const nextVa = Array.isArray(existing.visual_annotations) ? existing.visual_annotations.slice() : [];
        const seenVa = new Set(nextVa.map(extractVaDedupeKey).filter(Boolean));
        for (const item of p.visual_annotations) {
          const k = extractVaDedupeKey(item);
          if (k && !seenVa.has(k) && nextVa.length < MAX_VISUAL_ANNOTATION_TAGS) {
            seenVa.add(k);
            nextVa.push(item);
          }
        }
        existing.visual_annotations = nextVa;
      }
      const members = clusterMembers.get(existing);
      if (members) members.push(p);
      continue;
    }

    const cloned = {
      ...p,
      repin_clones_count: 0,
      rankings: Array.isArray(p.rankings) ? p.rankings.slice() : [],
      visual_annotations: Array.isArray(p.visual_annotations) ? p.visual_annotations.slice() : [],
      _canonical_tags: Array.isArray(p._canonical_tags) ? p._canonical_tags.slice() : []
    };
    clusterMembers.set(cloned, [p]);
    if (imgSig) byImg.set(imgSig, cloned);
    uniqueList.push(cloned);
  }
  for (const [rep, members] of clusterMembers.entries()) {
    const mergedTags = Array.isArray(rep._canonical_tags) ? rep._canonical_tags : [];
    const mergedVa = Array.isArray(rep.visual_annotations) ? rep.visual_annotations : [];
    for (const member of members) {
      member._canonical_tags = mergedTags.slice();
      if (members.length > 1) member.visual_annotations = mergedVa.slice();
    }
  }
  return uniqueList;
}
