/**
 * Pin Details Client App — Core State, Theme, Shell Helpers & Breadcrumb Navigation
 * (`src/ui/pin-details/client-state.mjs`)
 */

export function getPinDetailsClientStateMembers() {
  return `        pinId,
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
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
            });
          }
        },
        loading: true,
        isDbBusy: false,
        errorMessage: '',
        isSilentRefreshing: false,
        dossier: null,
        activeTab: 'intelligence',
        tabOrder: ['intelligence', 'ledger', 'rankings', 'related'],
        onTabKeydown(event, idx) {
          if (!event || !Array.isArray(this.tabOrder) || !this.tabOrder.length) return;
          const k = event.key;
          let nextIdx = null;
          if (k === 'ArrowRight') nextIdx = (idx + 1) % this.tabOrder.length;
          else if (k === 'ArrowLeft') nextIdx = (idx - 1 + this.tabOrder.length) % this.tabOrder.length;
          else if (k === 'Home') nextIdx = 0;
          else if (k === 'End') nextIdx = this.tabOrder.length - 1;
          if (nextIdx === null) return;
          event.preventDefault();
          const nextTab = this.tabOrder[nextIdx];
          this.activeTab = nextTab;
          if (typeof document !== 'undefined') {
            const btn = document.getElementById('pin-tab-' + nextTab);
            if (btn && typeof btn.focus === 'function') btn.focus();
          }
        },
        chartTimeframe: '7d',
        chartMetric: 'saves',
        isDark: (typeof localStorage !== 'undefined') ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) === 'dark' : false,
        hoveredChartPoint: null,
        realWidth: 0,
        realHeight: 0,
        isDeleting: false,
        isSyncing: false,
        isLaunchingRelatedFleet: false,
        v4WatchlistBusy: false,
        isWatchlisted: false,
        watchlistItemId: null,
        isCreatorWatchlistBusy: false,
        isCreatorWatchlisted: false,
        isDomainWatchlistBusy: false,
        isDomainWatchlisted: false,
        v4CampaignModalOpen: false,
        v4CampaignActionBusy: false,
        v4CampaignFolders: [],
        v4SelectedFolderId: '',
        trackedCampaigns: [],
        annotationsIntelOpen: false,
        annotationsIntelLoading: false,
        annotationsIntelError: '',
        annotationsIntelData: null,
        annotationsIntelPinId: null,
        selectedKeywordFilter: 'ALL',
        expandedDays: {},
        searchKeywordInput: '',
        _cachedDateMap: null,
        originSource: '',
        originCreator: '',
        originBoard: '',
        originKeywordId: null,
        originKeyword: '',
        originFolderId: null,
        originFolderName: '',
        originDomain: '',
        originReturnUrl: '',

        initTheme() {
          const saved = typeof localStorage !== 'undefined'
            ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme'))
            : null;
          this.isDark = saved === 'dark';
          if (typeof document !== 'undefined' && document.documentElement) {
            if (this.isDark) {
              document.documentElement.classList.add('dark');
              document.documentElement.classList.remove('light');
            } else {
              document.documentElement.classList.remove('dark');
              document.documentElement.classList.add('light');
            }
          }
        },

        toggleTheme() {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleTheme === 'function') {
            this.isDark = Boolean(window.PAE.toggleTheme(!this.isDark));
            return;
          }
          this.isDark = !this.isDark;
          const nextTheme = this.isDark ? 'dark' : 'light';
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('pa_theme', nextTheme);
            localStorage.setItem('pin_theme', nextTheme);
          }
          if (typeof document !== 'undefined' && document.documentElement) {
            if (this.isDark) {
              document.documentElement.classList.add('dark');
              document.documentElement.classList.remove('light');
            } else {
              document.documentElement.classList.remove('dark');
              document.documentElement.classList.add('light');
            }
          }
        },

        showToast(message, type = 'success') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toast === 'function') {
            window.PAE.toast(String(message || ''), type);
          }
        },

        decodeText(raw) {
          if (raw === null || raw === undefined) return '';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') {
            return window.PAE.decodeHtmlEntities(String(raw));
          }
          return String(raw);
        },

        safeColor(c, fallback = '#94a3b8') {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeColor === 'function') {
            return window.PAEFormatters.safeColor(c, fallback);
          }
          const rawFb = typeof fallback === 'string' ? fallback.trim() : '';
          const fb = /^#[0-9a-fA-F]{6}$/.test(rawFb) ? rawFb : '#94a3b8';
          if (!c || typeof c !== 'string') return fb;
          const s = c.trim();
          if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
          if (/^#[0-9a-fA-F]{3}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
          return fb;
        },

        safeUrl(url) {
          if (!url) return '#';
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeUrl === 'function') {
            return window.PAEFormatters.safeUrl(String(url));
          }
          const s = String(url).replace(/[\\u0000-\\u001F\\u007F]/g, '').trim().replace(/'/g, '%27');
          if (!s || /["<>]/.test(s)) return '#';
          if (s.startsWith('//') || s.startsWith('/\\\\')) return '#';
          if (s.startsWith('/')) return s;
          if (/^https?:\\/\\//i.test(s)) {
            if (typeof URL === 'function') {
              try {
                const parsed = new URL(s);
                return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? s : '#';
              } catch (_) {
                return '#';
              }
            }
            if (/^https?:\\/\\/[^/\\s"<>]+/i.test(s)) return s;
          }
          return '#';
        },

        formatNumber(n) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatNumber === 'function') {
            return window.PAEFormatters.formatNumber(n);
          }
          if (n === null || n === undefined || (typeof n === 'string' && n.trim() === '')) return '—';
          const num = Number(n);
          if (!Number.isFinite(num)) return '—';
          return num.toLocaleString('en-US');
        },

        copyText(text, label = 'Text') {
          if (!text) return;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            window.PAE.copyText(String(text), {
              toast: true,
              successMessage: label + ' copied to clipboard',
              errorMessage: 'Failed to copy ' + label
            });
            return;
          }
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(String(text))
              .then(() => this.showToast(label + ' copied to clipboard'))
              .catch(() => this.showToast('Failed to copy ' + label, 'error'));
          } else {
            this.showToast('Clipboard not available in this environment', 'error');
          }
        },

        copyUrl(url) {
          this.copyText(url, 'Destination URL');
        },

        copyAltText() {
          const text = this.decodeText(this.dossier?.creative?.alt_text || '');
          if (!text) return;
          this.copyText(text, 'Alt-Text');
        },

        isCreatorContext() {
          return this.originSource === 'creator' && Boolean(this.originCreator);
        },

        getBoardSlug(name) {
          if (!name) return '';
          return String(name).toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, '-').replace(/^-|-$/g, '');
        },

        sanitizeReturnUrl(raw) {
          if (!raw || typeof raw !== 'string') return '';
          const trimmed = raw.trim();
          if (!trimmed) return '';
          for (let i = 0; i < trimmed.length; i++) {
            const code = trimmed.charCodeAt(i);
            if (code <= 0x1f || code === 0x7f || code === 92) return '';
          }
          if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
          if (typeof window !== 'undefined' && window.location && window.location.origin) {
            try {
              const parsed = new URL(trimmed, window.location.origin);
              if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === window.location.origin) {
                return (parsed.pathname || '/') + (parsed.search || '') + (parsed.hash || '');
              }
            } catch (_) {}
          }
          return '';
        },

        getBackUrl() {
          const safeReturn = this.sanitizeReturnUrl(this.originReturnUrl);
          if (safeReturn) return safeReturn;
          if (this.originSource === 'newborn') {
            return this.originFolderId ? ('/campaigns/' + encodeURIComponent(this.originFolderId) + '/discover') : '/discover';
          }
          if (this.originSource === 'pulse') {
            return this.originFolderId ? ('/radar?folder_id=' + encodeURIComponent(this.originFolderId)) : '/radar';
          }
          if (this.originSource === 'folder' && this.originFolderId) {
            return '/campaigns/' + encodeURIComponent(this.originFolderId);
          }
          if (this.originSource === 'domain' && this.originDomain) {
            return '/domains/' + encodeURIComponent(this.originDomain);
          }
          if (this.originSource === 'creator' && this.originCreator) {
            const cleanUser = String(this.originCreator).replace(/^@+/, '').trim();
            return '/creators/@' + encodeURIComponent(cleanUser);
          }
          if (this.originKeyword) {
            return '/keywords?q=' + encodeURIComponent(this.originKeyword);
          }
          return '/keywords';
        },

        getBackButtonLabel() {
          if (this.originSource === 'newborn') return 'Discovery';
          if (this.originSource === 'pulse') return 'Radar';
          if (this.originSource === 'folder') {
            return this.originFolderName || (this.originFolderId ? ('Campaign #' + this.originFolderId) : 'Campaigns');
          }
          if (this.originSource === 'domain' && this.originDomain) return this.originDomain;
          if (this.isCreatorContext() && this.originCreator) return '@' + this.originCreator;
          if (this.originKeyword) return this.originKeyword;
          return 'Keywords';
        },

        getBackButtonTitle() {
          if (this.originSource === 'newborn') return 'Back to Discovery';
          if (this.originSource === 'pulse') return 'Back to Radar';
          if (this.originSource === 'folder') return 'Back to ' + (this.originFolderName || ('Campaign #' + this.originFolderId));
          if (this.originSource === 'domain' && this.originDomain) return 'Back to ' + this.originDomain;
          if (this.isCreatorContext() && this.originCreator) return 'Back to @' + this.originCreator;
          if (this.originKeyword) return 'Back to ' + this.originKeyword;
          return 'Back to Keywords';
        },

        async init() {
          this.initTheme();
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
            });
          }
          if (typeof setTimeout === 'function') {
            setTimeout(() => {
              if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
            }, 300);
          }
          this._hydrateBreadcrumbContext();
          if (!this.pinId) {
            this.loading = false;
            return;
          }
          await this.loadDossier();
          this._finalizeBreadcrumbContext();
        },

        _hydrateBreadcrumbContext() {
          let hasUrlContext = false;
          if (typeof window !== 'undefined' && window.location && window.location.search) {
            const params = new URLSearchParams(window.location.search);
            const creatorParam = params.get('creator') || params.get('account') || '';
            const boardParam = params.get('board') || '';
            const kwParam = params.get('keyword') || params.get('q') || '';
            const kidParam = params.get('keyword_id') || '';
            const fidParam = params.get('folder_id') || '';
            const fNameParam = params.get('folder') || '';
            const domainParam = params.get('domain') || '';
            const sourceParam = (params.get('source') || '').trim().toLowerCase();
            const returnUrlParam = params.get('return_url') || '';

            if (sourceParam === 'newborn' || sourceParam === 'pulse') {
              this.originSource = sourceParam;
              hasUrlContext = true;
            }
            if (creatorParam) {
              this.originCreator = creatorParam.replace(/^@+/, '').trim();
              this.originBoard = boardParam.trim();
              if (!this.originSource) this.originSource = 'creator';
              hasUrlContext = true;
            }
            if (kwParam) {
              this.originKeyword = kwParam.trim();
              this.originKeywordId = kidParam.trim() || null;
              if (!this.originSource) this.originSource = 'keyword';
              hasUrlContext = true;
            }
            if (fidParam) {
              this.originFolderId = fidParam.trim();
              this.originFolderName = fNameParam.trim();
              if (!this.originSource || this.originSource === 'keyword') this.originSource = 'folder';
              hasUrlContext = true;
            }
            if (domainParam) {
              this.originDomain = domainParam.trim();
              if (!this.originSource) this.originSource = 'domain';
              hasUrlContext = true;
            }
            const safeReturnParam = this.sanitizeReturnUrl(returnUrlParam);
            if (safeReturnParam) {
              this.originReturnUrl = safeReturnParam;
              hasUrlContext = true;
            }
            if (hasUrlContext) this._persistBreadcrumbContext();
            if (hasUrlContext && window.history && typeof window.history.replaceState === 'function') {
              try { window.history.replaceState(null, '', '/pin/' + encodeURIComponent(this.pinId)); } catch (_) {}
            }
          }

          if (!this._hasOriginContext() && typeof window !== 'undefined' && typeof sessionStorage !== 'undefined' && sessionStorage) {
            try {
              const rawCtx = sessionStorage.getItem('pae_pin_breadcrumb_ctx');
              if (rawCtx) {
                const saved = JSON.parse(rawCtx);
                const currentWid = Number(window.__PAE_ACTIVE_WORKSPACE_ID__ || 1);
                const matchesWorkspace = saved?.workspaceId == null || Number(saved.workspaceId) === currentWid;
                const isFresh = saved?.ts && (Date.now() - saved.ts < 3600000);
                const matchesPin = !saved.pinId || saved.pinId === this.pinId;
                if (!matchesWorkspace) sessionStorage.removeItem('pae_pin_breadcrumb_ctx');
                if (isFresh && matchesPin && matchesWorkspace) {
                  const safeSavedReturn = this.sanitizeReturnUrl(saved.returnUrl);
                  this.originSource = saved.source || (saved.creator ? 'creator' : (saved.folderId ? 'folder' : (saved.domain ? 'domain' : (saved.keyword ? 'keyword' : ''))));
                  this.originCreator = (saved.creator || '').replace(/^@+/, '').trim();
                  this.originBoard = saved.board || '';
                  this.originKeyword = saved.keyword || '';
                  this.originKeywordId = saved.keywordId || null;
                  this.originFolderId = saved.folderId || null;
                  this.originFolderName = saved.folderName || '';
                  this.originDomain = saved.domain || '';
                  this.originReturnUrl = this.originReturnUrl || safeSavedReturn || '';
                }
              }
            } catch (_) {}
          }

          if (!this._hasOriginContext() && typeof document !== 'undefined' && document.referrer) {
            try {
              const refUrl = new URL(document.referrer);
              if (typeof window !== 'undefined' && refUrl.origin === window.location.origin) {
                const p = refUrl.pathname;
                const segs = p.split('/').filter(Boolean);
                this.originReturnUrl = this.originReturnUrl || (p + refUrl.search);
                if (p.startsWith('/discover') || p.startsWith('/newborn')) {
                  this.originSource = 'newborn';
                  this.originFolderId = refUrl.searchParams.get('id') || refUrl.searchParams.get('folder_id') || null;
                } else if (p.startsWith('/radar') || p.startsWith('/pulse')) {
                  this.originSource = 'pulse';
                  this.originFolderId = refUrl.searchParams.get('id') || refUrl.searchParams.get('folder_id') || null;
                } else if (p.startsWith('/campaigns') || p.startsWith('/folders')) {
                  this.originSource = (segs[2] === 'discover' || segs[2] === 'newborn') ? 'newborn' : 'folder';
                  this.originFolderId = segs[1] || refUrl.searchParams.get('folder_id') || null;
                } else if (p.startsWith('/domains')) {
                  this.originSource = 'domain';
                  this.originDomain = segs[1] || refUrl.searchParams.get('domain') || '';
                } else if (p.startsWith('/keywords')) {
                  this.originSource = 'keyword';
                  this.originKeyword = (refUrl.searchParams.get('q') || refUrl.searchParams.get('keyword') || '').trim();
                  this.originKeywordId = (refUrl.searchParams.get('keyword_id') || '').trim() || null;
                } else if (p.startsWith('/creators/') && segs[1]) {
                  this.originSource = 'creator';
                  this.originCreator = decodeURIComponent(segs[1]).replace(/^@+/, '').trim();
                } else if (segs.length >= 1 && !new Set(['keywords', 'discover', 'campaigns', 'domains', 'api', 'pin', 'radar', 'creators', 'watchlist', 'settings']).has(segs[0].toLowerCase())) {
                  this.originSource = 'creator';
                  this.originCreator = decodeURIComponent(segs[0]).replace(/^@+/, '').trim();
                }
              }
            } catch (_) {}
          }
        },

        _hasOriginContext() {
          return Boolean(this.originCreator || this.originKeyword || this.originFolderId || this.originDomain || this.originReturnUrl);
        },

        _persistBreadcrumbContext() {
          if (typeof window === 'undefined' || typeof sessionStorage === 'undefined' || !sessionStorage) return;
          try {
            sessionStorage.setItem('pae_pin_breadcrumb_ctx', JSON.stringify({
              workspaceId: Number(window.__PAE_ACTIVE_WORKSPACE_ID__ || 1),
              source: this.originSource,
              pinId: this.pinId,
              creator: this.originCreator,
              board: this.originBoard,
              keyword: this.originKeyword,
              keywordId: this.originKeywordId,
              folderId: this.originFolderId,
              folderName: this.originFolderName,
              domain: this.originDomain,
              returnUrl: this.originReturnUrl,
              ts: Date.now()
            }));
          } catch (_) {}
        },

        _finalizeBreadcrumbContext() {
          if (!this._hasOriginContext()) {
            const creatorSummary = this.dossier?.creator_summary;
            if (creatorSummary?.is_owned && creatorSummary?.username) {
              this.originCreator = String(creatorSummary.username).replace(/^@+/, '').trim();
              this.originBoard = this.originBoard || this.dossier?.creative?.board_name || '';
              this.originSource = 'creator';
            }
          }
          if (this.dossier?.creative?.board_name) {
            this.originBoard = this.originBoard || this.dossier.creative.board_name;
          }
          if (this._hasOriginContext()) this._persistBreadcrumbContext();
        }`;
}
