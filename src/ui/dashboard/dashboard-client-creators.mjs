/**
 * src/ui/dashboard/dashboard-client-creators.mjs
 *
 * Creators Radar fetching, folder assignment, creator sync (`202` fleet async +
 * `503` handling), onboarding modal, CSV export, and Quick Peek 50 visual feed.
 * Strictly < 450 LOC.
 */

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
            const res = await (window.apiFetch || fetch)(endpoint, fetchOpts);
            if (!req.isCurrent()) return;
            if (res.ok) {
              const data = await res.json();
              if (!req.isCurrent()) return;
              this.competitorsOverview = data.overview || { tracked_profiles: 0, combined_reach: 0, total_audience: 0, pins_tracked: 0 };
              this.competitors = this.freezeRows(data.competitors || []);
              if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
              if (requestedLimit >= 5000) this._competitorsFullyLoaded = true;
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
            const res = await (window.safeApiFetch || fetch)('/api/folders?lite=true');
            if (!res.ok) return;
            data = await res.json();
            applyFolders(data.folders || []);
          } catch (_) {}
        },

        async loadFolderCreators(folderId) {
          if (!folderId) return;
          const fid = String(folderId);
          if (this._loadingFolderCreatorsKey === fid && this._loadingFolderCreatorsPromise) {
            return this._loadingFolderCreatorsPromise;
          }
          this._loadingFolderCreatorsKey = fid;
          const req = this._nextGate('competitors');
          this._loadingFolderCreatorsPromise = (async () => {
            try {
              const res = await (window.safeApiFetch || fetch)(
                '/api/folders/' + encodeURIComponent(fid) + '/creators?discovery=true',
                req.signal ? { signal: req.signal } : {}
              );
              if (!req.isCurrent()) return;
              if (res.ok) {
                const data = await res.json();
                if (!req.isCurrent()) return;
                const linkedList = Array.isArray(data.linked_creators) ? data.linked_creators : [];
                const discoveredList = Array.isArray(data.discovered_creators) ? data.discovered_creators : [];
                const allList = Array.isArray(data.creators) ? data.creators : [...linkedList, ...discoveredList];
                const linkedIds = new Set(
                  (linkedList.length > 0 ? linkedList : allList.filter(c => c.is_linked))
                    .map(c => Number(c.competitor_id || c.id))
                    .filter(Boolean)
                );
                this.folderCreatorMap[fid] = linkedIds;
                this.scopedFolderCreatorIds = linkedIds;
                this.folderCompetitorTotalsData = data.totals || null;
                this.competitors = this.freezeRows(allList);
                if (typeof this.loadWatchlistStatus === 'function') this.loadWatchlistStatus();
              }
            } catch (_) {
            } finally {
              if (this._loadingFolderCreatorsKey === fid) {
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

        async onFolderFilterChange() {
          this.competitorPage = 1;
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
            const res = await (window.safeApiFetch || fetch)(endpoint);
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
            const res = await (window.safeApiFetch || fetch)(url, isAlreadyIn ? { method: 'DELETE' } : {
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
              }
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
            const confirmed = await this.confirmAction('Remove @' + (cleanUsername || numericId) + ' from this campaign? The creator stays in any other campaigns or Watchlist.', {
              title: 'Remove Creator from Campaign',
              confirmLabel: 'Remove',
              danger: true
            });
            if (!confirmed) return;
            const prev = [...(this.competitors || [])];
            this.competitors = this.freezeRows(this.competitors.filter(c => this.getCreatorSelectionKey(c) !== key));
            try {
              const seg = numericId ? String(numericId) : cleanUsername;
              const res = await (window.apiFetch || fetch)('/api/folders/' + encodeURIComponent(activeFolderId) + '/creators/' + encodeURIComponent(seg), { method: 'DELETE' });
              if (res.ok) {
                await this.loadFolderCreators(activeFolderId);
                this.showToast('Removed @' + (cleanUsername || seg) + ' from campaign.', 'success');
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

        openRemoveCreatorModal(targetInfo) {
          this.removeCreatorTarget = targetInfo || null;
          this.removeCreatorAlsoFromWatchlist = false;
          this.isRemoveCreatorModalOpen = true;
          if (typeof this._refreshIcons === 'function') this._refreshIcons();
        },

        closeRemoveCreatorModal() {
          if (this.isRemovingCreator) return;
          this.isRemoveCreatorModalOpen = false;
          this.removeCreatorAlsoFromWatchlist = false;
          this.removeCreatorTarget = null;
        },

        async confirmRemoveCreator() {
          const targetInfo = this.removeCreatorTarget;
          if (!targetInfo || !targetInfo.numericId || this.isRemovingCreator) return;
          const numericId = targetInfo.numericId;
          const cleanUsername = String(targetInfo.username || '').trim().toLowerCase();
          const key = targetInfo.key;
          const removeFromWatchlist = this.removeCreatorAlsoFromWatchlist === true;
          this.isRemovingCreator = true;
          const prev = [...(this.competitors || [])];
          this.competitors = this.freezeRows(this.competitors.filter(c => this.getCreatorSelectionKey(c) !== key));
          try {
            const res = await (window.apiFetch || fetch)('/api/creators?id=' + encodeURIComponent(numericId), {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id: numericId,
                ...(cleanUsername ? { username: cleanUsername } : {}),
                remove_from_watchlist: Boolean(this.removeCreatorAlsoFromWatchlist)
              })
            });
            if (res.ok) {
              if (removeFromWatchlist && cleanUsername && this.watchlistedCreators) {
                const nextWl = { ...this.watchlistedCreators };
                delete nextWl[cleanUsername];
                this.watchlistedCreators = nextWl;
              }
              if (this.activeCreator && Number(this.activeCreator.id) === numericId) this.closeCreatorProfile();
              this.isRemoveCreatorModalOpen = false;
              this.removeCreatorAlsoFromWatchlist = false;
              this.removeCreatorTarget = null;
              await this.fetchCompetitors(true);
              this.showToast(
                removeFromWatchlist
                  ? 'Creator removed from workspace and Personal Watchlist.'
                  : 'Creator removed from workspace (Personal Watchlist preserved).',
                'success'
              );
            } else {
              this.competitors = prev;
              const err = await res.json().catch(() => ({}));
              this.showToast(err.message || err.error || 'Could not remove creator.', 'error');
            }
          } catch (e) {
            this.competitors = prev;
            this.showToast('Network error: ' + e.message, 'error');
          } finally {
            this.isRemovingCreator = false;
          }
        },

        async deleteSnapshotAction(snapshotId) {
          const confirmed = await this.confirmAction('Delete this daily historical snapshot?', {
            title: 'Delete Snapshot',
            confirmLabel: 'Delete',
            danger: true
          });
          if (!confirmed) return;
          try {
            const res = await (window.apiFetch || fetch)('/api/creators/snapshot?id=' + encodeURIComponent(snapshotId), { method: 'DELETE' });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              this.showToast(err.message || err.error || 'Could not delete snapshot.', 'error');
              return;
            }
            this.activeCreatorSnapshots = this.freezeRows(this.activeCreatorSnapshots.filter(s => String(s.id) !== String(snapshotId)));
            this.showToast('Snapshot deleted.', 'success');
          } catch (e) {
            this.showToast('Network error: ' + e.message, 'error');
          }
        },

        openAddCompetitorModal() {
          this.newCompetitorHandle = '';
          this.newCompetitorAddToWatchlist = false;
          this.newCompetitorSyncNow = true;
          this.isAddCompetitorModalOpen = true;
          if (typeof this._refreshIcons === 'function') this._refreshIcons();
        },

        async submitTrackCreatorUnified() {
          const raw = (this.newCompetitorHandle || '').trim();
          if (!raw) return;
          let handle = raw;
          if (/(?:^|\\.)pinterest\\.[a-z.]+/i.test(handle)) {
            try {
              const parsed = new URL(handle.startsWith('http') ? handle : ('https://' + handle));
              const parts = parsed.pathname.split('/').filter(Boolean);
              if (parts.length > 0) handle = parts[0];
            } catch (_) {}
          }
          handle = this.cleanHandle(handle).toLowerCase();
          if (!handle || !/^[a-z0-9][a-z0-9._-]{1,49}$/.test(handle) || handle.startsWith('preview_') || handle.startsWith('__system_')) {
            this.showToast('Enter a valid Pinterest creator handle or profile URL.', 'warning');
            return;
          }
          const addToWatchlist = this.newCompetitorAddToWatchlist === true;
          const targetFolderId = this.scopedFolderId || this.folderFilter;
          if (!targetFolderId && !addToWatchlist) {
            this.showToast('Select a campaign or check "Add to Personal Watchlist" to track a creator.', 'warning');
            return;
          }
          this.isSubmittingCreator = true;
          try {
            const res = await (window.apiFetch || fetch)('/api/creators', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                username: handle,
                is_active: true,
                add_to_watchlist: addToWatchlist,
                ...(targetFolderId ? { folder_id: Number(targetFolderId) } : {})
              })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) {
              this.showToast(data.message || data.error || 'Could not add creator.', 'error');
              return;
            }
            if (addToWatchlist && !this.isCreatorWatchlisted(handle)) {
              this.watchlistedCreators = {
                ...this.watchlistedCreators,
                [handle]: { id: null, sweep_mode: 'metrics_only', is_paused: false }
              };
            }
            if (this.newCompetitorSyncNow) {
              const wl = typeof this.getCreatorWatchlistItem === 'function' ? this.getCreatorWatchlistItem(handle) : null;
              const isFullSweep = Boolean(
                (wl && String(wl.sweep_mode || '').toLowerCase() === 'full_sweep') ||
                String(data?.competitor?.tracking_mode || '').toLowerCase() === 'full_sweep'
              );
              const syncRes = await (window.apiFetch || fetch)('/api/creators/dispatch-crawl', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  username: handle,
                  crawl_mode: isFullSweep ? 'full_sweep' : 'metrics_only',
                  ...(targetFolderId ? { folder_id: Number(targetFolderId) } : {})
                })
              });
              const syncData = await syncRes.json().catch(() => ({}));
              this._handleFleetResponse(syncRes, syncData, 'Initial sync for @' + handle);
            } else {
              this.showToast('Added @' + handle + (addToWatchlist ? ' to Personal Watchlist.' : ' to campaign creators.'), 'success');
            }
            this.newCompetitorHandle = '';
            this.newCompetitorAddToWatchlist = false;
            this.isAddCompetitorModalOpen = false;
            await this.refreshAll();
          } catch (e) {
            this.showToast('Error adding creator: ' + e.message, 'error');
          } finally {
            this.isSubmittingCreator = false;
          }
        },

        exportCompetitorsCsv() {
          const headers = ['Creator', 'Total audience', '24h Gain', 'Impressions', '24h Delta', 'Total Pins', 'Total Boards', 'Domain'];
          const rows = (this.filteredCompetitors || []).map(c => [
            '@' + this.cleanHandle(c.username),
            c.monthly_reach ?? 0,
            c.delta_reach_24h ?? c.delta_24h ?? '',
            c.profile_views ?? 0,
            c.delta_views_24h ?? '',
            c.total_pins ?? 0,
            c.total_boards ?? 0,
            this.extractCreatorDomain(c)
          ]);
          const fname = 'creators_radar_' + new Date().toISOString().slice(0, 10) + '.csv';
          if (typeof this.paeExportCsv === 'function') {
            this.paeExportCsv(fname, rows, { headers });
          } else if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.downloadCsv === 'function') {
            window.PAE.downloadCsv(fname, rows, { headers });
          }
          this.showToast('Exported ' + rows.length + ' creators to CSV.', 'success');
        }`;
}
