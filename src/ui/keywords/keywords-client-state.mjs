/**
 * Keywords Client App — Core State, Theme, Lifecycle & Utilities
 */
export function getKeywordsClientStateMembers() {
  return `        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#334155'
        }),
        isDark: (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('dark')) || false,
        isSidebarCollapsed: (() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem('pae_sidebar_collapsed') === 'true'; } catch (_) { return false; } })(),
        isMobileMenuOpen: false,
        viewModeLevel: (window.__INITIAL_KEYWORD_SLUG__ && String(window.__INITIAL_KEYWORD_SLUG__).trim()) ? 'serp_studio' : 'dashboard',
        activeFolderId: window.__INITIAL_FOLDER_ID__ ? Number(window.__INITIAL_FOLDER_ID__) : null,
        folderSwitcherOpen: false,
        folderDropdownOpen: false,
        isColumnsOpen: false,
        isSerpColumnsOpen: false,

        // Dashboard state
        keywords: [],
        folders: [],
        currentKeywordFolders: [],
        isKeywordsLoading: false,
        isFoldersLoading: false,
        dashboardSearch: '',
        dashboardFolderFilter: 'ALL',
        dashboardCategoryFilter: 'ALL',
        dashboardStatusFilter: 'ALL',
        dashboardSort: 'total_pins',
        dashboardPage: 1,
        dashboardPageSize: 25,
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
        intakeForm: {
          keywordsText: '',
          folder_id: window.__INITIAL_FOLDER_ID__ ? String(window.__INITIAL_FOLDER_ID__) : '',
          country: 'US',
          capsule_mode: 'smart_compound',
          trackingMode: 'newborn_and_serp',
          extract_newborn_pins: true,
          serp_top_n: 25,
          run_expansion: true,
          enable_related_pins: false,
          surfaces: {
            search: true,
            idea_page: true,
            boards: true,
            related_pins: false,
            home_feed: false
          }
        },

        isBulkFolderModalOpen: false,
        bulkTargetFolderId: '',
        isCreateFolderModalOpen: false,
        newFolder: { name: '', description: '', color: '#334155' },

        isFleetDispatchModalOpen: false,
        fleetDispatchTargetKeyword: '',
        fleetDispatchHarvestSerp: true,
        fleetDispatchMaxPins: 25,

        // Workspace Settings snapshot
        appSettings: {
          default_serp_top_n: 25,
          default_country: 'US',
          pin_graph_rules: {
            min_repins: 1500,
            max_pages: 20,
            auto_trigger_enabled: false
          }
        },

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
        pinPageSize: 25,
        selectedPinIds: [],
        isExtractingRelatedBulk: false,
        isKeywordSwitcherOpen: false,
        keywordSwitcherQuery: '',
        expandedPinTagIds: {},
        activeVisualTagFilter: '',
        activeVisualTagPair: null,
        activeDomainFilter: '',
        activeCreatorFilter: '',

        // Displaced Vault state
        displacedPins: [],
        totalDisplacedCountServer: 0,
        displacedOffset: 0,
        isDisplacedLoading: false,
        isLoadingMoreDisplaced: false,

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
        relatedInterestsData: null,
        isTrendsLoading: false,
        popularPinsView: 'collage',

        // Row 5 Freshness & Dominance state
        intelScope: 'page1',
        intelDominanceView: 'domains',
        domainSearch: '',
        domainPage: 1,
        domainPageSize: 15,

        // Pin Inspector Drawer
        isPinDrawerOpen: false,
        activeInspectorPin: null,
        activeInspectorPinIndex: -1,
        dossierData: null,
        isDossierLoading: false,
        trajectoryRange: '14d',
        _dossierReqCounter: 0,
        _dossierAbortController: null,

        // Visual Lens Modal
        isVisualLensModalOpen: false,
        visualLensPin: null,
        visualLensResults: [],
        visualLensMeta: {
          source_mode: '',
          related_graph_count: 0,
          cached: false,
          seed_deep_launch_url: '',
          related_pins_url: ''
        },
        isVisualLensLoading: false,
        visualLensError: '',
        isLaunchingRelatedGraph: false,
        relatedGraphLaunchStatus: '',

        // Promoted Ads Tab state
        promotedPins: [],
        promotedTotal: 0,
        promotedActiveCount: 0,
        promotedLoadedForKeywordId: null,
        isPromotedLoading: false,
        promotedError: '',
        promotedActiveOnly: false,
        promotedSearch: '',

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
            if (typeof this._kwTaxPushSharedMatrix === 'function') this._kwTaxPushSharedMatrix();
            else if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
            if (this.selectedKeyword?.id && this.kwTaxLoadedForKeywordId !== this.selectedKeyword.id && typeof this.fetchKeywordTaxonomy === 'function') {
              this.fetchKeywordTaxonomy(this.kwTaxSurface || 'all');
            }
          } else if (norm === 'promoted') {
            if (typeof this.openPromotedTab === 'function') this.openPromotedTab();
            else this.activeTab = 'promoted';
          } else {
            this.activeTab = 'serp';
          }
          if (typeof this._refreshIcons === 'function') this._refreshIcons();
        },

        applyTheme() {
          this.isDark = Boolean(window.PAE.toggleTheme(Boolean(this.isDark)));
        },

        getApiUrl(path) {
          return String(path || '');
        },

        normalizeKeyword(k) {
          if (!k || typeof k !== 'object') return k;
          const activeCount = Number(k.active_pins_count ?? k.current_pin_count ?? k.pin_count ?? 0);
          const displacedCount = Number(k.displaced_pins_count ?? k.vault_pin_count ?? 0);
          const totalCount = Number(k.total_pins ?? (activeCount + displacedCount));
          return {
            ...k,
            active_pins_count: activeCount,
            displaced_pins_count: displacedCount,
            total_pins: totalCount,
            is_active: k.is_active !== false
          };
        },

        extractSlugFromUrl() {
          try {
            const params = new URLSearchParams(window.location.search);
            const qParam = params.get('q');
            if (qParam) return decodeURIComponent(qParam).trim();
            const path = window.location.pathname || '';
            const m = path.match(/^[/]keywords[/]([^/]+)$/i);
            if (m && m[1]) return decodeURIComponent(m[1]).trim();
          } catch (_) {}
          return '';
        },

        async fetchSettings() {
          const applySettings = (data) => {
            const s = data?.settings || (data && typeof data === 'object' && !Array.isArray(data) ? data : null);
            if (!data || data.success === false || !s) return;
            const defaultTopN = Number(s.default_serp_top_n || 25);
            this.appSettings = {
              ...this.appSettings,
              ...s,
              default_serp_top_n: Math.min(100, Math.max(5, defaultTopN || 25)),
              pin_graph_rules: {
                ...(this.appSettings.pin_graph_rules || {}),
                ...(s.pin_graph_rules || {})
              }
            };
            this.intakeForm.serp_top_n = this.appSettings.default_serp_top_n;
            this.intakeForm.enable_related_pins = Boolean(this.appSettings.pin_graph_rules?.auto_trigger_enabled === true);
            if (s.default_country) this.intakeForm.country = String(s.default_country).toUpperCase();
            if (s.extraction_targets && typeof s.extraction_targets === 'object') {
              const et = s.extraction_targets;
              this.intakeForm.surfaces = {
                search: et.search?.enabled !== false,
                idea_page: et.idea_page?.enabled !== false,
                boards: et.boards?.enabled !== false,
                related_pins: Boolean(et.related_pins?.enabled ?? et.related?.enabled),
                home_feed: Boolean(et.home_feed?.enabled)
              };
            }
            this.fleetDispatchMaxPins = this.appSettings.default_serp_top_n;
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('workspace_settings')
            : null;
          if (boot && typeof boot === 'object') {
            applySettings(boot);
            return;
          }
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/workspaces/settings'));
            if (res.ok) applySettings(await res.json());
          } catch (e) {
            console.error('Failed to fetch settings:', e);
          }
        },

        init() {
          try {
            const savedCols = localStorage.getItem('pae_kw_visible_cols_v6');
            if (savedCols) {
              const parsed = JSON.parse(savedCols);
              if (parsed && typeof parsed === 'object') {
                const nextCols = { ...this.visibleColumns };
                for (const key of Object.keys(nextCols)) {
                  if (typeof parsed[key] === 'boolean') nextCols[key] = parsed[key];
                }
                nextCols.keyword = true;
                this.visibleColumns = nextCols;
              }
            }
            const savedSerpCols = localStorage.getItem('pae_serp_visible_cols_v6');
            if (savedSerpCols) {
              const parsedSerp = JSON.parse(savedSerpCols);
              if (parsedSerp && typeof parsedSerp === 'object') {
                const nextSerpCols = { ...this.serpVisibleColumns };
                for (const key of Object.keys(nextSerpCols)) {
                  if (typeof parsedSerp[key] === 'boolean') nextSerpCols[key] = parsedSerp[key];
                }
                this.serpVisibleColumns = nextSerpCols;
              }
            }
            const savedCapsule = localStorage.getItem('pae_default_capsule_mode');
            if (savedCapsule === 'raw_capsule' || savedCapsule === 'smart_compound') {
              this.intakeForm.capsule_mode = savedCapsule;
            }
          } catch (_) {}

          let initialTabParam = '';
          let initialScopeParam = '';
          try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
              const qp = new URLSearchParams(window.location.search);
              const qSearch = (qp.get('search') || '').trim();
              if (qSearch) {
                this.dashboardSearch = qSearch;
              }
              initialTabParam = (qp.get('tab') || qp.get('studioTab') || '').trim();
              initialScopeParam = (qp.get('scope') || '').trim();
            }
          } catch (_) {}

          this.fetchSettings();
          this.fetchFolders();
          this.fetchKeywords(false);

          const initialSlug = (window.__INITIAL_KEYWORD_SLUG__ && String(window.__INITIAL_KEYWORD_SLUG__).trim())
            || this.extractSlugFromUrl();
          if (initialSlug) {
            this.viewModeLevel = 'serp_studio';
            this.activeKeywordQuery = initialSlug.replace(/-/g, ' ');
            this.loadKeywordBySlugOrText(initialSlug, false, false).then(() => {
              if (initialTabParam) this.setStudioTab(initialTabParam);
              if (initialScopeParam && typeof this.setSerpScope === 'function') this.setSerpScope(initialScopeParam);
            });
          } else if (initialTabParam) {
            this.setStudioTab(initialTabParam);
          }

          window.addEventListener('popstate', () => {
            const slug = this.extractSlugFromUrl();
            if (slug) {
              this.viewModeLevel = 'serp_studio';
              this.loadKeywordBySlugOrText(slug, false, false);
            } else {
              this._abortKeywordScopedGates(true);
              this.viewModeLevel = 'dashboard';
              this.selectedKeyword = null;
              this.selectedKeywordDetails = null;
              if (typeof this._resetSerpStudioSelections === 'function') this._resetSerpStudioSelections();
            }
          });
        }`;
}
