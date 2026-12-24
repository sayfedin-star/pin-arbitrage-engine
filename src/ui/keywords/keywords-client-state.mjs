/**
 * Keywords Client App — Core State, Theme, Lifecycle & Utilities
 */
import { getKeywordsClientLifecycleMembers } from './keywords-client-lifecycle.mjs';

export function getKeywordsClientStateMembers() {
  return `        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#334155'
        }),
        isDark: (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('dark')) || false,
        isSidebarCollapsed: (() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem('pae_sidebar_collapsed') === 'true'; } catch (_) { return false; } })(),
        isMobileMenuOpen: false,
        viewModeLevel: (window.__INITIAL_KEYWORD_SLUG__ && String(window.__INITIAL_KEYWORD_SLUG__).trim()) ? 'serp_studio' : 'dashboard',
        activeFolderId: window.__INITIAL_FOLDER_ID__ ? Number(window.__INITIAL_FOLDER_ID__) : null,
        folderDropdownOpen: false,
        isColumnsOpen: false,
        isSerpColumnsOpen: false,

        // Dashboard state
        keywords: [],
        keywordsTotal: 0,
        keywordsActiveCount: null,
        keywordsPausedCount: null,
        keywordsTotalMonitoredPins: null,
        keywordsTotalActivePins: null,
        keywordsTotalDisplacedPins: null,
        keywordsServerPaginated: false,
        _keywordsSearchTimer: null,
        syncClockTick: Date.now(),
        _syncClockTimerId: null,
        ...(() => {
          const _bf = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.folders ?? null) : null);
          const _bs = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('workspace_settings')
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.workspace_settings ?? null) : null);
          const _s = _bs?.settings && typeof _bs.settings === 'object' ? _bs.settings : null;
          const _topN = _s ? Math.min(50, Math.max(5, Number(_s.default_serp_top_n || 25) || 25)) : 25;
          const _list = Array.isArray(_bf?.folders) ? _bf.folders : [];
          return {
            folders: _list,
            _foldersListPartial: Boolean(_bf?.partial),
            _fullSettingsLoaded: Boolean(_s && _s.pin_graph_rules),
            fleetDispatchMaxPins: _topN,
            appSettings: {
              default_serp_top_n: _topN,
              default_country: _s?.default_country ? String(_s.default_country).toUpperCase() : 'US',
              guest_only_discovery: Boolean(_s?.guest_only_discovery),
              ...(_s || {}),
              pin_graph_rules: { linkless_only: false, engine_mode: 'seo_pure', min_saves: 100, min_repins: 1500, max_pin_age_days: 30, ...(_s?.pin_graph_rules || {}) }
            }
          };
        })(),
        currentKeywordFolders: [],
        isKeywordsLoading: false,
        dashboardSearch: '',
        dashboardFolderFilter: 'ALL',
        dashboardStatusFilter: 'ALL',
        dashboardSort: 'total_pins',
        dashboardPage: 1,
        dashboardPageSize: 10,
        selectedKeywordIds: [],
        isBulkLoading: false,
        syncingKeywordId: null,
        isWorkflowDispatching: false,

        // Modals & Intake state
        isIntakeModalOpen: false,
        intakeSubmitting: false,
        intakeExpansionLoading: false,
        intakeExpansionSourceTab: 'all',
        intakeExpansionCandidates: [],
        _intakeRunExpansionManual: false,
        _parsedIntakeTextCache: null,
        _parsedIntakeListCache: [],
        _parsedIntakeSetCache: null,
        intakeForm: {
          keywordsText: '',
          folder_id: window.__INITIAL_FOLDER_ID__ ? String(window.__INITIAL_FOLDER_ID__) : '',
          country: 'US',
          capsule_mode: 'smart_compound',
          trackingMode: 'newborn_and_serp',
          extract_newborn_pins: true,
          serp_top_n: 25,
          serp_top_n_override: false,
          run_expansion: true,
          guest_only_discovery: false,
          surfaces: {
            search: true,
            idea_page: true,
            boards: true,
            home_feed: false
          }
        },

        isBulkFolderModalOpen: false,
        bulkTargetFolderId: '',
        isCreateFolderModalOpen: false,
        newFolderConflict: null,
        newFolder: { name: '', description: '', color: '#334155' },

        isFleetDispatchModalOpen: false,
        fleetDispatchTargetKeyword: '',
        fleetDispatchHarvestSerp: true,

        // Dashboard Table Columns (aligned 1:1 with keywords-dashboard-table.mjs)
        columnDefinitions: [
          { key: 'preview', label: 'Preview', required: false },
          { key: 'keyword', label: 'Keyword & Campaigns', required: true },
          { key: 'total_pins', label: 'SERP Breakdown', required: false },
          { key: 'status', label: 'Status', required: false },
          { key: 'created_at', label: 'Date Added', required: false },
          { key: 'last_crawled', label: 'Last Crawled', required: false }
        ],
        visibleColumns: {
          preview: true,
          keyword: true,
          total_pins: true,
          status: true,
          created_at: true,
          last_crawled: true
        },

        // SERP Studio Matrix Table Columns (Board & Comments hidden by default)
        serpColumnDefinitions: [
          { key: 'dual_rank', label: 'Dual Rank', required: false },
          { key: 'annotations', label: 'Annotations', required: false },
          { key: 'board', label: 'Board', required: false },
          { key: 'saves', label: 'Saves', required: false },
          { key: 'repins', label: 'Repins', required: false },
          { key: 'comments', label: 'Comments', required: false },
          { key: 'shares', label: 'Shares', required: false },
          { key: 'velocity', label: 'Velocity', required: false },
          { key: 'domain', label: 'Domain', required: false }
        ],
        serpVisibleColumns: {
          dual_rank: true,
          annotations: true,
          board: false,
          saves: true,
          repins: true,
          comments: false,
          shares: true,
          velocity: true,
          domain: true
        },

        // SERP Studio state
        selectedKeyword: null,
        selectedKeywordDetails: null,
        activeKeywordQuery: '',
        isDetailsLoading: false,
        activeTab: 'serp',
        viewMode: 'table',
        serpScope: 'all',
        pinSearch: '',
        formatFilter: 'ALL',
        pinSort: 'rank',
        pinPage: 1,
        pinPageSize: 10,
        selectedPinIds: [],
        isExtractingRelatedBulk: false,
        isKeywordSwitcherOpen: false,
        keywordSwitcherQuery: '',
        activeVisualTagFilter: '',
        activeVisualTagPair: null,
        activeDomainFilter: '',
        activeCreatorFilter: '',

        // Displaced Vault state
        displacedPins: [],
        displacedFilter: 'all',
        displacedLoadedFromVaultApi: false,
        displacedAllTotal: 0,
        displacedResolvedTotal: 0,
        displacedUnresolvedTotal: 0,
        totalDisplacedCountServer: 0,
        displacedOffset: 0,
        isDisplacedLoading: false,
        isLoadingMoreDisplaced: false,
        _displacedFilterTimer: null,

        // Pin cache fields
        _cachedCombinedPins: [],
        _cachedOrganicCombinedPins: [],
        _cachedNewbornScopedPins: [],
        _cachedTagFreqMap: {},
        _cachedSerpIntelV6: null,
        _cachedTrajectoryKey: '',
        _cachedTrajectoryVal: null,

        // Trends & Taxonomy Intelligence
        trendsData: null,
        isTrendsLoading: false,
        popularPinsView: 'collage',

        // Row 5 Freshness & Dominance state
        intelScope: 'page1',
        intelDominanceView: 'domains',

        // Pin Inspector Drawer
        isPinDrawerOpen: false,
        activeInspectorPin: null,
        activeInspectorPinIndex: -1,
        dossierData: null,
        isDossierLoading: false,
        trajectoryRange: '14d',
        _dossierReqCounter: 0,
        _dossierAbortController: null,

        // Promoted Ads Tab state
        promotedPins: [],
        promotedTotal: 0,
        promotedActiveCount: 0,
        promotedLoadedForKeywordId: null,
        isPromotedLoading: false,
        promotedError: '',
        promotedActiveOnly: false,
        promotedSearch: '',
        promotedKeywordFilter: '',
        promotedPage: 1,
        promotedPageSize: 10,

        // Floating Overlays (Hover Image Preview & Annotation Overflow Popover)
        hoverPreview: { open: false, src: '', title: '', meta: '', x: 0, y: 0 },
        annotationPopover: { open: false, pinId: null, pinTitle: '', tags: [], x: 0, y: 0 },
        _reqGates: null,

        _freezeRows(rows) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') {
            return window.PAE.freezeRows(rows);
          }
          if (!Array.isArray(rows)) return Object.freeze([]);
          return Object.freeze(rows.map(r => (r && typeof r === 'object' ? Object.freeze(r) : r)));
        },

        _freezeShallow(obj) {
          if (!obj || typeof obj !== 'object') return obj;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeShallow === 'function') {
            return window.PAE.freezeShallow(obj);
          }
          return Object.isFrozen(obj) ? obj : Object.freeze(obj);
        },

        _getReqGate(name) {
          if (!this._reqGates) this._reqGates = {};
          if (!this._reqGates[name]) {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.createRequestGate === 'function') {
              this._reqGates[name] = window.PAE.createRequestGate();
            } else {
              let seq = 0;
              let ctrl = null;
              this._reqGates[name] = {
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
          return this._reqGates[name];
        },

        _abortReqGate(name) {
          if (this._reqGates && this._reqGates[name] && typeof this._reqGates[name].abort === 'function') {
            this._reqGates[name].abort();
          }
        },

        _abortKeywordScopedGates(includeSelect = false) {
          if (includeSelect) this._abortReqGate('selectKeyword');
          this._abortReqGate('trends');
          this._abortReqGate('displaced');
          this._abortReqGate('promoted');
          this._abortReqGate('newborn');
          this._abortReqGate('kwFolders');
          this._abortReqGate('kwTaxonomy');
          this._abortReqGate('kwTaxPins');
          this.isTrendsLoading = false;
          this.isDisplacedLoading = false;
          this.isLoadingMoreDisplaced = false;
          this.isPromotedLoading = false;
          this.isNewbornLoading = false;
          this.kwTaxLoading = false;
          this.kwTaxPinsLoading = false;
        },

        get studioTab() { return this.activeTab; },
        set studioTab(val) { this.setStudioTab(val); },

        setStudioTab(rawTab) {
          const norm = String(rawTab || '').trim().toLowerCase();
          if (norm === 'newborn') {
            this.activeTab = 'serp';
            if (typeof this.setSerpScope === 'function') this.setSerpScope('newborn');
            else { this.serpScope = 'newborn'; this.pinPage = 1; }
          } else if (norm === 'trends' || norm === 'intelligence' || norm === 'taxonomy') {
            this.activeTab = 'intelligence';
            if (this.selectedKeyword?.id && this.kwTaxLoadedForKeywordId !== this.selectedKeyword.id && typeof this.taxStudioLoad === 'function') {
              this.taxStudioLoad(this.kwTaxSurface || 'all');
            }
          } else if (norm === 'promoted') {
            if (typeof this.openPromotedTab === 'function') this.openPromotedTab();
            else this.activeTab = 'promoted';
          } else {
            this.activeTab = 'serp';
          }
          if (typeof this._refreshIcons === 'function') this._refreshIcons();
        },

${getKeywordsClientLifecycleMembers()}`;
}
