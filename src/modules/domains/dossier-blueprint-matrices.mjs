/**
 * src/modules/domains/dossier-blueprint-matrices.mjs
 *
 * Pure Domain Deep Dossier analytics, L0 wire sanitization, marketing angle classification,
 * visual DNA profiling, Money URL / Upload Board creative multiplier grouping, and Keyword
 * Monopoly carpet-bombing matrix builders (with zero-404 creator status flags across Surfaces 5 & 6).
 */

import { parseJsonArray } from '../../utils.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import { resolveCreatorStatusFlags } from './domain-official-owners-pure.mjs';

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
 * Single-pass L0 HTML entity decode + strict destination URL sanitization.
 */
export function decodeSafeDomainUrl(rawUrl) {
  return (rawUrl && typeof rawUrl === 'string') ? (sanitizeDestinationUrl(rawUrl) || '') : '';
}

export function decodeSafeDomainImageUrl(rawUrl) {
  return (rawUrl && typeof rawUrl === 'string') ? (sanitizeHttpUrl(rawUrl, { allowRelative: false }) || '') : '';
}

export function extractCleanSlug({ destinationUrl = '', boardName = '', isOrganicVault = false, boardNameDecoded = false } = {}) {
  if (isOrganicVault) {
    const cleanBoard = decodeWireTextOnce(boardName || '', boardNameDecoded).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return cleanBoard ? `/${cleanBoard}` : '/direct-uploads';
  }
  const safeUrl = decodeSafeDomainUrl(destinationUrl);
  if (safeUrl) {
    try {
      const u = new URL(safeUrl.startsWith('http') ? safeUrl : `https://${safeUrl}`);
      return (u.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    } catch (_) {}
  }
  return '/';
}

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
function detectMarketingAngle({ title = '', keywords = [], annotations = [], alreadyDecoded = false } = {}) {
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

function computeDateAgeBounds(items) {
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

export function buildMoneyUrlsAndFinalizePins({
  pinsMap,
  accountsMap,
  cleanDomain,
  isOrganicVault,
  creatorStatusMap = null
}) {
  const urlGroupsMap = new Map();
  const rawPins = Array.from(pinsMap.values());
  const hasNonRootArticleSlug = !isOrganicVault && rawPins.some((p) => p.clean_slug && p.clean_slug !== '/');

  const allPins = rawPins.map((p) => {
    const creatorStatus = resolveCreatorStatusFlags(p.creator_username, creatorStatusMap);
    const hasMeasuredVel = p.velocity !== null && p.velocity !== undefined && Number.isFinite(Number(p.velocity));
    const measuredVel = hasMeasuredVel ? Math.max(0, Number(p.velocity)) : 0;

    if (p.creator_username && accountsMap.has(p.creator_username)) {
      const acc = accountsMap.get(p.creator_username);
      acc.pins_count++;
      acc.total_saves += p.saves;
      if (hasMeasuredVel) {
        acc.measured_velocity_pins = (acc.measured_velocity_pins || 0) + 1;
        acc.daily_velocity += measuredVel;
      }
      acc.gains_7d += Number(p.gains_7d || 0);
      if (p.best_rank !== null && p.best_rank <= 10) acc.top10_count++;
    }

    const pinLocalKeywords = Array.isArray(p.serp_appearances)
      ? p.serp_appearances.map((sa) => sa.keyword_name).filter(Boolean)
      : [];
    const angleInfo = detectMarketingAngle({
      title: p.title, keywords: pinLocalKeywords, annotations: p.visual_annotations, alreadyDecoded: isWireDecoded(p)
    });

    const isRealArticle = isOrganicVault
      ? Boolean(p.title || p.pin_id)
      : (hasNonRootArticleSlug ? Boolean(p.clean_slug && p.clean_slug !== '/') : Boolean(p.clean_slug));

    if (isRealArticle) {
      const slugKey = p.clean_slug || (isOrganicVault ? '/direct-uploads' : '/');
      if (!urlGroupsMap.has(slugKey)) {
        const boardLabel = isOrganicVault ? (p.board_name || 'Direct Uploads') : null;
        urlGroupsMap.set(slugKey, {
          clean_slug: slugKey,
          ...(isOrganicVault ? { board_name: boardLabel, is_upload_board: true } : { is_upload_board: false }),
          sample_url: isOrganicVault ? null : (p.destination_url || `https://${cleanDomain}${slugKey}`),
          pins_count: 0, active_pins_count: 0, vault_pins_count: 0,
          total_saves: 0, total_repins: 0, total_comments: 0, total_shares: 0, total_reactions: 0,
          url_global_saves: null, daily_velocity: 0, measured_velocity_pins: 0,
          delta_saves_24h: 0, delta_repins_24h: 0, gains_7d: 0,
          best_rank: null, best_grace_rank: null, best_vault_rank: null, best_vault_guest_rank: null, displaced_origin: null,
          keywords_set: new Set(), pin_meta: [], _pinIdSet: new Set(), angles_targeted: new Set()
        });
      }
      const uGroup = urlGroupsMap.get(slugKey);
      uGroup.pins_count++;
      if (p.best_rank !== null) uGroup.active_pins_count++;
      else if (p.is_displaced) uGroup.vault_pins_count++;
      uGroup.total_saves += p.saves;
      uGroup.total_repins += Number(p.repins || 0);
      uGroup.total_comments += Number(p.comments || 0);
      uGroup.total_shares += Number(p.shares || 0);
      uGroup.total_reactions += Number(p.reactions || 0);
      if (p.url_global_saves && (!uGroup.url_global_saves || p.url_global_saves > uGroup.url_global_saves)) {
        uGroup.url_global_saves = p.url_global_saves;
      }
      if (hasMeasuredVel) {
        uGroup.measured_velocity_pins++;
        uGroup.daily_velocity += measuredVel;
      }
      uGroup.delta_saves_24h += Number(p.delta_saves_24h || 0);
      uGroup.delta_repins_24h += Number(p.delta_repins_24h || 0);
      uGroup.gains_7d += Number(p.gains_7d || 0);

      if (p.best_rank !== null && (uGroup.best_rank === null || p.best_rank < uGroup.best_rank)) uGroup.best_rank = p.best_rank;
      if (p.best_grace_rank != null && (uGroup.best_grace_rank === null || p.best_grace_rank < uGroup.best_grace_rank)) uGroup.best_grace_rank = p.best_grace_rank;
      if (p.best_vault_rank !== null && (uGroup.best_vault_rank === null || p.best_vault_rank < uGroup.best_vault_rank)) uGroup.best_vault_rank = p.best_vault_rank;
      if (p.best_vault_guest_rank != null && (uGroup.best_vault_guest_rank === null || p.best_vault_guest_rank < uGroup.best_vault_guest_rank)) uGroup.best_vault_guest_rank = p.best_vault_guest_rank;
      if (p.displaced_origin) uGroup.displaced_origin = (!uGroup.displaced_origin || uGroup.displaced_origin === p.displaced_origin) ? p.displaced_origin : 'dual';
      for (const sa of p.serp_appearances) {
        if (sa.keyword_name) uGroup.keywords_set.add(sa.keyword_name);
      }
      uGroup.angles_targeted.add(angleInfo.angle);

      const pidKey = String(p.pin_id);
      if (!uGroup._pinIdSet.has(pidKey)) {
        uGroup._pinIdSet.add(pidKey);
        uGroup.pin_meta.push({
          pin_id: p.pin_id,
          saves: Number(p.saves || 0),
          created_at_pinterest: p.created_at_pinterest,
          pin_age_days: p.pin_age_days,
          is_vulnerable: Boolean(p.is_vulnerable)
        });
      }
    }

    const primarySa = Array.isArray(p.serp_appearances) && p.serp_appearances.length > 0
      ? (p.serp_appearances.find((sa) => !sa.is_displaced) || p.serp_appearances[0])
      : null;

    const pinDisplaced = Boolean(p.is_displaced && p.best_rank === null && !p.is_grace);
    const finalized = {
      ...p,
      last_known_rank: primarySa?.last_known_rank ?? null,
      last_known_guest_rank: primarySa?.last_known_guest_rank ?? null,
      serp_presence: p.serp_presence || primarySa?.serp_presence || null,
      displaced_origin: pinDisplaced ? (primarySa?.displaced_origin ?? p.displaced_origin ?? null) : null,
      primary_keyword: primarySa?.keyword_name || '',
      primary_keyword_slug: primarySa?.keyword_slug || (primarySa?.keyword_name ? toCanonicalKeywordSlug(primarySa.keyword_name) : ''),
      keywords_count: Array.isArray(p.serp_appearances) ? p.serp_appearances.length : 0,
      is_displaced: pinDisplaced,
      detected_angle: angleInfo.angle,
      intent_tag: angleInfo.intent_tag,
      badge_color: angleInfo.badge_color,
      creator_is_tracked_in_workspace: creatorStatus.is_tracked_in_workspace,
      creator_is_personal_account: creatorStatus.is_personal_account,
      pillars: Array.from(p.pillars)
    };
    return isWireDecoded(p) ? markWireDecoded(finalized) : finalized;
  });

  allPins.sort((a, b) => {
    if (a.best_rank !== null && b.best_rank !== null) return a.best_rank - b.best_rank;
    if (a.best_rank !== null) return -1;
    if (b.best_rank !== null) return 1;
    return b.saves - a.saves;
  });

  const moneyUrls = Array.from(urlGroupsMap.values())
    .map((u) => {
      const bounds = computeDateAgeBounds(u.pin_meta);
      const sortedMeta = u.pin_meta.sort((a, b) => b.saves - a.saves);
      return {
        clean_slug: u.clean_slug,
        ...(u.is_upload_board ? { board_name: u.board_name, is_upload_board: true } : { is_upload_board: false }),
        sample_url: u.sample_url,
        pins_count: u.pins_count, active_pins_count: u.active_pins_count, vault_pins_count: u.vault_pins_count,
        total_saves: u.total_saves, total_repins: u.total_repins, total_comments: u.total_comments,
        total_shares: u.total_shares, total_reactions: u.total_reactions, url_global_saves: u.url_global_saves,
        daily_velocity: u.measured_velocity_pins > 0 ? Number(u.daily_velocity.toFixed(1)) : null,
        delta_saves_24h: u.delta_saves_24h, delta_repins_24h: u.delta_repins_24h,
        gains_7d: u.gains_7d,
        best_rank: u.best_rank, best_grace_rank: u.best_grace_rank ?? null, best_vault_rank: u.best_vault_rank, best_vault_guest_rank: u.best_vault_guest_rank,
        displaced_origin: u.best_rank === null && u.best_grace_rank == null ? u.displaced_origin : null,
        keywords: Array.from(u.keywords_set),
        created_at_pinterest: bounds.newestPinDate,
        newest_pin_date: bounds.newestPinDate, oldest_pin_date: bounds.oldestPinDate,
        min_pin_age_days: bounds.minPinAgeDays, max_pin_age_days: bounds.maxPinAgeDays,
        angles_targeted: Array.from(u.angles_targeted), angle_multiplier: u.angles_targeted.size,
        is_vulnerable: sortedMeta.some((p) => p.is_vulnerable),
        pin_ids: sortedMeta.map((p) => p.pin_id)
      };
    })
    .sort((a, b) => b.pins_count - a.pins_count || b.total_saves - a.total_saves);

  return { allPins, urlGroupsMap, moneyUrls };
}

export function buildKeywordMonopolyMatrix(keywordMatrixMap, { pinsMap = null } = {}) {
  return Array.from(keywordMatrixMap.values())
    .map((k) => {
      const uniqueCount = k.unique_urls.size;
      let strategy = 'SINGLE_SLOT';
      let strategyLabel = 'Single Slot';
      if (k.active_slots > 1 && uniqueCount === 1) {
        strategy = 'URL_FLOODING';
        strategyLabel = 'URL Creative Flooding';
      } else if (k.active_slots > 1 && (k.active_slots / Math.max(1, uniqueCount)) >= 1.5) {
        strategy = 'HYBRID_FLOODING';
        strategyLabel = 'Hybrid Domination';
      } else if (uniqueCount > 1) {
        strategy = 'TOPIC_CLUSTER';
        strategyLabel = 'Topic Cluster';
      }

      const rawRefs = Array.isArray(k.slot_refs) ? k.slot_refs : [];
      const resolvePin = (pid) => (pinsMap ? pinsMap.get(String(pid)) : null);
      const resolveSa = (pid) => {
        const pin = resolvePin(pid);
        return Array.isArray(pin?.serp_appearances) ? pin.serp_appearances.find((a) => Number(a.keyword_id) === Number(k.keyword_id)) || null : null;
      };
      const sortedSlotRefs = rawRefs
        .map((ref) => {
          const sa = (ref.last_known_rank === undefined || ref.last_known_guest_rank === undefined || ref.displaced_origin === undefined) ? resolveSa(ref.pin_id) : null;
          const displaced = Boolean(ref.is_displaced);
          return {
            pin_id: String(ref.pin_id),
            rank_position: ref.rank_position ?? null,
            guest_rank_position: ref.guest_rank_position ?? null,
            is_displaced: displaced,
            serp_presence: ref.serp_presence || null,
            last_known_rank: ref.last_known_rank !== undefined ? (ref.last_known_rank ?? null) : (sa?.last_known_rank ?? null),
            last_known_guest_rank: ref.last_known_guest_rank !== undefined ? (ref.last_known_guest_rank ?? null) : (sa?.last_known_guest_rank ?? null),
            displaced_origin: displaced ? (ref.displaced_origin !== undefined ? (ref.displaced_origin ?? null) : (sa?.displaced_origin ?? null)) : null
          };
        })
        .sort((a, b) => ((a.is_displaced ? 2 : (a.rank_position != null ? 0 : 1)) - (b.is_displaced ? 2 : (b.rank_position != null ? 0 : 1))) || (a.rank_position || 999) - (b.rank_position || 999) || (a.last_known_rank || 999) - (b.last_known_rank || 999) || (a.last_known_guest_rank || 999) - (b.last_known_guest_rank || 999) || (Number(resolvePin(b.pin_id)?.saves || 0) - Number(resolvePin(a.pin_id)?.saves || 0)));

      const activePool = sortedSlotRefs.filter((s) => !s.is_displaced && s.rank_position != null);
      const gracePool = sortedSlotRefs.filter((s) => !s.is_displaced && s.rank_position == null && (s.serp_presence === 'grace' || s.last_known_rank != null || s.last_known_guest_rank != null));
      const candidatePool = activePool.length > 0 ? activePool : (gracePool.length > 0 ? gracePool : sortedSlotRefs);
      const topSlotRef = candidatePool.reduce((max, s) => (Number(resolvePin(s.pin_id)?.saves || 0) > (max ? Number(resolvePin(max.pin_id)?.saves || 0) : -1) ? s : max), candidatePool[0] || null);
      const topSlotSaves = topSlotRef ? Number(resolvePin(topSlotRef.pin_id)?.saves || 0) : 0;
      const shareDenom = activePool.length > 0 ? Math.max(1, k.active_total_saves) : Math.max(1, k.total_saves);
      const slotPins = sortedSlotRefs.map((r) => resolvePin(r.pin_id)).filter(Boolean);
      const bounds = computeDateAgeBounds(slotPins);

      return {
        keyword_id: k.keyword_id, keyword_name: k.keyword_name, keyword_slug: k.keyword_slug || toCanonicalKeywordSlug(k.keyword_name),
        active_slots: k.active_slots, grace_slots: k.grace_slots || 0, displaced_slots: k.displaced_slots,
        best_rank: k.best_rank, best_grace_rank: k.best_grace_rank ?? null, best_vault_rank: k.best_vault_rank, best_vault_guest_rank: k.best_vault_guest_rank ?? null,
        ranks: k.ranks.sort((a, b) => a - b), grace_ranks: (k.grace_ranks || []).sort((a, b) => a - b),
        vault_ranks: k.vault_ranks.sort((a, b) => a - b), vault_guest_ranks: (k.vault_guest_ranks || []).sort((a, b) => a - b),
        total_saves: k.total_saves, active_total_saves: k.active_total_saves,
        daily_velocity: (k.measured_velocity_pins || 0) > 0 ? Number(k.daily_velocity.toFixed(1)) : null,
        delta_saves_24h: k.delta_saves_24h, gains_7d: k.gains_7d,
        newest_pin_date: bounds.newestPinDate, oldest_pin_date: bounds.oldestPinDate,
        min_pin_age_days: bounds.minPinAgeDays, max_pin_age_days: bounds.maxPinAgeDays,
        unique_urls_count: uniqueCount, strategy, strategy_label: strategyLabel,
        serp_share_pct: Number(((k.active_slots / 50) * 100).toFixed(1)),
        is_decaying_monopoly: k.is_decaying_monopoly,
        top_slot_pin_id: topSlotRef ? topSlotRef.pin_id : null,
        top_slot_share_pct: topSlotRef ? Math.round((topSlotSaves / shareDenom) * 100) : 0,
        slot_refs: sortedSlotRefs
      };
    })
    .sort((a, b) => b.active_slots - a.active_slots || (b.grace_slots || 0) - (a.grace_slots || 0) || (a.best_rank || 999) - (b.best_rank || 999) || (a.best_grace_rank || 999) - (b.best_grace_rank || 999) || (a.best_vault_rank || 999) - (b.best_vault_rank || 999) || (a.best_vault_guest_rank || 999) - (b.best_vault_guest_rank || 999));
}
