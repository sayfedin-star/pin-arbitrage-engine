/**
 * Pin Details Client App — Trajectory Chart & Snapshot Ledger Helpers
 * (`src/ui/pin-details/client-ledger.mjs`, <= 270 LOC)
 */

export function getPinDetailsClientLedgerMembers() {
  return `        latestSnapshot() { return this.dossier?.trajectory?.daily_rows?.[0] || null; },

        latestSerpCrawledDate() {
          const raw = this.dossier?.dual_serp?.last_crawled_at;
          if (!raw) return '';
          const m = String(raw).trim().match(/^(\d{4}-\d{2}-\d{2})/);
          if (m) return m[1];
          const dt = new Date(raw);
          return isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 10);
        },

        serpAheadOfMetricsNotice() {
          const serpDate = this.latestSerpCrawledDate();
          if (!serpDate) return '';
          const snapDate = String(this.latestSnapshot()?.snapshot_date || '').slice(0, 10);
          if (!snapDate) return 'SERP crawled ' + serpDate + ' · Metrics pending sync';
          if (serpDate > snapDate) return 'SERP crawled ' + serpDate + ' · Metrics as of ' + snapDate;
          return '';
        },

        chronologicalSnapshots() {
          const dayMap = new Map();
          for (const s of (this.dossier?.trajectory?.daily_rows || [])) {
            const d = s.snapshot_date ? String(s.snapshot_date).slice(0, 10) : '';
            if (d && !dayMap.has(d)) dayMap.set(d, s);
          }
          let days = Array.from(dayMap.values()).sort((a, b) => String(a.snapshot_date).localeCompare(String(b.snapshot_date)));
          if (this.chartTimeframe === '7d') days = days.slice(-7);
          else if (this.chartTimeframe === '15d') days = days.slice(-15);
          else if (this.chartTimeframe === '30d') days = days.slice(-30);
          return days;
        },

        _parseChartVelocity(s) {
          if (!s || s.is_baseline) return null;
          const raw = s.daily_save_velocity;
          if (raw === null || raw === undefined || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) return null;
          const n = Number(raw);
          return Number.isFinite(n) ? n : null;
        },

        computeChartPoints() {
          let snaps = this.chronologicalSnapshots();
          const isVel = this.chartMetric === 'velocity';
          const [width, height, padX, padY] = [800, 180, 40, 30];
          if (!isVel) {
            const firstPosIdx = snaps.findIndex((s) => Number(s?.save_count || 0) > 0);
            if (firstPosIdx > 0 && (snaps.length - firstPosIdx) >= 2) snaps = snaps.slice(firstPosIdx);
            if (snaps.length < 2) return [];
            const values = snaps.map((s) => {
              const v = Number(s?.save_count);
              return Number.isFinite(v) ? Math.max(0, v) : 0;
            });
            const minY = Math.min(...values);
            const maxY = Math.max(...values);
            const rangeY = (maxY - minY) || 1;
            return snaps.map((s, i) => {
              const x = padX + (i / (snaps.length - 1)) * (width - 2 * padX);
              const val = values[i];
              const y = maxY === minY ? (height / 2) : ((height - padY) - ((val - minY) / rangeY) * (height - 2 * padY));
              return { x: Number.isFinite(x) ? Number(x.toFixed(2)) : padX, y: Number.isFinite(y) ? Number(y.toFixed(2)) : 90, snapshot: s, value: val, isUnmeasured: false };
            });
          }
          if (!snaps.length) return [];
          const rawVals = snaps.map((s) => this._parseChartVelocity(s));
          const measured = rawVals.filter((v) => v !== null);
          if (!measured.length) return [];
          const hasNeg = measured.some((v) => v < 0);
          const scaleVals = hasNeg ? [...measured, 0] : measured;
          const minY = Math.min(...scaleVals);
          const maxY = Math.max(...scaleVals);
          const rangeY = (maxY - minY) || 1;
          const toY = (val) => (maxY === minY ? (height / 2) : ((height - padY) - ((val - minY) / rangeY) * (height - 2 * padY)));
          const zeroY = Math.max(padY, Math.min(height - padY, toY(0)));
          const unmeasuredY = hasNeg ? zeroY : (maxY === minY ? (height / 2) : (height - padY));
          return snaps.map((s, i) => {
            const x = snaps.length === 1 ? (width / 2) : (padX + (i / (snaps.length - 1)) * (width - 2 * padX));
            const val = rawVals[i];
            const isUnmeasured = val === null;
            const y = isUnmeasured ? unmeasuredY : toY(val);
            return { x: Number.isFinite(x) ? Number(x.toFixed(2)) : padX, y: Number.isFinite(y) ? Number(y.toFixed(2)) : 90, snapshot: s, value: val, isUnmeasured };
          });
        },

        getChartZeroLineY() {
          if (this.chartMetric !== 'velocity') return null;
          const points = this.computeChartPoints();
          const measured = points.filter((p) => !p.isUnmeasured && typeof p.value === 'number' && Number.isFinite(p.value));
          if (!measured.length || !measured.some((p) => p.value < 0)) return null;
          const vals = [...measured.map((p) => p.value), 0];
          const minY = Math.min(...vals);
          const maxY = Math.max(...vals);
          const raw = maxY === minY ? 90 : (150 - ((0 - minY) / ((maxY - minY) || 1)) * 120);
          return Number(Math.max(30, Math.min(150, raw)).toFixed(2));
        },

        _chartMeasuredRuns(points) {
          const runs = [];
          let cur = [];
          for (const p of points) {
            if (p && !p.isUnmeasured && Number.isFinite(p.x) && Number.isFinite(p.y)) {
              cur.push(p);
            } else if (cur.length > 0) {
              runs.push(cur);
              cur = [];
            }
          }
          if (cur.length > 0) runs.push(cur);
          return runs;
        },

        buildSvgLinePath() {
          const runs = this._chartMeasuredRuns(this.computeChartPoints());
          const segs = [];
          for (const run of runs) {
            if (run.length < 2) continue;
            segs.push(run.map((p, i) => (i === 0 ? 'M ' : 'L ') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' '));
          }
          return segs.join(' ');
        },

        buildSvgAreaPath() {
          const runs = this._chartMeasuredRuns(this.computeChartPoints());
          const zeroY = this.getChartZeroLineY();
          const yStr = Math.max(30, Math.min(150, zeroY !== null ? zeroY : 150)).toFixed(1);
          const segs = [];
          for (const run of runs) {
            if (run.length < 2) continue;
            const line = run.map((p, i) => (i === 0 ? 'M ' : 'L ') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' ');
            segs.push(line + ' L ' + run[run.length - 1].x.toFixed(1) + ' ' + yStr + ' L ' + run[0].x.toFixed(1) + ' ' + yStr + ' Z');
          }
          return segs.join(' ');
        },

        formatChartPointVelocityTooltip(pt) {
          if (!pt) return '';
          if (pt.isUnmeasured) {
            return pt.snapshot?.is_baseline ? 'Baseline — velocity unmeasured' : 'Velocity unmeasured';
          }
          return 'Velocity: ' + this.formatRowVelocity(pt.snapshot);
        },

        isChartPointNegativeVelocity(pt) {
          if (!pt || pt.isUnmeasured) return false;
          return this.isNegativeRowVelocity(pt.snapshot);
        },

        getChartMarkerStyle(pt) {
          if (!pt) return '';
          const pos = 'left:' + ((pt.x / 800) * 100) + '%;top:' + ((pt.y / 180) * 100) + '%;width:9px;height:9px;';
          if (pt.isUnmeasured) {
            return pos + 'background-color:transparent;border:1.5px dashed ' + (this.isDark ? '#94a3b8' : '#64748b') + ';';
          }
          return pos + 'background-color:' + (this.isDark ? '#f8fafc' : '#0f172a') + ';border:1.5px solid ' + (this.isDark ? '#0f172a' : '#ffffff') + ';';
        },

        isHydrationJump(curr, prev) {
          if (!curr) return false;
          if (curr.is_hydration_jump) return true;
          if (!prev) return false;
          const parseNum = (v) => (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '') ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
          const currSaves = parseNum(curr.save_count);
          if (currSaves === null) return false;
          const prevSaves = parseNum(prev.save_count);
          const currRepins = parseNum(curr.repin_count);
          const prevRepins = parseNum(prev.repin_count);
          if (prevSaves === null) return currSaves >= 0;
          if (currSaves <= prevSaves) return false;
          if (prevSaves <= 0 && currSaves > 0) {
            if (prevSaves < 0) return true;
            const currDayMs = Date.parse(String(curr.snapshot_date || '').slice(0, 10));
            const prevDayMs = Date.parse(String(prev.snapshot_date || '').slice(0, 10));
            const elapsedDays = (Number.isFinite(currDayMs) && Number.isFinite(prevDayMs) && currDayMs >= prevDayMs)
              ? Math.round((currDayMs - prevDayMs) / 86400000) : 1;
            if (elapsedDays < 1 || (currRepins !== null && currRepins >= 25)) return true;
            let pinAgeDays = null;
            const createdRaw = this.dossier?.creative?.created_at_pinterest || null;
            if (createdRaw) {
              const createdMs = Date.parse(String(createdRaw));
              if (Number.isFinite(createdMs)) {
                const age = ((Number.isFinite(currDayMs) && createdMs <= currDayMs ? currDayMs : Date.now()) - createdMs) / 86400000;
                if (Number.isFinite(age) && age >= 0) pinAgeDays = age;
              }
            }
            return !(currSaves < 25 || (pinAgeDays !== null && pinAgeDays >= 0 && pinAgeDays <= 14 && currSaves < 50));
          }
          const effCurrRepins = (currRepins !== null && currRepins > 0) ? currRepins : prevRepins;
          if (prevRepins !== null && prevRepins > 0 && effCurrRepins !== null && prevSaves === prevRepins && currSaves > effCurrRepins * 1.35) return true;
          if (prevRepins === 0 && currRepins !== null && currRepins >= 25 && currSaves >= prevSaves * 2.5) return true;
          if (prevSaves > 0 && (currSaves / prevSaves) >= 4.0 && (currSaves - prevSaves) >= 2500) return true;
          return (currSaves - prevSaves) > 2000 && prevSaves < 500 && (currSaves / Math.max(1, prevSaves)) > 20;
        },

        getDayRowKey(day) {
          if (!day) return '';
          if (day.is_intraday_checkpoint && day.snapshot_id) return String(day.snapshot_id);
          const d = day.snapshot_date ? String(day.snapshot_date).slice(0, 10) : '';
          const rec = day.recorded_at || '';
          return rec ? (d + '__' + rec) : (String(day.snapshot_id || '') || d);
        },

        formatSnapshotTime(day) {
          if (!day || !day.recorded_at) return '';
          const str = String(day.recorded_at).trim();
          const isoMatch = str.match(/T([0-9]{2}:[0-9]{2})/);
          if (isoMatch && isoMatch[1] && isoMatch[1] !== '00:00') return isoMatch[1] + ' UTC';
          const parsed = new Date(str);
          if (!isNaN(parsed.getTime())) {
            const hh = String(parsed.getUTCHours()).padStart(2, '0');
            const mm = String(parsed.getUTCMinutes()).padStart(2, '0');
            if (hh !== '00' || mm !== '00') return hh + ':' + mm + ' UTC';
          }
          return '';
        },

        _buildOrderedAuditRows() {
          const rawDays = this.dossier?.trajectory?.daily_rows || [];
          const rowMap = new Map();
          for (const s of rawDays) {
            const key = this.getDayRowKey(s);
            if (key && !rowMap.has(key)) rowMap.set(key, s);
          }
          return Array.from(rowMap.values()).sort((a, b) => {
            const da = a.snapshot_date ? String(a.snapshot_date).slice(0, 10) : '';
            const db = b.snapshot_date ? String(b.snapshot_date).slice(0, 10) : '';
            if (da !== db) return db.localeCompare(da);
            return String(b.recorded_at || '').localeCompare(String(a.recorded_at || ''));
          });
        },

        rebuildDateMapCache() {
          const map = new Map();
          const days = this._buildOrderedAuditRows();
          for (let i = 0; i < days.length; i++) {
            const rowKey = this.getDayRowKey(days[i]);
            const fullDate = days[i].snapshot_date;
            const shortDate = fullDate ? String(fullDate).slice(0, 10) : '';
            const entry = { current: days[i], previous: days[i + 1] || null };
            if (rowKey) map.set(rowKey, entry);
            if (fullDate && !map.has(fullDate)) map.set(fullDate, entry);
            if (shortDate && !map.has(shortDate)) map.set(shortDate, entry);
          }
          this._cachedDateMap = map;
        },

        totalUnfilteredDaysCount() { return this._buildOrderedAuditRows().length || 0; },

        filteredDays() {
          let days = this._buildOrderedAuditRows();
          if (this.selectedKeywordFilter && this.selectedKeywordFilter !== 'ALL') {
            days = days.filter((d) => (d.ranking_keywords || []).some((k) => k.keyword === this.selectedKeywordFilter));
          }
          if (this.chartTimeframe === '7d') return days.slice(0, 7);
          if (this.chartTimeframe === '15d') return days.slice(0, 15);
          if (this.chartTimeframe === '30d') return days.slice(0, 30);
          return days;
        },

        formatAuditLogSummaryCount() {
          const rows = this.filteredDays();
          const uniqueDates = new Set(rows.map((r) => r?.snapshot_date ? String(r.snapshot_date).slice(0, 10) : '').filter(Boolean));
          const calDays = uniqueDates.size || rows.length;
          const extraCheckpoints = Math.max(0, rows.length - calDays);
          if (extraCheckpoints > 0) {
            return calDays + (calDays === 1 ? ' day' : ' days') + ' (' + rows.length + ' snapshots)';
          }
          return calDays + (calDays === 1 ? ' day' : ' days');
        },

        formatDayDelta(day) {
          if (!day || day.is_baseline) return 'Baseline';
          if (!this._cachedDateMap) this.rebuildDateMapCache();
          const rowKey = this.getDayRowKey(day);
          const dStr = day.snapshot_date ? String(day.snapshot_date).slice(0, 10) : '';
          const entry = (rowKey ? this._cachedDateMap?.get(rowKey) : null)
            || this._cachedDateMap?.get(day.snapshot_date)
            || (dStr ? this._cachedDateMap?.get(dStr) : null);
          const prev = entry ? entry.previous : null;
          if (!prev) return 'Baseline';
          if (this.isHydrationJump(day, prev)) return 'Hydrated Baseline';
          const daySaves = day.save_count != null ? Number(day.save_count) : null;
          const prevSaves = prev.save_count != null ? Number(prev.save_count) : null;
          if (daySaves === null || prevSaves === null || !Number.isFinite(daySaves) || !Number.isFinite(prevSaves)) return '—';
          const delta = daySaves - prevSaves;
          const prevDate = prev.snapshot_date ? String(prev.snapshot_date).slice(0, 10) : '';
          let suffix = ' 24h';
          if (dStr && prevDate) {
            if (dStr === prevDate) suffix = ' step';
            else {
              const gapDays = Math.max(1, Math.round((new Date(dStr) - new Date(prevDate)) / 86400000));
              if (gapDays > 1) suffix = ' (' + gapDays + 'd)';
            }
          }
          if (delta > 0) return '+' + this.formatNumber(delta) + suffix;
          if (delta < 0) return this.formatNumber(delta) + suffix;
          return '0' + suffix;
        },

        isPositiveDayDelta(day) { return this.formatDayDelta(day).startsWith('+'); },
        isNegativeDayDelta(day) { return this.formatDayDelta(day).startsWith('-'); },

        _formatVel(day, key) {
          if (!day) return '—';
          if (day.is_baseline) return 'Baseline';
          const raw = day[key];
          if (raw === null || raw === undefined || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) return '—';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatVelocity === 'function') {
            return window.PAE.formatVelocity(raw, '/d');
          }
          const num = Number(raw);
          if (!Number.isFinite(num)) return '—';
          const abs = Math.abs(num);
          const isInt = Number.isInteger(num);
          const disp = isInt ? Math.round(abs) : Number(abs.toFixed(1));
          return disp === 0 ? '0/d' : ((num > 0 ? '+' : '-') + (isInt ? String(disp) : disp.toFixed(1)) + '/d');
        },

        _isPosVel(day, key) { return this._formatVel(day, key).startsWith('+'); },
        _isNegVel(day, key) { return this._formatVel(day, key).startsWith('-'); },

        formatRowVelocity(day) { return this._formatVel(day, 'daily_save_velocity'); },
        isPositiveRowVelocity(day) { return this._isPosVel(day, 'daily_save_velocity'); },
        isNegativeRowVelocity(day) { return this._isNegVel(day, 'daily_save_velocity'); },
        formatRowRepinVelocity(day) { return this._formatVel(day, 'daily_repin_velocity'); },
        isPositiveRowRepinVelocity(day) { return this._isPosVel(day, 'daily_repin_velocity'); },
        isNegativeRowRepinVelocity(day) { return this._isNegVel(day, 'daily_repin_velocity'); },
        getDayDeltaClass(day) { return this.isPositiveDayDelta(day) ? 'px-1.5 py-0.5 pd-pos-pill' : (this.isNegativeDayDelta(day) ? 'px-1.5 py-0.5 pd-neg-pill' : 'pd-m'); },
        getRowVelocityClass(day) { return this.isPositiveRowVelocity(day) ? 'px-1.5 py-0.5 pd-pos-pill' : (this.isNegativeRowVelocity(day) ? 'px-1.5 py-0.5 pd-neg-pill' : 'pd-m'); },
        getRowRepinVelocityClass(day) { return this.isPositiveRowRepinVelocity(day) ? 'px-1.5 py-0.5 pd-pos-pill' : (this.isNegativeRowRepinVelocity(day) ? 'px-1.5 py-0.5 pd-neg-pill' : 'pd-m'); },
        formatRankMoveUp(dayKey, kw) { const d = this.keywordRankMovement(dayKey, kw).delta; return d > 0 ? ('+' + d + ' spots') : 'Re-entered'; },
        formatRankMoveDown(dayKey, kw) { const d = this.keywordRankMovement(dayKey, kw).delta; return d > 0 ? ('-' + d + ' spots') : 'Displaced'; },

        toggleDayExpanded(dateOrKey) { if (dateOrKey) this.expandedDays[dateOrKey] = !this.expandedDays[dateOrKey]; },
        isDayExpanded(dateOrKey) { return Boolean(this.expandedDays[dateOrKey]); },
        collapseAllDays() { this.expandedDays = {}; },

        expandAllDays() {
          const next = {};
          for (const d of this.filteredDays()) {
            const k = this.getDayRowKey(d);
            if (k) next[k] = true;
          }
          this.expandedDays = next;
        },

        filteredKeywordsForDay(day) {
          let list = Array.isArray(day?.ranking_keywords) ? day.ranking_keywords : [];
          if (this.selectedKeywordFilter && this.selectedKeywordFilter !== 'ALL') {
            list = list.filter((k) => k.keyword === this.selectedKeywordFilter);
          }
          return list;
        },

        keywordRankMovement(dayDate, kw) {
          if (!this._cachedDateMap) this.rebuildDateMapCache();
          const entry = this._cachedDateMap?.get(dayDate);
          if (!entry || !entry.previous) return { delta: 0, status: 'steady' };
          const prev = (entry.previous.ranking_keywords || []).find((p) => p.keyword === kw.keyword || (kw.keyword_id && p.keyword_id === kw.keyword_id));
          if (!prev) return { delta: 0, status: 'new' };
          if (this.isKeywordInGrace(kw)) return { delta: 0, status: 'steady' };
          const currDisp = this.isKeywordDisplacedOrUnranked(kw);
          const prevDisp = this.isKeywordDisplacedOrUnranked(prev);
          if (currDisp && prevDisp) return { delta: 0, status: 'steady' };
          if (currDisp && !prevDisp) return { delta: 0, status: 'down' };
          if (!currDisp && prevDisp) return { delta: 0, status: 'up' };
          const currA = this._posRank(kw.rank_position);
          const prevA = this._posRank(prev.rank_position);
          const currRank = currA !== null && prevA !== null ? currA : (currA ?? this._posRank(kw.guest_rank_position));
          const prevRank = currA !== null && prevA !== null ? prevA : (prevA ?? this._posRank(prev.guest_rank_position));
          if (currRank === null || prevRank === null) return { delta: 0, status: 'steady' };
          const diff = prevRank - currRank;
          if (diff > 0) return { delta: diff, status: 'up' };
          if (diff < 0) return { delta: Math.abs(diff), status: 'down' };
          return { delta: 0, status: 'steady' };
        }`;
}
