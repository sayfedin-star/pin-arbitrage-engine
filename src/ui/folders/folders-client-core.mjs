/**
 * Campaign Folders Client Mixin — Core Lifecycle, 1-Request Boot, Navigation & Actions (<= 418 LOC)
 */
import { getFoldersHubControlMembers } from './folders-hub-controls.mjs';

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
        ...(window.PAE && typeof window.PAE.readStudioShellState === 'function'
          ? window.PAE.readStudioShellState()
          : { isDark: false, isSidebarCollapsed: false, isMobileMenuOpen: false }),
        activeFolderId,
        currentRoom: normalizedRoom,
        ...(() => {
          const bf = typeof window !== 'undefined' ? (window.PAE?.getBootstrapSlice?.('folders') ?? window.__PAE_SSR_BOOTSTRAP__?.slices?.folders ?? null) : null;
          const list = Array.isArray(bf?.folders) ? bf.folders : [];
          const matched = activeFolderId ? list.find((f) => String(f?.id) === String(activeFolderId)) : null;
          return { foldersList: list, _foldersListPartial: Boolean(bf?.partial), activeFolder: matched ? { ...matched } : null };
        })(),
        foldersLoading: false, crossoverData: null, crossoverLoading: Boolean(activeFolderId && normalizedRoom === 'crossover'), _folderReqSeq: 0,
        _foldersListAbortController: null, _activeFolderAbortController: null, _workspaceDefaultsLoaded: false,
        auditDispatching: false, newbornHuntDispatching: false, openNewFolderModal: false,
        newFolderName: '', newFolderDesc: '', newFolderColor: '#475569', deleteModalFolderId: null, folderHubSearch: '',
        colorOptions: ['#0f172a', '#334155', '#475569', '#64748b', '#94a3b8', '#cbd5e1'],
