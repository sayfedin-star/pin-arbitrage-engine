/**
 * src/ui/dashboard/dashboard-client-creators.mjs
 *
 * Creators Radar & Campaign Creators single-request server-side SQL pagination
 * (`[10, 25, 50]` page sizes, default `10/page`), complete `linked_ids` hydration
 * for Assign Existing modal, Role/Surface/Filter controls, folder assignment, and
 * relational creator dismissal (`workspace_dismissed_creators`). Strictly <= 418 NL.
 */
import { getDashboardClientCreatorActionsMembers } from './dashboard-client-creator-actions.mjs';

export function getDashboardClientCreatorsMembers() {
  return `        _resolveCreatorsPageLimit(rawLimit, maxLimit = 50) {
          const parsed = Math.trunc(Number(rawLimit || this.competitorPageSize) || 10);
          return Math.max(1, Math.min(maxLimit, parsed));
        },

        async fetchCompetitors(bypassCache = false, opts = {}) {
          if (bypassCache) {
            this._clientCache?.creators?.clear();
            this._clientCache?.boards?.clear();
          }
          if (this.scopedFolderId || this.folderFilter) {
            return this.loadFolderCreators(this.scopedFolderId || this.folderFilter, {
              ...(opts && typeof opts === 'object' ? opts : {}),
              bypassCache: Boolean(bypassCache || (opts && opts.bypassCache))
            });
          }
          const req = this._nextGate('competitors');
          const pageLimit = this._resolveCreatorsPageLimit(opts && opts.limit, 200);
          const targetPage = Math.max(1, Math.trunc(Number((opts && opts.page) || this.competitorPage) || 1));
          const offset = (targetPage - 1) * pageLimit;
          const qs = new URLSearchParams({
            limit: String(pageLimit),
            page: String(targetPage),
            offset: String(offset)
          });
          const sort = String((opts && opts.sort) || this.competitorSort || 'gain_24h_desc').trim();
          if (sort) qs.set('sort', sort);
          const filter = String((opts && opts.filter) || this.competitorFilter || 'all').trim().toLowerCase();
          if (filter && filter !== 'all') qs.set('filter', filter);
          const q = String(opts && opts.q !== undefined ? opts.q : (this.competitorSearch || '')).trim();
          if (q) qs.set('q', q);
          if (bypassCache) {
            qs.set('refresh', 'true');
            qs.set('_t', String(Date.now()));
          }
          const fetchOpts = bypassCache ? { cache: 'no-store' } : {};
          if (req.signal) fetchOpts.signal = req.signal;
          this.isLoading = true;
          try {
            const res = await this.paeApiJson('/api/creators?' + qs.toString(), fetchOpts);
            if (res.aborted || !req.isCurrent()) return;
            if (!res.ok) {
              this.competitors = [];
              this.competitorTotal = 0;
              this.competitorTotalPages = 1;
              this.competitorHasMore = false;
              return;
            }
            const data = res.data || {};
            const batch = Array.isArray(data.competitors) ? data.competitors : [];
            const rawTotal = Number(data.total ?? data.pagination?.total ?? batch.length);
            const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : batch.length;
            const totalPages = Math.max(1, Number(data.total_pages ?? data.pagination?.total_pages ?? Math.ceil(safeTotal / pageLimit)));
            if (batch.length === 0 && safeTotal > 0 && targetPage > totalPages && !(opts && opts._steppedBack)) {
              this.competitorPage = totalPages;
              return this.fetchCompetitors(bypassCache, { ...opts, page: totalPages, _steppedBack: true });
            }
            this.competitorPage = Math.min(targetPage, totalPages);
            this.competitorTotal = safeTotal;
            this.competitorTotalPages = totalPages;
            this.competitorHasMore = data.has_more === true || (offset + batch.length) < safeTotal;
            this.competitors = this.freezeRows(batch);
            this._competitorsLoaded = true;
            if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
          } finally {
            if (req.isCurrent()) {
              this.isLoading = false;
              if (typeof this._refreshIcons === 'function') this._refreshIcons();
            }
          }
        },

        async loadFolders(forceRefresh = false) {
          try {
            const applyFolders = (list, partial = false) => {
              this.foldersList = list || [];
              this._foldersListPartial = Boolean(partial);
              this._foldersListLoaded = !partial;
              if (this.scopedFolderId) {
                const matched = this.foldersList.find(f => String(f.id) === String(this.scopedFolderId)) || null;
                if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : { ...matched };
                this.folderFilter = String(this.scopedFolderId);
              }
            };
            const data = (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
              ? window.PAE.getBootstrapSlice('folders')
              : null;
            if (data && Array.isArray(data.folders)) {
              applyFolders(data.folders, Boolean(data.partial));
              if (!data.partial) return;
              if (this.scopedFolderId && this.activeFolder) return;
            }
            const res = await this.paeApiJson('/api/folders?lite=true');
            if (!res.ok) return;
            applyFolders(res.data?.folders || [], false);
          } catch (_) {}
        },

        ensureFoldersListLoaded() {
          if (this._foldersListLoaded && !this._foldersListPartial) return Promise.resolve();
          return this.loadFolders(true);
        },

        async fetchFolderLinkedCreatorIds(folderId) {
          const fid = String(folderId || this.scopedFolderId || this.folderFilter || '').trim();
          if (!fid) return;
          const res = await this.paeApiJson('/api/folders/' + encodeURIComponent(fid) + '/creators?linked_ids=true');
          if (!res.ok || !Array.isArray(res.data?.linked_ids)) return;
          const linkedIds = new Set(res.data.linked_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0));
          this.folderCreatorMap[fid] = linkedIds;
          if (String(this.scopedFolderId || this.folderFilter || '') === fid) {
            this.scopedFolderCreatorIds = linkedIds;
          }
        },

        async loadFolderCreators(folderId, opts = {}) {
          if (!folderId) return;
          const fid = String(folderId);
          const effSurface = String((opts && opts.surface) || this.creatorSurfaceFilter || 'all').trim().toLowerCase() || 'all';
          const effRole = String((opts && opts.role) || this.creatorRoleFilter || 'all').trim().toLowerCase() || 'all';
          const effFilter = String((opts && opts.filter) || this.competitorFilter || 'all').trim().toLowerCase() || 'all';
          const effSort = String((opts && opts.sort) || this.competitorSort || 'gain_24h_desc').trim() || 'gain_24h_desc';
          const effQ = String(opts && opts.q !== undefined ? opts.q : (this.competitorSearch || '')).trim();
          const pageLimit = this._resolveCreatorsPageLimit(opts && opts.limit, 50);
          const targetPage = Math.max(1, Math.trunc(Number((opts && opts.page) || this.competitorPage) || 1));
          const bypassCache = Boolean(opts && (opts.bypassCache || opts.refresh));
          const reqKey = [fid, effSurface, effRole, effFilter, effSort, effQ, targetPage, pageLimit, bypassCache ? '1' : '0'].join(':');
          if (!bypassCache && this._loadingFolderCreatorsKey === reqKey && this._loadingFolderCreatorsPromise) {
            return this._loadingFolderCreatorsPromise;
          }
          this._loadingFolderCreatorsKey = reqKey;
          const req = this._nextGate('competitors');
          const qs = new URLSearchParams({
            discovery: 'true',
            page: String(targetPage),
            limit: String(pageLimit),
            sort: effSort
          });
          if (effSurface && effSurface !== 'all') qs.set('surface', effSurface);
          if (effRole && effRole !== 'all') qs.set('role', effRole);
          if (effFilter && effFilter !== 'all') qs.set('filter', effFilter);
          if (effQ) qs.set('q', effQ);
          if (bypassCache) qs.set('refresh', 'true');
          this.isLoading = true;
          this._loadingFolderCreatorsPromise = (async () => {
            try {
              const fetchOpts = bypassCache ? { cache: 'no-store' } : {};
              if (req.signal) fetchOpts.signal = req.signal;
              const res = await this.paeApiJson(
                '/api/folders/' + encodeURIComponent(fid) + '/creators?' + qs.toString(),
                fetchOpts
              );
              if (res.aborted || !req.isCurrent()) return;
              if (!res.ok) {
                this.competitors = [];
                this.competitorTotal = 0;
                this.competitorTotalPages = 1;
                this.competitorHasMore = false;
                return;
              }
              const data = res.data || {};
              const batch = Array.isArray(data.creators) ? data.creators : [];
              const rawTotal = Number(data.total ?? data.pagination?.total ?? data.totals?.total_creators ?? batch.length);
              const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : batch.length;
              const totalPages = Math.max(1, Number(data.pagination?.total_pages ?? Math.ceil(safeTotal / pageLimit)));
              if (batch.length === 0 && safeTotal > 0 && targetPage > totalPages && !(opts && opts._steppedBack)) {
                this.competitorPage = totalPages;
                this._loadingFolderCreatorsKey = null;
                this._loadingFolderCreatorsPromise = null;
                return this.loadFolderCreators(fid, { ...opts, page: totalPages, _steppedBack: true });
              }
              const existing = this.folderCreatorMap[fid] instanceof Set ? new Set(this.folderCreatorMap[fid]) : new Set();
              for (const c of batch) {
                if (c && (c.is_linked || c.is_tracked)) {
                  const cid = Number(c.competitor_id || c.id);
                  if (Number.isInteger(cid) && cid > 0) existing.add(cid);
                }
              }
              this.folderCreatorMap[fid] = existing;
              this.scopedFolderCreatorIds = existing;
              this.folderCompetitorTotalsData = data.totals || null;
              this.folderAutoDiscoverCreators = data.auto_track_serp_creators !== false;
              this.competitorPage = Math.min(targetPage, totalPages);
              this.competitorTotal = safeTotal;
              this.competitorTotalPages = totalPages;
              this.competitorHasMore = data.has_more === true
                || data.pagination?.has_more === true
                || (((this.competitorPage - 1) * pageLimit) + batch.length) < safeTotal;
              this.competitors = this.freezeRows(batch);
              this._competitorsLoaded = true;
              if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
            } catch (_) {
            } finally {
              if (this._loadingFolderCreatorsKey === reqKey) {
                this._loadingFolderCreatorsKey = null;
                this._loadingFolderCreatorsPromise = null;
              }
              if (req.isCurrent()) {
                this.isLoading = false;
                if (typeof this._refreshIcons === 'function') this._refreshIcons();
              }
            }
          })();
          return this._loadingFolderCreatorsPromise;
        },

        async setCampaignCreatorFilter(kind, value) {
          if (kind === 'role') this.creatorRoleFilter = value || 'all';
          else if (kind === 'surface') this.creatorSurfaceFilter = value || 'all';
          this.competitorPage = 1;
          const fid = this.scopedFolderId || this.folderFilter;
          if (fid) await this.loadFolderCreators(fid);
        },

        async onFolderFilterChange() {
          this.competitorPage = 1;
          this.creatorRoleFilter = 'all';
          this.creatorSurfaceFilter = 'all';
          this.folderAutoDiscoverCreators = true;
          if (this.folderFilter) {
            await this.loadFolderCreators(this.folderFilter);
          } else {
            this.folderCompetitorTotalsData = null;
            await this.fetchCompetitors(false);
          }
        },

        async fetchAssignCatalogCreators(query = '') {
          this.isLoadingAssignCatalog = true;
          try {
            const q = this.cleanHandle(query);
            const endpoint = '/api/creators?limit=100' + (q ? ('&search=' + encodeURIComponent(q)) : '');
            const res = await this.paeApiJson(endpoint);
            if (res.ok) {
              this.assignCatalogCreators = Array.isArray(res.data?.competitors) ? res.data.competitors : [];
            }
          } finally {
            this.isLoadingAssignCatalog = false;
          }
        },

        openAssignExistingCreatorModal() {
          this.assignCreatorSearch = '';
          this.isAssignExistingCreatorModalOpen = true;
          const activeFid = this.scopedFolderId || this.folderFilter;
          if (activeFid) this.fetchFolderLinkedCreatorIds(activeFid);
          this.fetchAssignCatalogCreators('');
          if (typeof this._refreshIcons === 'function') this._refreshIcons();
        },

        closeAssignExistingCreatorModal() {
          this.isAssignExistingCreatorModalOpen = false;
        },

        isCreatorInFolder(competitorId, folderId) {
          const fid = String(folderId || this.folderFilter || this.scopedFolderId || '');
          if (!fid || !this.folderCreatorMap[fid]) return false;
          return this.folderCreatorMap[fid].has(Number(competitorId)) || this.folderCreatorMap[fid].has(String(competitorId));
        },

        _emitUnfilteredCampaignCreatorsCount(fid) {
          const isUnfiltered = this.creatorRoleFilter === 'all'
            && this.creatorSurfaceFilter === 'all'
            && this.competitorFilter === 'all'
            && !String(this.competitorSearch || '').trim();
          const unfilteredCount = (isUnfiltered && String(this.scopedFolderId || this.folderFilter) === String(fid))
            ? (this.folderCompetitorTotalsData?.total_creators ?? this.competitorTotal ?? null)
            : null;
          this._emitCampaignCounts(fid, unfilteredCount);
        },

        async assignCreatorToFolder(competitorId, folderId) {
          if (!competitorId || !folderId) return;
          const fid = String(folderId);
          const rawId = String(competitorId).trim();
          const numericId = this.getNumericCreatorId(rawId);
          const isNumeric = numericId !== null;
          const cid = isNumeric ? numericId : rawId;
          const cleanUser = isNumeric ? null : this.cleanHandle(rawId.replace(/^serp_/, ''));
          const isAlreadyIn = this.isCreatorInFolder(cid, fid) || (cleanUser && this.isCreatorInFolder(cleanUser, fid));
          const url = isAlreadyIn
            ? ('/api/folders/' + encodeURIComponent(fid) + '/creators/' + encodeURIComponent(isNumeric ? cid : cleanUser))
            : ('/api/folders/' + encodeURIComponent(fid) + '/creators');
          const res = await this.paeApiJson(url, isAlreadyIn
            ? { method: 'DELETE' }
            : { method: 'POST', json: isNumeric ? { competitor_id: cid } : { username: cleanUser } });
          if (res.ok) {
            if (!this.folderCreatorMap[fid]) this.folderCreatorMap[fid] = new Set();
            if (isAlreadyIn) {
              this.folderCreatorMap[fid].delete(cid);
              if (cleanUser) this.folderCreatorMap[fid].delete(cleanUser);
              this.showToast('Creator unlinked from campaign.', 'info');
            } else {
              this.folderCreatorMap[fid].add(cid);
              if (cleanUser) this.folderCreatorMap[fid].add(cleanUser);
              this.showToast('Creator linked to campaign.', 'success');
            }
            if ((this.scopedFolderId && String(this.scopedFolderId) === fid) || (this.folderFilter && String(this.folderFilter) === fid)) {
              await this.loadFolderCreators(fid, { bypassCache: true });
            }
            this._emitUnfilteredCampaignCreatorsCount(fid);
          } else if (!res.aborted) {
            this.showToast('Network error: ' + (res.error || 'Request failed'), 'error');
          }
        },

        async deleteCompetitor(target) {
          const isObj = target && typeof target === 'object';
          const key = this.getCreatorSelectionKey(target);
          const compObj = isObj ? target : (this.competitors || []).find(c => this.getCreatorSelectionKey(c) === key) || null;
          const rawId = compObj ? (compObj.competitor_id ?? compObj.id) : target;
          const numericId = this.getNumericCreatorId(rawId);
          const isNumeric = numericId !== null;
          const cleanUsername = this.cleanHandle(compObj?.username || (!isNumeric ? key : '')).replace(/^serp_/, '').toLowerCase();

          const activeFolderId = this.scopedFolderId || this.folderFilter;
          if (activeFolderId) {
            const isLinked = Boolean(compObj && compObj.is_linked !== false && compObj.auto_discovered !== true && numericId);
            const confirmed = await this.confirmAction(
              isLinked
                ? ('Remove @' + (cleanUsername || numericId) + ' from this campaign? The creator stays in any other campaigns or Watchlist.')
                : ('Dismiss @' + (cleanUsername || numericId) + ' from auto-discovery in this campaign?'),
              {
                title: isLinked ? 'Remove Creator from Campaign' : 'Dismiss Creator from Campaign',
                confirmLabel: isLinked ? 'Remove' : 'Dismiss',
                danger: true
              }
            );
            if (!confirmed) return;
            const prev = [...(this.competitors || [])];
            this.competitors = this.freezeRows(this.competitors.filter(c => this.getCreatorSelectionKey(c) !== key));
            const res = (isLinked && numericId)
              ? await this.paeApiJson('/api/folders/' + encodeURIComponent(activeFolderId) + '/creators/' + encodeURIComponent(numericId), { method: 'DELETE' })
              : await this.paeApiJson('/api/folders/' + encodeURIComponent(activeFolderId) + '/creators', {
                  method: 'POST',
                  json: {
                    ...(cleanUsername ? { username: cleanUsername } : {}),
                    ...(numericId && !cleanUsername ? { competitor_id: numericId } : {}),
                    tracked: false
                  }
                });
            if (res.ok) {
              if (this.folderCreatorMap[String(activeFolderId)] && numericId) {
                this.folderCreatorMap[String(activeFolderId)].delete(numericId);
              }
              await this.loadFolderCreators(activeFolderId, { bypassCache: true });
              this._emitUnfilteredCampaignCreatorsCount(activeFolderId);
              this.showToast((isLinked ? 'Removed @' : 'Dismissed @') + (cleanUsername || numericId) + ' from campaign.', 'success');
            } else {
              this.competitors = prev;
              this.showToast(res.error || 'Could not remove creator from campaign.', 'error');
            }
            return;
          }

          if (!numericId) {
            this.showToast('Cannot remove untracked discovery entry.', 'warning');
            return;
          }
          this.openRemoveCreatorModal({
            key,
            numericId,
            username: cleanUsername,
            displayName: compObj?.display_name || cleanUsername
          });
        },

${getDashboardClientCreatorActionsMembers()}`;
}
