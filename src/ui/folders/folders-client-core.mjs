/**
 * Campaign Folders Client Mixin — Core Lifecycle, Navigation, CRUD & Utilities (< 350 LOC)
 */
export function getFoldersClientCoreMembers() {
  return `
        activeFolderId,
        currentRoom: normalizedRoom,
        folderSwitcherOpen: false,
        isSidebarCollapsed: (() => {
          try {
            return typeof localStorage !== 'undefined' ? localStorage.getItem('pae_sidebar_collapsed') === 'true' : false;
          } catch (_) { return false; }
        })(),
        isMobileMenuOpen: false,
        toggleSidebar() {
          this.isSidebarCollapsed = !this.isSidebarCollapsed;
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('pae_sidebar_collapsed', this.isSidebarCollapsed ? 'true' : 'false');
            }
          } catch (_) {}
          this.$nextTick(() => {
            if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
          });
        },
        darkMode: typeof localStorage !== 'undefined' ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) === 'dark' : false,
        isDark: typeof localStorage !== 'undefined' ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) === 'dark' : false,
        foldersList: [],
        foldersLoading: false,
        activeFolder: null,
        crossoverData: null,
        crossoverLoading: false,
        _folderReqSeq: 0,
        _foldersListAbortController: null,
        _activeFolderAbortController: null,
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

        get crawledKeywordsCount() {
          if (this.activeFolder?.items && this.activeFolder.items.length > 0) {
            return this.activeFolder.items.filter((i) => (Number(i.pin_count || 0) > 0 || Boolean(i.last_crawled_at))).length;
          }
          const total = this.totalKeywordsCount;
          return total > 0 ? total : 0;
        },

        get pendingKeywordsCount() {
          if (this.activeFolder?.items && this.activeFolder.items.length > 0) {
            return this.activeFolder.items.filter((i) => !(Number(i.pin_count || 0) > 0 || Boolean(i.last_crawled_at))).length;
          }
          return 0;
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

        async init() {
          if (typeof window !== 'undefined') {
            window.addEventListener('popstate', () => {
              try {
                const path = window.location.pathname || '';
                const segs = path.split('/').filter(Boolean);
                if ((segs[0] === 'folders' || segs[0] === 'campaigns') && segs[1]) {
                  const subRoute = (segs[2] || '').toLowerCase();
                  if (subRoute === 'settings') {
                    this.currentRoom = 'settings';
                  } else if (subRoute === 'inbox') {
                    this.currentRoom = 'inbox';
                    if (this.activeFolderId && !this.inboxLoading) {
                      this.loadNewbornInbox(false).catch(() => {});
                    }
                  } else if (subRoute === 'promoted-ads' || subRoute === 'promoted') {
                    this.currentRoom = 'promoted';
                    if (this.activeFolderId && !this.promotedAdsLoading) {
                      this.loadPromotedAds(false).catch(() => {});
                    }
                  } else if (subRoute === 'crossover' || !subRoute) {
                    this.currentRoom = 'crossover';
                    if (this.activeFolderId && !this.crossoverData && !this.crossoverLoading) {
                      this.loadActiveFolder().catch(() => {});
                    }
                  } else if (subRoute === 'keywords' || subRoute === 'creators' || subRoute === 'domains') {
                    this.currentRoom = subRoute;
                  }
                  this.$nextTick(() => {
                    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
                  });
                }
              } catch (_) {}
            });
          }

          if (this.darkMode) {
            document.documentElement.classList.add('dark');
          } else {
            document.documentElement.classList.remove('dark');
          }

          if (!this.activeFolderId && typeof window !== 'undefined' && window.location?.search) {
            try {
              const urlParams = new URLSearchParams(window.location.search || '');
              const hubQ = (urlParams.get('search') || urlParams.get('q') || '').trim();
              if (hubQ) this.folderHubSearch = hubQ;
            } catch (_) {}
          }

          if (this.activeFolderId) {
            await Promise.all([
              this.fetchWorkspaceSettingsDefaults(),
              this.loadActiveFolder()
            ]);
            this.syncFolderSettingsFromActive();
            if (this.currentRoom === 'inbox') {
              await this.loadNewbornInbox(true);
            } else if (this.currentRoom === 'promoted') {
              await this.loadPromotedAds(true);
            }
            this.loadFolders().catch(() => {});
          } else {
            await this.loadFolders();
          }

          this.$watch('searchQuery', async (val) => {
            this.currentPage = 1;
            if (val && String(val).includes('pin.it/') && /pin[.]it[/][a-zA-Z0-9_-]+/i.test(String(val).trim())) {
              await this.resolveShortlinkSearch(String(val).trim());
            }
          });
          this.$watch('currentRoom', () => {
            if (this.currentRoom === 'inbox' && this.activeFolderId && !this.inboxItems.length && !this.inboxLoading) {
              this.loadNewbornInbox(true).catch(() => {});
            } else if (this.currentRoom === 'promoted' && this.activeFolderId && !this.promotedAdsLoaded && !this.promotedAdsLoading) {
              this.loadPromotedAds(true).catch(() => {});
            }
            this._refreshIcons();
          });
          this.$watch('visualHubTab', () => { this._refreshIcons(); });
          this._refreshIcons();
        },

        _refreshIcons() {
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') {
                window.PAE.refreshIcons();
              } else if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
                window.lucide.createIcons();
              }
            });
          }
        },

        toggleTheme() {
          this.darkMode = !this.darkMode;
          this.isDark = this.darkMode;
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('pa_theme', this.darkMode ? 'dark' : 'light');
              localStorage.setItem('pin_theme', this.darkMode ? 'dark' : 'light');
            }
          } catch (_) {}
          if (this.darkMode) {
            document.documentElement.classList.add('dark');
            this.showToast('Dark theme enabled', 'info');
          } else {
            document.documentElement.classList.remove('dark');
            this.showToast('Light theme enabled', 'info');
          }
          this._refreshIcons();
        },

        showToast(message, type = 'info') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toast === 'function') {
            window.PAE.toast(message, type);
          }
        },

        decodeText(raw) {
          if (raw == null) return '';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') {
            return window.PAE.decodeHtmlEntities(raw);
          }
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.decodeHtmlEntities === 'function') {
            return window.PAEFormatters.decodeHtmlEntities(raw);
          }
          return String(raw);
        },

        async loadFolders() {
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
                if (matched) {
                  this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
                }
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
              const fetched = data.folder || null;
              this.activeFolder = fetched ? (this.activeFolder ? { ...this.activeFolder, ...fetched } : fetched) : null;
              if (fetched && fetched.newborn_inbox_count != null && this.inboxCountsLoaded) {
                this.inboxCounts = { ...this.inboxCounts, discovered: Number(fetched.newborn_inbox_count) };
              }
              if (fetched && fetched.promoted_ads_count != null && this.promotedAdsLoaded && !this.promotedAdsFilter?.activeOnly) {
                this.promotedAdsTotal = Number(fetched.promoted_ads_count);
              }
              this.syncFolderSettingsFromActive();
            } else {
              const errData = await folderRes.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || ('Failed to load campaign (HTTP ' + folderRes.status + ')'), 'error');
            }
          } catch (e) {
            if ((signal && signal.aborted) || (e && e.name === 'AbortError')) return;
            if (reqSeq !== this._folderReqSeq) return;
            this.showToast('Network error loading campaign', 'error');
          }

          if (this.currentRoom === 'settings' || this.currentRoom === 'inbox' || this.currentRoom === 'promoted') {
            this.crossoverLoading = false;
            if (forceRefresh === true && this.currentRoom === 'settings') {
              this.showToast('Campaign settings refreshed', 'success');
            } else if (forceRefresh === true && this.currentRoom === 'promoted') {
              await this.loadPromotedAds(true);
            }
            return;
          }

          this.loadTrackedPinsSummary().catch(() => {});
          this.loadPinGraphSeeds().catch(() => {});

          this.crossoverLoading = true;
          try {
            const crossoverUrl = '/api/folders/' + this.activeFolderId + '/crossover' + (forceRefresh === true ? '?refresh=true' : '');
            const crossoverRes = await (window.safeApiFetch || fetch)(crossoverUrl, {
              timeout: 30000,
              retries: 1,
              ...(signal ? { signal } : {})
            });
            if (reqSeq !== this._folderReqSeq || (signal && signal.aborted)) return;
            if (crossoverRes.ok) {
              const cdata = await crossoverRes.json().catch(() => ({}));
              if (reqSeq !== this._folderReqSeq || (signal && signal.aborted)) return;
              this.crossoverData = cdata.crossover || cdata;
              this.computePowerPairs();
              this.currentPage = 1;
              this._pinsCacheKey = '';
              if (forceRefresh === true) {
                const isCooldownCached = Boolean(cdata.crossover?.cooldown_cached || cdata.cooldown_cached);
                this.showToast(isCooldownCached ? 'Using recent snapshot (refresh cooldown active)' : 'Workspace refreshed', 'success');
              }
            } else {
              this.showToast('Failed to compute crossover matrix', 'error');
            }
          } catch (e) {
            if ((signal && signal.aborted) || (e && e.name === 'AbortError')) return;
            if (reqSeq !== this._folderReqSeq) return;
            this.showToast('Crossover analysis timed out or failed', 'error');
          } finally {
            if (reqSeq === this._folderReqSeq && (!signal || !signal.aborted)) {
              this.crossoverLoading = false;
              this._refreshIcons();
            }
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
                crawl_scope: 'all_pins',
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
              if (this.currentRoom === 'inbox') {
                this.loadNewbornInbox(false).catch(() => {});
              }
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
