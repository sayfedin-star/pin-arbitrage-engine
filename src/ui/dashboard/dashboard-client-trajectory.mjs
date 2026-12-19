/**
 * src/ui/dashboard/dashboard-client-trajectory.mjs
 *
 * Account Studio Overview Trajectory Spline, Month-over-Month Comparison,
 * and Daily Snapshot Ledger computed getters. Composed into `dashboard-client-computed.mjs`.
 */

export function getDashboardClientTrajectoryMembers() {
  return `        get availableCreatorMonths() {
          const set = new Set();
          for (const s of (this.activeCreatorSnapshots || [])) {
            const d = s.recorded_date || s.created_at;
            if (d) {
              const dt = new Date(d);
              if (!Number.isNaN(dt.getTime())) {
                set.add(dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0'));
              }
            }
          }
          return Array.from(set).sort().reverse();
        },

        get filteredCreatorSnapshots() {
          const snaps = this.activeCreatorSnapshots || [];
          if (!snaps.length) return [];
          const now = Date.now();
          let filtered = [...snaps].sort((a, b) => new Date(a.recorded_date || a.created_at) - new Date(b.recorded_date || b.created_at));
          if (this.creatorTimeRange === '7D') {
            filtered = filtered.filter(s => now - new Date(s.recorded_date || s.created_at).getTime() <= 7 * 86400000);
          } else if (this.creatorTimeRange === '30D') {
            filtered = filtered.filter(s => now - new Date(s.recorded_date || s.created_at).getTime() <= 30 * 86400000);
          } else if (this.creatorTimeRange === '90D') {
            filtered = filtered.filter(s => now - new Date(s.recorded_date || s.created_at).getTime() <= 90 * 86400000);
          } else if (this.creatorTimeRange === 'YTD') {
            const yr = Date.UTC(new Date().getUTCFullYear(), 0, 1);
            filtered = filtered.filter(s => new Date(s.recorded_date || s.created_at).getTime() >= yr);
          }
          if (this.creatorSelectedMonth !== 'all') {
            filtered = filtered.filter(s => {
              const d = new Date(s.recorded_date || s.created_at);
              return (d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')) === this.creatorSelectedMonth;
            });
          }
          return filtered;
        },

        get creatorMoMStats() {
          const snaps = this.activeCreatorSnapshots || [];
          const months = this.availableCreatorMonths;
          const targetMonth = this.creatorMoMTargetMonth || (months[0] || '');
          const baseMonth = this.creatorMoMBaseMonth || (months.length > 1 ? months[1] : (months[0] || ''));

          const getMonthAgg = (m) => {
            if (!m) return null;
            const filtered = snaps.filter(s => {
              const d = new Date(s.recorded_date || s.created_at);
              if (Number.isNaN(d.getTime())) return false;
              return (d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')) === m;
            }).sort((a, b) => new Date(a.recorded_date || a.created_at).getTime() - new Date(b.recorded_date || b.created_at).getTime());
            if (!filtered.length) return null;
            const last = filtered[filtered.length - 1];
            return {
              reach: Number(last.monthly_reach || 0),
              views: Number(last.profile_views || 0),
              followers: Number(last.follower_count || 0),
              pins: Number(last.total_pins || 0)
            };
          };

          const aggA = getMonthAgg(baseMonth);
          const aggB = getMonthAgg(targetMonth);
          const calc = (key) => {
            if (!aggA || !aggB) return { diff: 0, pct: 0, atCap: false };
            const vA = aggA[key] || 0;
            const vB = aggB[key] || 0;
            const atCap = (key === 'reach' || key === 'views') && (this.isAtMetricCap(vA) || this.isAtMetricCap(vB));
            if (atCap) return { diff: 0, pct: 0, atCap: true };
            const diff = vB - vA;
            const pct = vA > 0 ? Number(((diff / vA) * 100).toFixed(1)) : 0;
            return { diff, pct, atCap: false };
          };
          return { reach: calc('reach'), views: calc('views'), followers: calc('followers'), pins: calc('pins') };
        },

        get creatorSnapshotsWithDeltas() {
          const list = [...(this.activeCreatorSnapshots || [])].sort((a, b) => new Date(a.recorded_date || a.created_at || 0) - new Date(b.recorded_date || b.created_at || 0));
          return list.map((s, idx) => {
            const prev = idx > 0 ? list[idx - 1] : null;
            const reachCap = this.isAtMetricCap(s.monthly_reach, s.at_reach_cap) || Boolean(prev && this.isAtMetricCap(prev.monthly_reach, prev.at_reach_cap));
            const viewsCap = this.isAtMetricCap(s.profile_views, s.at_views_cap) || Boolean(prev && this.isAtMetricCap(prev.profile_views, prev.at_views_cap));
            return {
              ...s,
              reach_at_cap: reachCap,
              views_at_cap: viewsCap,
              delta_pins: prev ? (Number(s.total_pins || 0) - Number(prev.total_pins || 0)) : null,
              delta_reach: (prev && !reachCap) ? (Number(s.monthly_reach || 0) - Number(prev.monthly_reach || 0)) : null,
              delta_views: (prev && !viewsCap) ? (Number(s.profile_views || 0) - Number(prev.profile_views || 0)) : null
            };
          });
        },

        get filteredCreatorSnapshotRows() {
          let list = [...this.creatorSnapshotsWithDeltas];
          if (this.creatorSelectedMonth !== 'all') {
            list = list.filter(s => {
              const d = new Date(s.recorded_date || s.created_at);
              return (d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')) === this.creatorSelectedMonth;
            });
          }
          return list.reverse();
        },

        get creatorSnapshotsTotalPages() {
          const sz = Math.max(1, Number(this.creatorSnapTimeframe) || 10);
          return Math.max(1, Math.ceil((this.filteredCreatorSnapshotRows.length || 0) / sz));
        },

        get paginatedCreatorSnapshots() {
          const list = this.filteredCreatorSnapshotRows;
          const sz = Math.max(1, Number(this.creatorSnapTimeframe) || 10);
          const page = Math.min(Math.max(1, Number(this.creatorSnapPage) || 1), this.creatorSnapshotsTotalPages);
          const start = (page - 1) * sz;
          return list.slice(start, start + sz);
        },

        get creatorSnapshotsNetChange() {
          const slice = this.paginatedCreatorSnapshots;
          if (!slice || slice.length < 2) {
            return { reach: '—', views: '—', pins: '—' };
          }
          const latest = slice[0];
          const earliest = slice[slice.length - 1];
          const reachAtCap = this.isAtMetricCap(latest.monthly_reach, latest.at_reach_cap) || this.isAtMetricCap(earliest.monthly_reach, earliest.at_reach_cap);
          const viewsAtCap = this.isAtMetricCap(latest.profile_views, latest.at_views_cap) || this.isAtMetricCap(earliest.profile_views, earliest.at_views_cap);
          const reachDiff = Number(latest.monthly_reach || 0) - Number(earliest.monthly_reach || 0);
          const viewsDiff = Number(latest.profile_views || 0) - Number(earliest.profile_views || 0);
          const pinsDiff = Number(latest.total_pins || 0) - Number(earliest.total_pins || 0);
          return {
            reach: (reachAtCap || reachDiff === 0) ? '—' : this.formatDelta(reachDiff),
            views: (viewsAtCap || viewsDiff === 0) ? '—' : this.formatDelta(viewsDiff),
            pins: pinsDiff === 0 ? '—' : this.formatDelta(pinsDiff)
          };
        },

        get creatorChartData() {
          const snaps = this.filteredCreatorSnapshots;
          const strokeMono = this.isDark ? '#e2e8f0' : '#0f172a';
          if (!snaps || !snaps.length) {
            return { min: 0, max: 0, latest: 0, points: [], strokePath: '', areaPath: '', strokeColor: strokeMono, dual: false, pointsA: [], pointsB: [], strokePathA: '', strokePathB: '', areaPathA: '' };
          }
          const width = 800;
          const height = 220;
          const padL = 50;
          const padR = 30;
          const padT = 20;
          const padB = 40;
          const cW = width - padL - padR;
          const cH = height - padT - padB;
          const finiteNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
          const buildSpline = (pts) => {
            if (pts.length <= 1) return pts.length === 1 ? 'M ' + pts[0].x + ' ' + pts[0].y + ' L ' + (pts[0].x + 1) + ' ' + pts[0].y : '';
            let d = 'M ' + pts[0].x + ' ' + pts[0].y;
            for (let i = 0; i < pts.length - 1; i++) {
              const p0 = pts[i];
              const p1 = pts[i + 1];
              const mx = Number(((p0.x + p1.x) / 2).toFixed(2));
              d += ' C ' + mx + ' ' + p0.y + ', ' + mx + ' ' + p1.y + ', ' + p1.x + ' ' + p1.y;
            }
            return d;
          };
          const mapSeries = (vals, minVal, rangeVal) => snaps.map((s, idx) => {
            const rawX = padL + (snaps.length === 1 ? cW / 2 : (idx / Math.max(1, snaps.length - 1)) * cW);
            const rawY = padT + cH - ((vals[idx] - minVal) / rangeVal) * cH;
            const dt = new Date(s.recorded_date || s.created_at);
            const label = !Number.isNaN(dt.getTime()) ? dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : 'Day ' + (idx + 1);
            return { x: Number(rawX.toFixed(2)), y: Number(rawY.toFixed(2)), val: vals[idx], label };
          });

          if (this.creatorChartMode === 'dual') {
            const valsReach = snaps.map(s => finiteNum(s.monthly_reach));
            const valsViews = snaps.map(s => finiteNum(s.profile_views));
            const allVals = [...valsReach, ...valsViews];
            const min = Math.min(...allVals);
            const max = Math.max(...allVals);
            const range = (max - min) || 1;
            const ptsReach = mapSeries(valsReach, min, range);
            const ptsViews = mapSeries(valsViews, min, range);
            const strokeReach = buildSpline(ptsReach);
            const strokeViews = buildSpline(ptsViews);
            const lastPt = ptsReach[ptsReach.length - 1] || { x: padL + cW, y: padT + cH };
            const firstPt = ptsReach[0] || { x: padL, y: padT + cH };
            const areaReach = strokeReach ? (strokeReach + ' L ' + lastPt.x + ' ' + (padT + cH) + ' L ' + firstPt.x + ' ' + (padT + cH) + ' Z') : '';
            return {
              dual: true, min, max, latest: valsReach[valsReach.length - 1] || 0,
              points: ptsReach, pointsA: ptsReach, pointsB: ptsViews,
              strokePath: strokeReach, strokePathA: strokeReach, strokePathB: strokeViews,
              areaPath: areaReach, areaPathA: areaReach, strokeColor: strokeMono
            };
          }

          let vals = snaps.map(s => finiteNum(s.monthly_reach));
          if (this.creatorChartMode === 'views') vals = snaps.map(s => finiteNum(s.profile_views));
          else if (this.creatorChartMode === 'followers') vals = snaps.map(s => finiteNum(s.follower_count));
          else if (this.creatorChartMode === 'pins') vals = snaps.map(s => finiteNum(s.total_pins));
          const min = Math.min(...vals);
          const max = Math.max(...vals);
          const range = (max - min) || 1;
          const pts = mapSeries(vals, min, range);
          const strokePath = buildSpline(pts);
          const lastPt = pts[pts.length - 1] || { x: padL + cW, y: padT + cH };
          const firstPt = pts[0] || { x: padL, y: padT + cH };
          const areaPath = strokePath ? (strokePath + ' L ' + lastPt.x + ' ' + (padT + cH) + ' L ' + firstPt.x + ' ' + (padT + cH) + ' Z') : '';
          return { dual: false, min, max, latest: vals[vals.length - 1] || 0, points: pts, strokePath, areaPath, strokeColor: strokeMono };
        }`;
}
