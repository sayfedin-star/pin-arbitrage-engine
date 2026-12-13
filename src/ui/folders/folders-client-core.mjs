/**
 * Campaign Folders Client Mixin — Core Lifecycle, 1-Request Boot, Navigation & Actions (< 460 LOC)
 */
export function getFoldersClientCoreMembers() {
  return `
        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#475569',
          onToggleSidebar() { this._refreshIcons(); },
          onToggleTheme(nextDark) {
            this.showToast(nextDark ? 'Dark theme enabled' : 'Light theme enabled', 'info');
            this._refreshIcons();
          }
        }),
        activeFolderId,
        currentRoom: normalizedRoom,
        folderSwitcherOpen: false,
        isSidebarCollapsed: (() => { try { return typeof localStorage !== 'undefined' ? localStorage.getItem('pae_sidebar_collapsed') === 'true' : false; } catch (_) { return false; } })(),
        isMobileMenuOpen: false,
        isDark: typeof localStorage !== 'undefined' ? localStorage.getItem('pa_theme') === 'dark' : false,
        foldersList: [],
        foldersLoading: false,
        activeFolder: null,
        crossoverData: null,
        crossoverLoading: false,
        _folderReqSeq: 0,
        _foldersListAbortController: null,
        _activeFolderAbortController: null,
        _workspaceDefaultsLoaded: false,
        auditDispatching: false,
        newbornHuntDispatching: false,
        openNewFolderModal: false,
        isVisualFeedModalOpen: false,
        visualFeedUser: null,
        visualFeedUsername: '',
        visualFeedPins: [],
        boardFeedModalTitle: '',
        isVisualFeedLoading: false,
        newFolderName: '',
        newFolderDesc: '',
        newFolderColor: '#475569',
        deleteModalFolderId: null,
        folderHubSearch: '',
        colorOptions: ['#0f172a', '#334155', '#475569', '#64748b', '#94a3b8', '#cbd5e1'],

        get totalKeywordsCount() {
          if (this.activeFolderId) {
            return Number(this.activeFolder?.items?.length || this.activeFolder?.keyword_count || this.crossoverData?.summary?.total_keywords || 0);
          }
          return (this.foldersList || []).reduce((acc, f) => acc + (Number(f.keyword_count) || 0), 0);
        },

        get filteredFoldersList() {
          const all = this.foldersList || [];
          const q = String(this.folderHubSearch || '').trim().toLowerCase();
          if (!q) return all;
          return all.filter((f) => {
            const name = String(f?.name || '').toLowerCase();
            const desc = String(f?.description || '').toLowerCase();
            const kwText = Array.isArray(f?.keywords_preview)
              ? f.keywords_preview.map((k) => String(k?.keyword || '')).join(' ').toLowerCase()
              : '';
            return name.includes(q) || desc.includes(q) || kwText.includes(q);
          });
        },

        isValidPinId(pinId) {
          return /^\\d{10,30}$/.test(String(pinId ?? '').trim());
        },

        isPromotedDossier(ad) {
          return Boolean(ad && ad.has_dossier === true && this.isValidPinId(ad.pin_id));
        },

        getPromotedHref(ad) {
          if (!ad) return '#';
          if (this.isPromotedDossier(ad)) {
            return '/pin/' + encodeURIComponent(ad.pin_id) + '?folder_id=' + encodeURIComponent(this.activeFolderId || '');
          }
          const fallbackPin = this.isValidPinId(ad.pin_id) ? ('https://www.pinterest.com/pin/' + encodeURIComponent(ad.pin_id) + '/') : '';
          return this.safeUrl(ad.external_href || ad.destination_url || fallbackPin);
        },

        onHeaderTabClick(ev, room) {
          if (!ev || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0)) return;
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          this.switchRoom(room);
        },

        openTaxonomyPairsTab(ev) {
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.taxStudioActiveTab = 'pairs';
          this.taxStudioPairsMode = 'pairs';
          this.switchRoom('taxonomy', { query: '?tab=pairs' });
          if (this.campTaxLoaded && typeof this.taxStudioSetTab === 'function') {
            this.taxStudioSetTab('pairs');
          }
        },

        headerTabCls(room) {
          return this.currentRoom === room
            ? 'border-slate-900 dark:border-slate-100 text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 font-semibold'
            : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700';
        },

        headerIconCls(room) {
          return this.currentRoom === room ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500';
        },

        headerBadgeCls(room) {
          return this.currentRoom === room
            ? 'font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
            : 'font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700';
        },

        _resolveUrlScopeFilter() {
          if (typeof window === 'undefined' || !window.location) return '';
          const fallbackLoc = String(window.location.href || window.location.pathname || '');
          const qIdx = fallbackLoc.indexOf('?');
          const rawSearch = window.location.search || (qIdx >= 0 ? fallbackLoc.slice(qIdx) : '');
          if (!rawSearch) return '';
          try {
            const raw = String(new URLSearchParams(rawSearch).get('scope') || '').trim().toLowerCase();
            if (!raw) return '';
            const map = {
              all: 'all', newborn: 'newborn_only', newborn_only: 'newborn_only',
              related: 'related_only', related_only: 'related_only',
              active: 'active_only', active_only: 'active_only',
              vault: 'vault_only', vault_only: 'vault_only',
              super: 'super_only', super_only: 'super_only',
              tracked: 'tracked_only', tracked_only: 'tracked_only'
            };
            return map[raw] || '';
          } catch (_) { return ''; }
        },

        _hydrateFromBootstrapSync() {
          if (typeof window === 'undefined' || !window.PAE || typeof window.PAE.getBootstrapSlice !== 'function') return;
          const bootFolders = window.PAE.getBootstrapSlice('folders');
          if (bootFolders && Array.isArray(bootFolders.folders)) {
            this.foldersList = bootFolders.folders;
            if (this.activeFolderId) {
              const matched = bootFolders.folders.find((f) => String(f.id) === String(this.activeFolderId));
              if (matched) {
                this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : { ...matched };
                if (matched.pin_graph_seeds_count != null && this.pinGraphSeedsCount === null) {
                  this.pinGraphSeedsCount = Number(matched.pin_graph_seeds_count);
                }
              }
            }
          }
          const bootWs = window.PAE.getBootstrapSlice('workspace_settings');
          if (bootWs && bootWs.settings && typeof this._applyWorkspaceSettingsDefaults === 'function') {
            this._applyWorkspaceSettingsDefaults(bootWs.settings);
          }
        },

        _applyActiveFolderMetadata(fetched) {
          if (!fetched || typeof fetched !== 'object') return;
          this.activeFolder = this.activeFolder ? { ...this.activeFolder, ...fetched } : { ...fetched };
          if (fetched.promoted_ads_count != null && this.promotedAdsLoaded && !this.promotedAdsFilter?.activeOnly) {
            this.promotedAdsTotal = Number(fetched.promoted_ads_count);
          }
          const taxCount = fetched.taxonomy_terms_count ?? fetched.campaign_total_unique_slugs;
          if (taxCount != null && Number(taxCount) > 0) {
            this.campTaxTotalUniqueSlugs = Number(taxCount);
          }
          if (fetched.pin_graph_seeds_count != null && !this.pinGraphSeedsLoaded) {
            this.pinGraphSeedsCount = Number(fetched.pin_graph_seeds_count);
          }
          this.syncFolderSettingsFromActive();
        },

        switchRoom(room, opts = {}) {
          const raw = String(room || 'crossover').trim().toLowerCase();
          const target = raw === 'settings'
            ? 'settings'
            : (raw === 'taxonomy'
              ? 'taxonomy'
              : ((raw === 'promoted' || raw === 'promoted-ads') ? 'promoted' : 'crossover'));
          this.currentRoom = target;
          if (opts.pushState !== false && this.activeFolderId && typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
            const suffix = target === 'promoted'
              ? '/promoted-ads'
              : (target === 'taxonomy'
                ? '/taxonomy'
                : (target === 'settings' ? '/settings' : ''));
            const queryStr = typeof opts.query === 'string' ? opts.query : '';
            const nextPath = '/campaigns/' + encodeURIComponent(this.activeFolderId) + suffix + queryStr;
            const currentFull = (window.location?.pathname || '') + (window.location?.search || '');
            if (currentFull !== nextPath) {
              try { window.history.pushState({ room: target }, '', nextPath); } catch (_) {}
            }
          }
          if (this.activeFolderId) {
            if (target === 'taxonomy' && !this.campTaxLoaded && !this.campTaxLoading) {
              this.fetchCampaignTaxonomy({ resetPage: false }).catch(() => {});
            } else if (target === 'promoted' && !this.promotedAdsLoaded && !this.promotedAdsLoading) {
              this.loadPromotedAds(true).catch(() => {});
            } else if (target === 'settings') {
              if (!this._workspaceDefaultsLoaded) this.fetchWorkspaceSettingsDefaults().catch(() => {});
              if (!this.activeFolder) this.loadActiveFolder(false).catch(() => {});
            } else if (target === 'crossover' && !this.crossoverData && !this.crossoverLoading) {
              this.fetchCrossoverPage({ refresh: false }).catch(() => {});
            }
          }
          this._refreshIcons();
        },

        async init() {
          if (typeof window !== 'undefined') {
            const urlScope = this._resolveUrlScopeFilter();
            if (urlScope) this.scopeFilter = urlScope;
            window.addEventListener('popstate', () => {
              try {
                const path = window.location.pathname || '';
                const segs = path.split('/').filter(Boolean);
                if ((segs[0] === 'folders' || segs[0] === 'campaigns') && segs[1]) {
                  if (String(segs[1]) !== String(this.activeFolderId || '')) {
                    this.activeFolderId = segs[1];
                    if (typeof this._resetTaxStudioState === 'function') this._resetTaxStudioState();
                    this.pinGraphSeeds = [];
                    this.pinGraphSeedsLoaded = false;
                    this.pinGraphSeedsCount = null;
                    this.selectedStudioPinIds = [];
                  }
                  const subRoute = (segs[2] || '').toLowerCase();
                  if (subRoute === 'settings') {
                    this.currentRoom = 'settings';
                    if (!this._workspaceDefaultsLoaded) this.fetchWorkspaceSettingsDefaults().catch(() => {});
                  } else if (subRoute === 'promoted-ads' || subRoute === 'promoted') {
                    this.currentRoom = 'promoted';
                    if (this.activeFolderId && !this.promotedAdsLoading) this.loadPromotedAds(false).catch(() => {});
                  } else if (subRoute === 'taxonomy') {
                    this.currentRoom = 'taxonomy';
                    if (this.activeFolderId && !this.campTaxLoading) this.fetchCampaignTaxonomy({ resetPage: false }).catch(() => {});
                  } else if (subRoute === 'crossover' || !subRoute) {
                    this.currentRoom = 'crossover';
                    const nextScope = this._resolveUrlScopeFilter();
                    if (nextScope) { this.scopeFilter = nextScope; this.currentPage = 1; }
                    if (this.activeFolderId && !this.crossoverLoading) {
                      this.fetchCrossoverPage({ refresh: false }).catch(() => {});
                    }
                  } else if (subRoute === 'keywords' || subRoute === 'creators' || subRoute === 'domains') {
                    this.currentRoom = subRoute;
                  }
                  this._refreshIcons();
                }
              } catch (_) {}
            });
          }

          if (this.isDark) document.documentElement.classList.add('dark');
          else document.documentElement.classList.remove('dark');

          if (!this.activeFolderId && typeof window !== 'undefined' && window.location?.search) {
            try {
              const urlParams = new URLSearchParams(window.location.search || '');
              const hubQ = (urlParams.get('search') || urlParams.get('q') || '').trim();
              if (hubQ) this.folderHubSearch = hubQ;
            } catch (_) {}
          }

          this._hydrateFromBootstrapSync();

          if (this.activeFolderId) {
            if (this.currentRoom === 'crossover') {
              // One-Request Campaign Overview Boot: single /crossover intelligence request hydrates folder + summary + page 1
              await this.loadActiveFolder(false);
            } else {
              const bootTasks = [this.loadActiveFolder(false)];
              if (this.currentRoom === 'settings') bootTasks.push(this.fetchWorkspaceSettingsDefaults());
              await Promise.all(bootTasks);
              this.syncFolderSettingsFromActive();
              if (this.currentRoom === 'promoted') {
                await this.loadPromotedAds(true);
              } else if (this.currentRoom === 'taxonomy') {
                await this.fetchCampaignTaxonomy({ resetPage: false });
              }
            }
          } else {
            await this.loadFolders();
          }

          this.$watch('searchQuery', async (val) => {
            this.currentPage = 1;
            const trimmed = String(val || '').trim();
            if (trimmed && trimmed.includes('pin.it/') && /pin[.]it[/][a-zA-Z0-9_-]+/i.test(trimmed)) {
              const resolvedId = await this.resolveShortlinkSearch(trimmed);
              if (resolvedId) return;
            }
            if (this.activeFolderId && this.currentRoom === 'crossover' && this._crossoverBooted) {
              this.fetchCrossoverPage({ resetPage: true }).catch(() => {});
            }
          });
          this.$watch('currentRoom', () => {
            if (this.currentRoom === 'promoted' && this.activeFolderId && !this.promotedAdsLoaded && !this.promotedAdsLoading) {
              this.loadPromotedAds(true).catch(() => {});
            } else if (this.currentRoom === 'taxonomy' && this.activeFolderId && !this.campTaxLoaded && !this.campTaxLoading) {
              this.fetchCampaignTaxonomy({ resetPage: false }).catch(() => {});
            }
            this._refreshIcons();
          });
          this._refreshIcons();
        },

        ensureFoldersListLoaded() {
          if ((this.foldersList && this.foldersList.length > 0) || this.foldersLoading) return;
          this.loadFolders(false).catch(() => {});
        },

        async loadFolders(forceRefresh = false) {
          if (forceRefresh === true && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          if (this.activeFolderId && !forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') {
            const bootFolders = window.PAE.getBootstrapSlice('folders');
            if (bootFolders && Array.isArray(bootFolders.folders)) {
              this.foldersList = bootFolders.folders;
              const matched = this.foldersList.find((f) => String(f.id) === String(this.activeFolderId));
              if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
              if (!this.foldersList.length && this.activeFolder) this.foldersList = [this.activeFolder];
              this.foldersLoading = false;
              this._refreshIcons();
              return;
            }
          }
          if (this._foldersListAbortController) {
            try { this._foldersListAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._foldersListAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          this.foldersLoading = true;
          try {
            const url = this.activeFolderId ? '/api/folders?lite=true' : '/api/folders';
            const res = await (window.safeApiFetch || fetch)(url, signal ? { signal } : {});
            if (signal && signal.aborted) return;
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              if (signal && signal.aborted) return;
              this.foldersList = data.folders || [];
              if (this.activeFolderId) {
                const matched = this.foldersList.find((f) => String(f.id) === String(this.activeFolderId));
                if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
              }
            } else if (!this.activeFolder) {
              this.showToast('Failed to load campaigns', 'error');
            }
          } catch (e) {
            if ((signal && signal.aborted) || (e && e.name === 'AbortError')) return;
            if (!this.activeFolder) this.showToast('Network error loading campaigns', 'error');
          } finally {
            if (!signal || !signal.aborted) {
              if (!this.foldersList.length && this.activeFolder) this.foldersList = [this.activeFolder];
              this.foldersLoading = false;
              this._refreshIcons();
            }
          }
        },

        async loadActiveFolder(forceRefresh = false) {
          if (forceRefresh === true && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }

          // Campaign Overview boots from 1 primary server-paginated /crossover request (zero eager /tracked-pins, /pin-graph-seeds, or /taxonomy fetches)
          if (this.currentRoom === 'crossover') {
            await this.fetchCrossoverPage({ refresh: forceRefresh === true, resetPage: false, notifyRefresh: forceRefresh === true });
            return;
          }

          if (this._activeFolderAbortController) {
            try { this._activeFolderAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._activeFolderAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          const reqSeq = ++this._folderReqSeq;
          try {
            const folderUrl = '/api/folders/' + this.activeFolderId + (forceRefresh === true ? '?refresh=true' : '');
            const folderRes = await (window.safeApiFetch || fetch)(folderUrl, signal ? { signal } : {});
            if (reqSeq !== this._folderReqSeq || (signal && signal.aborted)) return;
            if (folderRes.ok) {
              const data = await folderRes.json().catch(() => ({}));
              if (reqSeq !== this._folderReqSeq || (signal && signal.aborted)) return;
              this._applyActiveFolderMetadata(data.folder || null);
            } else {
              const errData = await folderRes.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || ('Failed to load campaign (HTTP ' + folderRes.status + ')'), 'error');
            }
          } catch (e) {
            if ((signal && signal.aborted) || (e && e.name === 'AbortError')) return;
            if (reqSeq !== this._folderReqSeq) return;
            this.showToast('Network error loading campaign', 'error');
          }

          this.crossoverLoading = false;
          if (forceRefresh === true && this.currentRoom === 'settings') {
            this.showToast('Campaign settings refreshed', 'success');
          } else if (forceRefresh === true && this.currentRoom === 'promoted') {
            await this.loadPromotedAds(true);
          } else if (forceRefresh === true && this.currentRoom === 'taxonomy') {
            await this.fetchCampaignTaxonomy({ resetPage: false, refresh: true });
          }
        },

        async runCrossoverAnalysis(isRefresh = false) {
          return this.loadActiveFolder(Boolean(isRefresh));
        },

        async dispatchFolderDeepAudit() {
          if (!this.activeFolderId) return;
          this.auditDispatching = true;
          this.showToast('Dispatching background campaign fleet audit...', 'info');
          try {
            const topN = String(this.getEffectiveSerpTopN());
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/dispatch-audit', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                max_pins: topN,
                max_serp_pins: topN,
                enable_serp_harvest: this.folderSettings?.serp_crawl_enabled !== false ? 'true' : 'false'
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.showToast('Campaign fleet audit dispatched', 'success');
            } else if (res.status === 503 || data.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet audit is unavailable because GitHub automation credentials are not configured on the server.', 'error');
            } else {
              this.showToast(data.message || data.error || 'Failed to dispatch fleet audit', 'error');
            }
          } catch (err) {
            this.showToast('Error triggering fleet audit: ' + err.message, 'error');
          } finally {
            this.auditDispatching = false;
          }
        },

        async triggerNewbornHuntNow() {
          if (!this.activeFolderId || this.newbornHuntDispatching) return;
          if (this.isCampaignNewbornDisabled(this.activeFolderId)) {
            this.showToast('Newborn discovery crawl is disabled for this campaign. Enable it in Campaign Settings to run a hunt.', 'warning');
            return;
          }
          this.newbornHuntDispatching = true;
          this.showToast('Launching campaign Newborn hunt...', 'info');
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/newborn-hunt', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({})
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              const kwCount = Number(data.keywords_count ?? 0);
              const runLabel = data.run_id ? (' (Run #' + data.run_id + ')') : '';
              const summary = kwCount > 0
                ? ('Newborn hunt queued for ' + kwCount + ' keyword(s)' + runLabel)
                : ('Newborn hunt queued' + runLabel);
              this.showToast(summary, 'success');
              this.loadActiveFolder(false).catch(() => {});
            } else if (res.status === 409) {
              this.showToast(data.message || 'Newborn hunt blocked: campaign is paused or Newborn discovery crawl is disabled in Settings.', 'error');
            } else if (res.status === 503 || data.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Newborn fleet hunt is unavailable because GitHub automation credentials are not configured on the server.', 'error');
            } else {
              this.showToast(data.message || data.error || ('Failed to launch Newborn hunt (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Error triggering Newborn hunt: ' + err.message, 'error');
          } finally {
            this.newbornHuntDispatching = false;
            this._refreshIcons();
          }
        }`;
}
