/**
 * src/modules/keywords/folders-crossover-pivots.mjs
 *
 * Extracted Dimension E (52-Week Seasonality Wave) (`< 120 LOC`).
 */

import { folderTrendsCache } from '../../lib/cache-registry.mjs';

export function buildSeasonalityWave({ folderKeywords }) {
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
    if (!trendData && kw.metadata && typeof kw.metadata === 'object' && !Array.isArray(kw.metadata)) {
      trendData = kw.metadata.trends || kw.metadata.trends_data || kw.metadata.seasonality || kw.metadata.trend_series || null;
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

  return {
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
