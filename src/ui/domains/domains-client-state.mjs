/**
 * Domains Client App — Core State, Lifecycle, Shell Feedback & Formatters
 * (`src/ui/domains/domains-client-state.mjs`)
 */

import { SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY } from '../../domain/verified-domain-ownership.mjs';

const SHARED_HOSTS_JSON = JSON.stringify(SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY);

export function getDomainsClientStateMembers() {
  return `        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#64748b',
          decodeMethodNames: ['decodeHtmlEntities']
        }),
        ..._vfMixin,
        _sharedMultiTenantHosts: new Set(${SHARED_HOSTS_JSON}),
        scopedFolderId: _scopedFolderId || '',
        ...(() => {
          const bf = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.folders ?? null) : null);
          const list = Array.isArray(bf?.folders) ? bf.folders : [];
          const matched = _scopedFolderId ? list.find((f) => String(f?.id) === String(_scopedFolderId)) : null;
          return {
            folders: list,
            _foldersListPartial: Boolean(bf?.partial),
            _foldersLoadedOnce: Boolean(list.length > 0 && !bf?.partial),
            activeFolder: matched ? { ...matched } : null
          };
        })(),
        pinnedDomains: new Set(),
        watchlistDomains: new Set(),
        watchlistCreators: new Set(),
        watchlistBusy: {},
        watchlistLoaded: false,
        ...(window.PAE && typeof window.PAE.readStudioShellState === 'function'
          ? window.PAE.readStudioShellState()
          : { isSidebarCollapsed: false, isMobileMenuOpen: false, isDark: false }),
        loading: false,
        refreshingRollup: false,
        domains: [],
        overview: {
          total_domains: 0,
          top5_monopoly_pct: 0,
          baby_giants_count: 0,
          avg_pins_per_url: null
        },
        linklessSummary: null,
        _leaderboardLoadedOnce: false,
        totalDomains: 0,
        currentPage: 1,
        totalPages: 1,
        limit: 10,
        exportingCsv: false,

        // Filters
        searchQuery: '',
        domainTypeFilter: (() => {
          try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
              const qp = new URLSearchParams(window.location.search);
              const t = String(qp.get('domain_type') || qp.get('type') || '').trim().toLowerCase();
              if (t === 'external' || t === 'linkless' || t === 'all') return t;
            }
          } catch (_) {}
          return 'all';
        })(), // 'all' | 'external' | 'linkless'
        selectedFolderId: _scopedFolderId || '',
        selectedPillar: 'all',
        selectedAdNetwork: 'all',
        ageFilter: 'all',
        rankFilter: 'all',
        minSaves: '',
        minVelocity: '',
        savesFilter: 'all',
        velocityFilter: 'all',
        sizeFilter: 'all',
        logicMode: 'and',
        sortBy: 'visibility',

        // Zero-404 Creator Lifecycle & Campaign Picker State
        enrolledCreatorsMap: {},
        personalCreatorsMap: {},
        trackCreatorBusy: {},
        trackCreatorPickerOpen: false,
        trackCreatorPickerHandle: '',
        trackCreatorPickerDomain: '',
        trackCreatorPickerFolderId: '',
        trackCreatorSubmitting: false,
        pinDomainPickerOpen: false,
        pinDomainPickerDomain: '',
        pinDomainPickerFolderId: '',
        pinDomainSubmitting: false,

        // Deep Dossier Studio State (/domains/:domain)
        isDossierOpen: Boolean(_initDomain),
        dossierDomain: _initDomain || '',
        dossierLoading: Boolean(_initDomain),
        dossierData: null,
        dossierTab: 'hub', // 'hub' | 'accounts' | 'visual_dna'
        dossierHubMode: 'articles', // 'articles' | 'pins' | 'keywords'
        dossierSelectedKeyword: '',
        dossierExpandedArticles: {},
        dossierExpandedKeywords: {},
        dossierExpandedPinKws: {},
        dossierExpandedArtKws: {},
        dossierSearch: '',
        dossierSort: 'saves',
        dossierStatusFilter: 'all', // 'all' | 'active' | 'displaced'
        dossierPinsPage: 1,
        dossierPinsPerPage: 10,
        dossierArticlesPage: 1,
        dossierArticlesPerPage: 10,
        dossierKeywordsPage: 1,
        dossierKeywordsPerPage: 10,
        _dossierReqSeq: 0,
        _pinnedReqSeq: 0,
        _dossierAbortController: null,

        // Single-Domain On-Demand Enrichment State
        enrichingDomains: {},
        enrichingAds: {},
        refreshingDossierFacts: false,

        loadError: null,
        _loadDomainsAbortController: null,
        _loadReqSeq: 0,

        init() {
          const safeDecodeDomain = (raw) => {
            try { return decodeURIComponent(raw); } catch (_) { return String(raw || ''); }
          };
          if (typeof window !== 'undefined' && window.location && window.location.search) {
            try {
              const urlParams = new URLSearchParams(window.location.search);
              const qParam = urlParams.get('search') || urlParams.get('q') || urlParams.get('domain');
              if (qParam && qParam.trim()) {
                this.searchQuery = qParam.trim();
              }
              const folderParam = urlParams.get('folder_id');
              if (folderParam && !this.selectedFolderId) {
                this.selectedFolderId = String(folderParam);
              }
              const typeParam = (urlParams.get('type') || urlParams.get('domain_type') || '').toLowerCase();
              if (typeParam === 'external' || typeParam === 'linkless') {
                this.domainTypeFilter = typeParam;
              }
              const rawMinSaves = (urlParams.get('min_saves') || '').trim();
              const rawMinVel = (urlParams.get('min_velocity') || urlParams.get('min_daily_velocity') || '').trim();
              const rawSaves = (urlParams.get('saves_filter') || '').trim().toLowerCase();
              const rawVel = (urlParams.get('velocity_filter') || urlParams.get('daily_velocity') || urlParams.get('daily_velocity_filter') || '').trim().toLowerCase();
              const legacySavesMap = {
                ge_500: '500', ge_1k: '1000', ge_5k: '5000', ge_10k: '10000',
                ge_50k: '50000', ge_100k: '100000', ge_500k: '500000'
              };
              const legacyVelMap = {
                vel_5: '5', ge_5: '5', vel_20: '20', ge_20: '20',
                vel_50: '50', ge_50: '50', vel_100: '100', ge_100: '100'
              };
              if (/^\\d+(?:\\.\\d+)?$/.test(rawMinSaves)) {
                this.minSaves = rawMinSaves;
              } else if (legacySavesMap[rawSaves]) {
                this.minSaves = legacySavesMap[rawSaves];
              }
              if (/^\\d+(?:\\.\\d+)?$/.test(rawMinVel)) {
                this.minVelocity = rawMinVel;
              } else if (legacyVelMap[rawVel]) {
                this.minVelocity = legacyVelMap[rawVel];
              } else if (legacyVelMap[rawSaves]) {
                this.minVelocity = legacyVelMap[rawSaves];
              }
            } catch (_) {}
          }
          const bootFolders = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.folders ?? null) : null);
          if (bootFolders && Array.isArray(bootFolders.folders)) {
            this.folders = bootFolders.folders;
            this._foldersListPartial = Boolean(bootFolders.partial);
            if (!bootFolders.partial) this._foldersLoadedOnce = true;
            if (this.scopedFolderId) {
              const matched = bootFolders.folders.find((f) => String(f?.id) === String(this.scopedFolderId));
              if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : { ...matched };
            }
          }
          const hasBootHeader = Boolean(
            this.scopedFolderId && this.activeFolder && this.activeFolder.header_counts
            && String(this.activeFolder.id) === String(this.scopedFolderId)
          );
          if (this.scopedFolderId) {
            this.selectedFolderId = String(this.scopedFolderId);
            if (!(hasBootHeader && Number(this.activeFolder.header_counts.pinned_domain_count) === 0)) {
              this.fetchPinnedDomains();
            }
            if (!hasBootHeader) {
              (async () => {
                const res = await this.paeApiJson('/api/folders/' + encodeURIComponent(this.scopedFolderId));
                if (res.ok) {
                  const data = res.data;
                  if (data && data.folder) this.activeFolder = data.folder;
                  else if (data && data.id) this.activeFolder = data;
                }
              })();
            }
          }
          if (!this.scopedFolderId && this.selectedFolderId) { this.fetchPinnedDomains(); }
          this.$watch('selectedFolderId', (val) => { if (!this.scopedFolderId) this.fetchPinnedDomains(val); });
          this.$watch('dossierTab', () => { this._refreshIcons(); });
          this.$watch('dossierHubMode', () => { this._refreshIcons(); });
          this.$watch('visualFeedMeta', (meta) => {
            if (!meta || !this.visualFeedUsername) return;
            if (meta.is_personal_account === true) {
              this.markCreatorPersonal(this.visualFeedUsername);
            } else if (meta.is_enrolled_competitor === true) {
              this.markCreatorEnrolled(this.visualFeedUsername);
            }
          });
          const resetDossierPages = () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; this.dossierKeywordsPage = 1; };
          for (const key of ['dossierSelectedKeyword', 'dossierSearch', 'dossierSort', 'dossierStatusFilter']) {
            this.$watch(key, resetDossierPages);
          }

          let initialDossierDomain = this.dossierDomain || '';
          if (!initialDossierDomain && typeof window !== 'undefined' && window.location) {
            const pathMatch = window.location.pathname.match(/(?:\\/(?:folders|campaigns)\\/[^/]+)?\\/(?:keywords\\/)?domains\\/([^/?#]+)/);
            if (pathMatch && pathMatch[1]) {
              initialDossierDomain = safeDecodeDomain(pathMatch[1]);
            }
          }

          if (!this.scopedFolderId || !this.activeFolder) {
            this.fetchFolders();
          }
          if (initialDossierDomain) {
            this.openDossier(initialDossierDomain, false);
          } else {
            this.fetchWatchlist();
            this.loadDomains();
          }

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
          }
        },

        normalizeInputDomain(raw) {
          const s = String(raw || '').trim();
          if (!s) return '';
          if (this.isOrganicDomain(s)) return 'uploaded by user';
          let host = s.toLowerCase();
          try {
            if (/^https?:\\/\\//i.test(host)) {
              host = new URL(host).hostname.toLowerCase();
            } else {
              host = host.split(/[/?#]/)[0].replace(/:\\d+$/, '');
            }
          } catch (_) {
            host = host.replace(/^https?:\\/\\//i, '').split(/[/?#]/)[0].replace(/:\\d+$/, '');
          }
          return host.replace(/\\.+$/, '').replace(/^www\\./, '').trim();
        },

        capitalize(str) {
          if (!str) return '';
          return str.charAt(0).toUpperCase() + str.slice(1);
        },

        isSharedHostDomain(rowOrDomain) {
          if (!rowOrDomain) return false;
          if (typeof rowOrDomain === 'object') {
            if (rowOrDomain.is_shared_host === true || rowOrDomain.isSharedHost === true || rowOrDomain.summary?.is_shared_host === true) {
              return true;
            }
          }
          const raw = typeof rowOrDomain === 'string' ? rowOrDomain : (rowOrDomain.domain || rowOrDomain.clean_domain || '');
          const host = this.normalizeInputDomain(raw);
          if (!host || this.isOrganicDomain(host)) return false;
          if (this.isPinterestInternalDomain(host)) return true;
          if (this._sharedMultiTenantHosts && this._sharedMultiTenantHosts.has(host)) return true;
          let dotIdx = host.indexOf('.');
          while (dotIdx !== -1) {
            if (this._sharedMultiTenantHosts && this._sharedMultiTenantHosts.has(host.slice(dotIdx + 1))) return true;
            dotIdx = host.indexOf('.', dotIdx + 1);
          }
          return /(?:^|\\.)(?:amazon|blogspot|ebay|pinterest)\\.[a-z]{2,3}(?:\\.[a-z]{2})?$/i.test(host);
        },

        getVerifiedOfficialOwner(rowOrDossier) {
          if (!rowOrDossier || typeof rowOrDossier !== 'object') return null;
          const domain = rowOrDossier.domain || this.dossierDomain || '';
          if (this.isOrganicDomain(domain) || this.isSharedHostDomain(rowOrDossier)) return null;
          const verified = rowOrDossier.official_owner_verified === true || rowOrDossier.summary?.official_owner_verified === true;
          const rawUser = rowOrDossier.official_owner_username || rowOrDossier.summary?.official_owner_username || '';
          const username = this.cleanHandle(rawUser);
          if (!verified || !username) return null;
          return {
            username,
            full_name: this.decodeHtmlEntities(rowOrDossier.official_owner_full_name || rowOrDossier.summary?.official_owner_full_name || ''),
            source: String(rowOrDossier.official_owner_source || rowOrDossier.summary?.official_owner_source || 'verified'),
            is_personal_account: Boolean(
              rowOrDossier.official_owner_is_personal ||
              rowOrDossier.summary?.official_owner_is_personal ||
              (this.personalCreatorsMap && this.personalCreatorsMap[username.toLowerCase()])
            )
          };
        },

        hasVerifiedOfficialOwner(rowOrDossier) {
          return Boolean(this.getVerifiedOfficialOwner(rowOrDossier));
        },

        isDossierAccountVerifiedOwner(acc) {
          if (this.isSharedHostDomain(this.dossierData || this.dossierDomain)) return false;
          if (acc && (acc.is_official_owner === true || acc.ownership_role === 'OFFICIAL_OWNER')) return true;
          const owner = this.getVerifiedOfficialOwner(this.dossierData);
          const u = this.cleanHandle(acc && acc.username || '').toLowerCase();
          return Boolean(owner && u && owner.username.toLowerCase() === u);
        },

        getDossierAccountRoleLabel(acc) {
          if (this.isSharedHostDomain(this.dossierData || this.dossierDomain)) return 'Contributing Creator';
          if (this.isDossierAccountVerifiedOwner(acc)) return 'Verified Owner · Claimed';
          return 'Contributing Creator';
        }`;
}
