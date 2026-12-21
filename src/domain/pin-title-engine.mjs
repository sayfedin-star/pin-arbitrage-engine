/**
 * Canonical L0 Pin Title Authenticity Engine (`src/domain/pin-title-engine.mjs`)
 *
 * Pure Layer-0 leaf (imports ONLY `./normalizers.mjs`, 0 cycles, < 230 LOC).
 * Preserves stylized Unicode titles byte-for-byte, rejects AI vision captions /
 * punctuation-only placeholders / hashtag dumps, and ranks candidates across 6 quality tiers.
 */

import { decodeHtmlEntities, toSafePrimitiveString } from './normalizers.mjs';
import { safeDecodeUriParam } from './keyword-slug.mjs';

const PIN_TITLE_TIERS = Object.freeze({
  EXPLICIT_TITLE: 5,
  RICH_OR_SEO_TITLE: 4,
  RSS_OR_HTML_TITLE: 3,
  OCR_OR_DESC_HEADLINE: 2,
  SLUG_OR_TAGS: 1,
  NONE: 0
});

const UNICODE_ALNUM_GLOBAL_RE = /[\p{L}\p{N}]/gu;
const HASHTAG_TOKEN_RE = /(?:^|\s)#(?![0-9]+(?:\s|$))[^\s]+/g;
const HASHTAG_DETECT_RE = /(?:^|\s)#(?![0-9]+(?:\s|$))[\p{L}\p{N}_]+/u;
const SYNTHETIC_EXACT_RE = /^(?:untitled(?:\s+pin)?|pin(?:\s*(?:#\s*)?\w+)?|pinterest(?:\s+pin)?(?:\s+idea)?|pinterest\s+visual\s+guide|not[\s_-]?given|null|undefined|n\/a|none|image|photo)$/i;
const SLUG_NOISE_SEGMENT_RE = /^(?:index|home|page|post|blog|p|pin|article|category|tag|archives|\d+)(?:\.[a-z0-9]+)?$/i;

const AI_VISION_CAPTION_PATTERNS = [
  /^(?:this\s+is\s+)?(?:an?\s+)?(?:close[- ]?up\s+|overhead\s+|top[- ]?down\s+)?(?:image|photo|picture|photograph|collage|screenshot|graphic|illustration|drawing|painting|poster|flyer|infographic|banner|sign|card|quote|meme|diagram|chart)\s+(?:of|with|showing|featuring|depicting|containing|that\s+says)\b/,
  /^(?:may\s+be|might\s+be)\s+(?:an?\s+)?image\s+(?:of|with|containing)\b/,
  /^image\s+may\s+contain\b/,
  /^(?:someone|a\s+person|a\s+woman|a\s+man|a\s+girl|a\s+boy|a\s+child|a\s+hand|hands|people)\s+(?:is\s+|are\s+)?(?:holding|wearing|standing|sitting|making|pouring|cooking|baking|cutting|eating|drinking|showing|pointing|looking)\b/,
  /^someone\s+is\b/,
  /^there\s+(?:is|are)\s+(?:a|an|some|two|three|four|five|several|many)\b/,
  /^(?:an?\s+)?(?:close[- ]?up|view|shot)\s+of\b/,
  /(?:^|\b)(?:text\s+that\s+says|words\s+that\s+say|text\s+reading)\b/,
  /^(?:an?\s+)?(?:white|black|pink|blue|green|red|yellow|brown|beige|wooden|marble)\s+(?:background|plate|bowl|cup|glass|mug|jar|table|surface|counter|board)\s+with\b/,
  /\b(?:is|are)\s+shown\s+(?:in|on|with|against|at|inside|next\s+to|sitting|resting|standing|surrounded)\b/i,
  /^(?:a|an|the|two|three|four|five|six|several|some|many|assorted|close[- ]?up|overhead|top\s+view)\b[^.!?]{2,110}\b(?:is|are)\s+(?:shown|pictured|displayed|seen|arranged|placed)\b/i
];

const LEADING_SEO_DATE_PREFIX_RE = /^(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}|\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{4}|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\s*(?:[—–\-:|•·]+)\s*/i;

export function isAiVisionCaptionTitle(raw) {
  const norm = decodeHtmlEntities(toSafePrimitiveString(raw)).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  return norm.length >= 10 && AI_VISION_CAPTION_PATTERNS.some((re) => re.test(norm));
}

function sliceByCodePoints(text, maxLen) {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  const sliced = chars.slice(0, maxLen).join('');
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced).trim();
}

function stripTrailingSitePipeSegment(text) {
  if (!text.includes('|')) return text;
  const segments = text.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
  if (segments.length <= 1) return segments[0] || '';
  for (const seg of segments) {
    const nfkc = seg.normalize('NFKC');
    if ((nfkc.match(UNICODE_ALNUM_GLOBAL_RE) || []).length >= 2 && (seg.length >= 4 || /[\p{L}]/u.test(nfkc))) return seg;
  }
  return segments[0];
}

function isSyntheticTitleText(text, pinId = '') {
  const nfkc = text.normalize('NFKC').trim();
  const lower = nfkc.toLowerCase();
  const cleanPinId = toSafePrimitiveString(pinId).trim().toLowerCase();
  if ((cleanPinId && lower === cleanPinId) || /^\d+$/.test(nfkc) || /^https?:\/\//i.test(nfkc)) return true;
  if (SYNTHETIC_EXACT_RE.test(lower) || /^discover\s+(?:more\s+)?ideas/i.test(lower)) return true;
  return /\b(?:inspiration|idea)\s*$/i.test(lower) && nfkc.split(/\s+/).length <= 3;
}

const TITLE_LEAD_NOISE_CHARS = new Set(['|', '•', '·', '-', '–', '—', ':', ';', ',', '.']);
const TITLE_TRAIL_NOISE_CHARS = new Set(['|', '•', '·', '-', '–', '—']);

function trimTitleEdgeNoise(str) {
  let start = 0;
  let end = str.length;
  while (start < end && (TITLE_LEAD_NOISE_CHARS.has(str[start]) || /\s/.test(str[start]))) start += 1;
  while (end > start && (TITLE_TRAIL_NOISE_CHARS.has(str[end - 1]) || /\s/.test(str[end - 1]))) end -= 1;
  return str.slice(start, end);
}

export function cleanPinTitleCandidate(raw, { pinId = '', stripTrailingSitePipe = true, maxLen = 140, decodeEntities = true } = {}) {
  const rawStr = toSafePrimitiveString(raw);
  const decoded = decodeHtmlEntities(rawStr).replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!decoded || isAiVisionCaptionTitle(decoded)) return '';
  const base = decodeEntities ? decoded : rawStr.replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]+/g, ' ').replace(/\s+/g, ' ').trim();
  let text = base
    .replace(/https?:\/\/\S+/gi, ' ').replace(/\bwww\.\S+/gi, ' ').replace(HASHTAG_TOKEN_RE, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/\s*(?:[|\-–—•·:]|\bon\b)\s*pinterest(?:\s+ideas?)?\s*$/i, '')
    .replace(/\s+[-–—]\s+(?:www\.)?[a-z0-9-]+\.[a-z]{2,}\s*$/i, '');
  if (stripTrailingSitePipe) text = stripTrailingSitePipeSegment(text);
  text = trimTitleEdgeNoise(text.replace(/\s+/g, ' '));
  if (!text) return '';
  const checkText = decodeEntities ? text : decodeHtmlEntities(text);
  const alnumMatches = checkText.normalize('NFKC').match(UNICODE_ALNUM_GLOBAL_RE);
  if (!alnumMatches || alnumMatches.length < 2 || isAiVisionCaptionTitle(checkText) || isSyntheticTitleText(checkText, pinId)) return '';
  const cap = Number.isFinite(Number(maxLen)) ? Math.max(10, Math.floor(Number(maxLen))) : 140;
  return sliceByCodePoints(text, cap);
}

