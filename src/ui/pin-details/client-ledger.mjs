/**
 * Pin Details Client App — Trajectory Chart, Snapshot Ledger & SERP Rankings Helpers
 * (`src/ui/pin-details/client-ledger.mjs`)
 */

export function getPinDetailsClientLedgerMembers() {
  return `        latestSnapshot() {
          return this.dossier?.snapshots?.[0] || null;
        },

        chronologicalSnapshots() {
          const rawDays = (this.dossier?.daily_trajectory && this.dossier.daily_trajectory.length > 0)
            ? this.dossier.daily_trajectory
            : (this.dossier?.snapshots || []);
          const dayMap = new Map();
          for (const s of rawDays) {
            const d = s.snapshot_date ? String(s.snapshot_date).slice(0, 10) : '';
            if (d && !dayMap.has(d)) dayMap.set(d, s);
          }
          let days = Array.from(dayMap.values()).sort((a, b) => String(a.snapshot_date).localeCompare(String(b.snapshot_date)));
          if (this.chartTimeframe === '7d') days = days.slice(-7);
          else if (this.chartTimeframe === '15d') days = days.slice(-15);
          else if (this.chartTimeframe === '30d') days = days.slice(-30);
          return days;
        },

        computeChartPoints() {
          let snaps = this.chronologicalSnapshots();
          const isVel = this.chartMetric === 'velocity';
          if (!isVel) {
            const firstPosIdx = snaps.findIndex((s) => Number(s?.save_count || 0) > 0);
            if (firstPosIdx > 0 && (snaps.length - firstPosIdx) >= 2) {
              snaps = snaps.slice(firstPosIdx);
            }
          }
          if (snaps.length < 2) return [];

          const values = snaps.map((s) => {
            if (isVel) {
              const v = Number(s?.daily_save_velocity);
              return Number.isFinite(v) ? v : 0;
            }
            const rawVal = Number(s?.save_count);
            return Number.isFinite(rawVal) ? Math.max(0, rawVal) : 0;
          });
          const minY = Math.min(...values);
          const maxY = Math.max(...values);
          const rangeY = (maxY - minY) || 1;
          const width = 800;
          const height = 180;
          const padX = 40;
          const padY = 30;

          return snaps.map((s, i) => {
            const x = padX + (i / (snaps.length - 1)) * (width - 2 * padX);
            const rawVal = isVel ? Number(s?.daily_save_velocity) : Number(s?.save_count);
            const val = Number.isFinite(rawVal) ? (isVel ? rawVal : Math.max(0, rawVal)) : 0;
            const y = (maxY === minY)
              ? (height / 2)
              : ((height - padY) - ((val - minY) / rangeY) * (height - 2 * padY));
            return {
              x: Number.isFinite(x) ? Number(x.toFixed(2)) : padX,
              y: Number.isFinite(y) ? Number(y.toFixed(2)) : 90,
              snapshot: s,
              value: val
            };
          });
        },

        buildSvgLinePath() {
          const points = this.computeChartPoints();
          if (!points.length) return '';
          return points.reduce((acc, p, i) => {
            const xStr = Number.isFinite(p.x) ? p.x.toFixed(1) : '0.0';
            const yStr = Number.isFinite(p.y) ? p.y.toFixed(1) : '90.0';
            return i === 0 ? ('M ' + xStr + ' ' + yStr) : (acc + ' L ' + xStr + ' ' + yStr);
          }, '');
        },

        buildSvgAreaPath() {
          const points = this.computeChartPoints();
          if (!points.length) return '';
          const lineD = this.buildSvgLinePath();
          const lastPoint = points[points.length - 1];
          const firstPoint = points[0];
          const bottomY = 150;
          const lastX = Number.isFinite(lastPoint.x) ? lastPoint.x.toFixed(1) : '0.0';
          const firstX = Number.isFinite(firstPoint.x) ? firstPoint.x.toFixed(1) : '0.0';
          return lineD + ' L ' + lastX + ' ' + bottomY.toFixed(1) + ' L ' + firstX + ' ' + bottomY.toFixed(1) + ' Z';
        },

        computeDelta(currentIdx, field = 'save_count') {
          return this.computeDeltaUnified(currentIdx, field);
        },

        isHydrationJump(curr, prev) {
          if (!curr) return false;
          if (curr.is_hydration_jump || curr.isHydrationJump) return true;
          if (!prev) return false;

          const parseNum = (v) => {
            if (v === null || v === undefined || v === '') return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const currSaves = parseNum(curr.save_count);
          if (currSaves === null) return false;
          const prevSaves = parseNum(prev.save_count);
          const currRepins = parseNum(curr.repin_count) ?? 0;
          const prevRepins = parseNum(prev.repin_count) ?? 0;

          if (prevSaves === null || prev.is_hydrated === false) return currSaves >= 0;
          if (currSaves <= prevSaves) return false;

          if (prevSaves <= 0 && currSaves > 0) {
            if (prevSaves < 0 || prev.is_hydrated !== true) return true;
            const currDayStr = String(curr.snapshot_date || curr.recorded_date || '').slice(0, 10);
            const prevDayStr = String(prev.snapshot_date || prev.recorded_date || '').slice(0, 10);
            const currDayMs = Date.parse(currDayStr);
            const prevDayMs = Date.parse(prevDayStr);
            const elapsedDays = (Number.isFinite(currDayMs) && Number.isFinite(prevDayMs) && currDayMs >= prevDayMs)
              ? Math.round((currDayMs - prevDayMs) / 86400000)
              : 1;
            if (elapsedDays < 1 || currRepins >= 25) return true;

            let pinAgeDays = null;
            const createdRaw = curr.created_at_pinterest || prev.created_at_pinterest || this.dossier?.creative?.created_at_pinterest || this.dossier?.creative?.created_at || null;
            if (createdRaw) {
              const createdMs = Date.parse(String(createdRaw));
              if (Number.isFinite(createdMs)) {
                const refMs = Number.isFinite(currDayMs) && createdMs <= currDayMs ? currDayMs : Date.now();
                const age = (refMs - createdMs) / 86400000;
                if (Number.isFinite(age) && age >= 0) pinAgeDays = age;
              }
            }
            const isOrganic = currSaves < 25 || (pinAgeDays !== null && pinAgeDays >= 0 && pinAgeDays <= 14 && currSaves < 50);
            return !isOrganic;
          }

          const effCurrRepins = currRepins > 0 ? currRepins : prevRepins;
          if (prevRepins > 0 && prevSaves === prevRepins && currSaves > effCurrRepins * 1.35) return true;
          if (prevRepins === 0 && currRepins >= 25 && currSaves >= prevSaves * 2.5) return true;
          if (prevSaves > 0 && (currSaves / prevSaves) >= 4.0 && (currSaves - prevSaves) >= 2500) return true;
          const rawDelta = currSaves - prevSaves;
          if (rawDelta > 2000 && prevSaves < 500 && (currSaves / Math.max(1, prevSaves)) > 20) return true;
          return false;
        },

        computeDeltaUnified(currentIdxOrCurr, fieldOrPrev = 'save_count') {
          let curr = null;
          let prev = null;
          let field = 'save_count';

          if (typeof currentIdxOrCurr === 'object' && currentIdxOrCurr !== null) {
            curr = currentIdxOrCurr;
            prev = (typeof fieldOrPrev === 'object' && fieldOrPrev !== null) ? fieldOrPrev : null;
          } else {
            const currentIdx = typeof currentIdxOrCurr === 'number' ? currentIdxOrCurr : 0;
            field = typeof fieldOrPrev === 'string' ? fieldOrPrev : 'save_count';
            const snaps = this.dossier?.snapshots || [];
            const traj = this.dossier?.daily_trajectory || [];
            const list = (traj.length > 0) ? traj : snaps;
            if (list.length > currentIdx) curr = list[currentIdx];
            if (list.length > currentIdx + 1) prev = list[currentIdx + 1];
          }

          if (!curr || !prev) return 0;
          if (field === 'save_count' && this.isHydrationJump(curr, prev)) return null;
          if (curr[field] === null || curr[field] === undefined || prev[field] === null || prev[field] === undefined) return null;
          const currVal = Number(curr[field]);
          const prevVal = Number(prev[field]);
          if (!Number.isFinite(currVal) || !Number.isFinite(prevVal)) return null;
          return currVal - prevVal;
        },

        getDayRowKey(day) {
          if (!day) return '';
          if (day.row_key) return String(day.row_key);
          if (day.is_intraday_checkpoint && day.snapshot_id) return String(day.snapshot_id);
          const d = day.snapshot_date ? String(day.snapshot_date).slice(0, 10) : '';
          const rec = day.recorded_at || day.updated_at || day.crawled_at || '';
          return rec ? (d + '__' + rec) : d;
        },

        formatSnapshotTime(day) {
          if (!day) return '';
          const rawTs = day.recorded_at || day.updated_at || day.crawled_at;
          if (!rawTs) return '';
          const str = String(rawTs).trim();
          const isoMatch = str.match(/T([0-9]{2}:[0-9]{2})/);
          if (isoMatch && isoMatch[1] && isoMatch[1] !== '00:00') return isoMatch[1] + ' UTC';
          const spaceMatch = str.match(/ ([0-9]{2}:[0-9]{2})/);
          if (spaceMatch && spaceMatch[1] && spaceMatch[1] !== '00:00') return spaceMatch[1] + ' UTC';
          const parsed = new Date(str);
          if (!isNaN(parsed.getTime())) {
            const hh = String(parsed.getUTCHours()).padStart(2, '0');
            const mm = String(parsed.getUTCMinutes()).padStart(2, '0');
            if (hh !== '00' || mm !== '00') return hh + ':' + mm + ' UTC';
          }
          return '';
        },

        _buildOrderedAuditRows() {
          const rawDays = (this.dossier?.daily_trajectory && this.dossier.daily_trajectory.length > 0)
            ? this.dossier.daily_trajectory
            : (this.dossier?.snapshots || []);
          const rowMap = new Map();
          for (const s of rawDays) {
            const key = this.getDayRowKey(s);
            if (key && !rowMap.has(key)) rowMap.set(key, s);
          }
          return Array.from(rowMap.values()).sort((a, b) => {
            const da = a.snapshot_date ? String(a.snapshot_date).slice(0, 10) : '';
            const db = b.snapshot_date ? String(b.snapshot_date).slice(0, 10) : '';
            if (da !== db) return db.localeCompare(da);
            const ta = String(a.recorded_at || a.updated_at || '');
            const tb = String(b.recorded_at || b.updated_at || '');
            return tb.localeCompare(ta);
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

        totalUnfilteredDaysCount() {
          return this._buildOrderedAuditRows().length || 0;
        },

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
          if (!day) return 'Baseline';
          if (!this._cachedDateMap) this.rebuildDateMapCache();
          const rowKey = this.getDayRowKey(day);
          const dStr = day.snapshot_date ? String(day.snapshot_date).slice(0, 10) : '';
          const entry = (rowKey ? this._cachedDateMap?.get(rowKey) : null)
            || this._cachedDateMap?.get(day.snapshot_date)
            || (dStr ? this._cachedDateMap?.get(dStr) : null);
          const prev = entry ? entry.previous : null;
          if (!prev) return 'Baseline';
          if (this.isHydrationJump(day, prev)) return 'Hydrated Baseline';

          const parseSave = (v) => {
            if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const daySaves = parseSave(day.save_count);
          const prevSaves = parseSave(prev.save_count);
          if (daySaves === null || prevSaves === null) return '—';
          const delta = daySaves - prevSaves;
          const prevDate = prev.snapshot_date ? String(prev.snapshot_date).slice(0, 10) : '';
          let suffix = ' 24h';
          if (dStr && prevDate) {
            if (dStr === prevDate) {
              suffix = ' step';
            } else {
              const gapDays = Math.max(1, Math.round((new Date(dStr) - new Date(prevDate)) / 86400000));
              if (gapDays > 1) suffix = ' (' + gapDays + 'd)';
            }
          }
          if (delta > 0) return '+' + this.formatNumber(delta) + suffix;
          if (delta < 0) return this.formatNumber(delta) + suffix;
          return '0' + suffix;
        },

        isPositiveDayDelta(day) {
          return this.formatDayDelta(day).startsWith('+');
        },

        formatRowVelocity(day) {
          if (!day) return '—';
          if (day.is_baseline) return 'Baseline';
          const raw = day.daily_save_velocity;
          if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return '—';
          const num = Number(raw);
          if (!Number.isFinite(num)) return '—';
          if (num === 0) return '0/d';
          const fmt = Number.isInteger(num) ? num : num.toFixed(1);
          return (num > 0 ? ('+' + fmt) : String(fmt)) + '/d';
        },

        isPositiveRowVelocity(day) {
          if (!day || day.is_baseline) return false;
          const num = Number(day.daily_save_velocity);
          return Number.isFinite(num) && num > 0;
        },

        isKeywordDisplacedOrUnranked(kw) {
          if (!kw) return true;
          if (kw.is_displaced) return true;
          return !(Number(kw.live_serp_rank || kw.rank) > 0);
        },

        formatKeywordRankBadge(kw, isAccordion = false) {
          if (!kw) return isAccordion ? '#?' : 'Vault #?';
          if (this.isKeywordDisplacedOrUnranked(kw)) {
            const vaultRank = kw.vault_rank || kw.last_known_rank || kw.rank || '?';
            return 'Vault #' + vaultRank;
          }
          const rank = kw.live_serp_rank || kw.rank;
          return isAccordion ? ('#' + rank) : ('SERP #' + rank);
        },

        toggleDayExpanded(dateOrKey) {
          if (!dateOrKey) return;
          this.expandedDays[dateOrKey] = !this.expandedDays[dateOrKey];
        },

        isDayExpanded(dateOrKey) {
          return Boolean(this.expandedDays[dateOrKey]);
        },

        expandAllDays() {
          const next = {};
          for (const d of this.filteredDays()) {
            const k = this.getDayRowKey(d);
            if (k) next[k] = true;
          }
          this.expandedDays = next;
        },

        collapseAllDays() {
          this.expandedDays = {};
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
          if (kw.is_displaced && prev.is_displaced) return { delta: 0, status: 'steady' };
          if (kw.is_displaced && !prev.is_displaced) return { delta: 0, status: 'down' };
          if (!kw.is_displaced && prev.is_displaced) return { delta: 0, status: 'up' };
          const currRank = Number(kw.live_serp_rank || kw.rank || 999);
          const prevRank = Number(prev.live_serp_rank || prev.rank || 999);
          const diff = prevRank - currRank;
          if (diff > 0) return { delta: diff, status: 'up' };
          if (diff < 0) return { delta: Math.abs(diff), status: 'down' };
          return { delta: 0, status: 'steady' };
        },

        getKeywordTierLabel(kw) {
          if (kw.is_displaced) return 'Displaced Vault';
          const r = Number(kw.live_serp_rank || kw.rank || 999);
          if (r <= 3) return 'Top 3';
          if (r <= 10) return 'Top 10';
          if (r <= 50) return 'Ranks 11-50';
          if (r <= 100) return 'Ranks 51-100';
          return 'Vault';
        },

        getKeywordTierClass(kw) {
          if (kw.is_displaced) {
            return 'bg-white text-slate-500 border border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700';
          }
          return 'bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        getFilteredKeywordsPortfolio() {
          let list = this.dossier?.pillar_2_keywords_context?.ranking_keywords || [];
          if (this.searchKeywordInput && this.searchKeywordInput.trim()) {
            const q = this.searchKeywordInput.trim().toLowerCase();
            list = list.filter((k) => (k.keyword || '').toLowerCase().includes(q));
          }
          return list;
        }`;
}
