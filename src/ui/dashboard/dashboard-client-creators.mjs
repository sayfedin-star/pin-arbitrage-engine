/**
 * src/ui/dashboard/dashboard-client-creators.mjs
 *
 * Creators Radar & Campaign Creators fetching (full server pagination across >25 creators +
 * complete `linked_ids` hydration for Assign Existing modal), Role/Surface filters,
 * folder assignment, and dismissal (`dismissed_creators`). Strictly < 418 NL.
 */
import { getDashboardClientCreatorActionsMembers } from './dashboard-client-creator-actions.mjs';

export function getDashboardClientCreatorsMembers() {
  return `        async fetchCompetitors(bypassCache = false, opts = {}) {
          if (bypassCache) {
            this._clientCache?.creators?.clear();
            this._clientCache?.boards?.clear();
          }
          if (this.scopedFolderId || this.folderFilter) {
            return this.loadFolderCreators(this.scopedFolderId || this.folderFilter);
          }
          const req = this._nextGate('competitors');
          const requestedTotal = Number(opts && opts.limit) > 0 ? Math.trunc(Number(opts.limit)) : 5000;
          const pageLimit = Math.max(1, Math.min(200, requestedTotal));
          const maxPages = Math.max(1, Math.min(25, Math.ceil(requestedTotal / pageLimit)));
          const cacheBust = bypassCache ? ('&_t=' + Date.now() + '&refresh=true') : '';
          try {
            const allList = [];
            const seenKeys = new Set();
            let offset = 0;
            let loadedAny = false;
            for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
              const endpoint = '/api/creators?limit=' + pageLimit + (offset > 0 ? ('&offset=' + offset) : '') + cacheBust;
              const fetchOpts = bypassCache ? { cache: 'no-store' } : {};
              if (req.signal) fetchOpts.signal = req.signal;
              const res = await this.paeApiJson(endpoint, fetchOpts);
              if (res.aborted || !req.isCurrent()) return;
              if (!res.ok) {
                if (!loadedAny) this.competitors = [];
                break;
              }
              loadedAny = true;
              const data = res.data || {};
              const batch = Array.isArray(data.competitors) ? data.competitors : [];
              for (const c of batch) {
                const key = this.getCreatorSelectionKey(c) || String(c?.id || c?.username || '').toLowerCase();
                if (key && seenKeys.has(key)) continue;
                if (key) seenKeys.add(key);
                allList.push(c);
                if (allList.length >= requestedTotal) break;
              }
              const reportedTotal = Number(data.total ?? 0);
              const hasMore = data.has_more === true || (reportedTotal > offset + batch.length && batch.length > 0);
              offset += batch.length;
              if (!hasMore || batch.length === 0 || allList.length >= requestedTotal) break;
            }
            if (!req.isCurrent()) return;
            if (loadedAny) {
              this.competitors = this.freezeRows(allList);
              this._competitorsLoaded = true;
              if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
            }
          } finally {
            if (req.isCurrent() && typeof this._refreshIcons === 'function') {
              this._refreshIcons();
            }
          }
        },

        async loadFolders(forceRefresh = false) {
          try {
            const applyFolders = (list) => {
              this.foldersList = list || [];
              if (this.scopedFolderId) {
                const matched = this.foldersList.find(f => String(f.id) === String(this.scopedFolderId)) || null;
                if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : { ...matched };
                this.folderFilter = String(this.scopedFolderId);
              }
            };
            let data = (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
              ? window.PAE.getBootstrapSlice('folders')
              : null;
            if (data && Array.isArray(data.folders)) {
              applyFolders(data.folders);
              if (!data.partial) return;
            }
            const res = await this.paeApiJson('/api/folders?lite=true');
            if (!res.ok) return;
            applyFolders(res.data?.folders || []);
          } catch (_) {}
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
          const reqKey = fid + ':' + effSurface + ':' + effRole;
          if (this._loadingFolderCreatorsKey === reqKey && this._loadingFolderCreatorsPromise) {
            return this._loadingFolderCreatorsPromise;
          }
          this._loadingFolderCreatorsKey = reqKey;
          const req = this._nextGate('competitors');
          const explicitPage = opts && opts.page ? Number(opts.page) : null;
          const pageLimit = Math.max(1, Math.min(50, Number(opts && opts.limit) || 50));
          this._loadingFolderCreatorsPromise = (async () => {
            try {
              const allList = [];
              const seenKeys = new Set();
              let offset = explicitPage ? (Math.max(1, explicitPage) - 1) * pageLimit : 0;
              let latestData = null;
              const maxPages = explicitPage ? 1 : 20;
              for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
                const qs = new URLSearchParams({ discovery: 'true', limit: String(pageLimit) });
                if (effSurface && effSurface !== 'all') qs.set('surface', effSurface);
                if (effRole && effRole !== 'all') qs.set('role', effRole);
                if (explicitPage) qs.set('page', String(explicitPage));
                else qs.set('offset', String(offset));
                const res = await this.paeApiJson(
                  '/api/folders/' + encodeURIComponent(fid) + '/creators?' + qs.toString(),
                  req.signal ? { signal: req.signal } : {}
                );
                if (res.aborted || !req.isCurrent()) return;
                if (!res.ok) break;
                const data = res.data || {};
                latestData = data;
                const batch = Array.isArray(data.creators) ? data.creators : [];
                for (const c of batch) {
                  const key = this.getCreatorSelectionKey(c) || String(c?.username || '').toLowerCase();
                  if (key && seenKeys.has(key)) continue;
                  if (key) seenKeys.add(key);
                  allList.push(c);
                }
                const reportedTotal = Number(data.total ?? data.pagination?.total ?? 0);
                const hasMore = data.has_more === true
                  || data.pagination?.has_more === true
                  || (reportedTotal > offset + batch.length && batch.length > 0);
                offset += batch.length;
                if (!hasMore || batch.length === 0) break;
              }
              if (!req.isCurrent() || !latestData) return;
              const linkedIds = new Set(
                allList
                  .filter(c => c && (c.is_linked || c.is_tracked))
                  .map(c => Number(c.competitor_id || c.id))
                  .filter(Boolean)
              );
              if (effSurface === 'all' && effRole === 'all') {
                this.folderCreatorMap[fid] = linkedIds;
                this.scopedFolderCreatorIds = linkedIds;
              } else {
                const existing = this.folderCreatorMap[fid] instanceof Set ? new Set(this.folderCreatorMap[fid]) : new Set();
                for (const id of linkedIds) existing.add(id);
                this.folderCreatorMap[fid] = existing;
                this.scopedFolderCreatorIds = existing;
              }
              this.folderCompetitorTotalsData = latestData.totals || null;
              this.folderAutoDiscoverCreators = latestData.auto_discover_creators !== false;
              this.competitors = this.freezeRows(allList);
              this._competitorsLoaded = true;
              if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
            } catch (_) {
            } finally {
              if (this._loadingFolderCreatorsKey === reqKey) {
                this._loadingFolderCreatorsKey = null;
                this._loadingFolderCreatorsPromise = null;
              }
              if (req.isCurrent() && typeof this._refreshIcons === 'function') {
                this._refreshIcons();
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
              await this.loadFolderCreators(fid);
            }
            const unfilteredCount = (this.creatorRoleFilter === 'all' && this.creatorSurfaceFilter === 'all' && String(this.scopedFolderId || this.folderFilter) === fid)
              ? (this.folderCompetitorTotalsData?.total_creators ?? this.competitors?.length ?? null)
              : null;
            this._emitCampaignCounts(fid, unfilteredCount);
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
              await this.loadFolderCreators(activeFolderId);
              const unfilteredCount = (this.creatorRoleFilter === 'all' && this.creatorSurfaceFilter === 'all')
                ? (this.folderCompetitorTotalsData?.total_creators ?? this.competitors?.length ?? null)
                : null;
              this._emitCampaignCounts(activeFolderId, unfilteredCount);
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
