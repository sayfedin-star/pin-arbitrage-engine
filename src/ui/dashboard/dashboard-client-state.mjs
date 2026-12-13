/**
 * src/ui/dashboard/dashboard-client-state.mjs
 *
 * Core Alpine state, PAE shell bridges, formatters, and abort/fleet helpers
 * for `dashboardApp`. Strictly < 450 LOC.
 */

export function getDashboardClientStateMembers() {
  return `        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#cbd5e1'
        }),
        ...window.PAE.createVisualFeedMixin(),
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
        newCompetitorAddToWatchlist: false,
        newCompetitorSyncNow: true,
        isSubmittingCreator: false,

        isRemoveCreatorModalOpen: false,
        removeCreatorTarget: null,
        removeCreatorAlsoFromWatchlist: false,
        isRemovingCreator: false,

        isAssignExistingCreatorModalOpen: false,
        assignCreatorSearch: '',
        assignCatalogCreators: [],
        isLoadingAssignCatalog: false,

        isBoardSectionsModalOpen: false,
        boardSectionsTitle: '',
        boardSectionsBoardId: '',
        isLoadingBoardSections: false,
        boardSectionsList: [],

        // Account Studio State
        activeCreator: null,
        creatorPreviewState: null,
        previewTrackFolderId: '',
        isEnrollingPreviewCreator: false,
        activeCreatorTab: 'overview',
        activeCreatorDetail: null,
        activeCreatorSnapshots: [],
        activeCreatorBoards: [],
        includeCurators: false,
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
        creatorSnapTimeframe: '10',
        creatorSnapPage: 1,

        // Account Pins State (All Account Pins <-> Tracked Daily)
        creatorPinsViewMode: 'all',
        activeCreatorAllPins: [],
        activeCreatorAllPinsTotal: 0,
        activeCreatorCatalogTotal: 0,
        activeCreatorAllPinsPage: 1,
        activeCreatorAllPinsLimit: 10,
        activeCreatorAllPinsTotalPages: 1,
        activeCreatorAllPinsBoards: [],
        isLoadingAllPins: false,

        activeCreatorTrackedPins: [],
        activeCreatorTrackedPinsTotal: 0,
        activeCreatorTrackedPinsPage: 1,
        activeCreatorTrackedPinsLimit: 10,
        activeCreatorTrackedPinsTotalPages: 1,
        trackedPinsEnrollmentFilter: 'all',
        trackedPinsSearch: '',
        trackedPinsSort: 'velocity_desc',
        selectedTrackedPinIds: [],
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

        // Website Links State (Always visible)
        activeCreatorTopUrls: [],
        creatorTopUrlsTotal: 0,
        creatorTopUrlsPage: 1,
        creatorTopUrlsLimit: 10,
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
        creatorBoardPageSize: 10,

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
          if (!this._requestGates[slot]) this._requestGates[slot] = this.createRequestGate();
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

        _isModifiedNavClick(ev) {
          return Boolean(ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0)));
        },

        onCreatorLinkClick(ev, creator) {
          if (this._isModifiedNavClick(ev)) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.openCreatorDossier(creator);
        },

        onPinDossierLinkClick(ev, pin) {
          if (this._isModifiedNavClick(ev)) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.openPinDossier(pin);
        },

        onPinPageLinkClick(ev, pin) {
          if (this._isModifiedNavClick(ev)) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.openPinPage(pin);
        },

        getKeywordHref(kwOrObj) { return this.keywordHref(kwOrObj); },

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
