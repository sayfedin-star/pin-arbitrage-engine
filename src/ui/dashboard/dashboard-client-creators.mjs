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
          const reqSeq = ++this._creatorsReqSeq;
          const requestedLimit = Number(opts && opts.limit) > 0 ? Number(opts.limit) : 5000;
          const signal = this._nextAbortSignal('competitors');
          try {
            const endpoint = '/api/creators?limit=' + requestedLimit + (bypassCache ? ('&_t=' + Date.now() + '&refresh=true') : '');
            const fetchOpts = bypassCache ? { cache: 'no-store' } : {};
            if (signal) fetchOpts.signal = signal;
            const res = await (window.apiFetch || fetch)(this.getApiUrl(endpoint), fetchOpts);
            if (reqSeq !== this._creatorsReqSeq || (signal && signal.aborted)) return;
            if (res.ok) {
              const data = await res.json();
              if (reqSeq !== this._creatorsReqSeq || (signal && signal.aborted)) return;
              this.competitorsOverview = data.overview || { tracked_profiles: 0, combined_reach: 0, total_audience: 0, pins_tracked: 0 };
              this.competitors = data.competitors || [];
              if (requestedLimit >= 5000) this._competitorsFullyLoaded = true;
            } else {
              this.competitors = [];
            }
          } catch (e) {
            if (this._isAbortError(e, signal)) return;
            this.competitors = [];
          } finally {
            if (reqSeq === this._creatorsReqSeq) {
              this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        async loadFolders() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders');
            if (!res.ok) return;
            const data = await res.json();
            this.foldersList = data.folders || [];
            if (this.scopedFolderId) {
              const matched = this.foldersList.find(f => String(f.id) === String(this.scopedFolderId)) || null;
              if (matched) this.activeFolder = { ...matched };
              this.folderFilter = String(this.scopedFolderId);
            }
          } catch (_) {}
        },

        async loadFolderCreators(folderId) {
          if (!folderId) return;
          const fid = String(folderId);
          if (this._loadingFolderCreatorsKey === fid && this._loadingFolderCreatorsPromise) {
            return this._loadingFolderCreatorsPromise;
          }
          const reqSeq = ++this._creatorsReqSeq;
          this._loadingFolderCreatorsKey = fid;
          const signal = this._nextAbortSignal('competitors');
          this._loadingFolderCreatorsPromise = (async () => {
            try {
              const res = await (window.safeApiFetch || fetch)(
                '/api/folders/' + encodeURIComponent(fid) + '/creators?discovery=true',
                signal ? { signal } : {}
              );
              if (reqSeq !== this._creatorsReqSeq || (signal && signal.aborted)) return;
              if (res.ok) {
                const data = await res.json();
                if (reqSeq !== this._creatorsReqSeq) return;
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
                this.competitors = allList;
              }
            } catch (_) {
            } finally {
              if (this._loadingFolderCreatorsKey === fid) {
                this._loadingFolderCreatorsKey = null;
                this._loadingFolderCreatorsPromise = null;
              }
              if (reqSeq === this._creatorsReqSeq) {
                this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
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
            await this.fetchCompetitors(true);
          }
        },

        async fetchAssignCatalogCreators(query = '') {
          this.isLoadingAssignCatalog = true;
          try {
            const q = this.cleanHandle(query);
            const endpoint = '/api/creators?limit=100' + (q ? ('&search=' + encodeURIComponent(q)) : '');
            const res = await (window.safeApiFetch || fetch)(this.getApiUrl(endpoint));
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
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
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

        async syncActiveCreatorNow() {
          if (!this.activeCreator || this.isSyncingActiveCreator) return;
          const cleanUser = this.cleanHandle(this.activeCreator.username);
          if (!cleanUser) return;
          this.isSyncingActiveCreator = true;
          try {
            const numericId = this.getNumericCreatorId(this.activeCreator);
            const wl = typeof this.getCreatorWatchlistItem === 'function' ? this.getCreatorWatchlistItem(cleanUser) : null;
            const isFullSweep = Boolean(this.activeCreator?.has_full_sweep || (wl && String(wl.sweep_mode || '').toLowerCase() === 'full_sweep'));
            const payload = {
              ...(numericId ? { id: numericId, username: cleanUser } : { username: cleanUser }),
              crawl_mode: isFullSweep ? 'full_sweep' : 'metrics_only'
            };
            const res = await (window.safeApiFetch || window.apiFetch || fetch)(this.getApiUrl('/api/creators/dispatch-crawl'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            const ok = this._handleFleetResponse(res, data, 'Sync for @' + cleanUser);
            if (ok && res.status === 200) {
              this._clientCache?.creators?.delete(cleanUser.toLowerCase());
              this._clientCache?.boards?.clear();
              await this.openCreatorPage(this.activeCreator, this.activeCreatorTab, false);
            }
          } catch (e) {
            this.showToast('Sync error: ' + (e.message || 'Network error'), 'error');
          } finally {
            this.isSyncingActiveCreator = false;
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

          if (this.scopedFolderId) {
            const confirmed = await this.confirmAction('Remove @' + (cleanUsername || numericId) + ' from this campaign? The creator stays in your workspace catalog.', {
              title: 'Remove Creator from Campaign',
              confirmLabel: 'Remove',
              danger: true
            });
            if (!confirmed) return;
            const prev = [...(this.competitors || [])];
            this.competitors = this.competitors.filter(c => this.getCreatorSelectionKey(c) !== key);
            try {
              const seg = numericId ? String(numericId) : cleanUsername;
              const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders/' + encodeURIComponent(this.scopedFolderId) + '/creators/' + encodeURIComponent(seg)), { method: 'DELETE' });
              if (res.ok) {
                await this.loadFolderCreators(this.scopedFolderId);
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
          const confirmed = await this.confirmAction('Remove @' + (cleanUsername || numericId) + ' from your Creators workspace?', {
            title: 'Remove Creator',
            confirmLabel: 'Remove',
            danger: true
          });
          if (!confirmed) return;
          const prev = [...(this.competitors || [])];
          this.competitors = this.competitors.filter(c => this.getCreatorSelectionKey(c) !== key);
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators?id=' + numericId), { method: 'DELETE' });
            if (res.ok) {
              if (this.activeCreator && Number(this.activeCreator.id) === numericId) this.closeCreatorProfile();
              await this.fetchCompetitors(true);
              this.showToast('Creator removed.', 'success');
            } else {
              this.competitors = prev;
              const err = await res.json().catch(() => ({}));
              this.showToast(err.message || err.error || 'Could not remove creator.', 'error');
            }
          } catch (e) {
            this.competitors = prev;
            this.showToast('Network error: ' + e.message, 'error');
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
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/snapshot?id=' + encodeURIComponent(snapshotId)), { method: 'DELETE' });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              this.showToast(err.message || err.error || 'Could not delete snapshot.', 'error');
              return;
            }
            this.activeCreatorSnapshots = this.activeCreatorSnapshots.filter(s => String(s.id) !== String(snapshotId));
            this.showToast('Snapshot deleted.', 'success');
          } catch (e) {
            this.showToast('Network error: ' + e.message, 'error');
          }
        },

        openAddCompetitorModal() {
          this.newCompetitorHandle = '';
          this.newCompetitorAddToWatchlist = true;
          this.newCompetitorSyncNow = true;
          this.isAddCompetitorModalOpen = true;
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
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
          if (!handle || !/^[a-z0-9_.-]{2,64}$/.test(handle)) {
            this.showToast('Enter a valid Pinterest creator handle or profile URL.', 'warning');
            return;
          }
          this.isSubmittingCreator = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                username: handle,
                is_active: true,
                ...(this.scopedFolderId ? { folder_id: Number(this.scopedFolderId) } : {})
              })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) {
              this.showToast(data.message || data.error || 'Could not add creator.', 'error');
              return;
            }
            if (this.newCompetitorAddToWatchlist && !this.isCreatorWatchlisted(handle)) {
              await this.toggleCreatorWatchlist(handle);
            }
            if (this.newCompetitorSyncNow) {
              const wl = typeof this.getCreatorWatchlistItem === 'function' ? this.getCreatorWatchlistItem(handle) : null;
              const isFullSweep = Boolean(wl && String(wl.sweep_mode || '').toLowerCase() === 'full_sweep');
              const syncRes = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/dispatch-crawl'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  username: handle,
                  crawl_mode: isFullSweep ? 'full_sweep' : 'metrics_only'
                })
              });
              const syncData = await syncRes.json().catch(() => ({}));
              this._handleFleetResponse(syncRes, syncData, 'Initial sync for @' + handle);
            } else {
              this.showToast('Added @' + handle + ' to Creators.', 'success');
            }
            this.newCompetitorHandle = '';
            this.isAddCompetitorModalOpen = false;
            await this.refreshAll();
          } catch (e) {
            this.showToast('Error adding creator: ' + e.message, 'error');
          } finally {
            this.isSubmittingCreator = false;
          }
        },

        exportCompetitorsCsv() {
          const headers = ['Creator', 'Total audience', '24h Gain', 'Impressions', '24h Delta', 'Total Pins', 'Domain'];
          const rows = (this.filteredCompetitors || []).map(c => [
            '@' + this.cleanHandle(c.username),
            c.monthly_reach ?? 0,
            c.delta_reach_24h ?? c.delta_24h ?? '',
            c.profile_views ?? 0,
            c.delta_views_24h ?? '',
            c.total_pins ?? 0,
            this.extractCreatorDomain(c)
          ]);
          const fname = 'creators_radar_' + new Date().toISOString().slice(0, 10) + '.csv';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.downloadCsv === 'function') {
            window.PAE.downloadCsv(fname, rows, { headers });
            this.showToast('Exported ' + rows.length + ' creators to CSV.', 'success');
            return;
          }
          const csvLines = [headers.map(h => this.sanitizeCsvCell(h)).join(',')];
          for (const r of rows) csvLines.push(r.map(v => this.sanitizeCsvCell(v)).join(','));
          const blob = new Blob([csvLines.join(String.fromCharCode(10))], { type: 'text/csv;charset=utf-8;' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.setAttribute('href', url);
          link.setAttribute('download', fname);
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
        },

        async openCreatorVisualFeed(username) {
          const cleanUser = this.cleanHandle(username);
          if (!cleanUser) return;
          this.boardFeedModalTitle = '';
          this.visualFeedUsername = cleanUser;
          this.visualFeedUser = { username: cleanUser };
          this.visualFeedPins = [];
          this.isVisualFeedLoading = true;
          this.isVisualFeedModalOpen = true;
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          try {
            const res = await (window.apiFetch || fetch)('/api/creators/' + encodeURIComponent(cleanUser) + '/latest-pins');
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.visualFeedPins = data.pins || [];
              if (data.user) this.visualFeedUser = data.user;
            } else {
              this.showToast(data.message || data.error || 'Could not load visual feed.', 'error');
            }
          } catch (err) {
            this.showToast('Network error loading visual feed: ' + err.message, 'error');
          } finally {
            this.isVisualFeedLoading = false;
            this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          }
        }`;
}
