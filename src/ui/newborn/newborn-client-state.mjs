/**
 * src/ui/newborn/newborn-client-state.mjs
 *
 * Initial state, lifecycle, workspace `/settings` synchronization,
 * and 1-click `Related Auto-Trigger` toggle for Discovery Studio.
 */

import { getNewbornClientLifecycleJs } from './newborn-client-lifecycle.mjs';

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
        ...(() => {
          const _readSlice = (k) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice(k)
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.[k] ?? null) : null);
          const _bf = _readSlice('folders');
          const _fList = Array.isArray(_bf?.folders) ? _bf.folders : [];
          const _matched = scopedFolderId ? (_fList.find((f) => String(f?.id) === String(scopedFolderId)) || null) : null;
          const _bs = _readSlice('workspace_settings');
          const _ws = _bs?.settings && typeof _bs.settings === 'object' ? _bs.settings : null;
          const _et = _ws?.extraction_targets && typeof _ws.extraction_targets === 'object' ? _ws.extraction_targets : {};
          return {
            foldersList: _fList,
            _foldersListPartial: Boolean(_bf?.partial),
            activeFolder: _matched ? { ..._matched } : null,
            targetCampaignFolderId: scopedFolderId ? String(scopedFolderId) : (_fList[0]?.id ? String(_fList[0].id) : ''),
            workspaceSettings: _ws,
            workspaceSettingsLoaded: Boolean(_ws),
            cookieStatus: _bs?.cookie_status || { has_cookie: true },
            guestOnlyDiscovery: Boolean(_ws?.guest_only_discovery),
            capsuleMode: _ws?.default_capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound',
            huntPaths: {
              search: { enabled: _et.search?.enabled !== false, target_pins: Number(_et.search?.target_pins ?? 500) },
              boards: { enabled: _et.boards?.enabled !== false, max_boards_per_keyword: Number(_et.boards?.max_boards_per_keyword ?? 5), target_pins_per_board: Number(_et.boards?.target_pins_per_board ?? 100) },
              idea_page: { enabled: _et.idea_page?.enabled !== false, target_pins: Number(_et.idea_page?.target_pins ?? 250) },
              home_feed: { enabled: Boolean(_et.home_feed?.enabled), target_pins: Number(_et.home_feed?.target_pins ?? 250) }
            }
          };
        })(),
        isSidebarCollapsed: false,
        isMobileMenuOpen: false,
        isDark: false,
        activeView: resolveTab(initialMode, Boolean(scopedFolderId)),
        isLoading: false,

        // Unified Omnibar & Workspace State
        huntInput: '',
        selectedCountry: 'US',
        supportedCountries: (() => {
          const cat = typeof window !== 'undefined' ? (window.PAE_DISCOVER_CATALOGS || window.PAE?.catalogs) : null;
          if (Array.isArray(cat?.supported_countries) && cat.supported_countries.length > 0) return cat.supported_countries;
          return [
            { code: 'US', label: 'United States (US)' }, { code: 'GB', label: 'United Kingdom (GB)' },
            { code: 'CA', label: 'Canada (CA)' }, { code: 'AU', label: 'Australia (AU)' },
            { code: 'DE', label: 'Germany (DE)' }, { code: 'FR', label: 'France (FR)' }
          ];
        })(),
        l1InterestsCatalog: (() => {
          const cat = typeof window !== 'undefined' ? (window.PAE_DISCOVER_CATALOGS || window.PAE?.catalogs) : null;
          return Array.isArray(cat?.l1_interests_catalog) ? cat.l1_interests_catalog : [];
        })(),
        isSubmittingHunt: false,
        ideaPageInfo: null,
        ideaPageCompact: true,
        ideaPageShowAllRelated: false,
        pinTargetsPopoverOpen: false,
        isSavingPinTargets: false,
        basketTrayOpen: false,
        isLookingUpIdeaPage: false,
        _ideaLookupSeq: 0,
        guestOnlyOverrideTouched: false,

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
        recentClustersExpanded: false,
        selectedClusterKeywords: [],
        _selectedClusterSet: null,
        clusterPage: 1,
        clusterPageSize: 10,
        clusterKeywordsLoading: false,
        clusterServerMode: false,
        clusterFilteredTotal: 0,
        clusterTotalPagesServer: 1,
        clusterSourceCounts: null,
        isSelectingAllMatching: false,
        _clusterSearchTimer: null,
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
        _basketSet: null,
        basketClusterProvenance: {},
        basketVisibleCount: 10,
        basketExpanded: false,
        campaignModalKeywords: [],
        campaignModalFromBasket: true,
        campaignModalFromCluster: false,
        basketCampaignModalOpen: false,
        basketCampaignConflict: null,
        isSubmittingBasketCampaign: false,
        basketCampaignForm: {
          mode: 'existing',
          newName: '',
          existingFolderId: '',
          serpTopN: 25,
          trackTopNDaily: true,
          extractNewbornPins: true,
          guestOnlyDiscovery: false,
          surfaces: { search: true, idea_page: true, boards: true, home_feed: false }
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
        filters: { linkFilter: 'all', ageScope: 'fresh', surface: '', repinFilter: '', annotation: '', search: '', sort: 'repins' },
        expandedPinAnnotations: {},
        pullingAccountPins: {},
        isPullingBulkAccounts: false,
        dossierOpen: false,
        dossierData: null,
        isLoadingDossier: false,
        promoteModalOpen: false,
        promoteCampaignConflict: null,
        promotePinIds: [],
        isPromoting: false,
        promoteForm: { promoteToDailySsot: true, promoteKeyword: false, folderId: '', newFolderName: '' },
        isSendingToCampaign: false,
        quickCampaignModalOpen: false,
        quickCampaignConflict: null,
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
${getNewbornClientLifecycleJs()}
  `;
}