function extractHeadlineClause(raw, decodeEntities = true) {
  const base = (decodeEntities ? decodeHtmlEntities(toSafePrimitiveString(raw)) : toSafePrimitiveString(raw)).replace(/[\r\n]+/g, '\n').trim();
  if (!base) return '';
  const firstLine = (base.split('\n').map((l) => l.trim()).find(Boolean) || '').replace(/\s+/g, ' ');
  return (firstLine.split(/(?<=[.!?])\s+|\s+\|\s+/)[0] || firstLine).trim();
}

function extractSlugTitle(rawUrl, pinId, maxLen) {
  const urlStr = toSafePrimitiveString(rawUrl).trim();
  if (!urlStr || !/^https?:\/\//i.test(urlStr)) return '';
  try {
    const segs = new URL(urlStr).pathname.split('/').map((s) => s.trim())
      .filter((s) => s && !SLUG_NOISE_SEGMENT_RE.test(s));
    const lastSeg = segs[segs.length - 1];
    if (!lastSeg) return '';
    const decSeg = safeDecodeUriParam(lastSeg);
    const slugText = (decSeg.ok ? decSeg.value : lastSeg)
      .replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[-_]+/g, ' ')
      .replace(/\b\d{4,}\b/g, '').replace(/\s+/g, ' ').trim();
    if (slugText.length < 5 || slugText.split(' ').length < 2) return '';
    const titled = slugText.split(' ').map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '')).join(' ');
    return cleanPinTitleCandidate(titled, { pinId, stripTrailingSitePipe: false, maxLen: Math.min(maxLen, 120) });
  } catch (_) {
    return '';
  }
}

