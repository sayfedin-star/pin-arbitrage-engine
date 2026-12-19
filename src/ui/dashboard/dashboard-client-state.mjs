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
        _loadingFolderCreatorsKey: null,
        _loadingFolderCreatorsPromise: null,
        _clientCache: {
          creators: new Map(),
          boards: new Map(),
          topUrls: new Map(),
          pins: new Map()
        },

        ...(typeof window !== 'undefined' && window.PAE && typeof window.PAE.readStudioShellState === 'function'
          ? window.PAE.readStudioShellState()
          : { isDark: false, isSidebarCollapsed: false, isMobileMenuOpen: false }),
        isLoading: false,

        currentTab: 'creators_archive',
        scopedFolderId: _initFolderId,
        activeFolderId: _initFolderId,
        activeFolder: null,
        folderFilter: _initFolderId,
        foldersList: [],
        folderCreatorMap: {},
        scopedFolderCreatorIds: null,
        folderCompetitorTotalsData: null,
        folderAutoDiscoverCreators: true,

        // Radar & Campaign Creators Ledger State (Default sort: 24h Audience Gain Desc)
        competitors: [],
        competitorFilter: 'all',
        creatorRoleFilter: 'all',
        creatorSurfaceFilter: 'all',
        competitorSearch: '',
        competitorPage: 1,
        competitorPageSize: 10,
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
        boardPinsPageSize: 10,
        isLoadingBoardPins: false,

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

        _emitCampaignCounts(folderId, totalCreators = null) {
          const fid = Number(folderId || this.scopedFolderId || this.folderFilter || 0);
          if (!Number.isInteger(fid) || fid <= 0) return;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.emitCampaignCountsUpdated === 'function') {
            window.PAE.emitCampaignCountsUpdated({
              folder_id: fid,
              ...(totalCreators != null && Number.isFinite(Number(totalCreators))
                ? { header_counts: { discovered_creator_count: Number(totalCreators) } }
                : {})
            });
          }
        },

        getCreatorActionHref(creatorOrHandle, subPath) {
          const isObj = Boolean(creatorOrHandle && typeof creatorOrHandle === 'object');
          const handle = this.cleanHandle(isObj ? (creatorOrHandle.username || creatorOrHandle.handle || '') : creatorOrHandle);
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
            const attr = isObj && creatorOrHandle.creator_attribution && typeof creatorOrHandle.creator_attribution === 'object'
              ? creatorOrHandle.creator_attribution
              : null;
            const profStatus = isObj ? String(attr?.profile_status || creatorOrHandle.profile_status || '').toLowerCase() : '';
            const isPersonal = isObj ? Boolean(creatorOrHandle.is_personal_account || profStatus === 'personal') : false;
            const explicitNoStudio = isObj && (creatorOrHandle.has_creator_studio === false || attr?.has_creator_studio === false);
            const isTracked = isObj
              ? Boolean(
                  !isPersonal && !explicitNoStudio && (
                    creatorOrHandle.has_creator_studio === true ||
                    attr?.has_creator_studio === true ||
                    creatorOrHandle.is_tracked ||
                    creatorOrHandle.is_linked ||
                    creatorOrHandle.is_watchlisted ||
                    (creatorOrHandle.competitor_id && !creatorOrHandle.is_removed_404 && profStatus !== 'removed_404')
                  )
                )
              : true;
            return window.PAE.nav.creatorHref(creatorOrHandle, {
              folderId: this.scopedFolderId || this.folderFilter || null,
              subPath: subPath || '',
              tracked: isTracked,
              has_creator_studio: isTracked,
              is_personal_account: isPersonal,
              profile_status: profStatus || null
            });
          }
          return this.creatorProfileHref(handle, subPath);
        },

        isCreatorExternalLink(creatorOrHandle) {
          const href = this.getCreatorActionHref(creatorOrHandle);
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.isExternal === 'function') {
            return window.PAE.nav.isExternal(href);
          }
          return /^https?:\\/\\//i.test(String(href || ''));
        },

        getDomainActionHref(domOrObj, hasDossier) {
          const dom = typeof domOrObj === 'object' && domOrObj ? String(domOrObj.clean_domain || domOrObj.domain || '') : String(domOrObj || '');
          const linkless = (typeof domOrObj === 'object' && domOrObj && domOrObj.is_linkless === true) || this.isOrganicDomain(dom);
          if (linkless) {
            if (hasDossier === false) return '#';
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
              return window.PAE.nav.domainHref('', { folderId: this.scopedFolderId || this.folderFilter || null, campaignScoped: Boolean(this.scopedFolderId) });
            }
            return this.scopedFolderId ? ('/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/domains?domain_type=linkless') : '/domains?domain_type=linkless';
          }
          if (hasDossier === false) {
            return dom ? this.safeUrl('https://' + dom.replace(/^https?:\\/\\//i, '')) : '#';
          }
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
            return window.PAE.nav.domainHref(domOrObj, {
              folderId: this.scopedFolderId || this.folderFilter || null,
              campaignScoped: Boolean(this.scopedFolderId),
              hasDossier: Boolean(hasDossier)
            });
          }
          return hasDossier ? ('/domains/' + encodeURIComponent(dom)) : (dom ? ('https://' + dom) : '#');
        },

        onCreatorLinkClick(ev, creator) {
          if (this._isModifiedNavClick(ev) || this.isCreatorExternalLink(creator)) return;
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

        getKeywordHref(kwOrObj) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.keywordHref === 'function') {
            return window.PAE.nav.keywordHref(kwOrObj, { folderId: this.scopedFolderId || this.folderFilter || null });
          }
          return this.keywordHref(kwOrObj);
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
