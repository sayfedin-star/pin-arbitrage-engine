/**
 * src/ui/watchlist/watchlist-client-app.mjs
 *
 * V6 Calm Slate Alpine.js client controller assembler for `/watchlist` (`< 460 LOC`).
 * Composes single-item actions (`./watchlist-client-actions.mjs`) and bulk/selection
 * operations (`./watchlist-client-bulk.mjs`) into the single `watchlist` client asset bundle.
 */

import { getWatchlistClientActionsJs } from './watchlist-client-actions.mjs';
import { getWatchlistClientBulkJs } from './watchlist-client-bulk.mjs';

export function getWatchlistClientAppJs() {
  return `
window.watchlistApp = function watchlistApp() {
  const boot = window.__PAE_PAGE_DATA__ || window.__PAE_PAGE_BOOTSTRAP__ || {};
  const tabMap = { creator: 'creator', creators: 'creator', domain: 'domain', domains: 'domain', pin: 'pin', pins: 'pin' };
  let rawTab = String(boot.initialTab || '').trim().toLowerCase();
  try {
    const qsTab = new URLSearchParams(window.location.search).get('tab');
    if (qsTab) rawTab = String(qsTab).trim().toLowerCase();
  } catch (_) {}
  const initTab = tabMap[rawTab] || 'creator';
  const TAG_TOKEN_RE = /(?:^|[\\s,;(])#([a-z0-9][a-z0-9_-]{0,31})(?=$|[\\s,;.)!?])/gi;

  return {
    ...window.PAE.createStudioBaseMethods({
      defaultColorFallback: '#64748b',
      decodeMethodNames: ['decodeTitle'],
      refreshIconsMethodName: 'refreshIcons',
      compactVelocityPill: true,
      onToggleTheme() { this.refreshIcons(); }
    }),
    ...window.PAE.createVisualFeedMixin({ toastMethodName: 'showToast' }),
    isDark: false,
    isSidebarCollapsed: false,
    isMobileMenuOpen: false,

    activeTab: initTab,
    isLoading: false,
    errorMessage: '',

    items: [],
    counts: { all: 0, creator: 0, domain: 0, pin: 0 },
    watchedDomains: [],
    searchQuery: '',

    creatorSegment: 'all',
    creatorActivityFilter: 'all',
    creatorTagFilter: 'all',
    creatorSortBy: 'monthly_reach',
    creatorSortDir: 'desc',
    creatorPage: 1,
    creatorPageSize: 10,
    domainPage: 1,
    domainPageSize: 10,
    pinPage: 1,
    pinPageSize: 10,
    showExactNumbers: false,
    openMenuKey: '',

    selectedCreatorIds: [],
    selectedDomainIds: [],
    selectedPinIds: [],
    isBulkBusy: false,

    showAddCreatorModal: false,
    newCreatorInput: '',
    newCreatorMode: 'metrics_only',
    newCreatorNotes: '',
    isSubmittingCreator: false,

    showAddDomainModal: false,
    newDomainInput: '',
    newDomainNotes: '',
    isSubmittingDomain: false,

    showEditNotesModal: false,
    editNotesTarget: null,
    editNotesDraft: '',
    isSavingNotes: false,

    showBulkTagModal: false,
    bulkTagInput: '',

    togglingModeIds: {},
    togglingPauseIds: {},
    syncingCreatorKeys: {},
    extractingPinKeys: {},
    isBulkExtractingPins: false,
    watchlistPinsAutoRelatedEnabled: false,
    watchlistPinsRelatedLimit: 30,
    isSavingPinsAutoRelated: false,
    removingIds: {},
    isImportingFromRadar: false,

    showPinCampaignModal: false,
    pinCampaignTarget: null,
    workspaceFolders: [],
    pinCampaignFoldersLoading: false,
    pinCampaignBusy: false,
    _hasInitialized: false,

    async init() {
      if (this._hasInitialized) return;
      this._hasInitialized = true;
      this.isDark = typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.classList.contains('dark')
        : false;
      try {
        this.isSidebarCollapsed = localStorage.getItem('pae_sidebar_collapsed') === 'true';
      } catch (_) {}

      await Promise.all([
        this.loadWatchlist(),
        this.loadWatchlistPinSettings()
      ]);
      this.refreshIcons();
      if (typeof this.$watch === 'function') {
        const refresh = () => this.refreshIcons();
        this.$watch('activeTab', refresh);
        this.$watch('showAddCreatorModal', refresh);
        this.$watch('showAddDomainModal', refresh);
        this.$watch('isVisualFeedModalOpen', refresh);
        this.$watch('searchQuery', () => { this.creatorPage = 1; this.domainPage = 1; this.pinPage = 1; });
        this.$watch('creatorActivityFilter', () => { this.creatorPage = 1; });
        this.$watch('creatorTagFilter', () => { this.creatorPage = 1; });
      }
    },

    _reqFetch(url, opts) {
      return (typeof window !== 'undefined' && typeof window.apiFetch === 'function')
        ? window.apiFetch(url, opts)
        : fetch(url, opts);
    },

    setActiveTab(tab) {
      this.activeTab = tabMap[String(tab || '').toLowerCase()] || 'creator';
      this.openMenuKey = '';
      this.creatorPage = 1;
      this.domainPage = 1;
      this.pinPage = 1;
    },

    setCreatorSegment(seg) {
      this.creatorSegment = seg || 'all';
      this.creatorPage = 1;
    },

    toggleCreatorTagFilter(tag) {
      const clean = String(tag || '').trim().toLowerCase().replace(/^#+/, '');
      if (!clean) return;
      this.creatorTagFilter = this.creatorTagFilter === clean ? 'all' : clean;
      this.creatorPage = 1;
    },

    toggleCreatorSort(col) {
      if (this.creatorSortBy === col) {
        this.creatorSortDir = this.creatorSortDir === 'asc' ? 'desc' : 'asc';
      } else {
        this.creatorSortBy = col;
        this.creatorSortDir = col === 'activity' ? 'asc' : 'desc';
      }
      this.creatorPage = 1;
    },

    resetCreatorFilters() {
      this.creatorSegment = 'all';
      this.creatorActivityFilter = 'all';
      this.creatorTagFilter = 'all';
      this.searchQuery = '';
      this.creatorPage = 1;
    },

    toggleRowMenu(key) {
      this.openMenuKey = this.openMenuKey === key ? '' : key;
    },

    closeRowMenu() {
      this.openMenuKey = '';
    },

    isFullSweep(item) {
      if (!item) return false;
      const mode = String(item.sweep_mode || item.creator_tracking_mode || '').toLowerCase();
      return mode === 'full_sweep';
    },

    getItemTags(item) {
      if (!item) return [];
      if (Array.isArray(item.tags) && item.tags.length > 0) return item.tags;
      const decoded = this.decodeTitle(item.notes || '');
      if (!decoded) return [];
      const found = new Set();
      TAG_TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = TAG_TOKEN_RE.exec(decoded)) !== null) {
        if (m[1]) found.add(String(m[1]).toLowerCase());
      }
      return Array.from(found).sort();
    },

    formatWatchlistMetric(val) {
      if (val === null || val === undefined || val === '') return '—';
      const n = Number(val);
      if (!Number.isFinite(n)) return '—';
      if (n === 10000000 || n === 10000001) return '10M+';
      if (this.showExactNumbers) return Math.round(n).toLocaleString('en-US');
      return this.formatCompactNum(n);
    },

    formatWatchlistDelta(delta, metricVal) {
      if (delta === null || delta === undefined || delta === '') return '';
      const d = Math.round(Number(delta));
      if (!Number.isFinite(d) || d === 0) return '';
      const m = Number(metricVal);
      if (Number.isFinite(m) && (m === 10000000 || m === 10000001 || (m - d) === 10000000 || (m - d) === 10000001)) return '';
      const abs = Math.abs(d);
      const formatted = this.showExactNumbers ? abs.toLocaleString('en-US') : this.formatCompactNum(abs);
      return (d > 0 ? '+' : '-') + formatted;
    },

    activityBadgeLabel(item) {
      if (!item) return 'Unknown';
      if (item.creator_activity_label) return item.creator_activity_label;
      return item.creator_activity_days != null ? (item.creator_activity_days === 0 ? 'Today' : (item.creator_activity_days + 'd ago')) : 'Unknown';
    },

    activityBadgeClass(item) {
      const bucket = String(item?.creator_activity_bucket || 'unknown');
      if (bucket === 'active_7d') return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800/60';
      if (bucket === 'recent_30d') return 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70';
      if (bucket === 'stale_90d') return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60';
      if (bucket === 'dormant') return 'bg-slate-100 text-rose-600 border-slate-200 dark:bg-slate-800 dark:text-rose-400 dark:border-slate-700';
      return 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700';
    },

    creatorGrowth24h(item) {
      if (!item || item.creator_is_removed_404 === true || item.creator_profile_status === 'removed_404') return null;
      const raw = item.creator_delta_reach_24h ?? item.delta_reach_24h ?? item.delta_audience_24h ?? null;
      if (raw === null || raw === undefined || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.round(n) : null;
    },

    formatNextSweep(item) {
      if (!item || item.is_paused || !this.isFullSweep(item)) return '—';
      const raw = item.next_sweep_at;
      if (!raw) return 'Scheduled';
      try {
        const dt = new Date(raw);
        if (Number.isNaN(dt.getTime())) return '—';
        return dt.toISOString().slice(0, 10);
      } catch (_) {
        return '—';
      }
    },

    savedPinVelocity(item) {
      if (!item || item.pin_is_removed_404 === true || (item.pin_status && item.pin_status !== 'live')) return null;
      const raw24 = item.pin_delta_saves_24h;
      if (raw24 !== null && raw24 !== undefined && raw24 !== '') {
        const d24 = Number(raw24);
        if (Number.isFinite(d24)) return Math.round(d24);
      }
      const rawVel = item.pin_daily_save_velocity;
      if (rawVel !== null && rawVel !== undefined && rawVel !== '') {
        const v = Number(rawVel);
        if (Number.isFinite(v)) return Math.round(v);
      }
      return null;
    },

    savedPinRepinDelta(item) {
      if (!item || item.pin_is_removed_404 === true || (item.pin_status && item.pin_status !== 'live')) return null;
      const raw24 = item.pin_delta_repins_24h;
      if (raw24 !== null && raw24 !== undefined && raw24 !== '') {
        const d24 = Number(raw24);
        if (Number.isFinite(d24)) return Math.round(d24);
      }
      const rawVel = item.pin_daily_repin_velocity;
      if (rawVel !== null && rawVel !== undefined && rawVel !== '') {
        const v = Number(rawVel);
        if (Number.isFinite(v)) return Math.round(v);
      }
      return null;
    },

    isSavedPinInFolder(item, folderId) {
      if (!item || !Array.isArray(item.campaigns)) return false;
      const fid = Number(folderId);
      return item.campaigns.some((c) => Number(c.folder_id) === fid);
    },

    async loadWatchlist(forceRefresh = false) {
      if (forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
        window.PAE.invalidateBootstrap();
      }
      this.isLoading = true;
      this.errorMessage = '';
      try {
        const res = await this._reqFetch('/api/watchlist?limit=500', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.error || data.message || ('HTTP ' + res.status));
        this.items = Array.isArray(data.items) ? data.items : [];
        this.counts = data.counts || { all: this.items.length, creator: 0, domain: 0, pin: 0 };
        this.watchedDomains = Array.isArray(data.watched_domains) ? data.watched_domains : [];
        this.pruneStaleSelections();
      } catch (err) {
        this.errorMessage = err.message || 'Failed to load workspace watchlist.';
      } finally {
        this.isLoading = false;
        this.refreshIcons();
      }
    },

    get creatorSegmentCounts() {
      const creators = (this.items || []).filter((it) => it && it.entity_type === 'creator');
      return {
        all: creators.length,
        watched_domains: creators.filter((it) => Array.isArray(it.linked_watched_domains) && it.linked_watched_domains.length > 0).length,
        metrics_only: creators.filter((it) => !this.isFullSweep(it)).length,
        full_sweep: creators.filter((it) => this.isFullSweep(it)).length,
        paused: creators.filter((it) => Boolean(it.is_paused)).length
      };
    },

    get availableCreatorTags() {
      const countsMap = {};
      for (const it of (this.items || [])) {
        if (!it || it.entity_type !== 'creator') continue;
        for (const t of this.getItemTags(it)) {
          countsMap[t] = (countsMap[t] || 0) + 1;
        }
      }
      return Object.keys(countsMap).sort().map((tag) => ({ tag, count: countsMap[tag] }));
    },

    get allSelectedCreatorsPaused() {
      const ids = new Set(this.selectedCreatorIds.map((x) => String(x)));
      if (ids.size === 0) return false;
      const selected = (this.items || []).filter((it) => it && it.entity_type === 'creator' && ids.has(String(it.id)));
      return selected.length > 0 && selected.every((it) => Boolean(it.is_paused));
    },

    get filteredCreators() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      const qNoAt = q.replace(/^@+/, '');
      const qNoHash = q.replace(/^#+/, '');
      const seg = this.creatorSegment || 'all';
      const act = this.creatorActivityFilter || 'all';
      const tagFilter = this.creatorTagFilter || 'all';

      const list = (this.items || []).filter((item) => {
        if (!item || item.entity_type !== 'creator') return false;
        if (seg === 'watched_domains' && !(Array.isArray(item.linked_watched_domains) && item.linked_watched_domains.length > 0)) return false;
        if (seg === 'metrics_only' && this.isFullSweep(item)) return false;
        if (seg === 'full_sweep' && !this.isFullSweep(item)) return false;
        if (seg === 'paused' && !item.is_paused) return false;
        if (act !== 'all' && String(item.creator_activity_bucket || 'unknown') !== act) return false;
        const itemTags = this.getItemTags(item);
        if (tagFilter !== 'all' && !itemTags.includes(tagFilter)) return false;
        if (!q) return true;
        const handle = String(item.entity_key || '').toLowerCase();
        const label = String(item.creator_display_name || item.display_label || '').toLowerCase();
        const notes = String(item.notes || '').toLowerCase();
        const linked = Array.isArray(item.linked_watched_domains) ? item.linked_watched_domains.join(' ').toLowerCase() : '';
        const verified = String(item.creator_verified_domain || '').toLowerCase();
        return handle.includes(qNoAt)
          || ('@' + handle).includes(q)
          || label.includes(q)
          || notes.includes(q)
          || linked.includes(q)
          || verified.includes(q)
          || itemTags.some((t) => t.includes(qNoHash) || ('#' + t).includes(q));
      });

      const col = this.creatorSortBy || 'monthly_reach';
      const dir = this.creatorSortDir === 'asc' ? 1 : -1;
      const metricVal = (it) => {
        if (col === 'profile_views') return Number(it.creator_profile_views ?? -1);
        if (col === 'total_pins') return Number(it.creator_total_pins ?? -1);
        if (col === 'total_boards') return Number(it.creator_total_boards ?? -1);
        if (col === 'activity') return it.creator_activity_days != null ? Number(it.creator_activity_days) : 999999;
        return Number(it.creator_monthly_reach ?? -1);
      };
      return list.slice().sort((a, b) => {
        const diff = metricVal(a) - metricVal(b);
        if (diff !== 0) return diff * dir;
        return String(a.entity_key || '').localeCompare(String(b.entity_key || ''));
      });
    },

    get creatorTotals() {
      const list = this.filteredCreators;
      const totals = {
        monthly_reach: 0,
        delta_reach_24h: 0,
        profile_views: 0,
        delta_views_24h: 0,
        total_pins: 0,
        total_boards: 0,
        active_7d_count: 0
      };
      for (const it of list) {
        const reach = Number(it.creator_monthly_reach);
        if (Number.isFinite(reach) && reach > 0) totals.monthly_reach += (reach === 10000001 ? 10000000 : reach);
        const dr = this.creatorGrowth24h(it);
        if (dr !== null) totals.delta_reach_24h += dr;
        const views = Number(it.creator_profile_views);
        if (Number.isFinite(views) && views > 0) totals.profile_views += (views === 10000001 ? 10000000 : views);
        const dv = it.creator_is_removed_404 === true ? NaN : Number(it.creator_delta_views_24h);
        if (Number.isFinite(dv)) totals.delta_views_24h += Math.round(dv);
        const pins = Number(it.creator_total_pins);
        if (Number.isFinite(pins) && pins > 0) totals.total_pins += pins;
        const boards = Number(it.creator_total_boards);
        if (Number.isFinite(boards) && boards > 0) totals.total_boards += boards;
        if (it.creator_activity_bucket === 'active_7d') totals.active_7d_count += 1;
      }
      return totals;
    },

    get filteredDomains() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return (this.items || []).filter((item) => {
        if (!item || item.entity_type !== 'domain') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.notes || '').toLowerCase().includes(q)
          || String(item.domain_ad_network || '').toLowerCase().includes(q);
      });
    },

    get filteredPins() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return (this.items || []).filter((item) => {
        if (!item || item.entity_type !== 'pin') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.pin_title || '').toLowerCase().includes(q)
          || String(item.pin_domain || '').toLowerCase().includes(q);
      });
    },
${getWatchlistClientActionsJs()},
${getWatchlistClientBulkJs()}
  };
};
`;
}