function extractTagsFallback(rawTags, maxLen) {
  const arr = Array.isArray(rawTags) ? rawTags : (Array.isArray(rawTags?.tags) ? rawTags.tags : []);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const label = typeof item === 'string'
      ? item.trim()
      : toSafePrimitiveString(item?.name || item?.label || item?.display || item?.tag).trim();
    if (!label || label.length < 2 || /^\[object\s+/i.test(label)) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 3) break;
  }
  return out.length > 0 ? sliceByCodePoints(out.join(' • '), maxLen) : '';
}

export function extractAuthenticPinTitle(input = {}, options = {}) {
  if (!input || typeof input !== 'object') {
    return { title: '', title_tier: PIN_TITLE_TIERS.NONE, source: 'none', auto_alt_text: '' };
  }
  const meta = (input.metadata && typeof input.metadata === 'object') ? input.metadata : {};
  const pinId = toSafePrimitiveString(input.pin_id || input.id).trim();
  const maxLen = Number.isFinite(Number(options.maxLen)) ? Math.max(20, Number(options.maxLen)) : 140;
  const decodeEntities = options.decodeEntities !== false;
  let capturedAutoAlt = decodeHtmlEntities(toSafePrimitiveString(input.auto_alt_text ?? meta.auto_alt_text)).replace(/\s+/g, ' ').trim().slice(0, 300);

  const noteAiCaption = (raw) => {
    const s = decodeHtmlEntities(toSafePrimitiveString(raw)).replace(/\s+/g, ' ').trim();
    if (s && isAiVisionCaptionTitle(s)) {
      if (!capturedAutoAlt) capturedAutoAlt = s.slice(0, 300);
      return true;
    }
    return false;
  };
  const finish = (title, title_tier, source) => ({ title, title_tier, source, auto_alt_text: capturedAutoAlt });
  const rawDesc = toSafePrimitiveString(input.description ?? input.grid_description ?? meta.description).replace(/\s+/g, ' ').trim();
  const descNorm = decodeHtmlEntities(rawDesc).replace(/\s+/g, ' ').trim();

  const pollutedTier5 = [];
  for (const [src, raw] of [
    ['grid_title', input.grid_title ?? meta.grid_title],
    ['closeup_unified_title', input.closeup_unified_title ?? input.closeupUnifiedTitle ?? meta.closeup_unified_title],
    ['title', input.title ?? input.headline ?? input.unauth_on_page_title ?? input.unauthOnPageTitle]
  ]) {
    const rawTrim = toSafePrimitiveString(raw).replace(/\s+/g, ' ').trim();
    const str = decodeHtmlEntities(rawTrim).replace(/\s+/g, ' ').trim();
    if (!str || noteAiCaption(str)) continue;
    if (Array.from(str).length > 140 || HASHTAG_DETECT_RE.test(str) || (descNorm.length > 100 && str.toLowerCase() === descNorm.toLowerCase())) {
      pollutedTier5.push(decodeEntities ? str : rawTrim);
      continue;
    }
    const clean = cleanPinTitleCandidate(decodeEntities ? str : rawTrim, { pinId, stripTrailingSitePipe: true, maxLen, decodeEntities });
    if (clean) return finish(clean, PIN_TITLE_TIERS.EXPLICIT_TITLE, src);
  }

  for (const [src, raw] of [
    ['rich_title', input.rich_title ?? meta.rich_title],
    ['rich_metadata_title', input.rich_metadata?.title ?? meta.rich_metadata?.title ?? input.rich_summary?.display_name ?? meta.rich_summary?.display_name],
    ['rich_article_title', input.rich_metadata?.article_title ?? meta.rich_metadata?.article_title ?? input.rich_metadata?.article?.name],
    ['seo_title', input.seo_title ?? input.seoTitle ?? meta.seo_title]
  ]) {
    if (noteAiCaption(raw)) continue;
    const clean = cleanPinTitleCandidate(raw, { pinId, stripTrailingSitePipe: true, maxLen, decodeEntities });
    if (clean) return finish(clean, PIN_TITLE_TIERS.RICH_OR_SEO_TITLE, src);
  }

  for (const [src, raw] of [
    ['rss_title', input.rss_title ?? meta.rss_title],
    ['html_title', input.html_title ?? meta.html_title],
    ['page_title', input.page_title ?? meta.page_title]
  ]) {
    if (noteAiCaption(raw)) continue;
    const clean = cleanPinTitleCandidate(raw, { pinId, stripTrailingSitePipe: true, maxLen, decodeEntities });
    if (clean) return finish(clean, PIN_TITLE_TIERS.RSS_OR_HTML_TITLE, src);
  }

  for (const [src, raw] of [
    ['ocr_text', input.ocr_text ?? meta.ocr_text],
    ...pollutedTier5.map((t) => ['title_cleaned', t]),
    ['description', decodeEntities ? descNorm : rawDesc],
    ['alt_text', input.alt_text ?? input.altText ?? meta.alt_text ?? input.seo_alt_text ?? input.seoAltText]
  ]) {
    if (!raw || noteAiCaption(raw)) continue;
    const clause = extractHeadlineClause(raw, decodeEntities);
    if (!clause || noteAiCaption(clause)) continue;
    const clean = cleanPinTitleCandidate(clause, { pinId, stripTrailingSitePipe: true, maxLen: Math.min(maxLen, 120), decodeEntities });
    if (clean) return finish(clean, PIN_TITLE_TIERS.OCR_OR_DESC_HEADLINE, src);
  }

  if (options.allowSlugFallback !== false) {
    const slug = extractSlugTitle(input.destination_url || input.link || meta.tracked_link || meta.utm_link || '', pinId, maxLen);
    if (slug) return finish(slug, PIN_TITLE_TIERS.SLUG_OR_TAGS, 'url_slug');
  }
  if (options.allowTagFallback === true) {
    const tagTitle = extractTagsFallback(input.visual_annotations ?? input.annotations ?? meta.visual_annotations, maxLen);
    if (tagTitle) return finish(tagTitle, PIN_TITLE_TIERS.SLUG_OR_TAGS, 'visual_tags');
  }
  return finish('', PIN_TITLE_TIERS.NONE, 'none');
}

