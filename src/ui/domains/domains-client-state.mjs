/**
 * Domains Client App — Core State, Lifecycle, Shell Feedback & Formatters
 * (`src/ui/domains/domains-client-state.mjs`)
 */

export function getDomainsClientStateMembers() {
  return `        scopedFolderId: scopedFolderId || '',
        activeFolderId: scopedFolderId || '',
        activeFolder: null,
        crossoverData: null,
        actionsOpen: false,
        pinnedDomains: new Set(),
        pinnedOnly: false,
        watchlistDomains: new Set(),
        watchlistCreators: new Set(),
        watchlistBusy: {},
        watchlistLoaded: false,
        isSidebarCollapsed: (() => {
          try {
            return typeof localStorage !== 'undefined' ? localStorage.getItem('pae_sidebar_collapsed') === 'true' : false;
          } catch (_) { return false; }
        })(),
        isMobileMenuOpen: false,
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
          avg_pins_per_url: null
        },
        folders: [],
        totalDomains: 0,
        currentPage: 1,
        totalPages: 1,
        limit: 50,

        // Filters
        searchQuery: '',
        domainTypeFilter: 'all', // 'all' | 'external' | 'linkless'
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

        // Deep Dossier Studio State (/domains/:domain)
        isDossierOpen: Boolean(initialDomain),
        dossierDomain: initialDomain || '',
        selectedDomain: initialDomain || null,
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

        // Attack Plan Modal State
        isBlueprintModalOpen: false,
        blueprintLoading: false,
        blueprintData: null,

        // Age & Ad Enrichment State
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

        loadError: null,
        _loadDomainsAbortController: null,
        _loadReqSeq: 0,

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

        init() {
          const safeDecodeDomain = (raw) => {
            try { return decodeURIComponent(raw); } catch (_) { return String(raw || ''); }
          };
          if (typeof window !== 'undefined' && window.location && window.location.search) {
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
              const typeParam = (urlParams.get('type') || '').toLowerCase();
              if (typeParam === 'external' || typeParam === 'linkless') {
                this.domainTypeFilter = typeParam;
              }
            } catch (_) {}
          }
          if (this.scopedFolderId) {
            this.selectedFolderId = String(this.scopedFolderId);
            this.fetchPinnedDomains();
            (async () => {
              try {
                const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.scopedFolderId));
                if (res.ok) {
                  const data = await res.json();
                  if (data && data.folder) this.activeFolder = data.folder;
                  else if (data && data.id) this.activeFolder = data;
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
            this._refreshIcons();
          });
          this.$watch('dossierHubMode', () => { this._refreshIcons(); });
          this.$watch('dossierSelectedKeyword', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.$watch('dossierSearch', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.$watch('dossierSort', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });
          this.$watch('dossierStatusFilter', () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; });

          this.fetchFolders();
          this.fetchWatchlist();
          this.loadDomains();

          setTimeout(() => {
            this.fetchGlobalEnrichStatus();
            this.fetchGlobalAdsStatus();
          }, 1500);

          if (typeof window !== 'undefined') {
            window.addEventListener('popstate', (e) => {
              const stateDomain = e.state && e.state.domain;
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

        toggleSidebar() {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleSidebar === 'function') {
            this.isSidebarCollapsed = window.PAE.toggleSidebar();
          } else {
            this.isSidebarCollapsed = !this.isSidebarCollapsed;
            try {
              if (typeof localStorage !== 'undefined') {
                localStorage.setItem('pae_sidebar_collapsed', this.isSidebarCollapsed ? 'true' : 'false');
              }
            } catch (_) {}
          }
          this._refreshIcons();
        },

        toggleTheme() {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleTheme === 'function') {
            const nextDark = window.PAE.toggleTheme();
            this.darkMode = nextDark;
            this.isDark = nextDark;
            return;
          }
          this.darkMode = !this.darkMode;
          this.isDark = this.darkMode;
          try {
            if (typeof document !== 'undefined' && document.documentElement) {
              document.documentElement.classList.toggle('dark', this.darkMode);
            }
            if (typeof localStorage !== 'undefined') {
              const mode = this.darkMode ? 'dark' : 'light';
              localStorage.setItem('pa_theme', mode);
              localStorage.setItem('pin_theme', mode);
            }
          } catch (_) {}
        },

        toggleDarkMode() {
          this.toggleTheme();
        },

        showToast(message, type = 'info') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toast === 'function') {
            window.PAE.toast(message, type);
          }
        },

        decodeHtmlEntities(raw) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') {
            return window.PAE.decodeHtmlEntities(raw);
          }
          return String(raw == null ? '' : raw);
        },

        safeColor(color, fallback = '#64748b') {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeColor === 'function') {
            return window.PAEFormatters.safeColor(color, fallback);
          }
          const rawFb = typeof fallback === 'string' ? fallback.trim() : '';
          const fb = /^#[0-9a-fA-F]{6}$/.test(rawFb) ? rawFb : '#64748b';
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
          if (!url) return '#';
          const s = String(url).replace(/[\\u0000-\\u001F\\u007F]/g, '').trim();
          if (/^https?:\\/\\//i.test(s) || (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\\\'))) return s;
          return '#';
        },

        safeImg(url) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeImageUrl === 'function') {
            return window.PAE.safeImageUrl(url);
          }
          const safe = this.safeUrl(url);
          return /^https?:[/][/]/i.test(safe) ? safe : '';
        },

        sanitizeCsvCell(val) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.sanitizeCsvCell === 'function') {
            return window.PAEFormatters.sanitizeCsvCell(val);
          }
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
          if (num === null || num === undefined || num === '') return '—';
          const n = Number(num);
          if (!Number.isFinite(n)) return '—';
          return Math.round(n).toLocaleString('en-US');
        },

        formatPinsPerUrl(val, suffix = 'x') {
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
          const n = Number(val);
          if (!Number.isFinite(n) || n <= 0) return '—';
          return n + suffix;
        },

        isOrganicDomain(domain) {
          const s = String(domain || '').trim().toLowerCase();
          return s === 'uploaded by user' || s === 'uploaded-by-user' || s === 'organic';
        },

        capitalize(str) {
          if (!str) return '';
          return str.charAt(0).toUpperCase() + str.slice(1);
        },

        formatDomainAge(days) {
          if (days == null || days === '' || isNaN(days)) return '—';
          const numDays = Math.max(0, Math.floor(Number(days)));
          if (numDays >= 365) {
            return (numDays / 365.25).toFixed(1) + 'y';
          }
          return numDays + 'd';
        },

        formatAgeFromIso(isoStr) {
          if (!isoStr) return '—';
          try {
            const d = new Date(isoStr);
            if (isNaN(d.getTime())) return '—';
            const diffDays = Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
            return this.formatDomainAge(diffDays);
          } catch (_) {
            return '—';
          }
        },

        formatVelocity(val) {
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          const abs = Math.abs(n);
          const disp = abs >= 100 ? Math.round(abs) : Number(abs.toFixed(1));
          if (disp === 0) return '0/d';
          const absFmt = abs >= 100 ? disp.toLocaleString('en-US') : String(disp);
          return (n > 0 ? '+' : '-') + absFmt + '/d';
        },

        formatSignedDelta(val) {
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          const absRounded = Math.round(Math.abs(n));
          if (absRounded === 0) return '0';
          return (n > 0 ? '+' : '-') + this.formatNumber(absRounded);
        },

        formatAgeDays(days) {
          if (days == null || days === '' || !Number.isFinite(Number(days))) return '—';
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
        }`;
}
