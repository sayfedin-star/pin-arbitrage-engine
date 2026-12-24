/**
 * Pin Details Client App — Trajectory Chart, Snapshot Ledger & Dual-SERP Rankings Helpers
 * (`src/ui/pin-details/client-ledger.mjs`, <= 430 LOC)
 */

export function getPinDetailsClientLedgerMembers() {
  return `        latestSnapshot() { return this.dossier?.trajectory?.daily_rows?.[0] || null; },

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

        computeChartPoints() {
          let snaps = this.chronologicalSnapshots();
          const isVel = this.chartMetric === 'velocity';
          if (!isVel) {
            const firstPosIdx = snaps.findIndex((s) => Number(s?.save_count || 0) > 0);
            if (firstPosIdx > 0 && (snaps.length - firstPosIdx) >= 2) snaps = snaps.slice(firstPosIdx);
          }
          if (snaps.length < 2) return [];
          const valOf = (s) => {
            const v = Number(isVel ? s?.daily_save_velocity : s?.save_count);
            return Number.isFinite(v) ? (isVel ? v : Math.max(0, v)) : 0;
          };
          const values = snaps.map(valOf);
          const minY = Math.min(...values);
          const maxY = Math.max(...values);
          const rangeY = (maxY - minY) || 1;
          const [width, height, padX, padY] = [800, 180, 40, 30];
          return snaps.map((s, i) => {
            const x = padX + (i / (snaps.length - 1)) * (width - 2 * padX);
            const val = values[i];
            const y = maxY === minY ? (height / 2) : ((height - padY) - ((val - minY) / rangeY) * (height - 2 * padY));
            return { x: Number.isFinite(x) ? Number(x.toFixed(2)) : padX, y: Number.isFinite(y) ? Number(y.toFixed(2)) : 90, snapshot: s, value: val };
          });
        },

        buildSvgLinePath() {
          const points = this.computeChartPoints();
          if (!points.length) return '';
          return points.reduce((acc, p, i) => {
            const pt = (Number.isFinite(p.x) ? p.x.toFixed(1) : '0.0') + ' ' + (Number.isFinite(p.y) ? p.y.toFixed(1) : '90.0');
            return i === 0 ? ('M ' + pt) : (acc + ' L ' + pt);
          }, '');
        },

        buildSvgAreaPath() {
          const points = this.computeChartPoints();
          if (!points.length) return '';
          const lastX = Number.isFinite(points[points.length - 1].x) ? points[points.length - 1].x.toFixed(1) : '0.0';
          const firstX = Number.isFinite(points[0].x) ? points[0].x.toFixed(1) : '0.0';
          return this.buildSvgLinePath() + ' L ' + lastX + ' 150.0 L ' + firstX + ' 150.0 Z';
        },

        isHydrationJump(curr, prev) {
          if (!curr) return false;
          if (curr.is_hydration_jump) return true;
          if (!prev) return false;
          const parseNum = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
          const currSaves = parseNum(curr.save_count);
          if (currSaves === null) return false;
          const prevSaves = parseNum(prev.save_count);
          const currRepins = parseNum(curr.repin_count) ?? 0;
          const prevRepins = parseNum(prev.repin_count) ?? 0;
          if (prevSaves === null) return currSaves >= 0;
          if (currSaves <= prevSaves) return false;
          if (prevSaves <= 0 && currSaves > 0) {
            if (prevSaves < 0) return true;
            const currDayMs = Date.parse(String(curr.snapshot_date || '').slice(0, 10));
            const prevDayMs = Date.parse(String(prev.snapshot_date || '').slice(0, 10));
            const elapsedDays = (Number.isFinite(currDayMs) && Number.isFinite(prevDayMs) && currDayMs >= prevDayMs)
              ? Math.round((currDayMs - prevDayMs) / 86400000) : 1;
            if (elapsedDays < 1 || currRepins >= 25) return true;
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
          const effCurrRepins = currRepins > 0 ? currRepins : prevRepins;
          if (prevRepins > 0 && prevSaves === prevRepins && currSaves > effCurrRepins * 1.35) return true;
          if (prevRepins === 0 && currRepins >= 25 && currSaves >= prevSaves * 2.5) return true;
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

        _formatVel(day, key) {
          if (!day) return '—';
          if (day.is_baseline) return 'Baseline';
          const raw = day[key];
          if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return '—';
          const num = Number(raw);
          if (!Number.isFinite(num)) return '—';
          if (num === 0) return '0/d';
          const fmt = Number.isInteger(num) ? num : num.toFixed(1);
          return (num > 0 ? ('+' + fmt) : String(fmt)) + '/d';
        },

        _isPosVel(day, key) {
          if (!day || day.is_baseline) return false;
          const num = Number(day[key]);
          return Number.isFinite(num) && num > 0;
        },

        formatRowVelocity(day) { return this._formatVel(day, 'daily_save_velocity'); },
        isPositiveRowVelocity(day) { return this._isPosVel(day, 'daily_save_velocity'); },
        formatRowRepinVelocity(day) { return this._formatVel(day, 'daily_repin_velocity'); },
        isPositiveRowRepinVelocity(day) { return this._isPosVel(day, 'daily_repin_velocity'); },

        _posRank(v) {
          if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
          const n = Number(v);
          return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;
        },

        isKeywordInGrace(kw) {
          if (!kw || kw.is_displaced) return false;
          if (String(kw.serp_presence || '').trim().toLowerCase() === 'grace') return true;
          return this._posRank(kw.rank_position) === null && this._posRank(kw.guest_rank_position) === null
            && (this._posRank(kw.last_known_rank) !== null || this._posRank(kw.last_known_guest_rank) !== null);
        },

        formatKeywordGraceLabel(kw) {
          const last = this._posRank(kw?.last_known_rank) ?? this._posRank(kw?.last_known_guest_rank);
          return last !== null ? ('Holding · Last #' + last) : 'Holding';
        },

        isKeywordDisplacedOrUnranked(kw) {
          if (!kw || kw.is_displaced) return true;
          if (this.isKeywordInGrace(kw)) return false;
          return this._posRank(kw.rank_position) === null && this._posRank(kw.guest_rank_position) === null;
        },

        getDisplacedOrigin(kw) {
          if (!kw || !this.isKeywordDisplacedOrUnranked(kw)) return null;
          const o = String(kw.displaced_origin || '').trim().toLowerCase();
          if (o === 'dual' || o === 'auth_only' || o === 'guest_only') return o;
          const hasA = this._posRank(kw.last_known_rank) !== null || this._posRank(kw.best_auth_rank) !== null || Boolean(kw.auth_last_seen_at);
          const hasG = this._posRank(kw.last_known_guest_rank) !== null || this._posRank(kw.best_guest_rank) !== null || Boolean(kw.guest_last_seen_at) || Number(kw.guest_seen_count || 0) > 0;
          return hasA && hasG ? 'dual' : (hasA ? 'auth_only' : (hasG ? 'guest_only' : null));
        },

        formatKeywordWasRank(kw) {
          const a = this._posRank(kw?.last_known_rank);
          const g = this._posRank(kw?.last_known_guest_rank);
          if (a !== null && g !== null) return 'Was Auth #' + a + ' · Guest #' + g;
          if (a !== null) return 'Was Auth #' + a;
          if (g !== null) return 'Was Guest #' + g;
          return '';
        },

        formatAuthRankCell(kw) {
          if (!kw) return '—';
          const a = !kw.is_displaced ? this._posRank(kw.rank_position) : null;
          if (a !== null) return '#' + a;
          const la = this._posRank(kw.last_known_rank);
          if (this.isKeywordInGrace(kw)) return la !== null ? ('Holding · Last #' + la) : (this._posRank(kw.last_known_guest_rank) === null ? 'Holding' : '—');
          return la !== null ? ('Was Auth #' + la) : '—';
        },

        formatGuestRankCell(kw) {
          if (!kw) return '—';
          const g = !kw.is_displaced ? this._posRank(kw.guest_rank_position) : null;
          if (g !== null) return '#' + g;
          const lg = this._posRank(kw.last_known_guest_rank);
          if (this.isKeywordInGrace(kw)) return lg !== null ? ('Holding · Last #' + lg) : '—';
          return lg !== null ? ('Was Guest #' + lg) : '—';
        },

        formatKeywordRankBadge(kw) {
          if (!kw) return 'Vault';
          if (this.isKeywordInGrace(kw)) return this.formatKeywordGraceLabel(kw);
          if (this.isKeywordDisplacedOrUnranked(kw)) {
            return this.formatKeywordWasRank(kw) || this.formatSerpPresenceLabel(kw);
          }
          const a = this._posRank(kw.rank_position);
          const g = this._posRank(kw.guest_rank_position);
          if (a !== null && g !== null) return 'Auth #' + a + ' · Guest #' + g;
          if (a !== null) return 'Auth #' + a;
          if (g !== null) return 'Guest #' + g;
          return this.formatSerpPresenceLabel(kw);
        },

        formatSerpPresenceLabel(kw) {
          if (this.isKeywordInGrace(kw)) return 'Holding';
          if (this.isKeywordDisplacedOrUnranked(kw)) {
            const o = this.getDisplacedOrigin(kw);
            if (o === 'dual') return 'Vault · Dual';
            if (o === 'auth_only') return 'Vault · Auth';
            if (o === 'guest_only') return 'Vault · Guest';
            return 'Vault';
          }
          const a = this._posRank(kw?.rank_position);
          const g = this._posRank(kw?.guest_rank_position);
          if (a !== null && g !== null) return 'Dual';
          if (a !== null) return 'Auth';
          if (g !== null) return 'Guest';
          return 'Vault';
        },

        getSerpPresenceTooltip(kw) {
          if (!kw) return '';
          if (this.isKeywordInGrace(kw)) return this.formatKeywordGraceLabel(kw) + ' (holding in active SERP before vaulting)';
          const lbl = this.formatSerpPresenceLabel(kw);
          if (this.isKeywordDisplacedOrUnranked(kw)) {
            const was = this.formatKeywordWasRank(kw);
            return was ? (lbl + ' · ' + was) : (lbl + ' (displaced from live SERP)');
          }
          return lbl + ' SERP · ' + this.formatKeywordRankBadge(kw);
        },

        getSerpPresenceClass(kw) {
          if (this.isKeywordInGrace(kw)) {
            return 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-400 dark:border-amber-800';
          }
          if (this.isKeywordDisplacedOrUnranked(kw)) {
            return 'bg-white text-slate-500 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700';
          }
          if (this._posRank(kw?.rank_position) !== null && this._posRank(kw?.guest_rank_position) !== null) {
            return 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100';
          }
          return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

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
        },

        getKeywordTierLabel(kw) {
          if (this.isKeywordDisplacedOrUnranked(kw)) return this.formatSerpPresenceLabel(kw);
          const a = this._posRank(kw?.rank_position);
          const g = this._posRank(kw?.guest_rank_position);
          const r = a !== null && g !== null ? Math.min(a, g) : (a ?? g);
          if (r === null) return this.formatSerpPresenceLabel(kw);
          if (r <= 3) return 'Top 3';
          if (r <= 10) return 'Top 10';
          if (r <= 50) return 'Ranks 11-50';
          if (r <= 100) return 'Ranks 51-100';
          return 'SERP';
        },

        getKeywordTierClass(kw) {
          if (this.isKeywordInGrace(kw)) return 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-400 dark:border-amber-800';
          if (this.isKeywordDisplacedOrUnranked(kw)) return 'bg-white text-slate-500 border border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700';
          return 'bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        getFilteredKeywordsPortfolio() {
          let list = this.dossier?.dual_serp?.ranking_keywords || [];
          if (this.searchKeywordInput && this.searchKeywordInput.trim()) {
            const q = this.searchKeywordInput.trim().toLowerCase();
            list = list.filter((k) => (k.keyword || '').toLowerCase().includes(q));
          }
          return list;
        }`;
}