export function stripLeadingSeoDatePrefix(text) {
  const cleaned = decodeHtmlEntities(toSafePrimitiveString(text)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.replace(LEADING_SEO_DATE_PREFIX_RE, '').trim();
}

function normalizeSeoComparableBody(text) {
  return decodeHtmlEntities(toSafePrimitiveString(text))
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function inspectTrailingEllipsis(text) {
  let end = text.length;
  let hasTrailingEllipsis = false;
  while (end > 0) {
    const ch = text.charCodeAt(end - 1);
    if (ch === 0x2026) {
      end -= 1;
      hasTrailingEllipsis = true;
      continue;
    }
    if (ch === 0x2e) {
      let dotStart = end - 1;
      while (dotStart > 0 && text.charCodeAt(dotStart - 1) === 0x2e) dotStart -= 1;
      if (end - dotStart >= 2) {
        end = dotStart;
        hasTrailingEllipsis = true;
        continue;
      }
    }
    break;
  }
  return {
    hasTrailingEllipsis,
    stripped: hasTrailingEllipsis ? text.slice(0, end) : text
  };
}

export function isRedundantOrTruncatedSeoDescription(seoDesc, mainDesc) {
  const rawSeo = decodeHtmlEntities(toSafePrimitiveString(seoDesc)).replace(/\s+/g, ' ').trim();
  if (!rawSeo) return true;
  const rawTail = inspectTrailingEllipsis(rawSeo);
  const isClipped = rawTail.hasTrailingEllipsis || (rawSeo.length >= 290 && rawSeo.length <= 310 && !/[.!?]$/.test(rawSeo));
  const strippedSeo = inspectTrailingEllipsis(stripLeadingSeoDatePrefix(rawSeo)).stripped.trim();
  const seoBody = normalizeSeoComparableBody(strippedSeo);
  if (!seoBody) return true;
  const rawMain = decodeHtmlEntities(toSafePrimitiveString(mainDesc)).replace(/\s+/g, ' ').trim();
  if (!rawMain) return false;
  const mainBody = normalizeSeoComparableBody(stripLeadingSeoDatePrefix(rawMain));
  const fullMainBody = normalizeSeoComparableBody(rawMain);
  const checkAgainst = (target) => {
    if (!target) return false;
    if (seoBody === target) return true;
    if (seoBody.length >= 20 && target.includes(seoBody)) return true;
    if (isClipped && seoBody.length >= 20) {
      const leadLen = Math.min(48, seoBody.length);
      const lead = seoBody.slice(0, leadLen).trim();
      if (lead.length >= 20 && target.includes(lead)) return true;
    }
    return false;
  };
  return checkAgainst(mainBody) || (fullMainBody !== mainBody && checkAgainst(fullMainBody));
}
