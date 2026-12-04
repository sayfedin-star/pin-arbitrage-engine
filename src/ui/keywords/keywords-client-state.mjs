/**
 * Keywords Client App — Core State, Theme, Lifecycle & Utilities
 */
export function getKeywordsClientStateMembers() {
  return `        darkMode: (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('dark')) || false,
        isDark: (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('dark')) || false,
        isSidebarCollapsed: (() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem('pae_sidebar_collapsed') === 'true'; } catch (_) { return false; } })(),
        isMobileMenuOpen: false,
        sidebarOpen: false,
        viewModeLevel: (window.__INITIAL_KEYWORD_SLUG__ && String(window.__INITIAL_KEYWORD_SLUG__).trim()) ? 'serp_studio' : 'dashboard',
        activeFolderId: window.__INITIAL_FOLDER_ID__ ? Number(window.__INITIAL_FOLDER_ID__) : null,
        folderSwitcherOpen: false,
        folderDropdownOpen: false,
        isColumnsOpen: false,
        settingsApplyGlobal: false,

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
        dashboardViewMode: 'table',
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
          serp_top_n: 20,
          run_expansion: true,
          enable_related_pins: true,
          surfaces: {
            search: true,
            idea_page: true,
            boards: true,
            related_pins: true,
            home_feed: false
          }
        },
        quickKeywordInput: '',
        isQuickSubmitting: false,

        isBulkFolderModalOpen: false,
        bulkTargetFolderId: '',
        isCreateFolderModalOpen: false,
        newFolder: { name: '', description: '', color: '#334155' },

        isFleetDispatchModalOpen: false,
        fleetDispatchTargetKeyword: '',
        fleetDispatchHarvestSerp: true,
        fleetDispatchScope: 'all_pins',
        fleetDispatchMaxPins: 20,

        // Workspace Settings snapshot
        appSettings: {
          default_serp_top_n: 20,
          default_country: 'US',
          pin_graph_rules: {
            min_repins: 200,
            max_pages: 20,
            auto_trigger_enabled: true
          }
        },

        // Dashboard Table Columns (aligned 1:1 with keywords-dashboard-table.mjs)
        columnDefinitions: [
          { key: 'preview', label: 'Preview', required: false },
          { key: 'keyword', label: 'Keyword & Campaigns', required: true },
          { key: 'total_pins', label: 'SERP Breakdown', required: false },
          { key: 'status', label: 'Status', required: false },
          { key: 'created_at', label: 'Date Added', required: false },
          { key: 'last_crawled', label: 'Last Crawled', required: false },
          { key: 'actions', label: 'Actions', required: true }
        ],
        visibleColumns: {
          preview: true,
          keyword: true,
          total_pins: true,
          status: true,
          created_at: true,
          last_crawled: true,
          actions: true
        },

        // SERP Studio state
        selectedKeyword: null,
        selectedKeywordDetails: null,
        activeKeywordQuery: '',
        isDetailsLoading: false,
        activeTab: 'serp',
        viewMode: 'table',
        serpScope: 'all',
        growthPaceFilter: '24h',
        pinSearch: '',
        formatFilter: 'ALL',
        pinSort: 'rank',
        pinPage: 1,
        pinPageSize: 25,
        selectedPinIds: [],
        expandedPinTagIds: {},
        activeVisualTagFilter: '',
        activeDomainFilter: '',

        // Displaced Vault state
        displacedPins: [],
        totalDisplacedCountServer: 0,
        displacedOffset: 0,
        isDisplacedLoading: false,
        isLoadingMoreDisplaced: false,

        // Pin cache fields
        _cachedCombinedPins: [],
        _cachedTagFreqMap: {},
        _cachedBreakoutPins: [],

        // Omnibar & Typeahead
        omnibarQuery: '',
        isOmnibarDropdownOpen: false,
        isTypeaheadLoading: false,
        typeaheadSuggestions: [],

        // Trends tab
        trendsData: null,
        isTrendsLoading: false,
        popularPinsView: 'full',

        // Intelligence tab
        intelScope: 'all',
        domainSearch: '',
        domainPage: 1,
        domainPageSize: 15,
        anchorsSearch: '',
        anchorsTier: 'all',
        anchorsView: 'cloud',
        anchorsLimit: 24,
        anchorsPage: 1,
        anchorsPageSize: 20,

        // Pin Inspector Drawer
        isPinDrawerOpen: false,
        activeInspectorPin: null,
        activeInspectorPinIndex: -1,
        dossierData: null,
        isDossierLoading: false,
        trajectoryData: null,
        trajectoryRange: '14d',
        isTrajectoryLoading: false,
        _dossierReqCounter: 0,
        _dossierAbortController: null,
        _trajectoryAbortController: null,

        // Visual Lens Modal
        isVisualLensModalOpen: false,
        visualLensPin: null,
        visualLensResults: [],
        isVisualLensLoading: false,
        visualLensError: '',

        applyTheme() {
          this.isDark = Boolean(this.darkMode);
          if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
            if (this.darkMode) document.documentElement.classList.add('dark');
            else document.documentElement.classList.remove('dark');
          }
          try { localStorage.setItem('theme', this.darkMode ? 'dark' : 'light'); } catch (_) {}
        },

        toggleTheme() {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleTheme === 'function') {
            this.darkMode = Boolean(window.PAE.toggleTheme());
            this.isDark = this.darkMode;
            return;
          }
          this.darkMode = !this.darkMode;
          this.applyTheme();
        },

        toggleSidebar() {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleSidebar === 'function') {
            this.isSidebarCollapsed = Boolean(window.PAE.toggleSidebar());
          } else {
            this.isSidebarCollapsed = !this.isSidebarCollapsed;
            try { localStorage.setItem('pae_sidebar_collapsed', String(this.isSidebarCollapsed)); } catch (_) {}
          }
          this.sidebarOpen = !this.isSidebarCollapsed;
        },

        showToast(message, type = 'info') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toast === 'function') {
            window.PAE.toast(String(message || ''), type);
          }
        },

        async confirmAction(opts) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.confirm === 'function') {
            return Boolean(await window.PAE.confirm(opts));
          }
          return true;
        },

        decodeText(str) {
          if (str === null || str === undefined) return '';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') {
            return window.PAE.decodeHtmlEntities(String(str));
          }
          return String(str);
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
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/workspaces/settings'));
            if (res.ok) {
              const data = await res.json();
              const s = data.settings || {};
              if (data.success && s) {
                const defaultTopN = Number(s.default_serp_top_n || 20);
                this.appSettings = {
                  ...this.appSettings,
                  ...s,
                  default_serp_top_n: Math.min(100, Math.max(5, defaultTopN || 20)),
                  pin_graph_rules: {
                    ...(this.appSettings.pin_graph_rules || {}),
                    ...(s.pin_graph_rules || {})
                  }
                };
                this.intakeForm.serp_top_n = this.appSettings.default_serp_top_n;
                if (s.default_country) this.intakeForm.country = String(s.default_country).toUpperCase();
                if (s.extraction_targets && typeof s.extraction_targets === 'object') {
                  const et = s.extraction_targets;
                  this.intakeForm.surfaces = {
                    search: et.search?.enabled !== false,
                    idea_page: et.idea_page?.enabled !== false,
                    boards: et.boards?.enabled !== false,
                    related_pins: (et.related_pins?.enabled ?? et.related?.enabled) !== false,
                    home_feed: et.home_feed?.enabled === true
                  };
                }
                this.fleetDispatchMaxPins = this.appSettings.default_serp_top_n;
              }
            }
          } catch (e) {
            console.error('Failed to fetch settings:', e);
          }
        },

        init() {
          try {
            const savedCols = localStorage.getItem('pae_kw_visible_cols_v5');
            if (savedCols) {
              const parsed = JSON.parse(savedCols);
              if (parsed && typeof parsed === 'object') {
                const nextCols = { ...this.visibleColumns };
                for (const key of Object.keys(nextCols)) {
                  if (typeof parsed[key] === 'boolean') nextCols[key] = parsed[key];
                }
                nextCols.keyword = true;
                nextCols.actions = true;
                this.visibleColumns = nextCols;
              }
            }
            const savedCapsule = localStorage.getItem('pae_default_capsule_mode');
            if (savedCapsule === 'raw_capsule' || savedCapsule === 'smart_compound') {
              this.intakeForm.capsule_mode = savedCapsule;
            }
          } catch (_) {}

          try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
              const qp = new URLSearchParams(window.location.search);
              const qSearch = (qp.get('search') || '').trim();
              if (qSearch) {
                this.dashboardSearch = qSearch;
              }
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
            this.loadKeywordBySlugOrText(initialSlug, false, false);
          }

          window.addEventListener('popstate', () => {
            const slug = this.extractSlugFromUrl();
            if (slug) {
              this.viewModeLevel = 'serp_studio';
              this.loadKeywordBySlugOrText(slug, false, false);
            } else {
              this.viewModeLevel = 'dashboard';
              this.selectedKeyword = null;
              this.selectedKeywordDetails = null;
            }
          });

          setTimeout(() => {
            if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
          }, 120);
        }`;
}
