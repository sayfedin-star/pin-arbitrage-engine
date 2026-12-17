/**
 * src/modules/newborn/intelligence-crossover.mjs
 *
 * Annotation + Board-Title + Guided Capsule Crossover Blueprint Synthesis & Matrix Builder (`< 500 LOC`).
 */

import { roundTo } from '../../utils.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'what', 'all', 'can', 'out', 'about',
  'into', 'more', 'other', 'some', 'such', 'than', 'then', 'them', 'these', 'they',
  'pin', 'pins', 'board', 'boards', 'pinterest', 'ideas', 'idea', 'inspiration', 'best'
]);

const round2 = (n) => roundTo(n, 2, 0);

function tokenizeSemanticPhrase(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

function toTitleCase(str = '') {
  return String(str || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Precomputes O(N) annotation frequency counts across a candidate cohort so
 * `synthesizeNewbornCrossoverBlueprint` runs in O(N) total instead of O(N^2).
 */
export function buildPeerAnnotationCounts(candidates = []) {
  const counts = new Map();
  const perPinCounts = new Map();
  for (const peer of (Array.isArray(candidates) ? candidates : [])) {
    if (!peer) continue;
    const pid = peer.pin_id != null ? String(peer.pin_id) : null;
    let pinCounts = pid ? perPinCounts.get(pid) : null;
    for (const pa of (peer.visual_annotations || [])) {
      const n = String(typeof pa === 'string' ? pa : (pa?.name || '')).trim().toLowerCase();
      if (!n) continue;
      counts.set(n, (counts.get(n) || 0) + 1);
      if (pid) {
        if (!pinCounts) {
          pinCounts = new Map();
          perPinCounts.set(pid, pinCounts);
        }
        pinCounts.set(n, (pinCounts.get(n) || 0) + 1);
      }
    }
  }
  Object.defineProperty(counts, '_perPinCounts', {
    value: perPinCounts,
    enumerable: false,
    configurable: true
  });
  return counts;
}

/**
 * Synthesizes an Annotation + Board-Title + Guided Capsule Crossover Blueprint for a candidate pin.
 */
export function synthesizeNewbornCrossoverBlueprint(candidate = {}, peerCandidatesOrCounts = []) {
  const annotations = (candidate.visual_annotations || [])
    .map((a) => String(typeof a === 'string' ? a : (a?.name || '')).trim())
    .filter(Boolean);
  const boardName = String(candidate.board_name || '').trim();
  const boardLower = boardName.toLowerCase();
  const boardTokens = new Set(tokenizeSemanticPhrase(boardName));

  const capsules = (candidate.guided_capsules || [])
    .map((c) => String(typeof c === 'string' ? c : (c?.term || c?.display || '')).trim())
    .filter(Boolean);
  const capsuleTokens = new Set(capsules.flatMap((c) => tokenizeSemanticPhrase(c)));

  let peerAnnCounts;
  let selfAnnDeductions = null;
  if (peerCandidatesOrCounts instanceof Map) {
    peerAnnCounts = peerCandidatesOrCounts;
    const pid = candidate.pin_id != null ? String(candidate.pin_id) : null;
    if (pid && peerCandidatesOrCounts._perPinCounts instanceof Map) {
      selfAnnDeductions = peerCandidatesOrCounts._perPinCounts.get(pid) || null;
    }
  } else {
    peerAnnCounts = new Map();
    for (const peer of (Array.isArray(peerCandidatesOrCounts) ? peerCandidatesOrCounts : [])) {
      if (!peer || peer.pin_id === candidate.pin_id) continue;
      for (const pa of (peer.visual_annotations || [])) {
        const n = String(typeof pa === 'string' ? pa : (pa?.name || '')).trim().toLowerCase();
        if (n) peerAnnCounts.set(n, (peerAnnCounts.get(n) || 0) + 1);
      }
    }
  }

  const anchors = [];
  for (const ann of annotations) {
    const annLower = ann.toLowerCase();
    const annWords = tokenizeSemanticPhrase(annLower);
    const sources = ['visual_annotation'];
    let crossoverWeight = 10;

    const matchesBoardExact = boardLower && (boardLower.includes(annLower) || annLower.includes(boardLower));
    const matchesBoardToken = annWords.some((w) => boardTokens.has(w));
    if (matchesBoardExact || matchesBoardToken) {
      sources.push('board_title');
      crossoverWeight += matchesBoardExact ? 25 : 14;
    }

    const matchesCapsule = capsules.some((c) => c.toLowerCase().includes(annLower)) || annWords.some((w) => capsuleTokens.has(w));
    if (matchesCapsule) {
      sources.push('guided_capsule');
      crossoverWeight += 12;
    }

    const rawPeerHits = peerAnnCounts.get(annLower) || 0;
    const selfHits = selfAnnDeductions ? (selfAnnDeductions.get(annLower) || 0) : 0;
    const peerHits = Math.max(0, rawPeerHits - selfHits);
    if (peerHits > 0) {
      sources.push('cluster_consensus');
      crossoverWeight += Math.min(15, peerHits * 5);
    }

    anchors.push({
      term: annLower,
      display: toTitleCase(ann),
      sources,
      is_exact_crossover: sources.length >= 2,
      weight: crossoverWeight
    });
  }

  anchors.sort((a, b) => b.weight - a.weight || a.term.localeCompare(b.term));

  const primaryAnchor = anchors[0]?.term || String(candidate.seed_query || boardName || candidate.title || '').trim().toLowerCase();
  const secondaryAnchor = anchors[1]?.term || capsules[0]?.toLowerCase() || '';

  const recommendedBoardName = primaryAnchor
    ? toTitleCase(secondaryAnchor && !secondaryAnchor.includes(primaryAnchor) ? `${primaryAnchor} ${secondaryAnchor}` : `${primaryAnchor} Ideas`)
    : (boardName || 'Trending Ideas');

  const recommendedPinTitle = primaryAnchor
    ? (secondaryAnchor && secondaryAnchor !== primaryAnchor
        ? `${toTitleCase(primaryAnchor)}: ${toTitleCase(secondaryAnchor)} Guide`
        : `${toTitleCase(primaryAnchor)} Ideas & Inspiration`)
    : (candidate.title || 'Visual Guide');

  const recommendedSlug = String(primaryAnchor || recommendedPinTitle)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

  return {
    primary_keyword: primaryAnchor || null,
    secondary_keyword: secondaryAnchor || null,
    board_context: boardName || null,
    crossover_anchors: anchors.slice(0, 8),
    exact_crossover_count: anchors.filter((a) => a.is_exact_crossover).length,
    recommended_pin_title: recommendedPinTitle,
    recommended_board_name: recommendedBoardName,
    recommended_slug: recommendedSlug || null,
    linkless_vacuum_opportunity: Boolean(candidate.is_linkless)
  };
}

/**
 * Aggregates Annotation + Board-Title Crossover clusters across a cohort of Newborn candidates.
 */
export function buildNewbornCrossoverMatrix(candidates = [], { limit = 30 } = {}) {
  const termBuckets = new Map();
  const totalPins = Array.isArray(candidates) ? candidates.filter(Boolean).length : 0;

  for (const c of (candidates || [])) {
    if (!c) continue;
    const boardLower = String(c.board_name || '').trim().toLowerCase();
    const boardWords = new Set(tokenizeSemanticPhrase(boardLower));
    const seenForPin = new Set();

    for (const rawAnn of (c.visual_annotations || [])) {
      const annObj = typeof rawAnn === 'object' && rawAnn !== null ? rawAnn : null;
      const rawName = typeof rawAnn === 'string' ? rawAnn : (annObj?.name || '');
      const term = decodeHtmlEntities(String(rawName || '')).trim().toLowerCase();
      if (!term || term.length < 2 || seenForPin.has(term)) continue;
      seenForPin.add(term);

      const ideaUrl = annObj?.url ? (formatPinterestBoardUrl(annObj.url) || null) : null;
      const ideaId = annObj?.idea_id ? String(annObj.idea_id).trim() : (ideaUrl?.match(/\/ideas\/[^/]+\/(\d+)/)?.[1] || null);

      let bucket = termBuckets.get(term);
      if (!bucket) {
        bucket = {
          term,
          display: toTitleCase(term),
          idea_id: ideaId,
          idea_url: ideaUrl,
          pin_count: 0,
          golden_pin_count: 0,
          linkless_count: 0,
          board_title_matches: 0,
          repin_sum: 0,
          repin_vel_sum: 0,
          golden_score_sum: 0,
          sample_boards: new Set(),
          sample_pin_ids: []
        };
        termBuckets.set(term, bucket);
      } else {
        if (!bucket.idea_id && ideaId) bucket.idea_id = ideaId;
        if (!bucket.idea_url && ideaUrl) bucket.idea_url = ideaUrl;
      }

      bucket.pin_count++;
      if (c.is_golden_pin) bucket.golden_pin_count++;
      if (c.is_linkless) bucket.linkless_count++;

      const termWords = tokenizeSemanticPhrase(term);
      const matchesBoard = Boolean(
        boardLower &&
        (boardLower.includes(term) || term.includes(boardLower) || termWords.some((w) => boardWords.has(w)))
      );
      if (matchesBoard) {
        bucket.board_title_matches++;
        if (c.board_name && bucket.sample_boards.size < 5) {
          bucket.sample_boards.add(String(c.board_name).trim());
        }
      }

      bucket.repin_sum += Number(c.repin_count || 0);
      bucket.repin_vel_sum += Number(c.repin_per_day || 0);
      bucket.golden_score_sum += Number(c.golden_score || 0);
      if (bucket.sample_pin_ids.length < 6 && c.pin_id) {
        bucket.sample_pin_ids.push(String(c.pin_id));
      }
    }
  }

  return Array.from(termBuckets.values())
    .map((b) => {
      const avgRepins = b.pin_count > 0 ? Math.round(b.repin_sum / b.pin_count) : 0;
      const avgRepinPerDay = b.pin_count > 0 ? round2(b.repin_vel_sum / b.pin_count) : 0;
      const avgGoldenScore = b.pin_count > 0 ? round2(b.golden_score_sum / b.pin_count) : 0;
      const linklessSharePct = b.pin_count > 0 ? round2((b.linkless_count / b.pin_count) * 100) : 0;
      const overlapPct = totalPins > 0 ? round2((b.pin_count / totalPins) * 100) : 0;
      const sampleBoards = Array.from(b.sample_boards);
      const convictionScore = round2(
        Math.min(
          100,
          b.pin_count * 8 +
          b.golden_pin_count * 12 +
          b.board_title_matches * 10 +
          avgGoldenScore * 0.35 +
          (linklessSharePct >= 50 ? 10 : 0)
        )
      );
      return {
        term: b.term,
        annotation: b.display,
        display: b.display,
        idea_id: b.idea_id,
        idea_url: b.idea_url,
        pin_count: b.pin_count,
        overlap_pct: overlapPct,
        golden_pin_count: b.golden_pin_count,
        board_title_matches: b.board_title_matches,
        linkless_count: b.linkless_count,
        linkless_share_pct: linklessSharePct,
        total_repins: b.repin_sum,
        avg_repins: avgRepins,
        avg_repin_per_day: avgRepinPerDay,
        avg_golden_score: avgGoldenScore,
        conviction_score: convictionScore,
        sample_boards: sampleBoards,
        top_board_names: sampleBoards.map((name) => ({ name })),
        sample_pin_ids: b.sample_pin_ids
      };
    })
    .sort((a, b) => b.pin_count - a.pin_count || b.avg_repins - a.avg_repins || b.conviction_score - a.conviction_score || a.term.localeCompare(b.term))
    .slice(0, Math.max(1, Math.min(200, Number(limit) || 30)));
}
