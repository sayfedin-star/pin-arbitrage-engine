/**
 * src/ui/dashboard/dashboard-client-creators.mjs
 *
 * Creators Radar & Campaign Creators fetching, Role/Surface filters,
 * folder assignment, and dismissal (`dismissed_creators`). Strictly < 420 LOC.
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
          const requestedLimit = Number(opts && opts.limit) > 0 ? Number(opts.limit) : 5000;
          try {
            const endpoint = '/api/creators?limit=' + requestedLimit + (bypassCache ? ('&_t=' + Date.now() + '&refresh=true') : '');
            const fetchOpts = bypassCache ? { cache: 'no-store' } : {};
            if (req.signal) fetchOpts.signal = req.signal;
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(endpoint, fetchOpts);
            if (!req.isCurrent()) return;
            if (res.ok) {
              const data = await res.json();
              if (!req.isCurrent()) return;
              this.competitors = this.freezeRows(data.competitors || []);
              if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
            } else {
              this.competitors = [];
            }
          } catch (e) {
            if (this._isAbortError(e, req.signal)) return;
            this.competitors = [];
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/folders?lite=true');
            if (!res.ok) return;
            data = await res.json();
            applyFolders(data.folders || []);
          } catch (_) {}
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
          this._loadingFolderCreatorsPromise = (async () => {
            try {
              const qs = new URLSearchParams({ discovery: 'true' });
              if (effSurface && effSurface !== 'all') qs.set('surface', effSurface);
              if (effRole && effRole !== 'all') qs.set('role', effRole);
              if (opts && opts.page) qs.set('page', String(opts.page));
              if (opts && opts.limit) qs.set('limit', String(opts.limit));
              const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(
                '/api/folders/' + encodeURIComponent(fid) + '/creators?' + qs.toString(),
                req.signal ? { signal: req.signal } : {}
              );
              if (!req.isCurrent()) return;
              if (res.ok) {
                const data = await res.json();
                if (!req.isCurrent()) return;
                const allList = Array.isArray(data.creators) ? data.creators : [];
                const linkedIds = new Set(
                  allList
                    .filter(c => c && (c.is_linked || c.is_tracked))
                    .map(c => Number(c.competitor_id || c.id))
                    .filter(Boolean)
                );
                this.folderCreatorMap[fid] = linkedIds;
                this.scopedFolderCreatorIds = linkedIds;
                this.folderCompetitorTotalsData = data.totals || null;
                this.folderAutoDiscoverCreators = data.auto_discover_creators !== false;
                this.competitors = this.freezeRows(allList);
                if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
              }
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(endpoint);
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.assignCatalogCreators = Array.isArray(data.competitors) ? data.competitors : [];
            }
          } catch (_) {
          } finally {
            this.isLoadingAssignCatalog = false;
          }
        },

        openAssignExistingCreatorModal() {
          this.assignCreatorSearch = '';
          this.isAssignExistingCreatorModalOpen = true;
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
          try {
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(url, isAlreadyIn ? { method: 'DELETE' } : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(isNumeric ? { competitor_id: cid } : { username: cleanUser })
            });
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
              if (this.scopedFolderId && String(this.scopedFolderId) === fid) {
                await this.loadFolderCreators(fid);
              } else if (this.folderFilter && String(this.folderFilter) === fid) {
                await this.loadFolderCreators(fid);
              }
              const unfilteredCount = (this.creatorRoleFilter === 'all' && this.creatorSurfaceFilter === 'all' && String(this.scopedFolderId || this.folderFilter) === fid)
                ? (this.folderCompetitorTotalsData?.total_creators ?? this.competitors?.length ?? null)
                : null;
              this._emitCampaignCounts(fid, unfilteredCount);
            }
          } catch (e) {
            this.showToast('Network error: ' + e.message, 'error');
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
            try {
              const res = (isLinked && numericId)
                ? await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/folders/' + encodeURIComponent(activeFolderId) + '/creators/' + encodeURIComponent(numericId), { method: 'DELETE' })
                : await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/folders/' + encodeURIComponent(activeFolderId) + '/creators', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      ...(cleanUsername ? { username: cleanUsername } : {}),
                      ...(numericId && !cleanUsername ? { competitor_id: numericId } : {}),
                      tracked: false
                    })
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
                this.showToast('Could not remove creator from campaign.', 'error');
              }
            } catch (e) {
              this.competitors = prev;
              this.showToast('Network error: ' + e.message, 'error');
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
