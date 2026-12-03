/**
 * src/modules/keywords/folders-crossover-pivots.mjs
 *
 * Extracted Dimension B (Tag Bridges), Dimension C (Guided Search Pivots),
 * and Dimension E (52-Week Seasonality Wave + Dominant Colors) (`< 500 LOC`).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { folderTrendsCache } from '../../lib/cache-registry.mjs';
import { normalizeTagLemma, STOPWORDS } from './folders-crossover-helpers.mjs';

const GENERIC_CAPSULE_TERMS = new Set([
  'recipe', 'recipes', 'meal', 'meals', 'meal prep', 'prep', 'protein',
  'high protein', 'high protein meal', 'high protein meals',
  'high protein recipe', 'high protein recipes', 'high protein meal prep',
  'food', 'foods', 'idea', 'ideas', 'dish', 'dishes', 'dinner', 'dinners',
  'guide', 'diy', 'best', 'good', 'great', 'make', 'making', 'cook', 'cooking'
]);

export function buildTagBridges({ folderKeywords, totalKeywords, allPins, uniqueCreativePins }) {
  const tagMap = new Map();
  const distinctClusterTerms = new Set(
    (folderKeywords || []).map((k) => String(k?.keyword || '').trim().toLowerCase()).filter(Boolean)
  );
  for (const pin of uniqueCreativePins) {
    for (const r of (pin.rankings || [])) {
      if (r?.keyword) distinctClusterTerms.add(String(r.keyword).trim().toLowerCase());
    }
    if (pin.newborn_seed_query) distinctClusterTerms.add(String(pin.newborn_seed_query).trim().toLowerCase());
  }
  const effectiveTotalTerms = Math.max(Number(totalKeywords) || 0, distinctClusterTerms.size, 1);

  for (const pin of uniqueCreativePins) {
    const rawTags = pin._canonical_tags || [];
    const pinKeywords = (pin.rankings || []).map((r) => r.keyword).filter(Boolean);
    if (pin.newborn_seed_query) pinKeywords.push(pin.newborn_seed_query);
    const pinVel = Math.max(0, Number(pin.effective_velocity ?? pin.daily_save_velocity ?? pin.delta_saves_24h ?? 0));
    const pinSavesGain = Math.max(0, Number(pin.delta_saves_24h || pin.daily_save_velocity || 0));
    const pinRepinsGain = Math.max(0, Number(pin.delta_repins_24h || 0));

    for (const t of rawTags) {
      if (!t || t.length < 3 || STOPWORDS.has(t.toLowerCase())) continue;
      if (!tagMap.has(t)) {
        tagMap.set(t, {
          tag: t, display_name: formatTagTitleCase(t), keywords_set: new Set(),
          pin_count: 0, total_saves: 0, saves_gain: 0, velocity_gain: 0, repins_gain: 0
        });
      }
      const record = tagMap.get(t);
      record.pin_count++;
      record.total_saves += Number(pin.save_count || 0);
      record.saves_gain += pinSavesGain;
      record.velocity_gain += pinVel;
      record.repins_gain += pinRepinsGain;
      for (const kw of pinKeywords) record.keywords_set.add(kw);
    }
  }

  const allTagBridges = Array.from(tagMap.values()).map((t) => {
    const kwCount = t.keywords_set.size;
    const isSingleTermCluster = effectiveTotalTerms <= 1;
    const overlapPct = isSingleTermCluster
      ? Math.min(100, Math.round((t.pin_count / Math.max(1, uniqueCreativePins.length)) * 100))
      : Math.round((kwCount / effectiveTotalTerms) * 100);
    const isUniversal = isSingleTermCluster ? t.pin_count >= 2 : overlapPct >= 50;
    const bridgeTier = isSingleTermCluster
      ? (t.pin_count >= 5 ? 'Master Visual Anchor (5+ Pins)' : t.pin_count >= 2 ? 'Cluster Visual Bridge (2+ Pins)' : 'Single-Pin Tag')
      : (overlapPct >= 80 ? 'Master Bridge (80%+)' : overlapPct >= 50 ? 'Strong Bridge (50%+)' : 'Secondary Bridge');
    const velGain = Number(t.velocity_gain.toFixed(1));
    const savesGain = Math.round(t.saves_gain);
    const repinsGain = Math.round(t.repins_gain);
    return {
      tag: t.display_name, raw_tag: t.tag, keywords: Array.from(t.keywords_set),
      keyword_overlap_count: kwCount, keywords_count: kwCount, overlap_percentage: overlapPct,
      pin_count: t.pin_count, count: t.pin_count, total_saves: t.total_saves,
      saves_gain: savesGain, velocity_gain: velGain, total_velocity: velGain, total_repins_delta: repinsGain,
      metric_gains: { saves: savesGain, velocity: velGain, repins: repinsGain },
      is_universal: isUniversal, bridge_tier: bridgeTier
    };
  }).sort((a, b) => (b.pin_count - a.pin_count) || (b.keyword_overlap_count - a.keyword_overlap_count) || (b.total_velocity - a.total_velocity) || (b.total_saves - a.total_saves));

  const universalTagsCount = allTagBridges.slice(0, 500).filter((t) => t.is_universal).length;
  const bridgeTagMap = new Map();
  for (const tb of allTagBridges.slice(0, 500)) {
    if (tb.is_universal) bridgeTagMap.set(tb.raw_tag.toLowerCase(), tb);
  }
  const tagBridges = allTagBridges.slice(0, 150);

  for (const pin of allPins) {
    const matchedBridges = [];
    for (const lemma of (pin._canonical_tags || [])) {
      if (lemma && bridgeTagMap.has(lemma)) matchedBridges.push(bridgeTagMap.get(lemma).tag);
    }
    pin.bridge_tags = Array.from(new Set(matchedBridges));
  }

  return { tagBridges, universalTagsCount, effectiveTotalTerms };
}

export function buildGuidedPivots({ folder, folderKeywords, totalKeywords, capsuleRows, uniqueCreativePins }) {
  const safeTotalKeywords = Math.max(1, Number(totalKeywords) || 0);
  const allFolderKeywordStrings = folderKeywords.map((k) => String(k.keyword || '').trim()).filter(Boolean);
  const folderUmbrellaTerms = new Set();

  const registerUmbrella = (str) => {
    const norm = String(str || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!norm) return;
    folderUmbrellaTerms.add(norm);
    const lemma = normalizeTagLemma(norm);
    if (lemma) folderUmbrellaTerms.add(lemma);
    for (const w of norm.split(' ')) {
      if (w.length >= 3 && !STOPWORDS.has(w)) {
        folderUmbrellaTerms.add(w);
        const wLemma = normalizeTagLemma(w);
        if (wLemma) folderUmbrellaTerms.add(wLemma);
      }
    }
  };
  registerUmbrella(folder.name);
  for (const fkw of allFolderKeywordStrings) registerUmbrella(fkw);

  const pivotMap = new Map();
  for (const c of capsuleRows) {
    const label = String(c.display_label || '').trim();
    const rawKey = label ? normalizeTagLemma(label) : normalizeTagLemma(c.term);
    const rawLower = String(label || c.term || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rawKey || rawKey.length < 2) continue;

    const parentKwNorm = String(c.keyword_text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const parentKwLemma = normalizeTagLemma(c.keyword_text || '');
    if (
      STOPWORDS.has(rawKey) || STOPWORDS.has(rawLower) ||
      GENERIC_CAPSULE_TERMS.has(rawKey) || GENERIC_CAPSULE_TERMS.has(rawLower) ||
      folderUmbrellaTerms.has(rawKey) || folderUmbrellaTerms.has(rawLower) ||
      rawKey === parentKwLemma || rawLower === parentKwNorm
    ) continue;

    if (!pivotMap.has(rawKey)) {
      pivotMap.set(rawKey, {
        term: rawKey,
        display_label: label ? formatTagTitleCase(label) : formatTagTitleCase(c.term || rawKey),
        keywords_map: new Map(),
        dominant_color: c.dominant_color || '#3b82f6',
        total_score: 0
      });
    }
    const rec = pivotMap.get(rawKey);
    rec.total_score += Number(c.score || 0);
    if (c.keyword_text && !rec.keywords_map.has(c.keyword_text)) {
      rec.keywords_map.set(c.keyword_text, { keyword: c.keyword_text, display_order: c.display_order, score: c.score });
    }
  }

  const wordToCapsuleItems = new Map();
  for (let idx = 0; idx < uniqueCreativePins.length; idx++) {
    const pin = uniqueCreativePins[idx];
    const tagsStr = (pin._canonical_tags || []).join('  ');
    const titleStr = String(pin.title || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const descStr = String((pin.description || '') + '  ' + (pin.alt_text || '') + '  ' + (pin.seo_title || '')).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const searchBlob = ` ${tagsStr}  ${titleStr}  ${descStr} `;
    const item = { pin, idx, searchBlob };

    const seenWords = new Set();
    for (const w of searchBlob.trim().split(/\s+/)) {
      if (w.length >= 2 && !seenWords.has(w)) {
        seenWords.add(w);
        let bucket = wordToCapsuleItems.get(w);
        if (!bucket) { bucket = []; wordToCapsuleItems.set(w, bucket); }
        bucket.push(item);
      }
    }
  }

  return Array.from(pivotMap.values()).map((p) => {
    const termNorm = p.term.toLowerCase().trim();
    const displayNorm = String(p.display_label || p.term || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const paddedTerm = ` ${termNorm} `;
    const paddedDisplay = displayNorm ? ` ${displayNorm} ` : paddedTerm;
    const hasDistinctDisplay = Boolean(displayNorm && displayNorm !== termNorm);

    const matchedKeywordsSet = new Set(p.keywords_map.keys());
    if (matchedKeywordsSet.size === 0) {
      for (const fkw of allFolderKeywordStrings) {
        const normFkw = ` ${fkw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()} `;
        if (normFkw.includes(paddedTerm) || normFkw.includes(paddedDisplay)) matchedKeywordsSet.add(fkw);
      }
    }

    const matchingPinsRaw = [];
    const termFirstWord = termNorm.split(' ')[0];
    const isSingleWordTerm = !termNorm.includes(' ');
    const termBucket = termFirstWord ? (wordToCapsuleItems.get(termFirstWord) || []) : [];

    if (!hasDistinctDisplay) {
      for (const item of termBucket) {
        if (isSingleWordTerm || item.searchBlob.includes(paddedTerm)) matchingPinsRaw.push(item.pin);
      }
    } else {
      const seenPinIdx = new Set();
      for (const item of termBucket) {
        if (isSingleWordTerm || item.searchBlob.includes(paddedTerm)) { seenPinIdx.add(item.idx); matchingPinsRaw.push(item.pin); }
      }
      const dispFirstWord = displayNorm.split(' ')[0];
      const isSingleWordDisp = !displayNorm.includes(' ');
      const dispBucket = dispFirstWord ? (wordToCapsuleItems.get(dispFirstWord) || []) : [];
      for (const item of dispBucket) {
        if (!seenPinIdx.has(item.idx) && (isSingleWordDisp || item.searchBlob.includes(paddedDisplay))) {
          seenPinIdx.add(item.idx);
          matchingPinsRaw.push(item.pin);
        }
      }
    }

    const totalVel = Math.round(matchingPinsRaw.reduce((sum, pin) => sum + Math.max(0, Number(pin.effective_velocity ?? pin.daily_save_velocity ?? 0)), 0) * 10) / 10;
    const totalRepins = Math.round(matchingPinsRaw.reduce((sum, pin) => sum + Math.max(0, Number(pin.delta_repins_24h || 0)), 0));
    const totalSaves = matchingPinsRaw.reduce((sum, pin) => sum + Number(pin.save_count || 0), 0);
    const kwList = Array.from(matchedKeywordsSet).map((kw) => p.keywords_map.get(kw) || { keyword: kw, display_order: 99, score: 1 });
    const kwCount = Math.max(1, matchedKeywordsSet.size);

    return {
      term: p.term, display_label: p.display_label, shared_keywords: kwList, keywords: Array.from(matchedKeywordsSet),
      shared_count: kwCount, keyword_count: kwCount, distinct_keywords: kwCount, keywords_count: kwCount,
      pin_count: matchingPinsRaw.length, count: matchingPinsRaw.length,
      total_velocity: totalVel, cross_serp_velocity: totalVel, total_repins_delta: totalRepins, total_saves: totalSaves,
      overlap_percentage: totalKeywords > 0 ? Math.round((kwCount / safeTotalKeywords) * 100) : 0,
      composite_score: Number(p.total_score.toFixed(4)), dominant_color: p.dominant_color, is_connector: kwCount >= 2
    };
  })
    .filter((gp) => gp.pin_count >= 1)
    .sort((a, b) => (b.keyword_count - a.keyword_count) || (b.total_velocity - a.total_velocity) || (b.pin_count - a.pin_count) || (b.composite_score - a.composite_score))
    .slice(0, 60);
}

export function buildSeasonalityAndColors({ folderKeywords, uniqueCreativePins, effectiveTotalTerms }) {
  const allMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthScores = new Array(12).fill(0);
  const monthWeeksCount = new Array(12).fill(0);
  const compositeWeeklyWave = new Array(52).fill(0);
  let trendsLoaded = 0;

  // [INVARIANT: FAST-SYNCHRONOUS-CROSSOVER-NO-EXTERNAL-FETCH]
  for (const kw of folderKeywords) {
    const term = String(kw?.keyword || '').trim().toLowerCase();
    if (!term) continue;
    let trendData = null;
    const cachedEntry = folderTrendsCache.get(term);
    if (cachedEntry) trendData = cachedEntry.data || cachedEntry;
    if (!trendData && kw.metadata) {
      const meta = typeof kw.metadata === 'string'
        ? (() => { try { return JSON.parse(kw.metadata); } catch (_) { return null; } })()
        : kw.metadata;
      if (meta && typeof meta === 'object') trendData = meta.trends || meta.trends_data || meta.seasonality || meta.trend_series || null;
    }
    if (!trendData) continue;

    try {
      const series = Array.isArray(trendData?.counts_52_weeks) && trendData.counts_52_weeks.length > 0
        ? trendData.counts_52_weeks
        : (Array.isArray(trendData?.timeline) ? trendData.timeline.map((p) => p.value ?? p.normalized_interest ?? p) : null);
      if (series && series.length > 0) {
        trendsLoaded++;
        const sLen = series.length;
        const extractVal = (pt) => {
          const raw = Number(typeof pt === 'object' && pt !== null ? (pt.value ?? pt.normalized_interest ?? 0) : pt || 0);
          return Number.isFinite(raw) ? raw : 0;
        };
        if (sLen === 52) {
          for (let i = 0; i < 52; i++) compositeWeeklyWave[i] += extractVal(series[i]);
        } else {
          for (let w = 0; w < 52; w++) {
            const srcIdx = (w / 51) * (sLen - 1);
            const i0 = Math.floor(srcIdx);
            const i1 = Math.min(sLen - 1, Math.ceil(srcIdx));
            const frac = srcIdx - i0;
            compositeWeeklyWave[w] += Math.round(extractVal(series[i0]) * (1 - frac) + extractVal(series[i1]) * frac);
          }
        }
      }
    } catch (_) {}
  }

  const hasTrends = trendsLoaded > 0;
  const normalizedWeeklyWave = [];
  const rollingMonths = [];
  let peakMonths = [];
  let recommendedLaunchWindow = 'Evergreen';

  if (hasTrends) {
    const now = new Date();
    const msPerWeek = 7 * 24 * 60 * 60 * 1000;
    const maxWeekly = Math.max(...compositeWeeklyWave, 1);
    for (let w = 0; w < 52; w++) {
      const weekEndDate = new Date(now.getTime() - (51 - w) * msPerWeek);
      const weekStartDate = new Date(weekEndDate.getTime() - 6 * 24 * 60 * 60 * 1000);
      const actualMonthIdx = weekEndDate.getMonth();
      monthScores[actualMonthIdx] += compositeWeeklyWave[w];
      monthWeeksCount[actualMonthIdx] += 1;
      normalizedWeeklyWave.push({
        week: w + 1, score: Math.round((compositeWeeklyWave[w] / maxWeekly) * 100),
        month: allMonths[actualMonthIdx], start_date: weekStartDate.toISOString().slice(0, 10), end_date: weekEndDate.toISOString().slice(0, 10)
      });
    }
    const currentMonthIdx = now.getMonth();
    for (let i = 11; i >= 0; i--) rollingMonths.push(allMonths[(currentMonthIdx - i + 12) % 12]);

    const avgMonthlyScores = monthScores.map((score, idx) => score / Math.max(1, monthWeeksCount[idx]));
    const maxAvgMonthVal = Math.max(...avgMonthlyScores, 1);
    const meanMonthlyScore = avgMonthlyScores.reduce((sum, s) => sum + s, 0) / 12;
    const stdDev = Math.sqrt(avgMonthlyScores.reduce((sum, s) => sum + Math.pow(s - meanMonthlyScore, 2), 0) / 12);
    const monthCandidates = avgMonthlyScores
      .map((val, idx) => ({
        month: allMonths[idx], idx, val,
        score: Math.round((val / maxAvgMonthVal) * 100),
        zScore: Number((stdDev > 0 ? (val - meanMonthlyScore) / stdDev : 0).toFixed(2))
      }))
      .sort((a, b) => b.score - a.score);

    let selectedPeaks = monthCandidates.filter((m) => m.zScore >= 1.25);
    if (selectedPeaks.length < 2) selectedPeaks = monthCandidates.slice(0, 2);
    else if (selectedPeaks.length > 4) selectedPeaks = selectedPeaks.slice(0, 4);

    peakMonths = selectedPeaks.map((m) => m.month);
    if (selectedPeaks.length > 0) {
      const highestPeakIdx = selectedPeaks[0].idx;
      const launchMonthIdx = (highestPeakIdx - 2 + 12) % 12;
      recommendedLaunchWindow = `${allMonths[launchMonthIdx]} (Deploy pins 45-60 days before ${allMonths[highestPeakIdx]} peak)`;
    }
  }

  const colorMap = new Map();
  for (const p of uniqueCreativePins) {
    const hex = String(p.dominant_color || '').trim().toUpperCase();
    if (/^#[0-9A-F]{6}$/.test(hex) && hex !== '#888888' && hex !== '#000000' && hex !== '#1E1E24') {
      let cEntry = colorMap.get(hex);
      if (!cEntry) {
        cEntry = { hex, pin_count: 0, total_saves: 0, total_velocity: 0, total_repins_delta: 0, keywords_set: new Set() };
        colorMap.set(hex, cEntry);
      }
      cEntry.pin_count += 1;
      cEntry.total_saves += Number(p.save_count || 0);
      cEntry.total_velocity += Number(p.effective_velocity ?? p.daily_save_velocity ?? 0);
      cEntry.total_repins_delta += Math.max(0, Number(p.delta_repins_24h || 0));
      for (const r of (p.rankings || [])) { if (r.keyword) cEntry.keywords_set.add(r.keyword); }
      if (p.newborn_seed_query) cEntry.keywords_set.add(p.newborn_seed_query);
    }
  }

  const dominantColors = Array.from(colorMap.values())
    .map((c) => {
      const kwCount = c.keywords_set.size;
      return {
        hex: c.hex, pin_count: c.pin_count, count: c.pin_count,
        keywords_count: kwCount, keyword_overlap_count: kwCount,
        overlap_percentage: effectiveTotalTerms > 0 ? Math.round((kwCount / effectiveTotalTerms) * 100) : 0,
        keywords: Array.from(c.keywords_set), total_saves: c.total_saves,
        total_velocity: Math.round(c.total_velocity * 10) / 10, total_repins_delta: Math.round(c.total_repins_delta)
      };
    })
    .sort((a, b) => b.pin_count - a.pin_count || b.total_velocity - a.total_velocity)
    .slice(0, 48);

  return {
    dominantColors,
    seasonality: {
      status: hasTrends ? 'available' : 'insufficient_data',
      composite_wave: normalizedWeeklyWave,
      rolling_months: rollingMonths,
      peak_months: hasTrends && peakMonths.length > 0 ? peakMonths : (hasTrends ? ['Year-round'] : []),
      recommended_launch_window: recommendedLaunchWindow,
      trends_loaded_count: trendsLoaded
    }
  };
}
