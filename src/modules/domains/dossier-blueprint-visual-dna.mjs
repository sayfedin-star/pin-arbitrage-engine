/**
 * src/modules/domains/dossier-blueprint-visual-dna.mjs
 *
 * Pure Domain Deep Dossier visual DNA profiling, marketing angle classification,
 * visual annotation unpacking, and pin age/date bound utilities (`< 180 NL`, 0 SCCs).
 * Extracted from `src/modules/domains/dossier-blueprint-matrices.mjs`.
 */

import { parseJsonArray } from '../../utils.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded
} from '../../domain/wire-sanitizer.mjs';

const TITLE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'in', 'of', 'to', 'a', 'on', 'easy', 'how', 'make', 'best', 'that'
]);

const PLACEHOLDER_COLOR_HEXES = new Set(['#888888', '#888', '#1e1e24', '#000000', '#18181b', '#121215']);

const MARKETING_ANGLE_RULES = [
  {
    pattern: /\b(healthy|wellness|fitness|organic|clean|natural|minimal|mindful|self[- ]care|workout|keto|low carb|gluten[- ]free|holistic)\b/i,
    angle: 'Health, Wellness & Lifestyle',
    intent_tag: 'Wellness / Specialized',
    badge_color: 'emerald'
  },
  {
    pattern: /\b(easy|quick|minute|min|simple|fast|instant|speedy|beginner|step[- ]by[- ]step|tutorial|hack|5 min|10 min|15 min|20 min|30 min)\b/i,
    angle: 'Quick & Easy / Fast Guide',
    intent_tag: 'Speed & Simplicity',
    badge_color: 'amber'
  },
  {
    pattern: /\b(family|kid|children|budget|cheap|affordable|frugal|diy|home|organization|storage|small space|weeknight|practical|checklist|planner)\b/i,
    angle: 'Family & Budget / Practical',
    intent_tag: 'Budget & Practical',
    badge_color: 'sky'
  },
  {
    pattern: /\b(aesthetic|luxury|modern|cozy|minimalist|boho|chic|trend|outfit|decor|makeover|design|inspiration|gourmet|premium|artisan)\b/i,
    angle: 'Premium & Aesthetic / Inspiration',
    intent_tag: 'Aesthetic & Visual',
    badge_color: 'rose'
  },
  {
    pattern: /\b(party|holiday|wedding|gift|seasonal|spring|summer|fall|autumn|winter|christmas|halloween|thanksgiving|easter|event|celebration)\b/i,
    angle: 'Seasonal & Event / Occasion',
    intent_tag: 'Seasonal / Occasion',
    badge_color: 'purple'
  }
];

/**
 * Unpacks raw visual_annotations (JSON string or array of strings/objects) into decoded clean string tags.
 */
export function unpackVisualAnnotations(rawAnnotations, alreadyDecoded = false) {
  if (Array.isArray(rawAnnotations) && (alreadyDecoded || isWireDecoded(rawAnnotations)) && rawAnnotations.every((t) => typeof t === 'string')) {
    return markWireDecoded(rawAnnotations.map((t) => t.trim()).filter((t) => Boolean(t) && t !== '[object Object]'));
  }
  const parsed = parseJsonArray(rawAnnotations);
  const arrDecoded = alreadyDecoded || isWireDecoded(parsed);
  const out = parsed
    .map((item) => {
      const rawTag = typeof item === 'string'
        ? item
        : (item && typeof item === 'object' ? toSafePrimitiveString(item.name || item.tag || item.label || item.display_label || '') : '');
      return decodeWireTextOnce(rawTag, arrDecoded || isWireDecoded(item)).trim();
    })
    .filter((t) => Boolean(t) && t !== '[object Object]');
  return markWireDecoded(out);
}

export function computePinAgeDays(dateVal) {
  if (!dateVal) return null;
  const t = new Date(dateVal).getTime();
  return Number.isFinite(t) ? Math.max(0, Math.floor((Date.now() - t) / 86400000)) : null;
}

