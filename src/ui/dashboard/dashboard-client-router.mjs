/**
 * src/ui/dashboard/dashboard-client-router.mjs
 *
 * Lifecycle initialization, SPA route hydration, and creator studio opening
 * (composes `dashboard-client-nav.mjs`). Strictly < 420 LOC.
 */
import { getDashboardClientNavMembers } from './dashboard-client-nav.mjs';

export function getDashboardClientRouterMembers() {
  return `        async init() {
          return this.initDashboard();
        },

        _hydrateFromBootstrapSync() {
          if (typeof window === 'undefined' || !window.PAE || typeof window.PAE.getBootstrapSlice !== 'function') return false;
          const bootFolders = window.PAE.getBootstrapSlice('folders');
          if (!bootFolders || !Array.isArray(bootFolders.folders)) return false;
          this.foldersList = bootFolders.folders;
          this._foldersListPartial = Boolean(bootFolders.partial);
          this._foldersListLoaded = !bootFolders.partial;
          if (this.scopedFolderId) {
            const matched = bootFolders.folders.find((f) => f && String(f.id) === String(this.scopedFolderId)) || null;
            if (matched) {
              this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : { ...matched };
            }
            this.folderFilter = String(this.scopedFolderId);
          }
          return true;
        },

        async initDashboard() {
          if (this._hasInitialized) return;
          this._hasInitialized = true;
          try {
            const savedTheme = typeof localStorage !== 'undefined'
              ? localStorage.getItem('pa_theme')
              : null;
            this.isDark = savedTheme === 'dark';
            if (typeof document !== 'undefined' && document.documentElement) {
              document.documentElement.classList.toggle('dark', this.isDark);
            }
          } catch (_) {}

          this._hydrateFromBootstrapSync();
          const needsMountFolders = this.scopedFolderId
            ? !this.activeFolder
            : !this._foldersListLoaded;
          if (needsMountFolders) {
            this.loadFolders();
          }

          let isDirectDetail = false;
          if (typeof window !== 'undefined') {
            isDirectDetail = Boolean(this._hydrateRouteFromLocation(window.location.pathname || '/', window.location.search || ''));
            window.addEventListener('popstate', () => {
              const directOnPop = Boolean(this._hydrateRouteFromLocation(window.location.pathname || '/', window.location.search || '', true));
              if (!directOnPop && !this._competitorsLoaded && (!this.competitors || this.competitors.length === 0)) {
                this.refreshAll(false).catch((err) => console.error('refreshAll error:', err));
              }
            });
          }

          if (!isDirectDetail) {
            this.refreshAll(false).catch((err) => console.error('refreshAll error:', err));
          }
          this._refreshIcons();
        },

        _hydrateRouteFromLocation(pathname, searchStr = '', isPopstate = false) {
          const RESERVED_SYSTEM_SLUGS = new Set([
            'api', 'fleet', 'settings', 'admin', 'health', 'favicon.ico',
            'robots.txt', 'index.html', 'assets', 'static', 'pin', 'pins',
            'creators', 'creator', 'keywords', 'keyword',
            'overview', 'home', 'dashboard', 'domains', 'folders', 'folder',
            'campaign-folders', 'discovery', 'discover', 'board', 'boards',
            'feed', 'search', 'newborn', 'watchlist', 'radar', 'campaigns', 'pulse', '24h'
          ]);
          const CREATOR_SUB_TABS = {
            links: 'top_urls',
            link: 'top_urls',
            'top-urls': 'top_urls',
            'all-pins': 'all_pins',
            'tracked-pins': 'all_pins',
            pins: 'all_pins',
            boards: 'boards',
            overview: 'overview'
          };

          const segments = String(pathname || '').split('/').filter(Boolean);
          const first = segments[0] || '';
          const second = segments[1] || '';
          const third = segments[2] || '';
          const cleanFirst = first.toLowerCase();

          if (cleanFirst === 'pin' && second) {
            this.openPinPage(second, false);
            return true;
          }

          if ((cleanFirst === 'folders' || cleanFirst === 'campaigns') && second && third.toLowerCase() === 'creators') {
            if (this.activeBoardName) this.closeBoardPage(false);
            if (this.activeCreator) this.closeCreatorProfile(false);
            this.currentTab = 'creators_archive';
            return false;
          }

          if (cleanFirst === 'creators' && second) {
            const handle = second.replace(/^@+/, '').trim();
            if (handle) {
              const thirdLower = third.toLowerCase();
              if (thirdLower && !CREATOR_SUB_TABS[thirdLower]) {
                const decodedThird = _safeDecode(third);
                this.openCreatorByHandle(handle, 'overview', false).then(() => {
                  if (!this.activeCreator) return;
                  const targetSlug = this.normalizeBoardSlug(decodedThird);
                  const matchBoard = (this.activeCreatorBoards || []).find(b =>
                    this.normalizeBoardSlug(b.name) === targetSlug ||
                    (b.name || '').toLowerCase() === decodedThird.replace(/-/g, ' ').toLowerCase()
                  ) || { name: decodedThird.replace(/-/g, ' ') };
                  this.openBoardPage(matchBoard, this.activeCreator, false);
                });
                return true;
              }
              const tab = thirdLower && CREATOR_SUB_TABS[thirdLower] ? CREATOR_SUB_TABS[thirdLower] : 'overview';
              if (thirdLower === 'tracked-pins') this.creatorPinsViewMode = 'tracked';
              this.openCreatorByHandle(handle, tab, false);
              return true;
            }
          }

          if (cleanFirst === 'creators' || cleanFirst === '' || cleanFirst === 'overview' || cleanFirst === 'dashboard') {
            if (isPopstate) {
              if (this.activeBoardName) this.closeBoardPage(false);
              if (this.activeCreator) this.closeCreatorProfile(false);
            }
            this.currentTab = 'creators_archive';
            if (searchStr && !isPopstate) {
              const params = new URLSearchParams(searchStr);
              const targetCreator = this.cleanHandle(params.get('creator') || params.get('competitor') || '');
              const searchFilter = (params.get('search') || params.get('q') || '').trim();
              const action = (params.get('action') || '').trim().toLowerCase();
              if (action === 'track' || action === 'new') {
                this.openAddCompetitorModal();
                if (targetCreator) this.newCompetitorHandle = targetCreator;
              } else if (targetCreator) {
                this.openCreatorByHandle(targetCreator, 'overview', false);
                return true;
              } else if (searchFilter) {
                this.competitorSearch = searchFilter;
              }
            }
            return false;
          }

          if (first && (!RESERVED_SYSTEM_SLUGS.has(cleanFirst) || first.startsWith('@'))) {
            const cleanUser = this.cleanHandle(first);
            this.currentTab = 'creators_archive';
            if ((second === 'pin' || second === 'pins') && third) {
              window.location.href = (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function')
                ? window.PAE.nav.pinHref(third, { query: { creator: cleanUser.toLowerCase() } })
                : ('/pin/' + encodeURIComponent(third) + '?creator=' + encodeURIComponent(cleanUser.toLowerCase()));
              return true;
            }
            if (second && CREATOR_SUB_TABS[second.toLowerCase()]) {
              if (this.activeBoardName) this.closeBoardPage(false);
              const targetTab = CREATOR_SUB_TABS[second.toLowerCase()];
              if (second.toLowerCase() === 'tracked-pins') this.creatorPinsViewMode = 'tracked';
              this.openCreatorByHandle(cleanUser, targetTab, false);
              return true;
            }
            if (second) {
              const decodedSecond = _safeDecode(second);
              this.openCreatorByHandle(cleanUser, 'overview', false).then(() => {
                if (!this.activeCreator) return;
                const targetSlug = this.normalizeBoardSlug(decodedSecond);
                const matchBoard = (this.activeCreatorBoards || []).find(b =>
                  this.normalizeBoardSlug(b.name) === targetSlug ||
                  (b.name || '').toLowerCase() === decodedSecond.replace(/-/g, ' ').toLowerCase()
                ) || { name: decodedSecond.replace(/-/g, ' ') };
                this.openBoardPage(matchBoard, this.activeCreator, false);
              });
              return true;
            }
            if (this.activeBoardName) this.closeBoardPage(false);
            this.openCreatorByHandle(cleanUser, 'overview', false);
            return true;
          }

          if (isPopstate) {
            if (this.activeBoardName) this.closeBoardPage(false);
            if (this.activeCreator) this.closeCreatorProfile(false);
          }
          return false;
        },

        async refreshAll(forceRefresh = true) {
          if (forceRefresh === true && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          this.isLoading = true;
          try {
            if (this.scopedFolderId) {
              await this.loadFolderCreators(this.scopedFolderId, { bypassCache: forceRefresh === true });
            } else if (this.folderFilter) {
              await this.loadFolderCreators(this.folderFilter, { bypassCache: forceRefresh === true });
            } else {
              await this.fetchCompetitors(forceRefresh === true);
            }
          } finally {
            this.isLoading = false;
            this._refreshIcons();
          }
        },

        async openCreatorPage(creator, tab = 'overview', updateHistory = true) {
          if (!creator) return;
          const handle = this.cleanHandle(creator.username).toLowerCase();
          if (!handle) return;

          this.creatorPreviewState = null;
          this.isEnrollingPreviewCreator = false;
          this.includeCurators = false;
          this.activeCreatorTab = tab || 'overview';
          this.currentTab = 'creators_archive';
          this.activeBoardName = null;
          this.activeBoard = null;
          this.creatorTimeRange = '7D';
          this.creatorSelectedMonth = 'all';
          this.creatorMoMMode = false;
          this.creatorChartMode = 'reach';
          this.creatorSnapPage = 1;
          this.creatorBoardPage = 1;
          this.creatorBoardSearch = '';
          this.creatorAllPinSearch = '';
          this.creatorAllPinBoard = '';
          this.creatorAllPinMinSaves = 0;
          this.creatorAllPinSort = 'saves_desc';
          this.pinFilterMinAge = '';
          this.pinFilterMaxAge = '';
          this.pinFilterMinSaves = '';
          this.pinFilterMinRepins = '';
          this.pinFilterMinVelocity = '';
          this.pinFilterLinkState = 'all';
          this.activeCreatorAllPinsPage = 1;
          this.activeCreatorTrackedPinsPage = 1;
          this.activeCreatorTrackedPinsTotalPages = 1;
          this.trackedPinsEnrollmentFilter = 'all';
          this.trackedPinsSearch = '';
          this.trackedPinsSort = 'velocity_desc';
          this.selectedTrackedPinIds = [];
          this.selectedCreatorPinIds = [];
          this.selectAllFilteredMode = false;
          this.selectedBoardIds = [];
          this.crawlMenuOpen = false;
          this.creatorTopUrlSearch = '';
          this.creatorTopUrlsPage = 1;
          this.expandedUrlSlug = '';
          this.expandedUrlPins = [];

          const cached = this._clientCache?.creators?.get(handle);
          if (cached?.detail) {
            this.activeCreator = { ...creator, ...(cached.detail.profile || {}) };
            this.activeCreatorDetail = cached.detail;
            if (typeof this._hydrateDomainWatchlistFromDetail === 'function') this._hydrateDomainWatchlistFromDetail(cached.detail);
            this.activeCreatorSnapshots = this.freezeRows(cached.detail.snapshots || []);
            this.activeCreatorBoards = this.freezeRows(cached.detail.boards || []);
            this.creatorTopUrlsTotal = Number(cached.detail.top_urls_count ?? cached.detail.domain_ecosystem?.ecosystem_unique_urls ?? 0);
          } else {
            this.activeCreator = { ...creator, username: handle };
            this.activeCreatorDetail = null;
            this.activeCreatorSnapshots = [];
            this.activeCreatorBoards = [];
            this.activeCreatorAllPins = [];
            this.activeCreatorAllPinsTotal = 0;
            this.activeCreatorCatalogTotal = 0;
            this.activeCreatorTrackedPins = [];
            this.activeCreatorTrackedPinsTotal = 0;
            this.creatorTopUrlsTotal = 0;
          }

          if (typeof window !== 'undefined') {
            if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
            if (updateHistory) {
              const subSeg = this.activeCreatorTab === 'top_urls' ? 'links'
                : (this.activeCreatorTab === 'all_pins' ? 'all-pins' : (this.activeCreatorTab === 'boards' ? 'boards' : ''));
              const targetPath = (window.PAE?.nav?.creatorHref)
                ? window.PAE.nav.creatorHref(handle, { tracked: true, has_creator_studio: true, subPath: subSeg })
                : this.creatorProfileHref(handle, subSeg);
              if (window.location.pathname !== targetPath) {
                window.history.pushState({ creator: handle, tab: this.activeCreatorTab }, '', targetPath);
              }
            }
          }

          this._abortGates('creator_detail', 'creator_pins', 'creator_urls', 'creator_boards');
          const detailReq = this._nextGate('creator_detail');
          const numericId = this.getNumericCreatorId(creator);
          const detailParams = new URLSearchParams();
          detailParams.set('username', handle);
          if (numericId) detailParams.set('id', String(numericId));
          detailParams.set('include_curators', this.includeCurators ? 'true' : 'false');

          try {
            const detailRes = await this.paeApiJson(
              '/api/creators/detail?' + detailParams.toString(),
              detailReq.signal ? { signal: detailReq.signal } : {}
            );
            if (detailRes.aborted || !detailReq.isCurrent()) return;

            if (!detailRes.ok) {
              if (detailRes.status === 404) {
                await this._probeUnenrolledCreatorPreview(handle, detailReq);
                return;
              }
              this.activeCreator = null;
              this.creatorPreviewState = { status: 'not_found', username: handle, message: 'Could not load profile @' + handle + ' right now.' };
              return;
            }

            const freshDetail = detailRes.data || {};
            this.creatorPreviewState = null;
            this.activeCreatorDetail = freshDetail;
            if (typeof this._hydrateDomainWatchlistFromDetail === 'function') this._hydrateDomainWatchlistFromDetail(freshDetail);
            this.activeCreatorSnapshots = this.freezeRows(freshDetail.snapshots || []);
            const hasEmbeddedBoards = Array.isArray(freshDetail.boards);
            this.activeCreatorBoards = this.freezeRows(hasEmbeddedBoards ? freshDetail.boards : []);
            this.creatorTopUrlsTotal = Number(freshDetail.top_urls_count ?? freshDetail.domain_ecosystem?.ecosystem_unique_urls ?? 0);
            if (freshDetail.profile) {
              this.activeCreator = { ...this.activeCreator, ...freshDetail.profile };
            }
            if (this._clientCache?.creators) {
              this._clientCache.creators.set(handle, { detail: freshDetail, cachedAt: Date.now() });
            }
            if (hasEmbeddedBoards && this._clientCache?.boards) {
              const effId = this.getNumericCreatorId(this.activeCreator) || handle;
              this._clientCache.boards.set(String(effId) + ':' + handle + ':pins_desc', this.activeCreatorBoards);
            }

            const fetches = [this.fetchCreatorAllPins(), this.fetchCreatorTrackedPins()];
            if (this.activeCreatorTab === 'top_urls') {
              fetches.push(this.fetchCreatorTopUrls());
            } else if (this.activeCreatorTab === 'boards') {
              const sortMode = this.creatorBoardSort || 'pins_desc';
              if (!hasEmbeddedBoards || sortMode !== 'pins_desc') {
                fetches.push(this.fetchCreatorBoards(this.activeCreator, sortMode !== 'pins_desc'));
              }
            }
            await Promise.all(fetches);
          } finally {
            if (detailReq.isCurrent()) {
              this._refreshIcons();
            }
          }
        },

${getDashboardClientNavMembers()}`;
}
