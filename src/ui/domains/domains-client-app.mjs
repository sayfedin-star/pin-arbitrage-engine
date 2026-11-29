/**
 * Domains Client Application Script (Alpine.js domainsApp)
 */
export function getDomainsClientAppScript() {
  return `  <script>
    function domainsApp(initialDomain = '', scopedFolderId = '') {
      return {
        scopedFolderId: scopedFolderId || '',
        activeFolderId: scopedFolderId || '',
        activeFolder: null,
        crossoverData: null,
        actionsOpen: false,
        pinnedDomains: new Set(),
        pinnedOnly: false,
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
            if (window.lucide) window.lucide.createIcons();
          });
        },
        isDark: (() => {
          try {
            return typeof localStorage !== 'undefined' ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) === 'dark' : false;
          } catch (_) { return false; }
        })(),
        darkMode: (() => {
          try {
            return typeof localStorage !== 'undefined' ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) === 'dark' : false;
          } catch (_) { return false; }
        })(),
        loading: false,
        refreshingRollup: false,
        domains: [],
        overview: {
          total_domains: 0,
          top5_monopoly_pct: 0,
          baby_giants_count: 0,
          multi_account_count: 0,
          avg_pins_per_url: 1.0
        },
        folders: [],
        totalDomains: 0,
        currentPage: 1,
        totalPages: 1,
        limit: 50,

        // Filters
        searchQuery: '',
        selectedFolderId: scopedFolderId || '',
        selectedPillar: 'all',
        activePreset: 'all',
        selectedAdNetwork: 'all',
        ageFilter: 'all',
        rankFilter: 'all',
        savesFilter: 'all',
        sizeFilter: 'all',
        logicMode: 'and',
        sortBy: 'visibility',

        // Deep Dossier Studio State (Dedicated Full-Page Route /domains/:domain)
        isDossierOpen: Boolean(initialDomain),
        dossierDomain: initialDomain || '',
        dossierLoading: false,
        dossierData: null,
        dossierTab: 'hub', // 'hub' | 'accounts' | 'visual_dna'
        dossierHubMode: 'articles', // 'articles' | 'pins' | 'keywords'
        dossierSelectedKeyword: '',
        dossierShowAllKeywordsStrip: false,
        dossierExpandedArticles: {},
        dossierExpandedKeywords: {},
        dossierExpandedPinKws: {},
        dossierExpandedArtKws: {},
        dossierSearch: '',
        dossierSort: 'saves',
        dossierStatusFilter: 'all', // 'all' | 'active' | 'displaced' | 'catalog'
        dossierPinsPage: 1,
        dossierPinsPerPage: 25,
        dossierArticlesPage: 1,
        dossierArticlesPerPage: 15,
        _dossierReqSeq: 0,
        _pinnedReqSeq: 0,
        _dossierAbortController: null,
        _blueprintAbortController: null,

        // Arbitrage Attack Blueprint Modal State (Pillar 6)
        isBlueprintModalOpen: false,
        blueprintLoading: false,
        blueprintData: null,

        // Age & Ad Verification & Batch Progress State
        enrichingDomains: {},
        enrichingAds: {},
        batchEnriching: false,
        batchProgress: { done: 0, total: 0 },
        globalEnriching: false,
        globalStats: {
          total_domains: 0,
          checked_domains: 0,
          resolved_domains: 0,
          failed_domains: 0,
          unchecked_domains: 0,
          percent_complete: 0
        },
        globalAdsEnriching: false,
        globalAdsStats: {
          total_domains: 0,
          checked_domains: 0,
          total_checked: 0,
          unchecked_domains: 0,
          percent_complete: 0,
          raptive_count: 0,
          mediavine_count: 0,
          journey_count: 0,
          ezoic_count: 0,
          hbagency_count: 0,
          monumetric_count: 0,
          shemedia_count: 0,
          freestar_count: 0,
          playwire_count: 0,
          snigel_count: 0,
          adsense_count: 0,
          affiliate_count: 0,
          protected_count: 0,
          failed_count: 0,
          switched_count: 0
        },
        batchAdsEnriching: false,
        batchAdsProgress: { done: 0, total: 0 },

        toasts: [],
        loadError: null,
        _loadDomainsAbortController: null,
        _loadReqSeq: 0,

        init() {
          const safeDecodeDomain = (raw) => {
            try { return decodeURIComponent(raw); } catch (_) { return String(raw || ''); }
          };
          if (typeof window !== 'undefined') {
            // Parse URL parameters for deep-linking from Pin Dossier (LND-814)
            if (window.location?.search) {
              try {
                const urlParams = new URLSearchParams(window.location.search);
                const qParam = urlParams.get('q') || urlParams.get('domain') || urlParams.get('search');
                if (qParam && qParam.trim()) {
                  this.searchQuery = qParam.trim();
                }
                const folderParam = urlParams.get('folder_id');
                if (folderParam && !this.selectedFolderId) {
                  this.selectedFolderId = String(folderParam);
                }
              } catch (_) {}
            }
          }
          if (this.scopedFolderId) {
            this.selectedFolderId = String(this.scopedFolderId);
            this.fetchPinnedDomains();
            (async () => {
              try {
                const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.scopedFolderId));
                if (res.ok) {
                  const data = await res.json();
                  if (data?.folder) this.activeFolder = data.folder;
                  else if (data?.id) this.activeFolder = data;
                }
              } catch (_) {}
            })();
          }
          if (!this.scopedFolderId && this.selectedFolderId) { this.fetchPinnedDomains(); }
          this.$watch('selectedFolderId', (val) => { if (!this.scopedFolderId) this.fetchPinnedDomains(val); });
          this.$watch('dossierTab', (val) => {
            if (val === 'urls') { this.dossierTab = 'hub'; this.dossierHubMode = 'articles'; }
            else if (val === 'pins') { this.dossierTab = 'hub'; this.dossierHubMode = 'pins'; }
            else if (val === 'keywords' || val === 'monopoly') { this.dossierTab = 'hub'; this.dossierHubMode = 'keywords'; }
            if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          });
          this.$watch('dossierHubMode', () => { if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); }); });
          this.$watch('dossierSelectedKeyword', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.$watch('dossierSearch', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.$watch('dossierSort', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.$watch('dossierStatusFilter', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.fetchFolders();
          this.loadDomains();
          // Defer heavy database-wide aggregations to background idle so leaderboard query gets 100% database priority
          setTimeout(() => {
            this.fetchGlobalEnrichStatus();
            this.fetchGlobalAdsStatus();
          }, 1500);

          // Sync Dedicated Full-Page Route & Browser History
          // [INVARIANT: FOLDER-SCOPED-POPSTATE-PRESERVATION]
          if (typeof window !== 'undefined') {
            window.addEventListener('popstate', (e) => {
              const stateDomain = e.state?.domain;
              const pathMatch = window.location.pathname.match(/(?:\\/(?:folders|campaigns)\\/[^/]+)?\\/(?:keywords\\/)?domains\\/([^/?#]+)/);
              const urlDomain = pathMatch ? safeDecodeDomain(pathMatch[1]) : '';
              const target = stateDomain || urlDomain;
              if (target) {
                this.openDossier(target, false);
              } else {
                this.closeDossier(false);
              }
            });

            if (this.dossierDomain) {
              this.openDossier(this.dossierDomain, false);
            } else {
              const pathMatch = window.location.pathname.match(/(?:\\/(?:folders|campaigns)\\/[^/]+)?\\/(?:keywords\\/)?domains\\/([^/?#]+)/);
              if (pathMatch && pathMatch[1]) {
                this.openDossier(safeDecodeDomain(pathMatch[1]), false);
              }
            }
          }
        },

        toggleTheme() {
          this.darkMode = !this.darkMode;
          this.isDark = this.darkMode;
          try {
            if (this.darkMode) {
              if (typeof document !== 'undefined' && document.documentElement) {
                document.documentElement.classList.add('dark');
              }
              if (typeof localStorage !== 'undefined') {
                localStorage.setItem('pa_theme', 'dark');
                localStorage.setItem('pin_theme', 'dark');
              }
            } else {
              if (typeof document !== 'undefined' && document.documentElement) {
                document.documentElement.classList.remove('dark');
              }
              if (typeof localStorage !== 'undefined') {
                localStorage.setItem('pa_theme', 'light');
                localStorage.setItem('pin_theme', 'light');
              }
            }
          } catch (_) {}
        },

        toggleDarkMode() {
          this.toggleTheme();
        },

        showToast(message, type = 'info') {
          const id = Date.now() + Math.random();
          this.toasts.push({ id, message, type });
          setTimeout(() => this.removeToast(id), 4000);
        },

        removeToast(id) {
          this.toasts = this.toasts.filter(t => t.id !== id);
        },

        safeColor(color, fallback = '#888888') {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeColor === 'function') {
            return window.PAEFormatters.safeColor(color, fallback);
          }
          // @deprecated VM fallback when shared-head formatters are absent
          const rawFb = typeof fallback === 'string' ? fallback.trim() : '';
          const fb = /^#[0-9a-fA-F]{6}$/.test(rawFb)
            ? rawFb
            : (/^#[0-9a-fA-F]{3}$/.test(rawFb)
              ? ('#' + rawFb[1] + rawFb[1] + rawFb[2] + rawFb[2] + rawFb[3] + rawFb[3])
              : '#888888');
          if (!color || typeof color !== 'string') return fb;
          const s = color.trim();
          if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
          if (/^#[0-9a-fA-F]{3}$/.test(s)) {
            return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
          }
          return fb;
        },

        safeUrl(url) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeUrl === 'function') {
            return window.PAEFormatters.safeUrl(url);
          }
          // @deprecated VM fallback when shared-head formatters are absent
          if (!url) return '#';
          const s = String(url).replace(/[\\u0000-\\u001F\\u007F]/g, '').trim();
          if (/^https?:\\/\\//i.test(s) || (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\\\'))) return s;
          return '#';
        },

        sanitizeCsvCell(val) {
          let str = String(val == null ? '' : val);
          const code = str.charCodeAt(0);
          if (code === 61 || code === 43 || code === 45 || code === 64 || code === 9 || code === 10 || code === 13) {
            str = "'" + str;
          }
          return '"' + str.replace(/"/g, '""') + '"';
        },

        formatNumber(num) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatNumber === 'function') {
            return window.PAEFormatters.formatNumber(num);
          }
          // @deprecated VM fallback when shared-head formatters are absent
          if (num === null || num === undefined) return '0';
          const n = Number(num);
          if (isNaN(n)) return '0';
          return n.toLocaleString();
        },

        async fetchFolders() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders');
            if (res.ok) {
              const data = await res.json();
              this.folders = Array.isArray(data.folders) ? data.folders : (Array.isArray(data) ? data : []);
              if (this.scopedFolderId) {
                this.selectedFolderId = String(this.scopedFolderId);
                const matched = this.folders.find(f => String(f.id) === String(this.scopedFolderId));
                if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
              }
            }
          } catch (_) {}
        },

        async loadDomains(resetPage = false, forceRefresh = false) {
          if (resetPage) this.currentPage = 1;
          this.loading = true;
          this.loadError = null;

          if (this._loadDomainsAbortController) {
            this._loadDomainsAbortController.abort();
          }
          this._loadDomainsAbortController = new AbortController();
          const signal = this._loadDomainsAbortController.signal;
          const reqSeq = ++this._loadReqSeq;

          const params = new URLSearchParams({
            page: String(this.currentPage),
            limit: String(this.limit),
            sort: this.sortBy,
            preset: this.activePreset,
            pillar: this.selectedPillar
          });

          // [INVARIANT: CACHE-BUSTED-DOMAIN-LOAD] Guarantee fresh reads on manual refreshes
          if (forceRefresh) {
            params.set('refresh', 'true');
            params.set('_t', Date.now().toString());
          }

          if (this.searchQuery.trim()) {
            params.set('search', this.searchQuery.trim());
          }
          if (this.selectedFolderId) {
            params.set('folder_id', this.selectedFolderId);
          }
          if (this.pinnedOnly) {
            params.set('pinned_only', 'true');
          }
          if (this.selectedAdNetwork && this.selectedAdNetwork !== 'all') {
            params.set('ad_network', this.selectedAdNetwork);
          }
          if (this.ageFilter && this.ageFilter !== 'all') {
            params.set('age_filter', this.ageFilter);
          }
          if (this.rankFilter && this.rankFilter !== 'all') {
            params.set('rank_filter', this.rankFilter);
          }
          if (this.savesFilter && this.savesFilter !== 'all') {
            params.set('saves_filter', this.savesFilter);
          }
          if (this.sizeFilter && this.sizeFilter !== 'all') {
            params.set('size_filter', this.sizeFilter);
          }
          if (this.logicMode) {
            params.set('logic_mode', this.logicMode);
          }

          try {
            const fetchFn = window.safeApiFetch || fetch;
            const res = await fetchFn('/api/domains?' + params.toString(), {
              signal,
              timeout: 18000,
              cache: forceRefresh ? 'no-store' : 'default',
              headers: { 'Accept': 'application/json' }
            });
            if (reqSeq !== this._loadReqSeq) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (reqSeq !== this._loadReqSeq) return;
            if (data.success === false) throw new Error(data.error || 'Server error');

            let rawDomains = Array.isArray(data.domains) ? data.domains : [];
            if (this.pinnedOnly && !data.pinned_scoped && this.pinnedDomains.size > 0) {
              rawDomains = rawDomains.filter(d => this.pinnedDomains.has((d.domain || '').toLowerCase()));
            }
            if (this.pinnedOnly && !data.pinned_scoped && (this.scopedFolderId || this.selectedFolderId) && this.pinnedDomains.size === 0 && !data.workspace_scoped) {
              rawDomains = [];
            }
            this.domains = rawDomains;
            this.overview = data.overview || this.overview;
            this.totalDomains = data.total ?? (data.overview?.total_domains ?? 0);
            this.totalPages = data.total_pages || Math.max(1, Math.ceil(this.totalDomains / this.limit));
          } catch (err) {
            if (err.name === 'AbortError') return;
            if (reqSeq !== this._loadReqSeq) return;
            console.error('[DomainRadar] loadDomains error:', err);
            this.loadError = err.message || 'Failed to connect to domain intelligence';
            this.showToast('Failed to load domains: ' + err.message, 'error');
          } finally {
            if (reqSeq === this._loadReqSeq) {
              this.loading = false;
              if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        async refreshDomains() {
          if (this.refreshingRollup) return;
          this.refreshingRollup = true;
          this.showToast('Re-aggregating domain intelligence from live rankings...', 'info');
          try {
            const fetchFn = window.safeApiFetch || fetch;
            const res = await fetchFn('/api/domains/refresh-rollup', {
              method: 'POST',
              headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' }
            }).catch(() => null);
            const rollupData = res && res.ok ? await res.json().catch(() => null) : null;
            const rollupOk = Boolean(res && res.ok && rollupData?.success !== false);
            if (!rollupOk) {
              console.warn('[DomainRadar] refresh-rollup returned HTTP ' + (res?.status || 'network error'));
            }
            if (rollupData?.success === false) {
              console.warn('[DomainRadar] refresh-rollup error:', rollupData?.error || 'unknown');
            }
            await this.loadDomains(true, true);
            if (rollupOk && !this.loadError) {
              this.showToast('Domain intelligence refreshed successfully!', 'success');
            } else {
              this.showToast('Rollup refresh could not complete; showing latest readable leaderboard.', 'warning');
            }
          } catch (e) {
            console.error('[DomainRadar] refreshDomains error:', e);
            this.showToast('Domain refresh encountered an error: ' + (e?.message || 'Unknown error'), 'error');
            await this.loadDomains(true, true);
          } finally {
            this.refreshingRollup = false;
          }
        },

        setPreset(preset) {
          this.activePreset = preset;
          if (preset === 'all') {
            this.ageFilter = 'all';
            this.rankFilter = 'all';
            this.savesFilter = 'all';
            this.sizeFilter = 'all';
          }
          this.loadDomains(true);
        },

        setLogicMode(mode) {
          this.logicMode = mode === 'or' ? 'or' : 'and';
          this.loadDomains(true);
        },

        applyModularFilter() {
          // If the user customizes modular filters, release any conflicting preset lock so modular AND/OR rules govern freely
          if (this.activePreset !== 'all') {
            this.activePreset = 'all';
          }
          this.loadDomains(true);
        },

        hasActiveFilters() {
          return (
            this.activePreset !== 'all' ||
            this.pinnedOnly ||
            this.ageFilter !== 'all' ||
            this.rankFilter !== 'all' ||
            this.savesFilter !== 'all' ||
            this.sizeFilter !== 'all' ||
            this.selectedAdNetwork !== 'all' ||
            this.selectedPillar !== 'all' ||
            Boolean(this.selectedFolderId && this.selectedFolderId !== this.scopedFolderId) ||
            Boolean(this.searchQuery && this.searchQuery.trim())
          );
        },

        toggleSortColumn(col) {
          if (col === 'domain') {
            this.sortBy = this.sortBy === 'domain_asc' ? 'domain_desc' : 'domain_asc';
            this.loadDomains(true);
            return;
          }
          if (col === 'age_asc') {
            this.sortBy = this.sortBy === 'age_asc' ? 'age_desc' : 'age_asc';
          } else {
            this.sortBy = col;
          }
          this.loadDomains(true);
        },

        applySearch() {
          this.loadDomains(true);
        },

        resetFilters() {
          this.searchQuery = '';
          this.selectedFolderId = this.scopedFolderId || '';
          this.pinnedOnly = false;
          this.selectedPillar = 'all';
          this.activePreset = 'all';
          this.selectedAdNetwork = 'all';
          this.ageFilter = 'all';
          this.rankFilter = 'all';
          this.savesFilter = 'all';
          this.sizeFilter = 'all';
          this.logicMode = 'and';
          this.sortBy = 'visibility';
          this.loadDomains(true);
        },

        changePage(p) {
          if (p < 1 || p > this.totalPages) return;
          this.currentPage = p;
          this.loadDomains();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        },

        async enrichAge(domain, force = false) {
          if (!domain || this.enrichingDomains[domain]) return;
          this.enrichingDomains[domain] = true;
          this.enrichingDomains = { ...this.enrichingDomains };
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-age', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ domain, force })
            });
            if (res.ok) {
              const data = await res.json();
              if (data.age_info) {
                const target = this.domains.find(d => d.domain === domain);
                if (target) {
                  target.age_years = data.age_info.age_years;
                  target.age_days = data.age_info.age_days;
                  target.domain_created_at = data.age_info.registered_at;
                  target.age_status = data.age_info.lookup_status;
                  target.lookup_source = data.age_info.lookup_source;
                }
                if (this.dossierData && this.dossierDomain === domain) {
                  this.dossierData.age_info = data.age_info;
                }
                const ageLabel = data.age_info.age_years != null ? data.age_info.age_years + 'y' : 'Checked';
                this.showToast('Resolved ' + domain + ': ' + ageLabel + ' (' + (data.age_info.lookup_source || 'whois') + ')', 'success');
              }
            } else {
              throw new Error('HTTP ' + res.status);
            }
          } catch (err) {
            this.showToast('Failed to check age for ' + domain + ': ' + err.message, 'error');
          } finally {
            delete this.enrichingDomains[domain];
            this.enrichingDomains = { ...this.enrichingDomains };
          }
        },

        async _runBatchEnrichChunks({ items, chunkSize, endpoint, mapKey, progressKey, applyRecord }) {
          const chunks = [];
          for (let i = 0; i < items.length; i += chunkSize) {
            chunks.push(items.slice(i, i + chunkSize).map(d => d.domain));
          }
          let updatedCount = 0;
          let failedChunks = 0;
          let authError = null;
          for (const chunk of chunks) {
            chunk.forEach(d => { this[mapKey][d] = true; });
            this[mapKey] = { ...this[mapKey] };
            try {
              const res = await (window.safeApiFetch || fetch)(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ domains: chunk })
              });
              if (res.status === 401 || res.status === 403) {
                authError = 'Authentication required (HTTP ' + res.status + ')';
                failedChunks++;
              } else if (!res.ok) {
                failedChunks++;
              } else {
                const data = await res.json();
                if (Array.isArray(data.results)) {
                  for (const r of data.results) {
                    if (applyRecord(r)) updatedCount++;
                  }
                }
              }
            } catch (_) {
              failedChunks++;
            }
            chunk.forEach(d => { delete this[mapKey][d]; });
            this[progressKey].done = Math.min(this[progressKey].total, this[progressKey].done + chunk.length);
            this[mapKey] = { ...this[mapKey] };
            if (authError) break;
          }
          return { updatedCount, failedChunks, authError };
        },

        async batchEnrichVisible() {
          const unchecked = this.domains.filter(d => d.domain && d.domain.toLowerCase() !== 'uploaded by user' && (!d.age_status || d.age_status === 'unchecked') && !this.enrichingDomains[d.domain]);
          if (unchecked.length === 0) {
            this.showToast('All visible domains on this page are already checked (resolved or privacy-shielded)!', 'info');
            return;
          }
          this.batchEnriching = true;
          this.batchProgress = { done: 0, total: unchecked.length };
          this.showToast('Verifying ' + unchecked.length + ' visible domains in batch...', 'info');

          const { updatedCount, failedChunks, authError } = await this._runBatchEnrichChunks({
            items: unchecked,
            chunkSize: 8,
            endpoint: '/api/domains/enrich-age',
            mapKey: 'enrichingDomains',
            progressKey: 'batchProgress',
            applyRecord: (r) => {
              const target = this.domains.find(d => d.domain === r.domain);
              if (!target) return false;
              target.age_years = r.age_years;
              target.age_days = r.age_days;
              target.domain_created_at = r.registered_at;
              target.age_status = r.lookup_status;
              target.lookup_source = r.lookup_source;
              return true;
            }
          });

          this.batchEnriching = false;
          this.fetchGlobalEnrichStatus();
          if (authError) {
            this.showToast(authError, 'error');
          } else if (failedChunks > 0) {
            this.showToast('Batch verification finished with ' + failedChunks + ' failed request(s). Updated ' + updatedCount + ' domains.', 'warning');
          } else {
            this.showToast('Batch verification complete! Updated ' + updatedCount + ' domains.', 'success');
          }
        },

        async fetchGlobalEnrichStatus() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-status');
            if (res.ok) {
              const data = await res.json();
              if (data.stats) {
                this.globalStats = data.stats;
              }
            }
          } catch (_) {}
        },

        toggleGlobalEnrichment() {
          if (this.globalEnriching) {
            this.stopGlobalEnrichment();
          } else {
            this.startGlobalEnrichment();
          }
        },

        async startGlobalEnrichment() {
          if (this.globalEnriching) return;
          this.globalEnriching = true;
          const runToken = (this._globalAgeRunToken = (this._globalAgeRunToken || 0) + 1);
          const attemptedDomains = new Set();
          const MAX_BATCH_ITERATIONS = 200;
          let iterations = 0;
          let zeroProgressStreak = 0;
          this.showToast('Starting automated database verification...', 'info');

          try {
            await this.fetchGlobalEnrichStatus();
            if (!this.globalEnriching || this._globalAgeRunToken !== runToken) return;
            if (this.globalStats.unchecked_domains === 0) {
              this.showToast('All domains in the database are already verified!', 'success');
              this.globalEnriching = false;
              return;
            }

            while (this.globalEnriching && this._globalAgeRunToken === runToken) {
              if (++iterations > MAX_BATCH_ITERATIONS) {
                this.globalEnriching = false;
                this.showToast('Global verification paused after ' + MAX_BATCH_ITERATIONS + ' batches. Click Resume to continue.', 'warning');
                break;
              }
              const prevUnchecked = Number(this.globalStats?.unchecked_domains ?? 0);
              const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-all', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  batch_size: 25,
                  concurrency: 4,
                  exclude_domains: Array.from(attemptedDomains).slice(-2000)
                })
              });

              if (!this.globalEnriching || this._globalAgeRunToken !== runToken) return;
              if (!res.ok) {
                throw new Error('HTTP ' + res.status);
              }

              const data = await res.json();
              if (!this.globalEnriching || this._globalAgeRunToken !== runToken) return;
              if (data.stats) {
                this.globalStats = data.stats;
              }

              let newlyProcessed = 0;
              // Update any currently visible rows on screen in real time
              if (Array.isArray(data.results)) {
                for (const r of data.results) {
                  if (r?.domain && !attemptedDomains.has(r.domain)) {
                    attemptedDomains.add(r.domain);
                    newlyProcessed++;
                  }
                  const target = this.domains.find(d => d.domain === r.domain);
                  if (target) {
                    target.age_years = r.age_years;
                    target.age_days = r.age_days;
                    target.domain_created_at = r.registered_at;
                    target.age_status = r.lookup_status;
                    target.lookup_source = r.lookup_source;
                  }
                }
              }

              const nextUnchecked = Number(this.globalStats?.unchecked_domains ?? 0);
              if (newlyProcessed === 0 && nextUnchecked >= prevUnchecked) {
                zeroProgressStreak++;
              } else {
                zeroProgressStreak = 0;
              }

              if (data.is_complete || (nextUnchecked === 0) || zeroProgressStreak >= 2) {
                this.globalEnriching = false;
                this.showToast(
                  zeroProgressStreak >= 2 && nextUnchecked > 0
                    ? 'Global verification paused: remaining domains could not be resolved right now.'
                    : 'All domains in database are fully verified!',
                  zeroProgressStreak >= 2 && nextUnchecked > 0 ? 'warning' : 'success'
                );
                break;
              }

              // Small delay between batches to respect rate limits
              await new Promise(r => setTimeout(r, 600));
            }
          } catch (err) {
            if (this._globalAgeRunToken === runToken) {
              this.globalEnriching = false;
              this.showToast('Global verification paused: ' + err.message, 'error');
            }
          }
        },

        stopGlobalEnrichment() {
          this._globalAgeRunToken = (this._globalAgeRunToken || 0) + 1;
          this.globalEnriching = false;
          this.showToast('Global verification paused. You can resume anytime.', 'info');
        },

        // [INVARIANT: FOLDER-SCOPED-POPSTATE-PRESERVATION]
        getBaseStudioPath() {
          if (this.scopedFolderId) {
            return '/folders/' + encodeURIComponent(this.scopedFolderId) + '/domains';
          }
          return '/domains';
        },

        // [INVARIANT: STRICT-TIME-FORMATTING-SSOT]
        formatDomainAge(days) {
          if (days == null || days === '' || isNaN(days)) return '—';
          const numDays = Math.max(0, Math.floor(Number(days)));
          if (numDays >= 365) {
            const years = (numDays / 365.25).toFixed(1);
            return years + 'y';
          }
          return numDays + 'd';
        },

        formatAgeFromIso(isoStr) {
          if (!isoStr) return '—';
          try {
            const d = new Date(isoStr);
            if (isNaN(d.getTime())) return '—';
            const diffDays = Math.max(0, Math.floor((Date.now() - d.getTime()) / (1000 * 60 * 60 * 24)));
            if (diffDays >= 365) {
              const years = (diffDays / 365.25).toFixed(1);
              return years + 'y';
            }
            return diffDays + 'd';
          } catch (_) {
            return '—';
          }
        },

        async fetchPinnedDomains(folderId = null) {
          const reqSeq = ++this._pinnedReqSeq;
          const targetFid = folderId !== null ? folderId : (this.scopedFolderId || this.selectedFolderId);
          if (!targetFid) { this.pinnedDomains = new Set(); return; }
          this.pinnedDomains = new Set();
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(targetFid) + '/domains');
            if (reqSeq !== this._pinnedReqSeq) return;
            if (res.ok) {
              const data = await res.json();
              if (reqSeq !== this._pinnedReqSeq) return;
              const list = data.pinned_domains || data.domains || [];
              this.pinnedDomains = new Set(list.map(p => (typeof p === 'string' ? p : (p.domain || '')).toLowerCase()));
            }
          } catch (_) {}
        },

        async togglePinDomain(domain) {
          if (!domain) return;
          const cleanDomain = domain.toLowerCase().trim();
          const targetFolderId = this.scopedFolderId || this.selectedFolderId;
          if (!targetFolderId) {
            this.showToast('Select a Campaign Folder to pin target domains', 'warning');
            return;
          }
          if (!this._pinningDomains) this._pinningDomains = {};
          if (this._pinningDomains[cleanDomain]) return;
          this._pinningDomains[cleanDomain] = true;
          const isPinned = this.pinnedDomains.has(cleanDomain);
          const method = isPinned ? 'DELETE' : 'POST';
          const url = isPinned
            ? '/api/folders/' + encodeURIComponent(targetFolderId) + '/domains/' + encodeURIComponent(cleanDomain)
            : '/api/folders/' + encodeURIComponent(targetFolderId) + '/domains';

          try {
            const res = await (window.safeApiFetch || fetch)(url, {
              method,
              headers: { 'Content-Type': 'application/json' },
              body: isPinned ? undefined : JSON.stringify({ domain: cleanDomain })
            });
            if (res.ok) {
              if (isPinned) {
                this.pinnedDomains.delete(cleanDomain);
                this.showToast('Unpinned ' + cleanDomain + ' from folder', 'info');
                if (this.pinnedOnly) {
                  this.domains = this.domains.filter(d => (d.domain || '').toLowerCase() !== cleanDomain);
                  this.totalDomains = Math.max(0, this.totalDomains - 1);
                  this.loadDomains();
                }
              } else {
                this.pinnedDomains.add(cleanDomain);
                this.showToast('Pinned ' + cleanDomain + ' to folder', 'success');
              }
              this.pinnedDomains = new Set(this.pinnedDomains);
            } else {
              const errData = await res.json().catch(() => ({}));
              throw new Error(errData.error || 'HTTP ' + res.status);
            }
          } catch (err) {
            this.showToast('Failed to update domain pin: ' + err.message, 'error');
          } finally {
            delete this._pinningDomains[cleanDomain];
          }
        },

        async openDossier(domain, pushState = true, forceRefresh = false) {
          if (!domain) return;
          if (this._dossierAbortController) {
            try { this._dossierAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._dossierAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          const reqSeq = ++this._dossierReqSeq;
          this.dossierDomain = domain;
          this.isDossierOpen = true;
          this.dossierLoading = true;
          this.dossierData = null;
          this.dossierTab = 'hub';
          this.dossierHubMode = (domain && domain.toLowerCase() === 'uploaded by user') ? 'pins' : 'articles';
          this.dossierSelectedKeyword = '';
          this.dossierShowAllKeywordsStrip = false;
          this.dossierExpandedArticles = {};
          this.dossierExpandedKeywords = {};
          this.dossierExpandedPinKws = {};
          this.dossierExpandedArtKws = {};
          this.dossierSearch = '';
          this.dossierSort = 'saves';
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          this.dossierStatusFilter = 'all';

          if (pushState && typeof window !== 'undefined' && window.history && window.history.pushState) {
            const basePath = this.getBaseStudioPath();
            const targetPath = basePath + '/' + encodeURIComponent(domain);
            if (window.location.pathname !== targetPath) {
              window.history.pushState({ domain, folderId: this.scopedFolderId }, '', targetPath);
            }
          }

          try {
            const activeFid = this.scopedFolderId || this.selectedFolderId || '';
            const folderParam = activeFid ? '&folder_id=' + encodeURIComponent(activeFid) : '';
            const apiUrl = '/api/domains/dossier?domain=' + encodeURIComponent(domain) + folderParam + (forceRefresh ? '&refresh=true' : '');
            const res = await (window.safeApiFetch || fetch)(apiUrl, { timeout: 28000, ...(signal ? { signal } : {}) });
            if (reqSeq !== this._dossierReqSeq || (signal && signal.aborted)) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (reqSeq !== this._dossierReqSeq || (signal && signal.aborted)) return;
            this.dossierData = data;
            const _moneyUrls = (!this.dossierData?.summary?.is_organic_vault && Array.isArray(this.dossierData?.money_urls)) ? this.dossierData.money_urls : [];
            if (_moneyUrls.length > 0) {
              const decodeEntities = (u) => String(u || '').replace(/&amp;/gi, '&').replace(/&#x26;/gi, '&').replace(/&#38;/gi, '&').trim();
              const uncachedArticles = _moneyUrls.filter(a => a.sample_url && !(Number(a.url_global_saves || 0) > 0));
              const sampleUrls = uncachedArticles.map(a => decodeEntities(a.sample_url)).filter(Boolean).slice(0, 15);
              if (sampleUrls.length > 0) {
                (async () => {
                  try {
                    const batchRes = await (window.safeApiFetch || fetch)('/api/urls/batch-global-saves', {
                      method: 'POST',
                      credentials: 'same-origin',
                      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                      body: JSON.stringify({ urls: sampleUrls }),
                      ...(signal ? { signal } : {})
                    });
                    if (reqSeq !== this._dossierReqSeq || (signal && signal.aborted)) return;
                    if (batchRes.ok) {
                      const batchData = await batchRes.json();
                      const rawResults = batchData?.results ?? batchData?.counts ?? batchData?.data;
                      const results = Array.isArray(rawResults) ? rawResults : (rawResults && typeof rawResults === 'object' ? Object.entries(rawResults).map(([url, count]) => ({ url, count })) : []);
                      const countMap = new Map();
                      for (const r of results) {
                        if (r?.url) {
                          const raw = decodeEntities(r.url);
                          const noSlash = raw.replace(/\\/+$/, '');
                          const noQuery = raw.replace(/[?#].*$/, '').replace(/\\/+$/, '');
                          const cnt = Number(r.count || r.global_saves || 0);
                          for (const key of [raw, noSlash, noQuery]) {
                            if (key && !countMap.has(key)) countMap.set(key, cnt);
                          }
                        }
                      }
                      if (reqSeq !== this._dossierReqSeq) return;
                      for (const art of (this.dossierData?.money_urls || [])) {
                        const rawSample = art.sample_url ? decodeEntities(art.sample_url) : '';
                        const normSample = rawSample.replace(/\\/+$/, '');
                        const normSampleNoQuery = rawSample.replace(/[?#].*$/, '').replace(/\\/+$/, '');
                        const matchedSaves = rawSample
                          ? (countMap.has(rawSample) ? countMap.get(rawSample) : (countMap.has(normSample) ? countMap.get(normSample) : countMap.get(normSampleNoQuery)))
                          : undefined;
                        if (matchedSaves !== undefined) {
                          art.url_global_saves = matchedSaves;
                        }
                      }
                    }
                  } catch (_) {}
                })();
              }
            }
          } catch (err) {
            if ((signal && signal.aborted) || (err && err.name === 'AbortError')) return;
            if (reqSeq !== this._dossierReqSeq) return;
            this.showToast('Failed to load dossier: ' + err.message, 'error');
          } finally {
            if (reqSeq === this._dossierReqSeq && (!signal || !signal.aborted)) {
              this.dossierLoading = false;
              if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        closeDossier(pushState = true) {
          if (this._dossierAbortController) {
            try { this._dossierAbortController.abort(); } catch (_) {}
            this._dossierAbortController = null;
          }
          // [INVARIANT: PRESERVE-LEADERBOARD-TELEMETRY]
          // Only WHOIS age and Ads.txt enrichments sync back; core table metrics remain 100% INVARIANT!
          const domainToSync = this.dossierDomain || this.selectedDomain;
          if (domainToSync && this.dossierData && Array.isArray(this.domains) && this.domains.length > 0) {
            const target = this.domains.find(d => d.domain === domainToSync);
            if (target) {
              if (this.dossierData.age_info?.age_days != null) target.age_days = this.dossierData.age_info.age_days;
              if (this.dossierData.age_info?.age_years != null) target.age_years = this.dossierData.age_info.age_years;
              if (this.dossierData.age_info?.created_date || this.dossierData.age_info?.registered_at) {
                target.domain_created_at = this.dossierData.age_info.created_date || this.dossierData.age_info.registered_at;
              }
              const nextAgeStatus = this.dossierData.age_info?.age_status || this.dossierData.age_info?.lookup_status;
              if (nextAgeStatus && nextAgeStatus !== 'pending' && nextAgeStatus !== 'organic_vault') {
                target.age_status = nextAgeStatus;
              }
              if (this.dossierData.ad_info?.current_ad_network || this.dossierData.ad_info?.ad_network) {
                target.ad_network = this.dossierData.ad_info.current_ad_network || this.dossierData.ad_info.ad_network;
              }
              if (this.dossierData.ad_info?.ad_manager_domain) target.ad_manager_domain = this.dossierData.ad_info.ad_manager_domain;
              if (this.dossierData.ad_info?.previous_ad_network) target.previous_ad_network = this.dossierData.ad_info.previous_ad_network;
            }
          }
          this.isDossierOpen = false;
          this.dossierData = null;
          this.dossierDomain = '';
          this.selectedDomain = null;
          this.dossierSearch = '';
          this.dossierSelectedKeyword = '';
          if (pushState && typeof window !== 'undefined' && window.history && window.history.pushState) {
            const basePath = this.getBaseStudioPath();
            if (window.location.pathname !== basePath) {
              window.history.pushState({ folderId: this.scopedFolderId }, '', basePath);
            }
          }
        },

        navigateDossierView(tab = 'hub', hubMode = null, sortBy = null) {
          this.dossierTab = tab;
          if (hubMode) {
            this.dossierHubMode = hubMode;
            if (hubMode !== 'pins' && this.dossierStatusFilter === 'catalog') {
              this.dossierStatusFilter = 'all';
            }
          }
          if (sortBy) {
            this.dossierSort = sortBy;
          }
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons();
              else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
            });
          }
        },

        toggleKeywordFilter(kwName) {
          const clean = String(kwName || '').trim();
          if (!clean) return;
          if (this.dossierSelectedKeyword && this.dossierSelectedKeyword.toLowerCase() === clean.toLowerCase()) {
            this.dossierSelectedKeyword = '';
          } else {
            this.dossierSelectedKeyword = clean;
          }
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
        },

        clearDossierFilters() {
          this.dossierSearch = '';
          this.dossierSelectedKeyword = '';
          this.dossierStatusFilter = 'all';
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
        },

        topKeywordsStripList() {
          const list = Array.isArray(this.dossierData?.keyword_monopoly) ? [...this.dossierData.keyword_monopoly] : [];
          list.sort((a, b) => (Number(b.active_slots) || 0) - (Number(a.active_slots) || 0) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          return this.dossierShowAllKeywordsStrip ? list : list.slice(0, 12);
        },

        toggleArticleExpand(slug) {
          if (!slug) return;
          const next = !this.dossierExpandedArticles[slug];
          this.dossierExpandedArticles = { ...this.dossierExpandedArticles, [slug]: next };
          if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        areAllArticlesExpanded() {
          const visible = this.paginatedDossierArticles();
          if (!visible.length) return false;
          return visible.every(a => Boolean(this.dossierExpandedArticles[a.clean_slug]));
        },

        toggleAllArticlesExpand() {
          const visible = this.paginatedDossierArticles();
          const expandAll = !this.areAllArticlesExpanded();
          const nextMap = { ...this.dossierExpandedArticles };
          for (const a of visible) {
            if (a.clean_slug) nextMap[a.clean_slug] = expandAll;
          }
          this.dossierExpandedArticles = nextMap;
          if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        toggleKeywordExpand(kwId) {
          if (kwId == null) return;
          const next = !this.dossierExpandedKeywords[kwId];
          this.dossierExpandedKeywords = { ...this.dossierExpandedKeywords, [kwId]: next };
          if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        areAllKeywordsExpanded() {
          const visible = this.filteredDossierKeywords();
          if (!visible.length) return false;
          return visible.every(k => Boolean(this.dossierExpandedKeywords[k.keyword_id]));
        },

        toggleAllKeywordsExpand() {
          const visible = this.filteredDossierKeywords();
          const expandAll = !this.areAllKeywordsExpanded();
          const nextMap = { ...this.dossierExpandedKeywords };
          for (const k of visible) {
            if (k.keyword_id != null) nextMap[k.keyword_id] = expandAll;
          }
          this.dossierExpandedKeywords = nextMap;
          if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        },

        togglePinKeywordsExpand(pinId) {
          if (!pinId) return;
          const next = !this.dossierExpandedPinKws[pinId];
          this.dossierExpandedPinKws = { ...this.dossierExpandedPinKws, [pinId]: next };
        },

        toggleArticleKeywordsExpand(slug) {
          if (!slug) return;
          const next = !this.dossierExpandedArtKws[slug];
          this.dossierExpandedArtKws = { ...this.dossierExpandedArtKws, [slug]: next };
        },

        formatVelocity(val) {
          const n = Number(val || 0);
          if (!Number.isFinite(n) || n <= 0) return '0/d';
          return '+' + (n >= 100 ? Math.round(n).toLocaleString() : Number(n.toFixed(1))) + '/d';
        },

        formatSignedDelta(val) {
          const n = Number(val || 0);
          if (!Number.isFinite(n) || n === 0) return '0';
          return (n > 0 ? '+' : '') + this.formatNumber(Math.round(n));
        },

        formatAgeDays(days) {
          if (days == null || !Number.isFinite(Number(days))) return '—';
          const d = Math.max(0, Math.floor(Number(days)));
          if (d >= 365) return (d / 365.25).toFixed(1) + 'y';
          return d + 'd';
        },

        formatAgeRange(minDays, maxDays, newestIso = null, oldestIso = null) {
          let lo = minDays != null && Number.isFinite(Number(minDays)) ? Number(minDays) : null;
          let hi = maxDays != null && Number.isFinite(Number(maxDays)) ? Number(maxDays) : null;
          if (lo === null && newestIso) {
            const t = new Date(newestIso).getTime();
            if (isFinite(t)) lo = Math.max(0, Math.floor((Date.now() - t) / 86400000));
          }
          if (hi === null && oldestIso) {
            const t = new Date(oldestIso).getTime();
            if (isFinite(t)) hi = Math.max(0, Math.floor((Date.now() - t) / 86400000));
          }
          if (lo === null && hi === null) return '—';
          if (lo === null) lo = hi;
          if (hi === null) hi = lo;
          if (lo > hi) [lo, hi] = [hi, lo];
          if (lo === hi) return this.formatAgeDays(lo);
          return this.formatAgeDays(lo) + '–' + this.formatAgeDays(hi);
        },

        getPinInspectUrl(pinId) {
          const dom = encodeURIComponent(this.dossierDomain || '');
          const fid = this.activeFolderId ? encodeURIComponent(this.activeFolderId) : '';
          const ret = encodeURIComponent(fid ? ('/folders/' + fid + '/domains/' + dom) : ('/domains/' + dom));
          return this.safeUrl('/pin/' + encodeURIComponent(String(pinId || '')) + '?domain=' + dom + (fid ? '&folder_id=' + fid : '') + '&return_url=' + ret);
        },

        getPinAgeBadgeFromDays(days, dateStr = null) {
          if (days != null && Number.isFinite(Number(days))) {
            const diffDays = Math.max(0, Math.floor(Number(days)));
            const dateNote = dateStr ? ' (' + String(dateStr).slice(0, 10) + ')' : '';
            if (diffDays < 30) {
              return {
                label: diffDays + 'd',
                title: 'Fresh Pin: Created ' + diffDays + ' days ago' + dateNote,
                class: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30'
              };
            } else if (diffDays <= 180) {
              return {
                label: diffDays + 'd',
                title: 'Velocity Active: Created ' + diffDays + ' days ago' + dateNote,
                class: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30'
              };
            } else {
              return {
                label: this.formatAgeDays(diffDays),
                title: 'Evergreen Pin: Created ' + diffDays + ' days ago' + dateNote,
                class: 'bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/30'
              };
            }
          }
          return this.getPinAgeBadge(dateStr);
        },

        getPinAgeBadge(dateStr) {
          if (!dateStr) return null;
          const d = new Date(dateStr);
          if (isNaN(d.getTime())) return null;
          const diffDays = Math.max(0, Math.floor((Date.now() - d.getTime()) / (1000 * 60 * 60 * 24)));
          return this.getPinAgeBadgeFromDays(diffDays, dateStr);
        },

        getUnifiedMonetizationChip(adInfo) {
          const net = adInfo?.current_ad_network || adInfo?.ad_network || 'unchecked';
          const status = adInfo?.ads_txt_status || 'pending';
          const snippet = adInfo?.raw_header_snippet || '';
          const isValid = ['resolved', 'valid'].includes(status);
          const netLabel = this.getAdNetworkBadgeText(net);
          if (isValid) {
            return {
              label: netLabel + ' • ads.txt valid',
              title: snippet ? (netLabel + ' — ' + snippet) : (netLabel + ' (ads.txt verified)'),
              class: this.getAdNetworkBadgeClasses(net),
              dotClass: 'text-emerald-500'
            };
          }
          if (net === 'failed' || status === 'failed') {
            return {
              label: snippet && snippet.toLowerCase().includes('cloudflare') ? 'Bot Shield • ads.txt blocked' : 'ads.txt unreachable',
              title: snippet || 'ads.txt scan failed or blocked',
              class: 'bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-400 border border-rose-200 dark:border-rose-800',
              dotClass: 'text-rose-500'
            };
          }
          if (net === 'protected' || status === 'protected') {
            return {
              label: 'Bot Protected • ads.txt',
              title: snippet || 'Protected by WAF / Cloudflare',
              class: 'bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400 border border-amber-200 dark:border-amber-800',
              dotClass: 'text-amber-500'
            };
          }
          return {
            label: netLabel + ' • ads.txt: ' + status,
            title: snippet || ('ads.txt status: ' + status),
            class: this.getAdNetworkBadgeClasses(net),
            dotClass: 'text-slate-400'
          };
        },

        filterToKeyword(kw) {
          if (!kw) return;
          this.dossierTab = 'hub';
          this.dossierSelectedKeyword = kw;
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
        },

        inspectKeywordInMatrix(kw) {
          if (!kw) return;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'keywords';
          this.dossierSelectedKeyword = kw;
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
        },

        filterToArticle(urlOrSlug) {
          if (!urlOrSlug || String(urlOrSlug).trim() === '/') return;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'articles';
          if (this.dossierStatusFilter === 'catalog') this.dossierStatusFilter = 'all';
          this.dossierSelectedKeyword = '';
          this.dossierSearch = urlOrSlug;
          this.dossierArticlesPage = 1;
          if (String(urlOrSlug).startsWith('/')) {
            this.dossierExpandedArticles = { ...this.dossierExpandedArticles, [urlOrSlug]: true };
          }
        },

        filterToArticleKeywords(art) {
          const kws = art?.keywords || art?.target_keywords || [];
          if (!kws || kws.length === 0) return;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'keywords';
          this.dossierSelectedKeyword = '';
          this.dossierSearch = kws[0];
        },

        copyAllKeywords() {
          if (!this.dossierData?.keyword_monopoly?.length) {
            this.showToast('No keywords available to copy', 'warning');
            return;
          }
          const list = this.dossierData.keyword_monopoly.map(k => k.keyword_name).filter(Boolean).join('\\n');
          this.copyToClipboard(list, 'Copied ' + this.dossierData.keyword_monopoly.length + ' keywords to clipboard!');
        },

        filteredDossierPins() {
          let list = this.dossierStatusFilter === 'catalog'
            ? (Array.isArray(this.dossierData?.catalog_pins) ? [...this.dossierData.catalog_pins] : [])
            : (Array.isArray(this.dossierData?.ranked_pins) ? [...this.dossierData.ranked_pins] : []);

          // [INVARIANT: 1:1-DOMAIN-PIN-PARITY] Preserve all ranked/catalog pins even when image_url is missing (rendered with clean inline SVG fallback)

          // Status filter: all | active | displaced | catalog
          if (this.dossierStatusFilter === 'active') {
            list = list.filter(p => !p.is_displaced && p.best_rank !== null);
          } else if (this.dossierStatusFilter === 'displaced') {
            list = list.filter(p => Boolean(p.is_displaced));
          }

          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(p =>
              Array.isArray(p.serp_appearances) &&
              p.serp_appearances.some(a => a.keyword_name && a.keyword_name.toLowerCase().trim() === selectedKw)
            );
          }

          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(p => {
              return (p.title && p.title.toLowerCase().includes(q)) ||
                     (p.pin_id && String(p.pin_id).includes(q)) ||
                     (p.clean_slug && p.clean_slug.toLowerCase().includes(q)) ||
                     (p.creator_username && p.creator_username.toLowerCase().includes(q)) ||
                     (Array.isArray(p.serp_appearances) && p.serp_appearances.some(a => a.keyword_name && a.keyword_name.toLowerCase().includes(q)));
            });
          }
          const getPinTime = (p) => {
            if (!p?.created_at_pinterest) return null;
            const t = new Date(p.created_at_pinterest).getTime();
            return isFinite(t) ? t : null;
          };
          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') {
            list.sort((a, b) => (Number(b.saves) || 0) - (Number(a.saves) || 0));
          } else if (sort === 'velocity') {
            list.sort((a, b) => (Number(b.velocity) || 0) - (Number(a.velocity) || 0) || (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.saves) || 0) - (Number(a.saves) || 0));
          } else if (sort === 'gains_7d') {
            list.sort((a, b) => (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.velocity) || 0) - (Number(a.velocity) || 0));
          } else if (sort === 'age_asc') {
            list.sort((a, b) => {
              const aT = getPinTime(a);
              const bT = getPinTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return bT - aT;
            });
          } else if (sort === 'age_desc') {
            list.sort((a, b) => {
              const aT = getPinTime(a);
              const bT = getPinTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return aT - bT;
            });
          } else if (sort === 'multiplier') {
            list.sort((a, b) => (b.serp_appearances?.length || 0) - (a.serp_appearances?.length || 0));
          } else if (sort === 'rank') {
            list.sort((a, b) => (Number(a.best_rank) || 999) - (Number(b.best_rank) || 999));
          }
          return list;
        },

        paginatedDossierPins() {
          const list = this.filteredDossierPins();
          const start = (this.dossierPinsPage - 1) * this.dossierPinsPerPage;
          return list.slice(start, start + this.dossierPinsPerPage);
        },

        totalDossierPinsPages() {
          return Math.max(1, Math.ceil(this.filteredDossierPins().length / this.dossierPinsPerPage));
        },

        prevDossierPinsPage() {
          if (this.dossierPinsPage > 1) this.dossierPinsPage--;
        },

        nextDossierPinsPage() {
          if (this.dossierPinsPage < this.totalDossierPinsPages()) this.dossierPinsPage++;
        },

        filteredDossierArticles() {
          let list = Array.isArray(this.dossierData?.money_urls) ? [...this.dossierData.money_urls] : [];

          // [INVARIANT: CLEAN-MONEY-ARTICLES] Exclude root domain '/' dump from Money Articles
          list = list.filter(art => art.clean_slug && art.clean_slug !== '/');

          // Preserve all pins inside each article (1:1 parity with summary.total_pins; SVG fallback handles missing thumbnails)
          list = list.map(art => {
            const pins = Array.isArray(art.pins) ? art.pins : [];
            return {
              ...art,
              pins,
              pins_count: pins.length
            };
          }).filter(art => art.pins.length > 0);

          if (this.dossierStatusFilter === 'active') {
            list = list.filter(art => art.pins.some(p => !p.is_displaced));
          } else if (this.dossierStatusFilter === 'displaced') {
            list = list.filter(art => art.pins.some(p => Boolean(p.is_displaced)));
          }

          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(art => {
              const kws = art.keywords || art.target_keywords || [];
              return (Array.isArray(kws) && kws.some(kw => kw && kw.toLowerCase().trim() === selectedKw)) ||
                     (Array.isArray(art.pins) && art.pins.some(p => Array.isArray(p.serp_appearances) && p.serp_appearances.some(sa => sa.keyword_name && sa.keyword_name.toLowerCase().trim() === selectedKw)));
            });
          }

          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(art => {
              const kws = art.keywords || art.target_keywords || [];
              return (art.clean_slug && art.clean_slug.toLowerCase().includes(q)) ||
                     (art.sample_url && art.sample_url.toLowerCase().includes(q)) ||
                     (Array.isArray(art.angles_targeted) && art.angles_targeted.some(ang => ang.toLowerCase().includes(q))) ||
                     (Array.isArray(kws) && kws.some(kw => kw && kw.toLowerCase().includes(q))) ||
                     (Array.isArray(art.pins) && art.pins.some(p => p.title && p.title.toLowerCase().includes(q)));
            });
          }
          const getArticleNewestTime = (art) => {
            if (art.newest_pin_date || art.created_at_pinterest) {
              const t = new Date(art.newest_pin_date || art.created_at_pinterest).getTime();
              if (isFinite(t)) return t;
            }
            const times = (art.pins || [])
              .map(p => p.created_at_pinterest ? new Date(p.created_at_pinterest).getTime() : null)
              .filter(t => t !== null && isFinite(t));
            return times.length > 0 ? Math.max(...times) : null;
          };
          const getArticleOldestTime = (art) => {
            if (art.oldest_pin_date) {
              const t = new Date(art.oldest_pin_date).getTime();
              if (isFinite(t)) return t;
            }
            const times = (art.pins || [])
              .map(p => p.created_at_pinterest ? new Date(p.created_at_pinterest).getTime() : null)
              .filter(t => t !== null && isFinite(t));
            return times.length > 0 ? Math.min(...times) : null;
          };
          const getArticleVelocity = (art) => {
            if (art.daily_velocity != null) return Number(art.daily_velocity) || 0;
            return (art.pins || []).reduce((acc, p) => acc + Math.max(0, Number(p.velocity || 0)), 0);
          };
          const getArticleGains7d = (art) => {
            if (art.gains_7d != null) return Number(art.gains_7d) || 0;
            return (art.pins || []).reduce((acc, p) => acc + Number(p.gains_7d || 0), 0);
          };
          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') {
            list.sort((a, b) => (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          } else if (sort === 'velocity') {
            list.sort((a, b) => getArticleVelocity(b) - getArticleVelocity(a) || getArticleGains7d(b) - getArticleGains7d(a) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          } else if (sort === 'gains_7d') {
            list.sort((a, b) => getArticleGains7d(b) - getArticleGains7d(a) || getArticleVelocity(b) - getArticleVelocity(a));
          } else if (sort === 'multiplier') {
            list.sort((a, b) => (Number(b.pins_count) || 0) - (Number(a.pins_count) || 0));
          } else if (sort === 'rank') {
            list.sort((a, b) => (Number(a.best_rank) || 999) - (Number(b.best_rank) || 999));
          } else if (sort === 'age_asc') {
            list.sort((a, b) => {
              const aT = getArticleNewestTime(a);
              const bT = getArticleNewestTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return bT - aT;
            });
          } else if (sort === 'age_desc') {
            list.sort((a, b) => {
              const aT = getArticleOldestTime(a);
              const bT = getArticleOldestTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return aT - bT;
            });
          }
          return list;
        },

        paginatedDossierArticles() {
          const list = this.filteredDossierArticles();
          const start = (this.dossierArticlesPage - 1) * this.dossierArticlesPerPage;
          return list.slice(start, start + this.dossierArticlesPerPage);
        },

        totalDossierArticlesPages() {
          return Math.max(1, Math.ceil(this.filteredDossierArticles().length / this.dossierArticlesPerPage));
        },

        prevDossierArticlesPage() {
          if (this.dossierArticlesPage > 1) this.dossierArticlesPage--;
        },

        nextDossierArticlesPage() {
          if (this.dossierArticlesPage < this.totalDossierArticlesPages()) this.dossierArticlesPage++;
        },

        filteredDossierAccounts() {
          let list = Array.isArray(this.dossierData?.accounts) ? [...this.dossierData.accounts] : [];
          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(acc => {
              return (acc.username && acc.username.toLowerCase().includes(q)) ||
                     (acc.role_label && acc.role_label.toLowerCase().includes(q)) ||
                     (acc.role && acc.role.toLowerCase().includes(q)) ||
                     (Array.isArray(acc.sister_domains) && acc.sister_domains.some(sd => sd?.domain && sd.domain.toLowerCase().includes(q)));
            });
          }
          return list;
        },

        filteredDossierKeywords() {
          let list = Array.isArray(this.dossierData?.keyword_monopoly) ? [...this.dossierData.keyword_monopoly] : [];
          if (this.dossierStatusFilter === 'active') {
            list = list.filter(kw => (Number(kw.active_slots) || 0) > 0);
          } else if (this.dossierStatusFilter === 'displaced') {
            list = list.filter(kw => (Number(kw.displaced_slots) || 0) > 0);
          }
          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(kw => kw.keyword_name && kw.keyword_name.toLowerCase().trim() === selectedKw);
          }
          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(kw => {
              return (kw.keyword_name && kw.keyword_name.toLowerCase().includes(q)) ||
                     (kw.strategy && kw.strategy.toLowerCase().includes(q)) ||
                     (kw.top_slot_attribution?.title && kw.top_slot_attribution.title.toLowerCase().includes(q)) ||
                     (kw.top_slot_attribution?.clean_slug && kw.top_slot_attribution.clean_slug.toLowerCase().includes(q));
            });
          }
          const getKeywordNewestTime = (kw) => {
            if (kw.newest_pin_date) {
              const t = new Date(kw.newest_pin_date).getTime();
              if (isFinite(t)) return t;
            }
            const times = (kw.slots_detail || kw.slots || [])
              .map(s => s.created_at_pinterest ? new Date(s.created_at_pinterest).getTime() : null)
              .filter(t => t !== null && isFinite(t));
            return times.length > 0 ? Math.max(...times) : null;
          };
          const getKeywordOldestTime = (kw) => {
            if (kw.oldest_pin_date) {
              const t = new Date(kw.oldest_pin_date).getTime();
              if (isFinite(t)) return t;
            }
            const times = (kw.slots_detail || kw.slots || [])
              .map(s => s.created_at_pinterest ? new Date(s.created_at_pinterest).getTime() : null)
              .filter(t => t !== null && isFinite(t));
            return times.length > 0 ? Math.min(...times) : null;
          };
          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') {
            list.sort((a, b) => (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          } else if (sort === 'velocity') {
            list.sort((a, b) => (Number(b.daily_velocity) || 0) - (Number(a.daily_velocity) || 0) || (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          } else if (sort === 'gains_7d') {
            list.sort((a, b) => (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.daily_velocity) || 0) - (Number(a.daily_velocity) || 0));
          } else if (sort === 'multiplier') {
            // Sort by Pins per Keyword / Monopoly slots
            list.sort((a, b) => (Number(b.active_slots) || 0) - (Number(a.active_slots) || 0) || (Number(b.displaced_slots) || 0) - (Number(a.displaced_slots) || 0));
          } else if (sort === 'rank') {
            // Best rank: Active Rank #1 first, then Displaced Vault rank
            const rankKey = (kw) => (kw.best_rank != null && Number(kw.best_rank) > 0)
              ? Number(kw.best_rank)
              : ((kw.best_vault_rank != null && Number(kw.best_vault_rank) > 0) ? 1000 + Number(kw.best_vault_rank) : 9999);
            list.sort((a, b) => rankKey(a) - rankKey(b));
          } else if (sort === 'age_asc') {
            list.sort((a, b) => {
              const aT = getKeywordNewestTime(a);
              const bT = getKeywordNewestTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return bT - aT;
            });
          } else if (sort === 'age_desc') {
            list.sort((a, b) => {
              const aT = getKeywordOldestTime(a);
              const bT = getKeywordOldestTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return aT - bT;
            });
          }
          return list;
        },

        async openBlueprintModal(domain) {
          if (!domain) return;
          if (this._blueprintAbortController) {
            try { this._blueprintAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._blueprintAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          this.blueprintLoading = true;
          this.isBlueprintModalOpen = true;
          this.blueprintData = null;
          if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });

          try {
            const activeFid = this.scopedFolderId || this.selectedFolderId || '';
            const folderParam = activeFid ? '&folder_id=' + encodeURIComponent(activeFid) : '';
            const res = await (window.safeApiFetch || fetch)('/api/domains/blueprint?domain=' + encodeURIComponent(domain) + folderParam, { timeout: 18000, ...(signal ? { signal } : {}) });
            if (signal && signal.aborted) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            this.blueprintData = await res.json();
          } catch (err) {
            if ((signal && signal.aborted) || (err && err.name === 'AbortError')) return;
            this.showToast('Failed to generate Attack Blueprint: ' + err.message, 'error');
          } finally {
            if (!signal || !signal.aborted) {
              this.blueprintLoading = false;
              if (typeof this.$nextTick === 'function') this.$nextTick(() => { if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons(); else if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        closeBlueprintModal() {
          if (this._blueprintAbortController) {
            try { this._blueprintAbortController.abort(); } catch (_) {}
            this._blueprintAbortController = null;
          }
          this.isBlueprintModalOpen = false;
          this.blueprintData = null;
        },

        copyBlueprintMarkdown() {
          if (!this.blueprintData?.markdown_blueprint) return;
          if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            this.fallbackCopy(this.blueprintData.markdown_blueprint, 'Attack Blueprint copied to clipboard in Markdown format!');
            return;
          }
          navigator.clipboard.writeText(this.blueprintData.markdown_blueprint).then(() => {
            this.showToast('Attack Blueprint copied to clipboard in Markdown format!', 'success');
          }).catch(() => {
            this.fallbackCopy(this.blueprintData.markdown_blueprint, 'Attack Blueprint copied to clipboard in Markdown format!');
          });
        },

        exportBlueprintJson() {
          if (!this.blueprintData) return;
          const jsonStr = JSON.stringify(this.blueprintData, null, 2);
          const blob = new Blob([jsonStr], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'blueprint_' + (this.blueprintData.domain || 'attack') + '.json';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          this.showToast('Downloaded Blueprint JSON!', 'success');
        },

        async recheckAgeForDossier() {
          if (!this.dossierDomain) return;
          await this.enrichAge(this.dossierDomain, true);
        },

        async enrichAd(domain, force = false) {
          if (!domain || this.enrichingAds[domain]) return;
          this.enrichingAds[domain] = true;
          this.enrichingAds = { ...this.enrichingAds };
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-ads', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ domain, force })
            });
            if (res.ok) {
              const data = await res.json();
              const adInfo = data.ad_info || (Array.isArray(data.results) ? data.results[0] : null);
              if (adInfo) {
                const target = this.domains.find(d => d.domain === domain);
                if (target) {
                  target.ad_network = adInfo.current_ad_network || adInfo.ad_network;
                  target.ad_manager_domain = adInfo.ad_manager_domain;
                  target.primary_pub_id = adInfo.primary_pub_id;
                  target.previous_ad_network = adInfo.previous_ad_network;
                  target.ad_switched_at = adInfo.switched_at || adInfo.ad_switched_at;
                  target.ads_txt_status = adInfo.ads_txt_status;
                  target.ad_network_history = adInfo.network_history || adInfo.ad_network_history;
                }
                if (this.dossierData && this.dossierDomain === domain) {
                  this.dossierData.ad_info = {
                    ...(this.dossierData.ad_info || {}),
                    ...adInfo,
                    current_ad_network: adInfo.current_ad_network || adInfo.ad_network
                  };
                }
                const netLabel = this.getAdNetworkBadgeText(adInfo.current_ad_network || adInfo.ad_network);
                this.showToast('Resolved monetization for ' + domain + ': ' + netLabel, 'success');
              }
            } else {
              throw new Error('HTTP ' + res.status);
            }
          } catch (err) {
            this.showToast('Failed to check ads for ' + domain + ': ' + err.message, 'error');
          } finally {
            delete this.enrichingAds[domain];
            this.enrichingAds = { ...this.enrichingAds };
          }
        },

        async recheckAdsForDossier() {
          if (!this.dossierDomain) return;
          await this.enrichAd(this.dossierDomain, true);
        },

        async batchEnrichAdsVisible() {
          const unchecked = this.domains.filter(d => d.domain && d.domain.toLowerCase() !== 'uploaded by user' && (!d.ad_network || d.ad_network === 'unchecked') && !this.enrichingAds[d.domain]);
          if (unchecked.length === 0) {
            this.showToast('All visible domains on this page already have ads.txt monetization status!', 'info');
            return;
          }
          this.batchAdsEnriching = true;
          this.batchAdsProgress = { done: 0, total: unchecked.length };
          this.showToast('Verifying ads.txt for ' + unchecked.length + ' visible domains in batch...', 'info');

          const { updatedCount, failedChunks, authError } = await this._runBatchEnrichChunks({
            items: unchecked,
            chunkSize: 6,
            endpoint: '/api/domains/enrich-ads',
            mapKey: 'enrichingAds',
            progressKey: 'batchAdsProgress',
            applyRecord: (r) => {
              const target = this.domains.find(d => d.domain === r.domain);
              if (!target) return false;
              target.ad_network = r.current_ad_network || r.ad_network;
              target.ad_manager_domain = r.ad_manager_domain;
              target.primary_pub_id = r.primary_pub_id;
              target.previous_ad_network = r.previous_ad_network;
              target.ad_switched_at = r.switched_at || r.ad_switched_at;
              target.ads_txt_status = r.ads_txt_status;
              target.ad_network_history = r.network_history || r.ad_network_history;
              return true;
            }
          });

          this.batchAdsEnriching = false;
          this.fetchGlobalAdsStatus();
          if (authError) {
            this.showToast(authError, 'error');
          } else if (failedChunks > 0) {
            this.showToast('Batch ads verification finished with ' + failedChunks + ' failed request(s). Updated ' + updatedCount + ' domains.', 'warning');
          } else {
            this.showToast('Batch ads verification complete! Updated ' + updatedCount + ' domains.', 'success');
          }
        },

        async fetchGlobalAdsStatus() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/ads-status');
            if (res.ok) {
              const data = await res.json();
              if (data.stats) {
                this.globalAdsStats = data.stats;
              }
            }
          } catch (_) {}
        },

        toggleGlobalAdsEnrichment() {
          if (this.globalAdsEnriching) {
            this.stopGlobalAdsEnrichment();
          } else {
            this.startGlobalAdsEnrichment();
          }
        },

        async startGlobalAdsEnrichment() {
          if (this.globalAdsEnriching) return;
          this.globalAdsEnriching = true;
          const runToken = (this._globalAdsRunToken = (this._globalAdsRunToken || 0) + 1);
          const attemptedDomains = new Set();
          const MAX_BATCH_ITERATIONS = 200;
          let iterations = 0;
          let zeroProgressStreak = 0;
          this.showToast('Starting automated ads.txt verification...', 'info');

          try {
            await this.fetchGlobalAdsStatus();
            if (!this.globalAdsEnriching || this._globalAdsRunToken !== runToken) return;
            if (this.globalAdsStats.unchecked_domains === 0) {
              this.showToast('All domains in the database already have ads.txt verified!', 'success');
              this.globalAdsEnriching = false;
              return;
            }

            while (this.globalAdsEnriching && this._globalAdsRunToken === runToken) {
              if (++iterations > MAX_BATCH_ITERATIONS) {
                this.globalAdsEnriching = false;
                this.showToast('Global ads verification paused after ' + MAX_BATCH_ITERATIONS + ' batches. Click Resume to continue.', 'warning');
                break;
              }
              const prevUnchecked = Number(this.globalAdsStats?.unchecked_domains ?? 0);
              const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-ads-all', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  batch_size: 15,
                  concurrency: 3,
                  exclude_domains: Array.from(attemptedDomains).slice(-2000)
                })
              });

              if (!this.globalAdsEnriching || this._globalAdsRunToken !== runToken) return;
              if (!res.ok) {
                throw new Error('HTTP ' + res.status);
              }

              const data = await res.json();
              if (!this.globalAdsEnriching || this._globalAdsRunToken !== runToken) return;
              if (data.stats) {
                this.globalAdsStats = data.stats;
              }

              let newlyProcessed = 0;
              // Update any currently visible rows on screen in real time
              if (Array.isArray(data.results)) {
                for (const r of data.results) {
                  if (r?.domain && !attemptedDomains.has(r.domain)) {
                    attemptedDomains.add(r.domain);
                    newlyProcessed++;
                  }
                  const target = this.domains.find(d => d.domain === r.domain);
                  if (target) {
                    target.ad_network = r.current_ad_network || r.ad_network;
                    target.ad_manager_domain = r.ad_manager_domain;
                    target.primary_pub_id = r.primary_pub_id;
                    target.previous_ad_network = r.previous_ad_network;
                    target.ad_switched_at = r.switched_at || r.ad_switched_at;
                    target.ads_txt_status = r.ads_txt_status;
                    target.ad_network_history = r.network_history || r.ad_network_history;
                  }
                }
              }

              const nextUnchecked = Number(this.globalAdsStats?.unchecked_domains ?? 0);
              if (newlyProcessed === 0 && nextUnchecked >= prevUnchecked) {
                zeroProgressStreak++;
              } else {
                zeroProgressStreak = 0;
              }

              if (data.is_complete || (nextUnchecked === 0) || zeroProgressStreak >= 2) {
                this.globalAdsEnriching = false;
                this.showToast(
                  zeroProgressStreak >= 2 && nextUnchecked > 0
                    ? 'Global ads verification paused: remaining domains could not be checked right now.'
                    : 'All domains in database have ads.txt monetization verified!',
                  zeroProgressStreak >= 2 && nextUnchecked > 0 ? 'warning' : 'success'
                );
                break;
              }

              // Delay between batches to respect target servers and rate limits
              await new Promise(r => setTimeout(r, 800));
            }
          } catch (err) {
            if (this._globalAdsRunToken === runToken) {
              this.globalAdsEnriching = false;
              this.showToast('Global ads verification paused: ' + err.message, 'error');
            }
          }
        },

        stopGlobalAdsEnrichment() {
          this._globalAdsRunToken = (this._globalAdsRunToken || 0) + 1;
          this.globalAdsEnriching = false;
          this.showToast('Global ads verification paused. You can resume anytime.', 'info');
        },

        capitalize(str) {
          if (!str) return '';
          return str.charAt(0).toUpperCase() + str.slice(1);
        },

        getAdNetworkBadgeText(net) {
          if (!net || net === 'unchecked') return 'Unchecked';
          switch (net) {
            case 'raptive': return 'Raptive';
            case 'mediavine': return 'Mediavine';
            case 'journey': return 'Journey';
            case 'ezoic': return 'Ezoic';
            case 'hbagency': return 'HBAgency';
            case 'monumetric': return 'Monumetric';
            case 'shemedia': return 'SheMedia';
            case 'freestar': return 'Freestar';
            case 'playwire': return 'Playwire';
            case 'snigel': return 'Snigel';
            case 'adsense': return 'AdSense';
            case 'affiliate_only': return 'Affiliate Only';
            case 'unmonetized': return 'Direct / None';
            case 'protected': return 'Bot Protected';
            case 'failed': return 'Unreachable';
            default: return this.capitalize(net);
          }
        },

        getAdNetworkBadgeClasses(net) {
          if (!net || net === 'unchecked') {
            return 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-200 dark:border-slate-700';
          }
          switch (net) {
            case 'raptive':
              return 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300 border border-purple-300 dark:border-purple-700';
            case 'mediavine':
              return 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300 border border-rose-300 dark:border-rose-700';
            case 'journey':
              return 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300 border border-sky-300 dark:border-sky-700';
            case 'ezoic':
              return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700';
            case 'hbagency':
              return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700';
            case 'monumetric':
              return 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300 border border-indigo-300 dark:border-indigo-700';
            case 'shemedia':
              return 'bg-pink-100 text-pink-800 dark:bg-pink-900/40 dark:text-pink-300 border border-pink-300 dark:border-pink-700';
            case 'freestar':
              return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border border-amber-300 dark:border-amber-700';
            case 'playwire':
              return 'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300 border border-violet-300 dark:border-violet-700';
            case 'snigel':
              return 'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300 border border-teal-300 dark:border-teal-700';
            case 'adsense':
              return 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 border border-amber-300 dark:border-amber-800';
            case 'affiliate_only':
              return 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300 border border-blue-300 dark:border-blue-700';
            case 'unmonetized':
              return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-300 dark:border-slate-700';
            case 'protected':
              return 'bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400 border border-amber-200 dark:border-amber-800';
            case 'failed':
              return 'bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-400 border border-rose-200 dark:border-rose-800';
            default:
              return 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-200 dark:border-slate-700';
          }
        },

        copyToClipboard(text, msg = 'Copied to clipboard!') {
          if (!text) return;
          if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => {
              this.showToast(msg, 'success');
            }).catch(() => {
              this.fallbackCopy(text, msg);
            });
          } else {
            this.fallbackCopy(text, msg);
          }
        },

        fallbackCopy(text, msg = 'Copied to clipboard!') {
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            this.showToast(msg, 'success');
          } catch (_) {
            this.showToast('Could not copy to clipboard', 'warning');
          }
        },

        copyAllArticleUrls() {
          if (!this.dossierData?.money_urls?.length) {
            this.showToast('No articles available to copy', 'warning');
            return;
          }
          const urls = this.dossierData.money_urls.map(u => u.sample_url || ('https://' + this.dossierDomain + u.clean_slug)).join('\\n');
          this.copyToClipboard(urls, 'Copied ' + this.dossierData.money_urls.length + ' article URLs to clipboard!');
        },

        downloadDomainsCsv() {
          if (!this.domains || this.domains.length === 0) {
            this.showToast('No domains available to export', 'warning');
            return;
          }

          const headers = [
            'domain',
            'ad_network',
            'ad_manager_domain',
            'previous_ad_network',
            'age_years',
            'age_days',
            'domain_created_at',
            'total_pins',
            'unique_urls',
            'pins_per_url',
            'active_serp_pins',
            'top3_pins',
            'top10_pins',
            'displaced_pins',
            'decay_rate_pct',
            'visibility_score',
            'arbitrage_score',
            'total_saves',
            'avg_velocity',
            'accounts_count'
          ];

          const csvContent = [
            headers.map(h => this.sanitizeCsvCell(h)).join(','),
            ...this.domains.map(d => headers.map(h => this.sanitizeCsvCell(d[h])).join(','))
          ].join('\\r\\n');

          const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'domain_intelligence_' + new Date().toISOString().slice(0, 10) + '.csv';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          this.showToast('Exported domains CSV!', 'success');
        }
      };
    }
    if (typeof document !== 'undefined') {
      const initLucide = () => {
        if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
          window.lucide.createIcons();
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initLucide);
      } else {
        initLucide();
      }
    }
  </script>`;
}
