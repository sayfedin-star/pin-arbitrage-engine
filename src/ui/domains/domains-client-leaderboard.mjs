/**
 * Domains Client App — Leaderboard Queries, Filters, Folder Pinning & Watchlist
 * (`src/ui/domains/domains-client-leaderboard.mjs`)
 */

export function getDomainsClientLeaderboardMembers() {
  return `        async fetchFolders() {
          const applyFolders = (list) => {
            this.folders = Array.isArray(list) ? list : [];
            this._foldersLoadedOnce = true;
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
            applyFolders(bootFolders);
            return;
          }
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders?lite=true');
            if (res.ok) {
              const data = await res.json();
              applyFolders(Array.isArray(data.folders) ? data.folders : (Array.isArray(data) ? data : []));
            }
          } catch (_) {}
        },

        normalizeWatchDomain(domain) {
          return String(domain || '').trim().toLowerCase().replace(/^www\\./, '');
        },

        normalizeWatchCreator(username) {
          return String(username || '').trim().replace(/^@+/, '').toLowerCase();
        },

        isDomainWatchlisted(domain) {
          const key = this.normalizeWatchDomain(domain);
          return Boolean(key && this.watchlistDomains.has(key));
        },

        isCreatorWatchlisted(username) {
          const key = this.normalizeWatchCreator(username);
          return Boolean(key && this.watchlistCreators.has(key));
        },

        async fetchWatchlist() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/watchlist?limit=500', {
              headers: { 'Accept': 'application/json' }
            });
            if (!res.ok) return;
            const data = await res.json();
            const items = Array.isArray(data && data.items) ? data.items : [];
            const domSet = new Set();
            const creatorSet = new Set();
            for (const item of items) {
              const et = String(item && item.entity_type || '').toLowerCase();
              const ek = item && item.entity_key;
              if (et === 'domain') {
                const k = this.normalizeWatchDomain(ek);
                if (k) domSet.add(k);
              } else if (et === 'creator') {
                const k = this.normalizeWatchCreator(ek);
                if (k) creatorSet.add(k);
              }
            }
            this.watchlistDomains = domSet;
            this.watchlistCreators = creatorSet;
            this.watchlistLoaded = true;
          } catch (_) {}
        },

        async toggleWatchlistDomain(domain) {
          if (!domain || this.isOrganicDomain(domain)) return;
          const key = this.normalizeWatchDomain(domain);
          if (!key) return;
          const busyKey = 'domain:' + key;
          if (this.watchlistBusy[busyKey]) return;
          this.watchlistBusy = { ...this.watchlistBusy, [busyKey]: true };
          const alreadyWatched = this.watchlistDomains.has(key);
          try {
            const fetchFn = window.safeApiFetch || fetch;
            const res = alreadyWatched
              ? await fetchFn('/api/watchlist?entity_type=domain&entity_key=' + encodeURIComponent(key), {
                  method: 'DELETE',
                  headers: { 'Accept': 'application/json' }
                })
              : await fetchFn('/api/watchlist', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                  body: JSON.stringify({
                    entity_type: 'domain',
                    entity_key: key,
                    added_from_folder_id: this.scopedFolderId || this.selectedFolderId || undefined
                  })
                });
            if (!res.ok) {
              const errData = await res.json().catch(() => ({}));
              throw new Error(errData.error || errData.message || ('HTTP ' + res.status));
            }
            const next = new Set(this.watchlistDomains);
            if (alreadyWatched) {
              next.delete(key);
              this.showToast('Removed ' + key + ' from Watchlist', 'info');
            } else {
              next.add(key);
              this.showToast('Added ' + key + ' to Watchlist', 'success');
            }
            this.watchlistDomains = next;
          } catch (err) {
            this.showToast('Watchlist update failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            const copy = { ...this.watchlistBusy };
            delete copy[busyKey];
            this.watchlistBusy = copy;
            this._refreshIcons();
          }
        },

        async toggleWatchlistCreator(username) {
          const key = this.normalizeWatchCreator(username);
          if (!key) return;
          const alreadyWatched = this.watchlistCreators.has(key);
          if (!alreadyWatched && this.isCreatorPersonal(key)) {
            this.showToast('Personal accounts cannot be added to Watchlist.', 'warning');
            return;
          }
          const busyKey = 'creator:' + key;
          if (this.watchlistBusy[busyKey]) return;
          this.watchlistBusy = { ...this.watchlistBusy, [busyKey]: true };
          try {
            const fetchFn = window.safeApiFetch || fetch;
            const res = alreadyWatched
              ? await fetchFn('/api/watchlist?entity_type=creator&entity_key=' + encodeURIComponent(key), {
                  method: 'DELETE',
                  headers: { 'Accept': 'application/json' }
                })
              : await fetchFn('/api/watchlist', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                  body: JSON.stringify({
                    entity_type: 'creator',
                    entity_key: key,
                    sweep_mode: 'metrics_only',
                    added_from_folder_id: this.scopedFolderId || this.selectedFolderId || undefined
                  })
                });
            if (!res.ok) {
              const errData = await res.json().catch(() => ({}));
              if (!alreadyWatched && this.isPersonalAccountApiRejection(res.status, errData)) {
                this.markCreatorPersonal(key);
              }
              throw new Error(errData.error || errData.message || ('HTTP ' + res.status));
            }
            const next = new Set(this.watchlistCreators);
            if (alreadyWatched) {
              next.delete(key);
              this.showToast('Removed @' + key + ' from Watchlist', 'info');
            } else {
              next.add(key);
              this.showToast('Added @' + key + ' to Watchlist', 'success');
            }
            this.watchlistCreators = next;
          } catch (err) {
            this.showToast('Watchlist update failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            const copy = { ...this.watchlistBusy };
            delete copy[busyKey];
            this.watchlistBusy = copy;
            this._refreshIcons();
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

          if (forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          const params = this.buildDomainQueryParams({ page: this.currentPage, limit: this.limit, forceRefresh });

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

            const rawDomains = Array.isArray(data.domains) ? data.domains : [];
            this.domains = this.freezeRows(rawDomains);
            this.overview = data.overview || this.overview;
            this.totalDomains = data.total ?? (data.overview ? data.overview.total_domains : 0) ?? 0;
            this.totalPages = data.total_pages || Math.max(1, Math.ceil(this.totalDomains / this.limit));
          } catch (err) {
            if (err && err.name === 'AbortError') return;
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

        async refreshDomains() {
          if (this.refreshingRollup) return;
          this.refreshingRollup = true;
          this.invalidateBootstrap();
          this.showToast('Refreshing domain intelligence from latest rankings...', 'info');
          try {
            const fetchFn = window.safeApiFetch || fetch;
            const res = await fetchFn('/api/domains/refresh-rollup', {
              method: 'POST',
              headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' }
            }).catch(() => null);
            const rollupData = res && res.ok ? await res.json().catch(() => null) : null;
            const rollupOk = Boolean(res && res.ok && (!rollupData || rollupData.success !== false));
            await this.loadDomains(true, true);
            if (rollupOk && !this.loadError) {
              const dispatched = Boolean(rollupData && rollupData.enrichment_dispatch && rollupData.enrichment_dispatch.dispatched === true);
              this.showToast(
                dispatched
                  ? 'Domain intelligence refreshed · background enrichment dispatched'
                  : 'Domain intelligence refreshed',
                'success'
              );
            } else {
              this.showToast('Refresh could not complete; showing latest cached leaderboard', 'warning');
            }
          } catch (e) {
            this.showToast('Domain refresh failed: ' + (e && e.message ? e.message : 'Unknown error'), 'error');
            await this.loadDomains(true, true);
          } finally {
            this.refreshingRollup = false;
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
          if (!domain || this.isOrganicDomain(domain)) return;
          const cleanDomain = domain.toLowerCase().trim();
          const targetFolderId = this.scopedFolderId || this.selectedFolderId;
          if (!targetFolderId) {
            this.showToast('Select a campaign folder to pin target domains', 'warning');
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
            this.showToast('Failed to update domain pin: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            delete this._pinningDomains[cleanDomain];
          }
        }`;
}