/**
 * Detects marketing angle and search intent based on title, keywords, and visual annotations.
 */
export function detectMarketingAngle({ title = '', keywords = [], annotations = [], alreadyDecoded = false } = {}) {
  const normAnnotations = Array.isArray(annotations) && annotations.length > 0 ? unpackVisualAnnotations(annotations, alreadyDecoded) : [];
  const decodedTitle = decodeWireTextOnce(title || '', alreadyDecoded);
  const decodedKeywords = Array.isArray(keywords) && keywords.length > 0 ? keywords.map((k) => decodeWireTextOnce(k || '', alreadyDecoded)).join(' ') : '';
  const combined = `${decodedTitle} ${decodedKeywords} ${normAnnotations.length > 0 ? normAnnotations.join(' ') : ''}`.toLowerCase();

  for (const rule of MARKETING_ANGLE_RULES) {
    if (rule.pattern.test(combined)) {
      return { angle: rule.angle, intent_tag: rule.intent_tag, badge_color: rule.badge_color };
    }
  }
  return { angle: 'Classic & Evergreen Guide', intent_tag: 'Evergreen Classic', badge_color: 'slate' };
}

export function buildVisualDnaProfile(allPins = []) {
  const tagFreq = new Map();
  const colorFreq = new Map();
  const aspectFreq = new Map();
  const titleWords = new Map();

  for (const p of allPins) {
    const pinDecoded = isWireDecoded(p);
    if (Array.isArray(p.visual_annotations)) {
      for (const cleanTag of unpackVisualAnnotations(p.visual_annotations, pinDecoded)) {
        tagFreq.set(cleanTag, (tagFreq.get(cleanTag) || 0) + 1);
      }
    }
    const c = (p.dominant_color || '').trim().toLowerCase();
    if (c && c.startsWith('#') && !PLACEHOLDER_COLOR_HEXES.has(c)) {
      colorFreq.set(c, (colorFreq.get(c) || 0) + 1);
    }
    const ar = p.aspect_ratio || '2:3';
    aspectFreq.set(ar, (aspectFreq.get(ar) || 0) + 1);

    const words = decodeWireTextOnce(p.title || '', pinDecoded)
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !TITLE_STOP_WORDS.has(w));
    for (const w of words) titleWords.set(w, (titleWords.get(w) || 0) + 1);
  }

  const totalRealColorPins = Math.max(1, Array.from(colorFreq.values()).reduce((sum, cnt) => sum + cnt, 0));
  return {
    visual_tags_cloud: Array.from(tagFreq.entries()).map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count).slice(0, 15),
    dominant_colors_palette: Array.from(colorFreq.entries())
      .map(([color, count]) => ({ color, count, percentage: Math.round((count / totalRealColorPins) * 100) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6),
    aspect_ratios: Object.fromEntries(aspectFreq),
    top_title_keywords: Array.from(titleWords.entries()).map(([word, count]) => ({ word, count })).sort((a, b) => b.count - a.count).slice(0, 10)
  };
}

export function computeDateAgeBounds(items) {
  let minD = Infinity, maxD = -Infinity, minA = Infinity, maxA = -Infinity;
  for (const it of items) {
    const t = it.created_at_pinterest ? Date.parse(it.created_at_pinterest) : NaN;
    if (Number.isFinite(t)) { if (t < minD) minD = t; if (t > maxD) maxD = t; }
    if (Number.isFinite(it.pin_age_days)) { if (it.pin_age_days < minA) minA = it.pin_age_days; if (it.pin_age_days > maxA) maxA = it.pin_age_days; }
  }
  return {
    newestPinDate: maxD !== -Infinity ? new Date(maxD).toISOString() : null,
    oldestPinDate: minD !== Infinity ? new Date(minD).toISOString() : null,
    minPinAgeDays: minA !== Infinity ? minA : null,
    maxPinAgeDays: maxA !== -Infinity ? maxA : null
  };
}
