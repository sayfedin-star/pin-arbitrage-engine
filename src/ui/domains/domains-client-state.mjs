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
        ...window.PAE.createVisualFeedMixin({ toastMethodName: 'showToast' }),
        _sharedMultiTenantHosts: new Set(${SHARED_HOSTS_JSON}),
        scopedFolderId: scopedFolderId || '',
        activeFolder: null,
        actionsOpen: false,
        pinnedDomains: new Set(),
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
            return typeof localStorage !== 'undefined' ? localStorage.getItem('pa_theme') === 'dark' : false;
          } catch (_) { return false; }
        })(),
        loading: false,
        refreshingRollup: false,
        domains: [],
        overview: {
          total_domains: 0,
          top5_monopoly_pct: 0,
          baby_giants_count: 0,
          avg_pins_per_url: null
        },
        folders: [],
        _foldersLoadedOnce: false,
        totalDomains: 0,
        currentPage: 1,
        totalPages: 1,
        limit: 50,
        exportingCsv: false,

        // Filters
        searchQuery: '',
        domainTypeFilter: 'all', // 'all' | 'external' | 'linkless'
        selectedFolderId: scopedFolderId || '',
        selectedPillar: 'all',
        selectedAdNetwork: 'all',
        ageFilter: 'all',
        rankFilter: 'all',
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

        // Deep Dossier Studio State (/domains/:domain)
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
        dossierStatusFilter: 'all', // 'all' | 'active' | 'displaced'
        dossierPinsPage: 1,
        dossierPinsPerPage: 25,
        dossierArticlesPage: 1,
        dossierArticlesPerPage: 15,
        _dossierReqSeq: 0,
        _pinnedReqSeq: 0,
        _dossierAbortController: null,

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
              const rawSaves = (urlParams.get('saves_filter') || '').toLowerCase();
              const rawVel = (urlParams.get('velocity_filter') || urlParams.get('daily_velocity') || urlParams.get('daily_velocity_filter') || '').toLowerCase();
              const normVel = (tok) => {
                if (tok === 'vel_5' || tok === 'ge_5') return 'vel_5';
                if (tok === 'vel_20' || tok === 'ge_20') return 'vel_20';
                if (tok === 'vel_50' || tok === 'ge_50') return 'vel_50';
                if (tok === 'vel_100' || tok === 'ge_100') return 'vel_100';
                return '';
              };
              const explicitVel = normVel(rawVel);
              if (explicitVel) {
                this.velocityFilter = explicitVel;
              } else if (rawSaves === 'vel_5' || rawSaves === 'vel_20') {
                this.velocityFilter = rawSaves;
              }
              if (rawSaves && rawSaves !== 'all' && rawSaves !== 'vel_5' && rawSaves !== 'vel_20') {
                this.savesFilter = rawSaves;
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
          const resetDossierPages = () => { this.dossierPinsPage = 1; this.dossierArticlesPage = 1; };
          for (const key of ['dossierSelectedKeyword', 'dossierSearch', 'dossierSort', 'dossierStatusFilter']) {
            this.$watch(key, resetDossierPages);
          }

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

        isOrganicDomain(domain) {
          const s = String(domain || '').trim().toLowerCase();
          return s === 'uploaded by user' || s === 'uploaded-by-user' || s === 'organic';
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
          if (/(?:^|\\.)(?:pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$/i.test(host)) return true;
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

        getLeaderboardSampleAccounts(d) {
          const list = Array.isArray(d && d.sample_accounts) ? d.sample_accounts : [];
          const owner = this.getVerifiedOfficialOwner(d);
          if (!owner) return list.slice(0, 2);
          const ownerLow = owner.username.toLowerCase();
          return list.filter((acc) => this.cleanHandle(acc).toLowerCase() !== ownerLow).slice(0, 2);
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