${getFoldersHubControlMembers()},

        async _consumePreload(url) {
          const p = typeof window !== 'undefined' && typeof window.__PAE_CONSUME_PRELOAD__ === 'function' ? window.__PAE_CONSUME_PRELOAD__(url) : null;
          const res = p ? await p.catch(() => null) : null;
          return (res && res.ok && res.data) ? res : null;
        },

        async _apiJson(url, opts = {}) {
          const method = String(opts.method || 'GET').toUpperCase();
          if (method === 'GET' && !opts.json && opts.cache !== 'no-store') {
            const pre = await this._consumePreload(url);
            if (pre) return { ok: true, status: pre.status || 200, data: pre.data, error: '' };
          }
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.apiJson === 'function') return window.PAE.apiJson(url, opts);
          const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
          const reqOpts = { method, headers, ...(opts.signal ? { signal: opts.signal } : {}) };
          if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; reqOpts.body = JSON.stringify(opts.json); }
          const res = await (window.PAE?.apiFetch || window.apiFetch)(url, reqOpts);
          const data = await res.json().catch(() => ({}));
          const ok = Boolean(res && res.ok && data && data.success !== false);
          return { ok, status: res ? res.status : 0, data, error: ok ? '' : (data.message || data.error || ('HTTP ' + (res ? res.status : 'ERR'))) };
        },

        _buildUrl(base, params) {
          if (typeof window !== 'undefined' && window.PAE?.buildQueryUrl) return window.PAE.buildQueryUrl(base, params);
          const sp = new URLSearchParams();
          for (const [k, v] of Object.entries(params || {})) { if (v !== '' && v != null) sp.set(k, String(v)); }
          const qs = sp.toString();
          return qs ? (base + '?' + qs) : base;
        },

        get totalKeywordsCount() {
          if (this.activeFolderId) return Number(this.activeFolder?.header_counts?.keyword_count ?? this.activeFolder?.keyword_count ?? this.crossoverData?.summary?.total_keywords ?? 0);
          if (this.folderHubTotalKeywords != null) return Number(this.folderHubTotalKeywords);
          return (this.foldersList || []).reduce((acc, f) => acc + (Number(f.keyword_count) || 0), 0);
        },

        get filteredFoldersList() {
          const all = this.foldersList || [];
          if (this._folderHubServerBacked) return all;
          const q = String(this.folderHubSearch || '').trim().toLowerCase();
          if (!q) return all;
          return all.filter((f) => {
            const kwText = Array.isArray(f?.keywords_preview) ? f.keywords_preview.map((k) => String(k?.keyword || '')).join(' ').toLowerCase() : '';
            return String(f?.name || '').toLowerCase().includes(q) || String(f?.description || '').toLowerCase().includes(q) || kwText.includes(q);
          });
        },

        isValidPinId(pinId) { return /^\\d{10,30}$/.test(String(pinId ?? '').trim()); },
        isPromotedDossier(ad) { return Boolean(ad && ad.has_dossier === true && this.isValidPinId(ad.pin_id)); },

        getPromotedHref(ad) {
          if (!ad) return '#';
          if (this.isPromotedDossier(ad)) return this.pinHref(ad.pin_id);
          const fallbackPin = this.isValidPinId(ad.pin_id) ? ('https://www.pinterest.com/pin/' + encodeURIComponent(ad.pin_id) + '/') : '';
          return this.safeUrl(ad.external_href || fallbackPin || ad.destination_url);
        },

        promotedAdAdvertiserHref(ad) {
          const user = String(ad?.promoter_username || '').replace(/^@+/, '').trim();
          return user ? this.creatorHref({ username: user, has_creator_studio: ad?.has_creator_studio === true, profile_status: ad?.creator_attribution?.profile_status || ad?.profile_status || null, creator_attribution: ad?.creator_attribution || null }) : '';
        },

        promotedAdDomainHref(ad) {
          const dom = ad?.has_domain_dossier === true ? String(ad?.clean_domain || ad?.domain || '').trim() : '';
          return (dom && !this.isLinklessVacuumDomain(dom)) ? this.domainHref(ad) : '';
        },

        onHeaderTabClick(ev, room) {
          if (!ev || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0)) return;
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          this.switchRoom(room);
        },

        headerTabCls(room) { return this.currentRoom === room ? 'border-slate-900 dark:border-slate-100 text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 font-semibold' : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700'; },
        headerIconCls(room) { return this.currentRoom === room ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500'; },
        headerBadgeCls(room) { return this.currentRoom === room ? 'font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700'; },

        _resolveUrlScopeFilter() {
          if (typeof window === 'undefined' || !window.location) return '';
          const loc = String(window.location.href || window.location.pathname || '');
          const rawSearch = window.location.search || (loc.includes('?') ? loc.slice(loc.indexOf('?')) : '');
          if (!rawSearch) return '';
          try {
            const map = { all: 'all', newborn: 'newborn_only', newborn_only: 'newborn_only', related: 'related_only', related_only: 'related_only', active: 'active_only', active_only: 'active_only', vault: 'vault_only', vault_only: 'vault_only' };
            return map[String(new URLSearchParams(rawSearch).get('scope') || '').trim().toLowerCase()] || '';
          } catch (_) { return ''; }
        },

        _hydrateFromBootstrapSync() {
          if (typeof window === 'undefined' || !window.PAE || typeof window.PAE.getBootstrapSlice !== 'function') return;
          const bootFolders = window.PAE.getBootstrapSlice('folders');
          if (bootFolders && Array.isArray(bootFolders.folders)) {
            this.foldersList = bootFolders.folders;
            this._foldersListPartial = Boolean(bootFolders.partial);
            if (this.activeFolderId) {
              const matched = bootFolders.folders.find((f) => String(f.id) === String(this.activeFolderId));
              if (matched) {
                this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : { ...matched };
                if (matched.pin_graph_seeds_count != null && this.pinGraphSeedsCount === null) this.pinGraphSeedsCount = Number(matched.pin_graph_seeds_count);
              }
            }
          }
          const bootWs = window.PAE.getBootstrapSlice('workspace_settings');
          if (bootWs && bootWs.settings && typeof this._applyWorkspaceSettingsDefaults === 'function') this._applyWorkspaceSettingsDefaults(bootWs.settings);
        },

        _applyActiveFolderMetadata(fetched) {
          if (!fetched || typeof fetched !== 'object') return;
          this.activeFolder = this.activeFolder ? { ...this.activeFolder, ...fetched } : { ...fetched };
          if (fetched.promoted_ads_count != null && this.promotedAdsTotal == null && !this.promotedAdsFilter?.activeOnly) this.promotedAdsTotal = Number(fetched.promoted_ads_count);
          const taxCount = fetched.taxonomy_terms_count ?? fetched.campaign_total_unique_slugs;
          if (taxCount != null && Number(taxCount) > 0 && !this.campTaxLoaded) this.campTaxTotalUniqueSlugs = Number(taxCount);
          if (fetched.pin_graph_seeds_count != null && !this.pinGraphSeedsLoaded) this.pinGraphSeedsCount = Number(fetched.pin_graph_seeds_count);
          this.syncFolderSettingsFromActive();
        },

        switchRoom(room, opts = {}) {
          const raw = String(room || 'crossover').trim().toLowerCase();
          const target = raw === 'settings' ? 'settings' : (raw === 'taxonomy' ? 'taxonomy' : ((raw === 'promoted' || raw === 'promoted-ads') ? 'promoted' : 'crossover'));
          if (this.activeFolderId && typeof document !== 'undefined') {
            const hasSettingsDom = Boolean(document.getElementById('room5-folder-name'));
            const hasStudioDom = Boolean(document.getElementById('pins-table-section'));
            const needsFullNav = (target === 'settings' && !hasSettingsDom) || (target !== 'settings' && !hasStudioDom);
            if (needsFullNav && typeof window !== 'undefined' && window.location) {
              const suffix = target === 'promoted' ? '/promoted-ads' : (target === 'taxonomy' ? '/taxonomy' : (target === 'settings' ? '/settings' : ''));
              window.location.assign('/campaigns/' + encodeURIComponent(this.activeFolderId) + suffix + (typeof opts.query === 'string' ? opts.query : ''));
              return;
            }
          }
          this.currentRoom = target;
          if (opts.pushState !== false && this.activeFolderId && typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
            const suffix = target === 'promoted' ? '/promoted-ads' : (target === 'taxonomy' ? '/taxonomy' : (target === 'settings' ? '/settings' : ''));
            const nextPath = '/campaigns/' + encodeURIComponent(this.activeFolderId) + suffix + (typeof opts.query === 'string' ? opts.query : '');
            if (((window.location?.pathname || '') + (window.location?.search || '')) !== nextPath) {
              try { window.history.pushState({ room: target }, '', nextPath); } catch (_) {}
            }
          }
          if (this.activeFolderId) {
            if (target === 'taxonomy' && !this.campTaxLoaded && !this.campTaxLoading) this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: false }).catch(() => {});
            else if (target === 'promoted' && !this.promotedAdsLoaded && !this.promotedAdsLoading) this.loadPromotedAds(true).catch(() => {});
            else if (target === 'settings') {
              if (!this._workspaceDefaultsLoaded) this.fetchWorkspaceSettingsDefaults().catch(() => {});
              if (!this.activeFolder) this.loadActiveFolder(false).catch(() => {});
              this.loadPruneKeywords(false).catch(() => {});
            } else if (target === 'crossover' && !this.crossoverData && !this.crossoverLoading) this.fetchCrossoverPage({ refresh: false }).catch(() => {});
          }
          this._refreshIcons();
        },

        _applyPreloadedCrossover(cdata) {
          const raw = cdata?.crossover || cdata;
          if (!raw || typeof raw !== 'object') return false;
          const _fr = (a) => (typeof window !== 'undefined' && window.PAE?.freezeRows ? window.PAE.freezeRows(a) : a);
          if (Array.isArray(raw.all_pins)) raw.all_pins = _fr(raw.all_pins);
          if (raw.folder) this._applyActiveFolderMetadata(raw.folder);
          if (this.activeFolder && raw.summary) {
            const nc = { ...(this.activeFolder.header_counts || {}), ...(raw.folder?.header_counts || {}), ...(raw.summary.total_unique_pins != null ? { unique_pins_count: Number(raw.summary.total_unique_pins) } : {}), ...(raw.summary.total_keywords != null ? { keyword_count: Number(raw.summary.total_keywords) } : {}), ...(raw.summary.pin_graph_seeds_count != null ? { pin_graph_seeds_count: Number(raw.summary.pin_graph_seeds_count) } : {}) };
            this.activeFolder = { ...this.activeFolder, ...(nc.unique_pins_count != null ? { unique_pins_count: nc.unique_pins_count } : {}), ...(nc.keyword_count != null ? { keyword_count: nc.keyword_count } : {}), header_counts: nc };
          }
          if (raw.summary?.pin_graph_seeds_count != null && !this.pinGraphSeedsLoaded) this.pinGraphSeedsCount = Number(raw.summary.pin_graph_seeds_count);
          if (typeof this._applyCrossoverPagination === 'function') this._applyCrossoverPagination(raw);
          this.crossoverData = raw; this._crossoverBooted = true; this.crossoverLoading = false;
          return true;
        },

        async _bootTaxonomyWithPreload() {
          if (typeof this._taxStudioApplyUrlTabOnce === 'function') this._taxStudioApplyUrlTabOnce();
          const base = '/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy';
          const tab = String(this.taxStudioActiveTab || 'pairs'), pMode = this.taxStudioPairsMode === 'triplets' ? 'triplets' : 'pairs';
          const tLim = Math.max(1, Math.min(40, Number(this.taxStudioTabLimit || 25))), tSort = tab === 'pairs' ? (this.taxStudioPairsSort || 'velocity') : String(this.taxStudioTabSort || '');
          const qs = new URLSearchParams({ surface: this.taxStudioSurface || 'all', tab, pairs_mode: pMode, tab_page: '1', tab_limit: String(tLim) });
          if (tSort) qs.set('tab_sort', tSort);
          const pre = await this._consumePreload(base + '?' + qs.toString());
          if (pre) {
            this._taxStudioCache?.()?.payloads?.set?.([base, this.taxStudioSurface || 'all', 'rel:auto', '', '', '', tab, pMode, 1, tLim, tSort].join('|'), pre.data);
            this.taxStudioApplyPayload(pre.data); return;
          }
          await this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: false });
        },

        async init() {
          if (typeof window !== 'undefined') {
            const urlScope = this._resolveUrlScopeFilter();
            if (urlScope) this.scopeFilter = urlScope;
            window.addEventListener('popstate', () => {
              try {
                const segs = (window.location.pathname || '').split('/').filter(Boolean);
                if ((segs[0] === 'folders' || segs[0] === 'campaigns') && segs[1]) {
                  const folderChanged = String(segs[1]) !== String(this.activeFolderId || '');
                  if (folderChanged) {
                    if (this._crossoverAbortController) { try { this._crossoverAbortController.abort(); } catch (_) {} }
                    this._crossoverReqSeq = (this._crossoverReqSeq || 0) + 1;
                    this.crossoverLoading = false; this.crossoverData = null; this._crossoverBooted = false;
                    if (typeof this._resetCrossoverPagination === 'function') this._resetCrossoverPagination();
                    this.activeFolderId = segs[1];
                    const matched = (this.foldersList || []).find((f) => String(f?.id) === String(segs[1]));
                    this.activeFolder = matched ? { ...matched } : null;
                    if (typeof this._resetTaxStudioState === 'function') this._resetTaxStudioState();
                    this.promotedAdsLoaded = false;
                    this.pinGraphSeeds = []; this.pinGraphSeedsLoaded = false; this.pinGraphSeedsCount = null; this.selectedStudioPinIds = [];
                    this.pruneKeywords = []; this.pruneKeywordsLoaded = false; this._pruneKeywordsFolderId = null;
                  }
                  const sub = (segs[2] || '').toLowerCase();
                  if (sub === 'settings') { this.currentRoom = 'settings'; if (!this._workspaceDefaultsLoaded) this.fetchWorkspaceSettingsDefaults().catch(() => {}); if (folderChanged) this.loadActiveFolder(false).catch(() => {}); this.loadPruneKeywords(false).catch(() => {}); }
                  else if (sub === 'promoted-ads' || sub === 'promoted') { this.currentRoom = 'promoted'; if (this.activeFolderId && (folderChanged || !this.promotedAdsLoading)) this.loadPromotedAds(folderChanged).catch(() => {}); }
                  else if (sub === 'taxonomy') { this.currentRoom = 'taxonomy'; if (this.activeFolderId && (folderChanged || !this.campTaxLoading)) this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: false }).catch(() => {}); }
                  else if (sub === 'crossover' || !sub) {
                    this.currentRoom = 'crossover';
                    const nextScope = this._resolveUrlScopeFilter();
                    if (folderChanged) { this.scopeFilter = nextScope || 'all'; this.currentPage = 1; }
                    else if (nextScope) { this.scopeFilter = nextScope; this.currentPage = 1; }
                    if (this.activeFolderId) this.fetchCrossoverPage({ refresh: false }).catch(() => {});
                  } else if (sub === 'keywords' || sub === 'creators' || sub === 'domains') this.currentRoom = sub;
                  this._refreshIcons();
                }
              } catch (_) {}
            });
          }

          if (this.isDark) document.documentElement.classList.add('dark');
          else document.documentElement.classList.remove('dark');

          this._initHubQueryFromUrl();
          this._hydrateFromBootstrapSync();

          if (this.activeFolderId) {
            const hasBootHeader = Boolean(this.activeFolder && this.activeFolder.header_counts && String(this.activeFolder.id) === String(this.activeFolderId));
            if (this.currentRoom === 'crossover') {
              const preUrl = '/api/folders/' + encodeURIComponent(this.activeFolderId) + '/crossover?' + this.buildCrossoverQueryString({ refresh: false });
              const pre = await this._consumePreload(preUrl);
              if (!(pre && this._applyPreloadedCrossover(pre.data))) await this.loadActiveFolder(false);
            } else {
              const bootTasks = [];
              if (this.currentRoom === 'settings' || !hasBootHeader) bootTasks.push(this.loadActiveFolder(false));
              else this._applyActiveFolderMetadata(this.activeFolder);
              if (this.currentRoom === 'settings') bootTasks.push(this.fetchWorkspaceSettingsDefaults(), this.loadPruneKeywords(false));
              else if (this.currentRoom === 'promoted') bootTasks.push(this.loadPromotedAds(true));
              else if (this.currentRoom === 'taxonomy') bootTasks.push(this._bootTaxonomyWithPreload());
              await Promise.all(bootTasks);
              this.syncFolderSettingsFromActive();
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
            if (this.currentRoom === 'promoted' && this.activeFolderId && !this.promotedAdsLoaded && !this.promotedAdsLoading) this.loadPromotedAds(true).catch(() => {});
            else if (this.currentRoom === 'taxonomy' && this.activeFolderId && !this.campTaxLoaded && !this.campTaxLoading) this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: false }).catch(() => {});
            this._refreshIcons();
          });
          this._refreshIcons();
        },

        ensureFoldersListLoaded() {
          if ((this.foldersList && this.foldersList.length > 0 && !this._foldersListPartial) || this.foldersLoading) return;
          this.loadFolders(false).catch(() => {});
        },

        async loadFolders(forceRefresh = false) {
          if (forceRefresh === true && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') window.PAE.invalidateBootstrap();
          if (this.activeFolderId && !forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') {
            const bootFolders = window.PAE.getBootstrapSlice('folders');
            if (bootFolders && Array.isArray(bootFolders.folders) && !bootFolders.partial) {
              this.foldersList = bootFolders.folders;
              this._foldersListPartial = false;
              const matched = this.foldersList.find((f) => String(f.id) === String(this.activeFolderId));
              if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
              if (!this.foldersList.length && this.activeFolder) this.foldersList = [this.activeFolder];
              this.foldersLoading = false; this._refreshIcons(); return;
            }
          }
          if (this._foldersListAbortController) { try { this._foldersListAbortController.abort(); } catch (_) {} }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._foldersListAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          this.foldersLoading = true;
          try {
            const url = this.activeFolderId ? '/api/folders?lite=true' : this.buildHubFoldersUrl(forceRefresh === true);
            const res = await this._apiJson(url, signal ? { signal } : {});
            if (res.aborted || (signal && signal.aborted)) return;
            if (res.ok) {
              if (this.activeFolderId) {
                this.foldersList = res.data.folders || [];
                this._foldersListPartial = false;
                const matched = this.foldersList.find((f) => String(f.id) === String(this.activeFolderId));
                if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
              } else {
                this.applyHubFoldersResponse(res.data);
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
              this.foldersLoading = false; this._refreshIcons();
            }
          }
        },

        async loadActiveFolder(forceRefresh = false) {
          if (forceRefresh === true && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') window.PAE.invalidateBootstrap();
          if (this.currentRoom === 'crossover') {
            await this.fetchCrossoverPage({ refresh: forceRefresh === true, resetPage: false, notifyRefresh: forceRefresh === true });
            if (forceRefresh === true && this.pruneKeywordsLoaded) this.loadPruneKeywords(true).catch(() => {});
            return;
          }
          if (this._activeFolderAbortController) { try { this._activeFolderAbortController.abort(); } catch (_) {} }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._activeFolderAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          const reqSeq = ++this._folderReqSeq;
          try {
            const folderUrl = '/api/folders/' + this.activeFolderId + (forceRefresh === true ? '?refresh=true' : '');
            const res = await this._apiJson(folderUrl, signal ? { signal } : {});
            if (res.aborted || reqSeq !== this._folderReqSeq || (signal && signal.aborted)) return;
            if (res.ok) this._applyActiveFolderMetadata(res.data.folder || null);
            else this.showToast(res.error || ('Failed to load campaign (HTTP ' + res.status + ')'), 'error');
          } catch (e) {
            if ((signal && signal.aborted) || (e && e.name === 'AbortError') || reqSeq !== this._folderReqSeq) return;
            this.showToast('Network error loading campaign', 'error');
          }
          this.crossoverLoading = false;
          if (forceRefresh === true && this.currentRoom === 'settings') { await this.loadPruneKeywords(true); this.showToast('Campaign settings refreshed', 'success'); }
          else if (forceRefresh === true && this.currentRoom === 'promoted') await this.loadPromotedAds(true);
          else if (forceRefresh === true && this.currentRoom === 'taxonomy') await this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: true });
        },

        async runCrossoverAnalysis(isRefresh = false) { return this.loadActiveFolder(Boolean(isRefresh)); },

        async dispatchFolderDeepAudit() {
          if (!this.activeFolderId) return;
          this.auditDispatching = true;
          this.showToast('Dispatching background campaign fleet audit...', 'info');
          try {
            const res = await this._apiJson('/api/folders/' + this.activeFolderId + '/dispatch-audit', {
              method: 'POST', json: { max_serp_pins: String(this.getEffectiveSerpTopN()), enable_serp_harvest: this.folderSettings?.serp_crawl_enabled !== false ? 'true' : 'false' }
            });
            if (res.ok && res.data.success) this.showToast('Campaign fleet audit dispatched', 'success');
            else if (res.status === 503 || res.data?.error === 'GITHUB_TOKEN_MISSING') this.showToast('Background fleet audit is unavailable because GitHub automation credentials are not configured on the server.', 'error');
            else this.showToast(res.error || 'Failed to dispatch fleet audit', 'error');
          } catch (err) { this.showToast('Error triggering fleet audit: ' + err.message, 'error'); }
          finally { this.auditDispatching = false; }
        },

        async triggerNewbornHuntNow() {
          if (!this.activeFolderId || this.newbornHuntDispatching) return;
          if (this.isCampaignNewbornDisabled(this.activeFolderId)) { this.showToast('Newborn discovery crawl is disabled for this campaign. Enable it in Campaign Settings to run a hunt.', 'warning'); return; }
          this.newbornHuntDispatching = true;
          this.showToast('Launching campaign Newborn hunt...', 'info');
          try {
            const idemKey = window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('nbhunt') : ('nbhunt_' + Date.now());
            const res = await this._apiJson('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/newborn-hunt', { method: 'POST', timeout: 45000, headers: { 'Idempotency-Key': idemKey }, json: {} });
            const data = res.data || {};
            if (res.ok) {
              const kwCount = Number(data.keywords_count ?? 0), runLabel = data.run_id ? (' (Run #' + data.run_id + ')') : '';
              this.showToast(kwCount > 0 ? ('Newborn hunt queued for ' + kwCount + ' keyword(s)' + runLabel) : ('Newborn hunt queued' + runLabel), 'success');
              this.loadActiveFolder(false).catch(() => {});
            } else if (res.status === 409) this.showToast(data.message || 'Newborn hunt blocked: campaign is paused or Newborn discovery crawl is disabled in Settings.', 'error');
            else if (res.status === 503 || data.error === 'GITHUB_TOKEN_MISSING') this.showToast('Newborn fleet hunt is unavailable because GitHub automation credentials are not configured on the server.', 'error');
            else this.showToast(res.error || ('Failed to launch Newborn hunt (HTTP ' + res.status + ')'), 'error');
          } catch (err) { this.showToast('Error triggering Newborn hunt: ' + err.message, 'error'); }
          finally { this.newbornHuntDispatching = false; this._refreshIcons(); }
        }`;
}
