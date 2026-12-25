/**
 * Domains Client App — Leaderboard Queries, Filters & Pagination
 * (`src/ui/domains/domains-client-leaderboard.mjs`)
 */

import { getDomainsClientLeaderboardActionsMembers } from './domains-client-actions.mjs';

export function getDomainsClientLeaderboardMembers() {
  return `        ensureFoldersListLoaded() {
          if (this._foldersLoadedOnce && !this._foldersListPartial) return;
          this.fetchFolders().catch(() => {});
        },

        async fetchFolders() {
          const applyFolders = (list, isPartial = false) => {
            this.folders = Array.isArray(list) ? list : [];
            this._foldersListPartial = Boolean(isPartial);
            this._foldersLoadedOnce = !isPartial;
            if (this.scopedFolderId) {
              this.selectedFolderId = String(this.scopedFolderId);
              const matched = this.folders.find(f => String(f.id) === String(this.scopedFolderId));
              if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
            }
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : null;
          const bootFolders = Array.isArray(boot?.folders) ? boot.folders : (Array.isArray(boot) ? boot : null);
          if (bootFolders !== null) {
            applyFolders(bootFolders, Boolean(boot?.partial));
            if (!boot?.partial) return;
          }
          const res = await this.paeApiJson('/api/folders?lite=true');
          if (res.ok) {
            const data = res.data;
            applyFolders(Array.isArray(data?.folders) ? data.folders : (Array.isArray(data) ? data : []), false);
          }
        },

        visibleDomains() {
          const list = Array.isArray(this.domains) ? this.domains : [];
          if (this.domainTypeFilter === 'external') {
            return list.filter(d => !this.isOrganicDomain(d && d.domain));
          }
          if (this.domainTypeFilter === 'linkless') {
            return list.filter(d => this.isOrganicDomain(d && d.domain));
          }
          return list;
        },

        setDomainTypeFilter(mode) {
          const valid = mode === 'external' || mode === 'linkless' ? mode : 'all';
          if (this.domainTypeFilter === valid) return;
          this.domainTypeFilter = valid;
          this.loadDomains(true);
        },

        parseThresholdInput(raw) {
          if (raw === null || raw === undefined) return null;
          const s = String(raw).trim();
          if (!s) return null;
          if (!/^\\d+(?:\\.\\d+)?$/.test(s)) return undefined;
          const n = Number(s);
          return Number.isFinite(n) && n >= 0 ? n : undefined;
        },

        hasMinSavesFilter() {
          return String(this.minSaves ?? '').trim() !== '';
        },

        hasMinVelocityFilter() {
          return String(this.minVelocity ?? '').trim() !== '';
        },

        applyThresholdFilters() {
          const parsedSaves = this.parseThresholdInput(this.minSaves);
          const parsedVel = this.parseThresholdInput(this.minVelocity);
          if (parsedSaves === undefined || parsedVel === undefined) {
            this.showToast('Thresholds must be non-negative numbers (e.g. 1000 or 12.5)', 'warning');
            return;
          }
          this.loadDomains(true);
        },

        clearMinSaves() {
          if (!this.hasMinSavesFilter() && this.savesFilter === 'all') return;
          this.minSaves = '';
          this.savesFilter = 'all';
          this.loadDomains(true);
        },

        clearMinVelocity() {
          if (!this.hasMinVelocityFilter() && this.velocityFilter === 'all') return;
          this.minVelocity = '';
          this.velocityFilter = 'all';
          this.loadDomains(true);
        },

        buildDomainQueryParams({ page = null, limit = null, forceRefresh = false } = {}) {
          const params = new URLSearchParams({
            page: String(page != null ? page : this.currentPage),
            limit: String(limit != null ? limit : this.limit),
            sort: this.sortBy,
            pillar: this.selectedPillar
          });
          if (forceRefresh) {
            params.set('refresh', 'true');
            params.set('_t', Date.now().toString());
          }
          const trimmedSearch = (this.searchQuery || '').trim();
          if (trimmedSearch) params.set('search', trimmedSearch);
          if (this.domainTypeFilter && this.domainTypeFilter !== 'all') params.set('domain_type', this.domainTypeFilter);
          if (this.selectedFolderId) params.set('folder_id', this.selectedFolderId);
          if (this.selectedAdNetwork && this.selectedAdNetwork !== 'all') params.set('ad_network', this.selectedAdNetwork);
          if (this.ageFilter && this.ageFilter !== 'all') params.set('age_filter', this.ageFilter);
          if (this.rankFilter && this.rankFilter !== 'all') params.set('rank_filter', this.rankFilter);
          const parsedMinSaves = this.parseThresholdInput(this.minSaves);
          if (parsedMinSaves !== null && parsedMinSaves !== undefined) {
            params.set('min_saves', String(parsedMinSaves));
          } else if (this.savesFilter && this.savesFilter !== 'all') {
            params.set('saves_filter', this.savesFilter);
          }
          const parsedMinVel = this.parseThresholdInput(this.minVelocity);
          if (parsedMinVel !== null && parsedMinVel !== undefined) {
            params.set('min_velocity', String(parsedMinVel));
          } else if (this.velocityFilter && this.velocityFilter !== 'all') {
            params.set('velocity_filter', this.velocityFilter);
          }
          if (this.sizeFilter && this.sizeFilter !== 'all') params.set('size_filter', this.sizeFilter);
          if (this.logicMode) params.set('logic_mode', this.logicMode);
          return params;
        },

        async loadDomains(resetPage = false, forceRefresh = false, _steppedBack = false) {
          this._leaderboardLoadedOnce = true;
          if (resetPage) this.currentPage = 1;
          this.loading = true;
          this.loadError = null;

          if (this._loadDomainsAbortController) {
            this._loadDomainsAbortController.abort();
          }
          this._loadDomainsAbortController = new AbortController();
          const signal = this._loadDomainsAbortController.signal;
          const reqSeq = ++this._loadReqSeq;

          if (forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          const params = this.buildDomainQueryParams({ page: this.currentPage, limit: this.limit, forceRefresh });
          const reqUrl = '/api/domains?' + params.toString();

          try {
            let res = null;
            if (!forceRefresh && typeof window !== 'undefined' && typeof window.__PAE_CONSUME_PRELOAD__ === 'function') {
              const preP = window.__PAE_CONSUME_PRELOAD__(reqUrl);
              if (preP) res = await preP.catch(() => null);
            }
            if (!res) {
              res = await this.paeApiJson(reqUrl, {
                signal,
                timeout: 18000,
                cache: forceRefresh ? 'no-store' : 'default'
              });
            }
            if (res.aborted || reqSeq !== this._loadReqSeq) return;
            if (!res.ok) throw new Error(res.data?.error || res.error || ('HTTP ' + res.status));
            const data = res.data || {};

            const rawDomains = Array.isArray(data.domains) ? data.domains : [];
            const total = data.total ?? (data.overview ? data.overview.total_domains : 0) ?? 0;
            const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
              ? this.paeStepBackIfEmptyPage({ itemsLength: rawDomains.length, total, page: this.currentPage, pageSize: this.limit })
              : null;
            if (step?.shouldRetry) { this.currentPage = step.nextPage; return await this.loadDomains(false, forceRefresh, true); }
            this.domains = this.freezeRows(rawDomains);
            this.overview = data.overview || this.overview;
            this.linklessSummary = data.linkless_summary || null;
            this.totalDomains = total;
            this.totalPages = data.total_pages || Math.max(1, Math.ceil(this.totalDomains / this.limit));
          } catch (err) {
            if (err && (err.name === 'AbortError' || err.aborted)) return;
            if (reqSeq !== this._loadReqSeq) return;
            this.loadError = (err && err.message) || 'Failed to load domains';
            this.showToast('Failed to load domains: ' + this.loadError, 'error');
          } finally {
            if (reqSeq === this._loadReqSeq) {
              this.loading = false;
              this._refreshIcons();
            }
          }
        },

        setLogicMode(mode) {
          this.logicMode = mode === 'or' ? 'or' : 'and';
          this.loadDomains(true);
        },

        applyModularFilter() {
          this.loadDomains(true);
        },

        hasActiveFilters() {
          return (
            this.domainTypeFilter !== 'all' ||
            this.ageFilter !== 'all' ||
            this.rankFilter !== 'all' ||
            this.hasMinSavesFilter() ||
            this.hasMinVelocityFilter() ||
            this.savesFilter !== 'all' ||
            this.velocityFilter !== 'all' ||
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

        getColumnSortDirection(col) {
          const s = this.sortBy || 'visibility';
          if (col === 'domain') {
            if (s === 'domain_asc' || s === 'age_asc') return 'ascending';
            if (s === 'domain_desc' || s === 'age_desc') return 'descending';
            return 'none';
          }
          if (col === 'pins_count') {
            return (s === 'pins_count' || s === 'multiplier') ? 'descending' : 'none';
          }
          if (col === 'visibility') {
            if (s === 'visibility') return 'descending';
            if (s === 'avg_rank') return 'ascending';
            return 'none';
          }
          if (col === 'saves') {
            return (s === 'saves' || s === 'velocity') ? 'descending' : 'none';
          }
          return 'none';
        },

        isSortColumnActive(col) {
          return this.getColumnSortDirection(col) !== 'none';
        },

        getSortIndicator(col) {
          const dir = this.getColumnSortDirection(col);
          if (dir === 'ascending') return '\\u2191';
          if (dir === 'descending') return '\\u2193';
          return '';
        },

        getLeaderboardCountParts() {
          const ext = Math.max(0, Number(this.overview?.total_domains || 0) || 0);
          const tot = Math.max(0, Number(this.totalDomains || 0) || 0);
          const linklessRowCount = this.domainTypeFilter === 'external' ? 0 : Math.max(0, tot - ext);
          return { ext, tot, linklessRowCount };
        },

        getRankedDomainsKpiSubtitle() {
          const { ext, linklessRowCount } = this.getLeaderboardCountParts();
          if (ext > 0 && linklessRowCount > 0) {
            return linklessRowCount === 1
              ? 'External domains (+1 linkless group)'
              : 'External domains (+' + this.formatNumber(linklessRowCount) + ' linkless groups)';
          }
          if (ext === 0 && linklessRowCount > 0) {
            return linklessRowCount === 1
              ? 'External domains (viewing 1 linkless group)'
              : 'External domains (viewing ' + this.formatNumber(linklessRowCount) + ' linkless groups)';
          }
          if (linklessRowCount === 0 && this.domainTypeFilter === 'linkless') {
            return 'External domains (0 linkless)';
          }
          return 'External domains (click to reset)';
        },

        getLeaderboardHeaderCountLabel() {
          const { ext, tot, linklessRowCount } = this.getLeaderboardCountParts();
          if (ext > 0 && linklessRowCount > 0) {
            return '(' + this.formatNumber(ext) + ' external + ' + this.formatNumber(linklessRowCount) + ' linkless)';
          }
          if (ext === 0 && linklessRowCount > 0) {
            return linklessRowCount === 1
              ? '(1 linkless group)'
              : '(' + this.formatNumber(linklessRowCount) + ' linkless groups)';
          }
          if (linklessRowCount === 0 && this.domainTypeFilter === 'linkless') {
            return '(0 linkless)';
          }
          return '(' + this.formatNumber(this.domainTypeFilter === 'external' ? (ext || tot) : ext) + ' external)';
        },

        getLeaderboardFooterSummary() {
          const { ext, tot, linklessRowCount } = this.getLeaderboardCountParts();
          const start = tot > 0 ? Math.min(tot, ((this.currentPage - 1) * this.limit) + 1) : 0;
          const end = Math.min(tot, this.currentPage * this.limit);
          const base = 'Showing ' + this.formatNumber(start) + ' - ' + this.formatNumber(end) + ' of ' + this.formatNumber(tot);
          if (ext > 0 && linklessRowCount > 0) {
            return base + ' (' + this.formatNumber(ext) + ' external + ' + this.formatNumber(linklessRowCount) + ' linkless)';
          }
          if (ext === 0 && linklessRowCount > 0) {
            return base + (linklessRowCount === 1
              ? ' (1 linkless group)'
              : ' (' + this.formatNumber(linklessRowCount) + ' linkless groups)');
          }
          return base;
        },

        applySearch() {
          this.loadDomains(true);
        },

        resetFilters() {
          this.searchQuery = '';
          this.domainTypeFilter = 'all';
          this.selectedFolderId = this.scopedFolderId || '';
          this.selectedPillar = 'all';
          this.selectedAdNetwork = 'all';
          this.ageFilter = 'all';
          this.rankFilter = 'all';
          this.minSaves = '';
          this.minVelocity = '';
          this.savesFilter = 'all';
          this.velocityFilter = 'all';
          this.sizeFilter = 'all';
          this.logicMode = 'and';
          this.sortBy = 'visibility';
          this.loadDomains(true);
        },

        changePage(p) {
          if (p < 1 || p > this.totalPages) return;
          this.currentPage = p;
          this.loadDomains();
          if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }
        },

        setDomainsPageSize(size) {
          const n = Number(size);
          this.limit = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.loadDomains(true);
        },

${getDomainsClientLeaderboardActionsMembers()}`;
}
