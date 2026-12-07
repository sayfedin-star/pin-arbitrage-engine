/**
 * src/ui/dashboard/dashboard-client-router.mjs
 *
 * Lifecycle initialization, SPA route hydration, tab switching,
 * creator studio opening/closing, and pin navigation. Strictly < 450 LOC.
 */

export function getDashboardClientRouterMembers() {
  return `        getApiUrl(base) {
          return base;
        },

        async init() {
          return this.initDashboard();
        },

        async initDashboard() {
          if (this._hasInitialized) return;
          this._hasInitialized = true;
          try {
            const savedTheme = typeof localStorage !== 'undefined'
              ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme'))
              : null;
            this.isDark = savedTheme === 'dark';
            this.darkMode = this.isDark;
            if (typeof document !== 'undefined' && document.documentElement) {
              document.documentElement.classList.toggle('dark', this.isDark);
            }
          } catch (_) {}

          this.$watch('competitorFilter', () => { this.competitorPage = 1; });
          this.$watch('competitorSearch', () => { this.competitorPage = 1; });
          this.$watch('competitorPageSize', () => { this.competitorPage = 1; });
          this.$watch('competitorSort', () => {
            this.competitorPage = 1;
            this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          });

          this.loadFolders();
          this.loadWatchlistStatus();

          if (typeof window !== 'undefined') {
            this._hydrateRouteFromLocation(window.location.pathname || '/', window.location.search || '');
            window.addEventListener('popstate', () => {
              this._hydrateRouteFromLocation(window.location.pathname || '/', window.location.search || '', true);
            });
          }

          this.refreshAll().catch((err) => console.error('refreshAll error:', err));
          this.$nextTick(() => {
            if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
          });
        },

        _hydrateRouteFromLocation(pathname, searchStr = '', isPopstate = false) {
          const RESERVED_SYSTEM_SLUGS = new Set([
            'api', 'fleet', 'settings', 'admin', 'health', 'favicon.ico',
            'robots.txt', 'index.html', 'assets', 'static', 'pin', 'pins',
            'accounts', 'creators', 'creator', 'pinarchive', 'keywords', 'keyword',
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
            return;
          }

          if ((cleanFirst === 'folders' || cleanFirst === 'campaigns') && second && third.toLowerCase() === 'creators') {
            if (this.activeBoardName) this.closeBoardPage(false);
            if (this.activeCreator) this.closeCreatorProfile(false);
            this.currentTab = 'creators_archive';
            return;
          }

          if (cleanFirst === 'creators' && second) {
            const handle = second.replace(/^@+/, '').trim();
            if (handle) {
              const thirdLower = third.toLowerCase();
              const tab = thirdLower && CREATOR_SUB_TABS[thirdLower] ? CREATOR_SUB_TABS[thirdLower] : 'overview';
              if (thirdLower === 'tracked-pins') this.creatorPinsViewMode = 'tracked';
              this.openCreatorByHandle(handle, tab, false);
              return;
            }
          }

          if (cleanFirst === 'accounts' || cleanFirst === 'creators' || cleanFirst === 'pinarchive' || cleanFirst === '' || cleanFirst === 'overview' || cleanFirst === 'dashboard') {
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
              } else if (searchFilter) {
                this.competitorSearch = searchFilter;
              }
            }
            return;
          }

          if (first && (!RESERVED_SYSTEM_SLUGS.has(cleanFirst) || first.startsWith('@'))) {
            const cleanUser = this.cleanHandle(first);
            this.currentTab = 'creators_archive';
            if ((second === 'pin' || second === 'pins') && third) {
              window.location.href = '/pin/' + encodeURIComponent(third) + '?creator=' + encodeURIComponent(cleanUser.toLowerCase());
              return;
            }
            if (second && CREATOR_SUB_TABS[second.toLowerCase()]) {
              if (this.activeBoardName) this.closeBoardPage(false);
              const targetTab = CREATOR_SUB_TABS[second.toLowerCase()];
              if (second.toLowerCase() === 'tracked-pins') this.creatorPinsViewMode = 'tracked';
              this.openCreatorByHandle(cleanUser, targetTab, false);
              return;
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
              return;
            }
            if (this.activeBoardName) this.closeBoardPage(false);
            this.openCreatorByHandle(cleanUser, 'overview', false);
            return;
          }

          if (isPopstate) {
            if (this.activeBoardName) this.closeBoardPage(false);
            if (this.activeCreator) this.closeCreatorProfile(false);
          }
        },

        async refreshAll() {
          this.isLoading = true;
          try {
            if (this.scopedFolderId) {
              await this.loadFolderCreators(this.scopedFolderId);
            } else if (this.folderFilter) {
              await this.loadFolderCreators(this.folderFilter);
            } else {
              await this.fetchCompetitors();
            }
            await this.loadWatchlistStatus();
          } finally {
            this.isLoading = false;
            this.isOverviewLoaded = true;
            this.$nextTick(() => {
              if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
            });
          }
        },

        switchTab(tab) {
          this._abortSlots('competitors', 'creator_detail', 'creator_pins', 'creator_urls', 'creator_boards');
          if (this.activeBoardName) this.closeBoardPage(false);
          if (this.activeCreator) this.closeCreatorProfile(false);
          this.currentTab = 'creators_archive';
          if (!this._competitorsFullyLoaded || this.competitors.length === 0) this.fetchCompetitors();
          if (typeof window !== 'undefined' && window.location.pathname !== '/creators' && !this.scopedFolderId) {
            window.history.pushState(null, '', '/creators');
          }
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        async openCreatorPage(creator, tab = 'overview', updateHistory = true) {
          if (!creator) return;
          const handle = this.cleanHandle(creator.username).toLowerCase();
          if (!handle) return;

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
            this.activeCreatorSnapshots = cached.detail.snapshots || [];
            this.activeCreatorBoards = cached.detail.boards || [];
            this.creatorTopUrlsTotal = Number(cached.detail.top_urls_count ?? cached.detail.domain_ecosystem?.ecosystem_unique_urls ?? 0);
            this.isCreatorLoading = false;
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
            this.isCreatorLoading = true;
          }

          if (typeof window !== 'undefined') {
            window.scrollTo({ top: 0, behavior: 'smooth' });
            if (updateHistory) {
              let targetPath = '/@' + encodeURIComponent(handle);
              if (this.activeCreatorTab === 'top_urls') targetPath += '/links';
              else if (this.activeCreatorTab === 'all_pins') targetPath += '/all-pins';
              else if (this.activeCreatorTab === 'boards') targetPath += '/boards';
              if (window.location.pathname !== targetPath) {
                window.history.pushState({ creator: handle, tab: this.activeCreatorTab }, '', targetPath);
              }
            }
          }

          this._abortSlots('creator_detail', 'creator_pins', 'creator_urls', 'creator_boards');
          const detailSignal = this._nextAbortSignal('creator_detail');
          const numericId = this.getNumericCreatorId(creator);
          const detailParams = new URLSearchParams();
          detailParams.set('username', handle);
          if (numericId) detailParams.set('id', String(numericId));

          try {
            const detailRes = await (window.apiFetch || fetch)(
              this.getApiUrl('/api/creators/detail?' + detailParams.toString()),
              detailSignal ? { signal: detailSignal } : {}
            );
            if (detailSignal && detailSignal.aborted) return;

            if (!detailRes.ok) {
              this.closeCreatorProfile(false);
              this.showToast('Creator profile @' + handle + ' is not tracked yet.', 'warning');
              return;
            }

            const freshDetail = await detailRes.json();
            if (detailSignal && detailSignal.aborted) return;

            this.activeCreatorDetail = freshDetail;
            this.activeCreatorSnapshots = freshDetail.snapshots || [];
            this.activeCreatorBoards = freshDetail.boards || [];
            this.creatorTopUrlsTotal = Number(freshDetail.top_urls_count ?? freshDetail.domain_ecosystem?.ecosystem_unique_urls ?? 0);
            if (freshDetail.profile) {
              this.activeCreator = { ...this.activeCreator, ...freshDetail.profile };
            }
            if (this._clientCache?.creators) {
              this._clientCache.creators.set(handle, { detail: freshDetail, cachedAt: Date.now() });
            }

            if (this.activeCreatorTab === 'top_urls' && this.externalUrlsCount <= 0) {
              this.activeCreatorTab = 'overview';
            }

            const fetches = [this.fetchCreatorAllPins(), this.fetchCreatorTrackedPins()];
            if (this.activeCreatorTab === 'top_urls' && this.externalUrlsCount > 0) {
              fetches.push(this.fetchCreatorTopUrls());
            } else if (this.activeCreatorTab === 'boards') {
              fetches.push(this.fetchCreatorBoards(this.activeCreator, true));
            }
            await Promise.all(fetches);
          } catch (e) {
            if (this._isAbortError(e, detailSignal)) return;
            console.error('openCreatorPage error:', e);
          } finally {
            if (!detailSignal || !detailSignal.aborted) {
              this.isCreatorLoading = false;
              this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        async openCreatorDossier(creator, tab = 'overview') {
          return this.openCreatorPage(creator, tab, true);
        },

        async openCreatorByHandle(handle, tab = 'overview', updateHistory = true) {
          const clean = this.cleanHandle(handle);
          if (!clean) return;
          const existing = (this.competitors || []).find(c => this.cleanHandle(c.username).toLowerCase() === clean.toLowerCase());
          await this.openCreatorPage(existing || { username: clean, display_name: clean }, tab, updateHistory);
        },

        openCreatorDossierByName(username) {
          return this.openCreatorByHandle(username, 'overview', true);
        },

        switchCreatorTab(tab) {
          this._abortSlots('creator_pins', 'creator_urls', 'creator_boards');
          const nextTab = (tab === 'top_urls' && this.externalUrlsCount <= 0) ? 'overview' : tab;
          this.activeCreatorTab = nextTab;

          if (this.activeCreator) {
            const cleanU = this.cleanHandle(this.activeCreator.username).toLowerCase();
            let targetPath = '/@' + encodeURIComponent(cleanU);
            if (nextTab === 'top_urls') targetPath += '/links';
            else if (nextTab === 'all_pins') targetPath += '/all-pins';
            else if (nextTab === 'boards') targetPath += '/boards';
            if (typeof window !== 'undefined' && window.location.pathname !== targetPath) {
              window.history.pushState({ creator: cleanU, tab: nextTab }, '', targetPath);
            }

            if (nextTab === 'top_urls') this.fetchCreatorTopUrls();
            else if (nextTab === 'all_pins') {
              if (this.creatorPinsViewMode === 'tracked') this.fetchCreatorTrackedPins();
              else this.fetchCreatorAllPins();
            } else if (nextTab === 'boards') {
              this.fetchCreatorBoards(this.activeCreator, false);
            }
          }
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        closeCreatorProfile(updateHistory = true) {
          this.activeCreator = null;
          this.activeCreatorDetail = null;
          this.activeCreatorAllPins = [];
          this.activeCreatorTrackedPins = [];
          this.activeCreatorBoards = [];
          this.activeCreatorSnapshots = [];
          this.activeCreatorTopUrls = [];
          this.selectedCreatorPinIds = [];
          this.selectAllFilteredMode = false;
          this.selectedBoardIds = [];
          this.crawlMenuOpen = false;
          this.expandedUrlSlug = '';
          this.expandedUrlPins = [];
          if (updateHistory && typeof window !== 'undefined') {
            const target = this.scopedFolderId
              ? ('/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/creators')
              : '/creators';
            if (window.location.pathname !== target) {
              window.history.pushState({}, '', target);
            }
          }
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        async openPinPage(pinOrId) {
          if (!pinOrId) return;
          const pinId = typeof pinOrId === 'object' ? String(pinOrId.pin_id || pinOrId.id || '') : String(pinOrId);
          if (!pinId) return;
          const cleanUser = this.cleanHandle(
            this.activeCreator?.username ||
            (typeof pinOrId === 'object' && (pinOrId.creator_username || pinOrId.username)) ||
            ''
          ).toLowerCase();
          if (typeof window !== 'undefined' && typeof sessionStorage !== 'undefined' && sessionStorage) {
            try {
              sessionStorage.setItem('pae_pin_breadcrumb_ctx', JSON.stringify({
                workspaceId: Number(window.__PAE_ACTIVE_WORKSPACE_ID__ || 1),
                pinId,
                source: cleanUser ? 'creator' : 'direct',
                creator: cleanUser,
                board: this.activeBoardName || (typeof pinOrId === 'object' ? (pinOrId.board_name || '') : ''),
                tab: this.activeCreatorTab || 'all_pins',
                returnUrl: window.location.pathname + window.location.search,
                ts: Date.now()
              }));
            } catch (_) {}
          }
          this.activePinId = pinId;
          this.activePinDossier = typeof pinOrId === 'object' ? { ...pinOrId, pin_id: pinId } : { pin_id: pinId };
          if (typeof window !== 'undefined') {
            window.location.href = '/pin/' + encodeURIComponent(pinId);
          }
        },

        openPinDossier(pin) {
          return this.openPinPage(pin);
        },

        async copyPinField(type, text) {
          if (!text) return;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            await window.PAE.copyText(String(text));
          } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
            await navigator.clipboard.writeText(String(text));
          }
          this.showToast('Copied ' + type + ' to clipboard.', 'success');
        }`;
}
