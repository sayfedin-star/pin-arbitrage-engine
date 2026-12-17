/**
 * src/ui/newborn/newborn-client-state.mjs
 *
 * Initial state, lifecycle, workspace `/settings` synchronization,
 * and 1-click `Related Auto-Trigger` toggle for Discovery Studio.
 */

export function getNewbornClientStateJs() {
  return `
        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#475569',
          toastMethodName: 'toast',
          refreshIconsMethodName: 'refreshIcons'
        }),
        ...(typeof window !== 'undefined' && window.PAE && typeof window.PAE.createVisualFeedMixin === 'function'
          ? window.PAE.createVisualFeedMixin({ toastMethodName: 'toast' })
          : {}),
        scopedFolderId: scopedFolderId || '',
        activeFolder: null,
        isSidebarCollapsed: false,
        isMobileMenuOpen: false,
        isDark: false,
        activeView: resolveTab(initialMode, Boolean(scopedFolderId)),
        isLoading: false,

        // Unified Omnibar & Workspace State
        huntInput: '',
        selectedCountry: 'US',
        supportedCountries: [
          { code: 'US', label: 'United States (US)' }, { code: 'GB', label: 'United Kingdom (GB)' },
          { code: 'CA', label: 'Canada (CA)' }, { code: 'AU', label: 'Australia (AU)' },
          { code: 'DE', label: 'Germany (DE)' }, { code: 'FR', label: 'France (FR)' }
        ],
        l1InterestsCatalog: [],
        isSubmittingHunt: false,
        ideaPageInfo: null,
        ideaPageCompact: true,
        ideaPageShowAllRelated: false,
        pinTargetsPopoverOpen: false,
        isSavingPinTargets: false,
        basketTrayOpen: false,
        isLookingUpIdeaPage: false,
        _ideaLookupSeq: 0,
        workspaceSettings: null,
        workspaceSettingsLoaded: false,
        cookieStatus: { has_cookie: true },
        guestOnlyDiscovery: false,
        guestOnlyOverrideTouched: false,
        relatedAutoTriggerEnabled: false,
        isTogglingRelatedAutoTrigger: false,
        capsuleMode: 'smart_compound',
        huntPaths: {
          search: { enabled: true, target_pins: 500 },
          boards: { enabled: true, max_boards: 10, target_pins_per_board: 100 },
          idea_page: { enabled: true, target_pins: 250 },
          related: { enabled: false, target_pins: 300 },
          home_feed: { enabled: false, target_pins: 250 }
        },

        // Tab 1: Trends Explorer
        trendsQuery: '',
        trendsResult: null,
        isLoadingTrends: false,
        trendsFeedType: 'growing',
        trendsFeedInterest: 'all',
        trendsFeedIncludeTerms: [],
        trendsFeedExcludeTerms: [],
        trendsIncludeDraft: '',
        trendsExcludeDraft: '',
        trendsFilterPopover: '',
        trendsFeedViewMode: 'table',
        trendsFeedItems: [],
        trendsPage: 1,
        trendsPageSize: 10,
        trendsSortBy: 'default',
        trendsSortDir: 'desc',
        trendsRowHydration: {},
        isEnrichingTrendsPage: false,
        isHydratingSparklines: false,
        _trendsHydrationInFlight: 0,
        _autoHydrateTimerId: null,
        _autoHydrateSeq: 0,
        trendsFeedLoaded: false,
        trendsFeedCacheInsufficient: false,
        isLoadingTrendsFeed: false,
        isRefreshingTrendsFeed: false,
        _trendsFeedSeq: 0,

        // Tab 2: 4-Source Cluster Builder & Basket
        clusterForm: { seed_keyword: '', l1_interest: 'all', include_terms: '', exclude_terms: '' },
        activeCluster: null,
        recentClusters: [],
        selectedClusterKeywords: [],
        clusterPage: 1,
        clusterPageSize: 10,
        clusterIncludeTerms: [],
        clusterExcludeTerms: [],
        clusterIncludeDraft: '',
        clusterExcludeDraft: '',
        clusterFilterPopover: '',
        clusterFilters: { q: '', source: 'all', taxonomyOnly: false, minVolume: 0, sort: 'score', sortDir: 'desc' },
        isBuildingCluster: false,
        isEnrichingCluster: false,
        isEnrichingClusterPage: false,
        enrichStopRequested: false,
        enrichProgressDone: 0,
        enrichProgressTotal: 0,
        isLaunchingClusterHunt: false,
        clusterBasket: [],
        basketExpanded: false,
        campaignModalKeywords: [],
        campaignModalFromBasket: true,
        campaignModalFromCluster: false,
        basketCampaignModalOpen: false,
        isSubmittingBasketCampaign: false,
        basketCampaignForm: {
          mode: 'existing',
          newName: '',
          existingFolderId: '',
          serpTopN: 25,
          trackTopNDaily: true,
          extractNewbornPins: true,
          surfaces: { search: true, idea_page: true, boards: true, related_pins: false, home_feed: false }
        },

        // Tab 3: Golden Pins Results & Modals
        overview: (() => {
          const slice = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('discover_counts')
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.discover_counts ?? null) : null);
          if (!slice || typeof slice !== 'object') return null;
          return {
            counts: {
              golden_pins_count: slice.golden_pins_count ?? null,
              linkless_vacuum_count: slice.linkless_vacuum_count ?? null
            }
          };
        })(),
        candidates: [],
        candidatesTotal: 0,
        candidatesLoaded: false,
        candidatesPageSize: 10,
        candidatesOffset: 0,
        isExportingCsv: false,
        selectedPinIds: [],
        filters: { linkFilter: 'all', linklessOnly: false, ageScope: 'fresh', surface: '', repinFilter: '', annotation: '', search: '', sort: 'repins' },
        expandedPinAnnotations: {},
        pullingAccountPins: {},
        isPullingBulkAccounts: false,
        dossierOpen: false,
        dossierData: null,
        isLoadingDossier: false,
        promoteModalOpen: false,
        promotePinIds: [],
        isPromoting: false,
        promoteForm: { promoteToDailySsot: true, promoteKeyword: false, folderId: '', newFolderName: '' },
        foldersList: [],
        targetCampaignFolderId: '',
        isSendingToCampaign: false,
        quickCampaignModalOpen: false,
        quickCampaignTarget: 'target',
        quickCampaignName: '',
        isCreatingQuickCampaign: false,

        // Tab 4: Past Hunts & Live 202 Polling
        activeRunId: null,
        activeRun: null,
        isPollingRun: false,
        showRunCompleteBanner: false,
        pollTimerId: null,
        _pollInFlight: false,
        _pollTargetRunId: null,
        cancellingRun: false,
        runs: [],
        runsPage: 1,
        runsPageSize: 10,
        runsTotal: 0,
        runsLoaded: false,
        selectedRunIds: [],
        isBulkDeletingRuns: false,
        deletingRunId: null,
        isClearingRuns: false,
        runDetailsModalOpen: false,
        runDetailsData: null,
        isLoadingRunDetails: false,
        _abortControllers: {},

        _nextAbortSignal(slot) {
          if (typeof AbortController === 'undefined') return undefined;
          const prev = this._abortControllers[slot];
          if (prev) { try { prev.abort(); } catch (_) {} }
          const next = new AbortController();
          this._abortControllers[slot] = next;
          return next.signal;
        },

        get activeIdeaPage() {
          if (this.ideaPageInfo && this.ideaPageInfo.found) return this.ideaPageInfo;
          if (this.activeCluster?.idea_page?.found) return this.activeCluster.idea_page;
          if (this.activeRun?.telemetry?.idea_page?.found) return this.activeRun.telemetry.idea_page;
          return null;
        },

        async init() {
          const shellState = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.readStudioShellState === 'function')
            ? window.PAE.readStudioShellState()
            : { isDark: typeof document !== 'undefined' && document.documentElement ? document.documentElement.classList.contains('dark') : false, isSidebarCollapsed: false };
          this.isDark = shellState.isDark;
          this.isSidebarCollapsed = shellState.isSidebarCollapsed;

          if (typeof window !== 'undefined' && window.location && window.location.search) {
            try {
              const qp = new URLSearchParams(window.location.search);
              const qFolder = qp.get('folder_id');
              if (qFolder && !this.scopedFolderId) this.scopedFolderId = qFolder;
              const qSeed = qp.get('q') || qp.get('seed');
              if (qSeed) {
                this.huntInput = qSeed;
                this.trendsQuery = qSeed;
                this.clusterForm.seed_keyword = qSeed;
              }
              const qSearch = (qp.get('search') || '').trim();
              if (qSearch) {
                this.filters.search = qSearch;
                if (!this.huntInput) this.huntInput = qSearch;
                if (!initialMode && !this.scopedFolderId) this.activeView = 'results';
              }
            } catch (_) {}
          }

          if (typeof this.$watch === 'function') {
            this.$watch('clusterFilters', () => { this.clusterPage = 1; });
            this.$watch('clusterPageSize', () => { this.clusterPage = 1; });
          }

          await Promise.all([
            this.loadSettingsAndCatalogs(),
            this.loadFoldersList(),
            this.loadOverviewAndRuns(),
            this.loadCandidates(true)
          ]);

          if (this.activeView === 'cluster') await this.loadRecentClusters();

          const running = (this.runs || []).find((r) => this.isRunActiveStatus(r.status));
          if (running) {
            this.activeRunId = Number(running.id);
            this.activeRun = running;
            this.startPollingRun(this.activeRunId);
          }
        },

        async apiJson(url, options = {}) {
          if (typeof this.paeApiJson === 'function') {
            return this.paeApiJson(url, options);
          }
          const fetcher = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
          const headers = this.getAuthHeaders({ Accept: 'application/json', ...(options.headers || {}) });
          if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
          const res = await fetcher(url, { ...options, headers });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
          return { res, data };
        },

        handleEscapeKey() {
          if (this.isVisualFeedModalOpen && typeof this.closeVisualFeedModal === 'function') { this.closeVisualFeedModal(); return; }
          if (this.pinTargetsPopoverOpen) { this.pinTargetsPopoverOpen = false; return; }
          if (this.trendsFilterPopover) { this.trendsFilterPopover = ''; return; }
          if (this.clusterFilterPopover) { this.clusterFilterPopover = ''; return; }
          if (this.quickCampaignModalOpen) { this.closeQuickCampaignModal(); return; }
          if (this.basketCampaignModalOpen) { this.basketCampaignModalOpen = false; return; }
          if (this.promoteModalOpen) { this.promoteModalOpen = false; return; }
          if (this.runDetailsModalOpen) { this.runDetailsModalOpen = false; return; }
          if (this.dossierOpen) { this.dossierOpen = false; }
        },

        getActiveMaxPinAgeDays() {
          const raw = this.activeFolder?.max_pin_age_days ??
            this.activeFolder?.pin_graph_rules?.max_pin_age_days ??
            this.workspaceSettings?.max_pin_age_days ??
            30;
          const n = Number(raw);
          return Number.isFinite(n) && n > 0 ? Math.round(n) : 30;
        },

        getActiveSurfacesCount() {
          const p = this.huntPaths || {};
          return ['search', 'idea_page', 'boards', 'related', 'home_feed'].filter((k) => Boolean(p[k]?.enabled)).length;
        },

        getIdeaPageTotalPivotsCount() {
          const info = this.activeIdeaPage;
          if (!info) return 0;
          return (Array.isArray(info.ideas_pivots) ? info.ideas_pivots.length : 0) +
            (Array.isArray(info.related_interests) ? info.related_interests.length : 0);
        },

        getVisibleIdeaRelatedInterests() {
          const list = Array.isArray(this.activeIdeaPage?.related_interests) ? this.activeIdeaPage.related_interests : [];
          return this.ideaPageShowAllRelated ? list : list.slice(0, 10);
        },

        setCapsuleMode(mode) {
          this.capsuleMode = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
        },

        async loadSettingsAndCatalogs() {
          const applySettingsPayload = (wsData) => {
            const ws = wsData?.settings || null;
            if (ws) {
              this.workspaceSettings = ws;
              this.workspaceSettingsLoaded = true;
              if (!this.guestOnlyOverrideTouched) this.guestOnlyDiscovery = Boolean(ws.guest_only_discovery);
              this.relatedAutoTriggerEnabled = Boolean(ws.pin_graph_rules?.auto_trigger_enabled);
              this.basketCampaignForm.serpTopN = Number(ws.default_serp_top_n ?? 25);
              if (ws.default_capsule_mode === 'raw_capsule' || ws.default_capsule_mode === 'smart_compound') {
                this.capsuleMode = ws.default_capsule_mode;
              }
              const et = ws.extraction_targets || {};
              this.huntPaths = {
                search: { enabled: et.search?.enabled !== false, target_pins: Number(et.search?.target_pins ?? 500) },
                boards: { enabled: et.boards?.enabled !== false, max_boards: Number(et.boards?.max_boards ?? 10), target_pins_per_board: Number(et.boards?.target_pins_per_board ?? 100) },
                idea_page: { enabled: et.idea_page?.enabled !== false, target_pins: Number(et.idea_page?.target_pins ?? 250) },
                related: { enabled: Boolean(et.related_pins?.enabled), target_pins: Number(et.related_pins?.target_pins ?? 300) },
                home_feed: { enabled: Boolean(et.home_feed?.enabled), target_pins: Number(et.home_feed?.target_pins ?? 250) }
              };
              this.basketCampaignForm.surfaces = {
                search: et.search?.enabled !== false,
                idea_page: et.idea_page?.enabled !== false,
                boards: et.boards?.enabled !== false,
                related_pins: Boolean(et.related_pins?.enabled),
                home_feed: Boolean(et.home_feed?.enabled)
              };
            }
            if (wsData) {
              if (wsData.cookie_status) this.cookieStatus = wsData.cookie_status;
              if (Array.isArray(wsData.l1_interests_catalog) && wsData.l1_interests_catalog.length > 0) this.l1InterestsCatalog = wsData.l1_interests_catalog;
              if (Array.isArray(wsData.supported_countries) && wsData.supported_countries.length > 0) this.supportedCountries = wsData.supported_countries;
            }
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('workspace_settings')
            : null;
          if (boot && typeof boot === 'object') {
            applySettingsPayload(boot);
            return;
          }
          try {
            const wsRes = await this.apiJson('/api/workspaces/settings').catch(() => null);
            applySettingsPayload(wsRes?.data || null);
          } catch (err) {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
              console.warn('[Discovery Studio] Failed loading workspace settings:', err?.message || err);
            }
          }
        },

        settingsDefaultsReadout() {
          const ws = this.workspaceSettings || {};
          const age = ws.max_pin_age_days ?? 30;
          const repins = ws.min_repin_count ?? 1500;
          const saves = ws.min_save_count ?? 0;
          const mode = String(ws.execution_mode || 'fleet').toUpperCase();
          const topN = ws.default_serp_top_n ?? 25;
          const guestSuffix = ws.guest_only_discovery === true ? ' · GUEST' : '';
          return 'Age <= ' + age + 'd · Min Re-pins ' + repins + ' · Min Saves ' + saves + ' · Top ' + topN + ' · ' + mode + guestSuffix;
        },

        async saveSettings(patch = {}) {
          const { data } = await this.apiJson('/api/workspaces/settings', {
            method: 'PATCH',
            body: JSON.stringify(patch || {})
          });
          if (data?.settings) this.workspaceSettings = data.settings;
          if (data?.cookie_status) this.cookieStatus = data.cookie_status;
          return data;
        },

        async savePinTargetsToWorkspaceSettings() {
          if (this.isSavingPinTargets) return;
          this.isSavingPinTargets = true;
          try {
            const p = this.huntPaths || {};
            const extraction_targets = {
              search: { enabled: Boolean(p.search?.enabled), target_pins: Math.max(25, Math.min(1000, Number(p.search?.target_pins) || 500)) },
              idea_page: { enabled: Boolean(p.idea_page?.enabled), target_pins: Math.max(10, Math.min(1000, Number(p.idea_page?.target_pins) || 250)) },
              boards: { enabled: Boolean(p.boards?.enabled), max_boards: Math.max(1, Math.min(50, Number(p.boards?.max_boards) || 10)), target_pins_per_board: Math.max(25, Math.min(400, Number(p.boards?.target_pins_per_board) || 100)) },
              related_pins: { enabled: Boolean(p.related?.enabled), target_pins: Math.max(25, Math.min(2000, Number(p.related?.target_pins) || 300)) },
              home_feed: { enabled: Boolean(p.home_feed?.enabled), target_pins: Math.max(25, Math.min(2000, Number(p.home_feed?.target_pins) || 250)) }
            };
            await this.saveSettings({ extraction_targets });
            this.pinTargetsPopoverOpen = false;
            this.toast('Saved surface pin targets to Workspace Settings', 'success');
          } catch (err) {
            this.toast('Failed to save pin targets: ' + err.message, 'error');
          } finally {
            this.isSavingPinTargets = false;
          }
        },

        async toggleRelatedAutoTrigger(checked) {
          const nextVal = Boolean(checked);
          const prevVal = this.relatedAutoTriggerEnabled;
          this.relatedAutoTriggerEnabled = nextVal;
          this.isTogglingRelatedAutoTrigger = true;
          try {
            const currentRules = (this.workspaceSettings && this.workspaceSettings.pin_graph_rules) || {};
            await this.saveSettings({ pin_graph_rules: { ...currentRules, auto_trigger_enabled: nextVal } });
            this.toast('Related Auto-Trigger ' + (nextVal ? 'enabled' : 'disabled'), 'success');
          } catch (err) {
            this.relatedAutoTriggerEnabled = prevVal;
            this.toast('Could not update Related Auto-Trigger: ' + err.message, 'error');
          } finally {
            this.isTogglingRelatedAutoTrigger = false;
          }
        },

        onCountryChanged() {
          if (this.huntInput && this.huntInput.trim().length >= 2) this.lookupIdeaPage(this.huntInput);
          this.trendsPage = 1;
        },

        async switchView(view) {
          this.activeView = resolveTab(view, Boolean(this.scopedFolderId));
          if (this.activeView === 'cluster' && this.recentClusters.length === 0) await this.loadRecentClusters();
          else if (this.activeView === 'results') await this.loadCandidates(false);
          else if (this.activeView === 'history') await this.loadOverviewAndRuns();
        },

        async refreshWorkspace(force = true) {
          if (force !== false && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          await Promise.all([
            this.loadSettingsAndCatalogs(),
            this.loadFoldersList(),
            this.loadOverviewAndRuns(),
            this.loadCandidates(false)
          ]);
        },

        async onOmnibarSubmit() {
          await this.runFocusedHunt(this.huntInput);
        },
  `;
}
