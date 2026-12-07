/**
 * src/ui/dashboard/dashboard-client-state.mjs
 *
 * Core Alpine state, PAE shell bridges, formatters, and abort/fleet helpers
 * for `dashboardApp`. Strictly < 450 LOC.
 */

export function getDashboardClientStateMembers() {
  return `        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#cbd5e1',
          onToggleSidebar() { this._refreshIcons(); }
        }),
        _hasInitialized: false,
        _requestGates: null,
        _competitorsFullyLoaded: false,
        _loadingFolderCreatorsKey: null,
        _loadingFolderCreatorsPromise: null,
        _clientCache: {
          creators: new Map(),
          boards: new Map(),
          topUrls: new Map(),
          pins: new Map()
        },

        isDark: (() => {
          try {
            return typeof localStorage !== 'undefined'
              ? localStorage.getItem('pa_theme') === 'dark'
              : false;
          } catch (_) { return false; }
        })(),
        isSidebarCollapsed: (() => {
          try {
            return typeof localStorage !== 'undefined'
              ? localStorage.getItem('pae_sidebar_collapsed') === 'true'
              : false;
          } catch (_) { return false; }
        })(),
        isMobileMenuOpen: false,
        isLoading: false,
        isOverviewLoaded: false,

        currentTab: 'creators_archive',
        scopedFolderId: _initFolderId,
        activeFolderId: _initFolderId,
        activeFolder: null,
        folderFilter: _initFolderId,
        foldersList: [],
        folderCreatorMap: {},
        scopedFolderCreatorIds: null,
        folderCompetitorTotalsData: null,

        // Radar Ledger State (Default sort: 24h Audience Gain Desc)
        competitorsOverview: { tracked_profiles: 0, combined_reach: 0, total_audience: 0, pins_tracked: 0 },
        competitors: [],
        competitorFilter: 'all',
        competitorSearch: '',
        competitorPage: 1,
        competitorPageSize: 50,
        competitorSort: 'gain_24h_desc',

        // Watchlist Lookup Maps (lowercase key -> item)
        watchlistedCreators: {},
        watchlistedDomains: {},

        // Modals State
        isAddCompetitorModalOpen: false,
        newCompetitorHandle: '',
        newCompetitorAddToWatchlist: true,
        newCompetitorSyncNow: true,
        isSubmittingCreator: false,

        isAssignExistingCreatorModalOpen: false,
        assignCreatorSearch: '',
        assignCatalogCreators: [],
        isLoadingAssignCatalog: false,

        isVisualFeedModalOpen: false,
        visualFeedUser: null,
        visualFeedUsername: '',
        visualFeedPins: [],
        isVisualFeedLoading: false,

        isBoardSectionsModalOpen: false,
        boardSectionsTitle: '',
        boardSectionsBoardId: '',
        isLoadingBoardSections: false,
        boardSectionsList: [],

        // Account Studio State
        activeCreator: null,
        activeCreatorTab: 'overview',
        activeCreatorDetail: null,
        activeCreatorSnapshots: [],
        activeCreatorBoards: [],
        isCreatorLoading: false,
        isSyncingActiveCreator: false,
        isLoadingBoards: false,
        isSyncingBoards: false,

        // Overview Trajectory & Snapshot Ledger State
        creatorTimeRange: '7D',
        creatorSelectedMonth: 'all',
        creatorMoMMode: false,
        creatorMoMBaseMonth: '',
        creatorMoMTargetMonth: '',
        creatorChartMode: 'reach',
        creatorSnapDensity: 'compact',
        creatorSnapTimeframe: '7',
        creatorSnapPage: 1,

        // Account Pins State (All Account Pins <-> Tracked Daily)
        creatorPinsViewMode: 'all',
        activeCreatorAllPins: [],
        activeCreatorAllPinsTotal: 0,
        activeCreatorCatalogTotal: 0,
        activeCreatorAllPinsPage: 1,
        activeCreatorAllPinsTotalPages: 1,
        activeCreatorAllPinsBoards: [],
        isLoadingAllPins: false,

        activeCreatorTrackedPins: [],
        activeCreatorTrackedPinsTotal: 0,
        isLoadingTrackedPins: false,

        creatorAllPinSearch: '',
        creatorAllPinBoard: '',
        creatorAllPinMinSaves: 0,
        creatorAllPinSort: 'saves_desc',
        pinFilterMinAge: '',
        pinFilterMaxAge: '',
        pinFilterMinSaves: '',
        pinFilterMinRepins: '',
        pinFilterMinVelocity: '',
        pinFilterLinkState: 'all',

        selectedCreatorPinIds: [],
        selectAllFilteredMode: false,
        isBulkTrackingPins: false,

        // Conditional Website Links State
        activeCreatorTopUrls: [],
        creatorTopUrlsTotal: 0,
        creatorTopUrlsPage: 1,
        creatorTopUrlsTotalPages: 1,
        creatorTopUrlSearch: '',
        creatorTopUrlSort: 'saves_desc',
        isLoadingTopUrls: false,
        expandedUrlSlug: '',
        expandedUrlPins: [],
        isLoadingUrlPins: false,

        // Boards Intelligence State
        creatorBoardSearch: '',
        creatorBoardSort: 'pins_desc',
        creatorBoardPage: 1,
        creatorBoardPageSize: 20,

        // Dedicated Board Detail Page State (/:username/:board)
        activeBoardName: null,
        activeBoard: null,
        activeBoardCreator: null,
        boardPins: [],
        boardPinsTotal: 0,
        boardPinsSearch: '',
        boardPinsFilter: 'all',
        boardPinsSort: 'saves_desc',
        boardPinsViewMode: 'grid',
        boardPinsPage: 1,
        boardPinsPageSize: 24,
        isLoadingBoardPins: false,

        // Pin Navigation State
        activePinId: null,
        activePinDossier: null,

        _nextGate(slot) {
          if (!this._requestGates) this._requestGates = {};
          if (!this._requestGates[slot]) {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.createRequestGate === 'function') {
              this._requestGates[slot] = window.PAE.createRequestGate();
            } else {
              let seq = 0;
              let ctrl = null;
              this._requestGates[slot] = {
                next() {
                  const s = ++seq;
                  if (ctrl && typeof ctrl.abort === 'function') { try { ctrl.abort(); } catch (_) {} }
                  ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                  const sig = ctrl ? ctrl.signal : undefined;
                  return { seq: s, signal: sig, isCurrent: () => s === seq && !(sig && sig.aborted) };
                },
                abort() {
                  seq += 1;
                  if (ctrl && typeof ctrl.abort === 'function') { try { ctrl.abort(); } catch (_) {} }
                  ctrl = null;
                }
              };
            }
          }
          return this._requestGates[slot].next();
        },

        _abortGates() {
          if (!this._requestGates) return;
          for (let i = 0; i < arguments.length; i++) {
            const gate = this._requestGates[arguments[i]];
            if (gate && typeof gate.abort === 'function') gate.abort();
          }
        },

        _isAbortError(err, signal) {
          return Boolean((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.code === 20)));
        },

        cleanHandle(raw) {
          return String(raw || '').replace(/^@+/, '').trim();
        },

        getNumericCreatorId(creatorOrRaw) {
          if (creatorOrRaw === null || creatorOrRaw === undefined) return null;
          const raw = (typeof creatorOrRaw === 'object')
            ? (creatorOrRaw.competitor_id ?? creatorOrRaw.id)
            : creatorOrRaw;
          const str = String(raw ?? '').trim();
          return /^[1-9]\\d*$/.test(str) ? Number(str) : null;
        },

        normalizeBoardSlug(str) {
          if (!str) return '';
          return String(str).toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, '-').replace(/^-|-$/g, '');
        },

        formatNumber(num, abbrev = false) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatNumber === 'function') {
            return window.PAEFormatters.formatNumber(num, { compact: Boolean(abbrev) });
          }
          if (num === null || num === undefined || num === '') return '0';
          const val = Number(num);
          if (!Number.isFinite(val)) return '0';
          if (abbrev) {
            if (val >= 1000000) return (val / 1000000).toFixed(1) + 'M';
            if (val >= 1000) return (val / 1000).toFixed(1) + 'K';
          }
          return val.toLocaleString();
        },

        formatCeilingMetric(num) {
          return window.PAE.formatCeilingMetric(num);
        },

        formatVelocity(val) {
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          const abs = Math.abs(n);
          const disp = abs >= 10 ? Math.round(abs) : Number(abs.toFixed(1));
          if (disp === 0) return '0/d';
          const formatted = abs >= 10 ? this.formatNumber(disp) : disp.toFixed(1);
          return (n > 0 ? '+' : '-') + formatted + '/d';
        },

        formatDelta(val, suffix = '') {
          return window.PAE.formatSignedDelta(val, { suffix });
        },

        formatAgeDays(days) {
          if (days === null || days === undefined || days === '') return '—';
          const n = Number(days);
          if (!Number.isFinite(n) || n < 0) return '—';
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatUniversalAge === 'function') {
            return window.PAEFormatters.formatUniversalAge(n);
          }
          if (n >= 365) return (n / 365).toFixed(1) + 'y';
          if (n >= 30) return Math.round(n / 30) + 'mo';
          return Math.round(n) + 'd';
        },

        formatUniversalAge(raw) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatUniversalAge === 'function') {
            return window.PAEFormatters.formatUniversalAge(raw);
          }
          return raw ? String(raw) : '—';
        },

        formatSnapshotDate(dateStr) {
          if (!dateStr) return '—';
          const d = new Date(dateStr);
          if (Number.isNaN(d.getTime())) return '—';
          return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        },

        _handleFleetResponse(res, data, actionLabel) {
          if (res.status === 202 || data?.accepted || data?.queued || data?.dispatched) {
            this.showToast(actionLabel + ' queued for background sync.', 'success');
            return true;
          }
          if (res.status === 503 && String(data?.error || '').toUpperCase().endsWith('_TOKEN_MISSING')) {
            this.showToast('Background fleet dispatch is not configured on this server yet.', 'warning');
            return false;
          }
          if (res.ok && data?.success !== false) {
            this.showToast(actionLabel + ' complete.', 'success');
            return true;
          }
          const errMsg = data?.message || data?.error || ('HTTP ' + res.status);
          this.showToast(actionLabel + ' failed: ' + errMsg, 'error');
          return false;
        }`;
}
