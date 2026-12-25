/**
 * Pin Details Client App — Tab 3 SERP Presence, Grace/Vault Delegation, Portfolio Filtering,
 * Pagination, Collapsible Daily Dual-SERP History & Left-Rail Quick Jump
 * (`src/ui/pin-details/client-rankings.mjs`, <= 260 LOC)
 */

export function getPinDetailsClientRankingsMembers() {
  return `        serpPresenceFilter: 'all',
        serpKeywordsPage: 1,
        serpKeywordsPageSize: 25,
        serpPresenceChips: [['all', 'All'], ['active', 'Active'], ['holding', 'Holding'], ['vault', 'Vault']],
        dailySerpHistoryOpen: false,
        dailySerpDateFilter: 'ALL',
        dailySerpHistoryPage: 1,
        dailySerpHistoryPageSize: 25,

        _posRank(v) {
          if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
          const n = Number(v);
          return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;
        },

        _isUnresolvedGuestRow(kw) {
          if (!kw) return false;
          return String(kw.serp_presence || '').trim().toLowerCase() === 'guest_unresolved' || Boolean(kw.is_unresolved_guest);
        },

        isKeywordInGrace(kw) {
          if (!kw || kw.is_displaced || kw.is_newborn_only) return false;
          if (this._posRank(kw.rank_position) !== null || this._posRank(kw.guest_rank_position) !== null) return false;
          const pres = String(kw.serp_presence || '').trim().toLowerCase();
          const hasExplicitGrace = pres === 'grace' || this._isUnresolvedGuestRow(kw);
          const hasLast = this._posRank(kw.last_known_rank) !== null || this._posRank(kw.last_known_guest_rank) !== null;
          if (!hasExplicitGrace && !hasLast) return false;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.isPinInGrace === 'function') {
            return window.PAE.isPinInGrace(kw);
          }
          return pres !== 'displaced';
        },

        formatKeywordGraceLabel(kw) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatGraceLabel === 'function') {
            return window.PAE.formatGraceLabel(kw);
          }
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
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatVaultRankSummary === 'function') {
            return window.PAE.formatVaultRankSummary(kw);
          }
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
          if (this.isKeywordInGrace(kw)) {
            if (la !== null) return 'Holding · Last #' + la;
            return (this._posRank(kw.last_known_guest_rank) === null && !this._isUnresolvedGuestRow(kw)) ? 'Holding' : '—';
          }
          return la !== null ? ('Was Auth #' + la) : '—';
        },

        formatGuestRankCell(kw) {
          if (!kw) return '—';
          const g = !kw.is_displaced ? this._posRank(kw.guest_rank_position) : null;
          if (g !== null) return '#' + g;
          const lg = this._posRank(kw.last_known_guest_rank);
          if (this.isKeywordInGrace(kw)) {
            if (lg !== null) return 'Holding · Last #' + lg;
            return (this._posRank(kw.last_known_rank) === null && this._isUnresolvedGuestRow(kw)) ? 'Holding' : '—';
          }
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
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatDisplacedOriginLabel === 'function') {
              return window.PAE.formatDisplacedOriginLabel(o ? { ...kw, displaced_origin: o } : kw);
            }
            if (o === 'dual') return 'Vault · Dual';
            if (o === 'auth_only') return 'Vault · Auth';
            if (o === 'guest_only') return 'Vault · Guest';
            return 'Vault';
          }
          const pres = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getPinSerpPresence === 'function')
            ? window.PAE.getPinSerpPresence(kw)
            : null;
          if (pres === 'dual') return 'Dual';
          if (pres === 'auth_only') return 'Auth';
          if (pres === 'guest_only') return 'Guest';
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
            return 'pd-hold bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-400 dark:border-amber-800';
          }
          if (this.isKeywordDisplacedOrUnranked(kw)) {
            return 'bg-white text-slate-500 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700';
          }
          if (this._posRank(kw?.rank_position) !== null && this._posRank(kw?.guest_rank_position) !== null) {
            return 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100';
          }
          return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        getKeywordTierLabel(kw) {
          if (this.isKeywordInGrace(kw)) return 'Holding';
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
          if (this.isKeywordInGrace(kw)) return 'pd-hold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-400 dark:border-amber-800';
          if (this.isKeywordDisplacedOrUnranked(kw)) return 'bg-white text-slate-500 border border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700';
          return 'bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        getSerpPresenceCounts() {
          const list = Array.isArray(this.dossier?.dual_serp?.ranking_keywords) ? this.dossier.dual_serp.ranking_keywords : [];
          if (list.length > 0) {
            let active = 0; let holding = 0; let displaced = 0;
            for (const kw of list) {
              if (this.isKeywordInGrace(kw)) holding += 1;
              else if (this.isKeywordDisplacedOrUnranked(kw)) displaced += 1;
              else active += 1;
            }
            return { all: list.length, active, holding, displaced };
          }
          const ds = this.dossier?.dual_serp || {};
          const active = Number(ds.active_count || 0);
          const displaced = Number(ds.displaced_count || 0);
          return { all: active + displaced, active, holding: 0, displaced };
        },

        getSerpPresenceChipCount(key) {
          const c = this.getSerpPresenceCounts();
          if (key === 'active') return c.active;
          if (key === 'holding') return c.holding;
          if (key === 'vault') return c.displaced;
          return c.all;
        },

        getSerpFootprintSummary() {
          const c = this.getSerpPresenceCounts();
          return c.holding > 0
            ? ('Active: ' + c.active + ' · Holding: ' + c.holding + ' · Displaced: ' + c.displaced)
            : ('Active: ' + c.active + ' · Displaced: ' + c.displaced);
        },

        setSerpPresenceFilter(mode) {
          this.serpPresenceFilter = (mode === 'active' || mode === 'holding' || mode === 'vault') ? mode : 'all';
          this.serpKeywordsPage = 1;
        },

        onSerpSearchInput() { this.serpKeywordsPage = 1; },
        onSerpPageSizeChange() { this.serpKeywordsPage = 1; },

        getFilteredKeywordsPortfolio() {
          let list = Array.isArray(this.dossier?.dual_serp?.ranking_keywords) ? this.dossier.dual_serp.ranking_keywords : [];
          const pf = String(this.serpPresenceFilter || 'all');
          if (pf === 'active') list = list.filter((k) => !this.isKeywordInGrace(k) && !this.isKeywordDisplacedOrUnranked(k));
          else if (pf === 'holding') list = list.filter((k) => this.isKeywordInGrace(k));
          else if (pf === 'vault') list = list.filter((k) => this.isKeywordDisplacedOrUnranked(k));
          if (this.searchKeywordInput && this.searchKeywordInput.trim()) {
            const q = this.searchKeywordInput.trim().toLowerCase();
            list = list.filter((k) => (k.keyword || '').toLowerCase().includes(q));
          }
          return list;
        },

        _getSerpPageSizeNum(total) {
          if (String(this.serpKeywordsPageSize) === 'all' || Number(this.serpKeywordsPageSize) <= 0) return Math.max(1, total);
          return Math.max(1, Number(this.serpKeywordsPageSize) || 25);
        },

        getSerpKeywordsTotalPages() {
          const total = this.getFilteredKeywordsPortfolio().length;
          return Math.max(1, Math.ceil(total / this._getSerpPageSizeNum(total)));
        },

        getSerpKeywordsSafePage() {
          return Math.min(Math.max(1, Math.trunc(Number(this.serpKeywordsPage) || 1)), this.getSerpKeywordsTotalPages());
        },

        getPaginatedKeywordsPortfolio() {
          const all = this.getFilteredKeywordsPortfolio();
          if (!all.length) return [];
          const ps = this._getSerpPageSizeNum(all.length);
          const page = this.getSerpKeywordsSafePage();
          return all.slice((page - 1) * ps, page * ps);
        },

        getSerpKeywordsPageSummary() {
          const total = this.getFilteredKeywordsPortfolio().length;
          if (!total) return 'Showing 0 of 0 keywords';
          const ps = this._getSerpPageSizeNum(total);
          const page = this.getSerpKeywordsSafePage();
          return 'Showing ' + ((page - 1) * ps + 1) + '–' + Math.min(total, page * ps) + ' of ' + this.formatNumber(total) + ' keywords';
        },

        prevSerpKeywordsPage() { this.serpKeywordsPage = Math.max(1, this.getSerpKeywordsSafePage() - 1); },
        nextSerpKeywordsPage() { this.serpKeywordsPage = Math.min(this.getSerpKeywordsTotalPages(), this.getSerpKeywordsSafePage() + 1); },

        getDailySerpDateOptions() {
          const rows = Array.isArray(this.dossier?.dual_serp?.daily_serp_history) ? this.dossier.dual_serp.daily_serp_history : [];
          const counts = new Map();
          for (const r of rows) {
            const d = String(r?.recorded_date || '').slice(0, 10);
            if (d) counts.set(d, (counts.get(d) || 0) + 1);
          }
          return Array.from(counts.entries())
            .sort((a, b) => b[0].localeCompare(a[0]))
            .map(([date, count]) => ({ date, count }));
        },

        formatDailySerpSummary() {
          const rows = Array.isArray(this.dossier?.dual_serp?.daily_serp_history) ? this.dossier.dual_serp.daily_serp_history : [];
          if (!rows.length) return '0 entries';
          const opts = this.getDailySerpDateOptions();
          const eLbl = this.formatNumber(rows.length) + (rows.length === 1 ? ' entry' : ' entries');
          if (!opts.length) return eLbl;
          return eLbl + ' · ' + opts.length + (opts.length === 1 ? ' date' : ' dates') + ' · Latest ' + opts[0].date;
        },

        onDailySerpDateFilterChange() { this.dailySerpHistoryPage = 1; },

        getFilteredDailySerpHistory() {
          const rows = Array.isArray(this.dossier?.dual_serp?.daily_serp_history) ? this.dossier.dual_serp.daily_serp_history : [];
          const df = String(this.dailySerpDateFilter || 'ALL');
          if (!df || df === 'ALL') return rows;
          return rows.filter((r) => String(r?.recorded_date || '').slice(0, 10) === df);
        },

        getDailySerpTotalPages() {
          const total = this.getFilteredDailySerpHistory().length;
          const ps = Math.max(1, Number(this.dailySerpHistoryPageSize) || 25);
          return Math.max(1, Math.ceil(total / ps));
        },

        getDailySerpSafePage() {
          return Math.min(Math.max(1, Math.trunc(Number(this.dailySerpHistoryPage) || 1)), this.getDailySerpTotalPages());
        },

        getPaginatedDailySerpHistory() {
          const all = this.getFilteredDailySerpHistory();
          if (!all.length) return [];
          const ps = Math.max(1, Number(this.dailySerpHistoryPageSize) || 25);
          const page = this.getDailySerpSafePage();
          return all.slice((page - 1) * ps, page * ps);
        },

        getDailySerpPageSummary() {
          const total = this.getFilteredDailySerpHistory().length;
          if (!total) return 'Showing 0 of 0 entries';
          const ps = Math.max(1, Number(this.dailySerpHistoryPageSize) || 25);
          const page = this.getDailySerpSafePage();
          return 'Showing ' + ((page - 1) * ps + 1) + '–' + Math.min(total, page * ps) + ' of ' + this.formatNumber(total) + ' entries';
        },

        prevDailySerpPage() { this.dailySerpHistoryPage = Math.max(1, this.getDailySerpSafePage() - 1); },
        nextDailySerpPage() { this.dailySerpHistoryPage = Math.min(this.getDailySerpTotalPages(), this.getDailySerpSafePage() + 1); },

        jumpToSerpRankingsTab() {
          this.activeTab = 'rankings';
          const scroll = () => {
            if (typeof document === 'undefined') return;
            const el = document.getElementById('pin-tab-rankings');
            if (el && typeof el.scrollIntoView === 'function') {
              el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          };
          if (typeof this.$nextTick === 'function') this.$nextTick(scroll);
          else scroll();
        }`;
}
