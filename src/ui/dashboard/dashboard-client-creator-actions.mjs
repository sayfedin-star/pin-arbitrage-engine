/**
 * src/ui/dashboard/dashboard-client-creator-actions.mjs
 *
 * Creator removal/onboarding modals, snapshot deletion, and CSV export
 * for `dashboardApp`. Composed into `dashboard-client-creators.mjs`.
 */

export function getDashboardClientCreatorActionsMembers() {
  return `        loadActiveCreatorsPage(opts = {}) {
          const fid = this.scopedFolderId || this.folderFilter;
          if (fid) return this.loadFolderCreators(fid, opts);
          return this.fetchCompetitors(Boolean(opts && opts.bypassCache), opts);
        },

        setCompetitorFilter(nextFilter) {
          const clean = (nextFilter === 'surges' || nextFilter === 'watchlisted') ? nextFilter : 'all';
          if (this.competitorFilter === clean && this._competitorsLoaded) return Promise.resolve();
          this.competitorFilter = clean;
          this.competitorPage = 1;
          return this.loadActiveCreatorsPage();
        },

        setCompetitorSort(nextSort) {
          this.competitorSort = nextSort || 'gain_24h_desc';
          this.competitorPage = 1;
          return this.loadActiveCreatorsPage();
        },

        onCompetitorSearchInput() {
          this.competitorPage = 1;
          return this.loadActiveCreatorsPage();
        },

        setCompetitorPage(nextPage) {
          const target = Math.min(Math.max(1, Math.trunc(Number(nextPage) || 1)), this.totalCompetitorPages);
          if (target === this.competitorPage && this._competitorsLoaded) return Promise.resolve();
          this.competitorPage = target;
          return this.loadActiveCreatorsPage();
        },

        setCompetitorPageSize(nextSize) {
          const parsed = Math.trunc(Number(nextSize) || 10);
          this.competitorPageSize = (parsed === 10 || parsed === 25 || parsed === 50) ? parsed : 10;
          this.competitorPage = 1;
          return this.loadActiveCreatorsPage();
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
            const res = await this.paeApiJson('/api/creators?id=' + encodeURIComponent(numericId), {
              method: 'DELETE',
              json: {
                id: numericId,
                ...(cleanUsername ? { username: cleanUsername } : {}),
                remove_from_watchlist: Boolean(this.removeCreatorAlsoFromWatchlist)
              }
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
              this.showToast(res.data?.message || res.data?.error || res.error || 'Could not remove creator.', 'error');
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
            const res = await this.paeApiJson('/api/creators/snapshot?id=' + encodeURIComponent(snapshotId), { method: 'DELETE' });
            if (!res.ok) {
              this.showToast(res.data?.message || res.data?.error || res.error || 'Could not delete snapshot.', 'error');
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
            const res = await this.paeApiJson('/api/creators', {
              method: 'POST',
              json: {
                username: handle,
                is_active: true,
                add_to_watchlist: addToWatchlist,
                ...(targetFolderId ? { folder_id: Number(targetFolderId) } : {})
              }
            });
            const data = res.data || {};
            if (!res.ok) {
              this.showToast(data.message || data.error || res.error || 'Could not add creator.', 'error');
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
              const syncRes = await this.paeApiJson('/api/creators/dispatch-crawl', {
                method: 'POST',
                json: {
                  username: handle,
                  crawl_mode: isFullSweep ? 'full_sweep' : 'metrics_only',
                  ...(targetFolderId ? { folder_id: Number(targetFolderId) } : {})
                }
              });
              this._handleFleetResponse(syncRes, syncRes.data || {}, 'Initial sync for @' + handle);
            } else {
              this.showToast('Added @' + handle + (addToWatchlist ? ' to Personal Watchlist.' : ' to campaign creators.'), 'success');
            }
            this.newCompetitorHandle = '';
            this.newCompetitorAddToWatchlist = false;
            this.isAddCompetitorModalOpen = false;
            await this.refreshAll();
            if (targetFolderId) {
              if (typeof this._emitUnfilteredCampaignCreatorsCount === 'function') {
                this._emitUnfilteredCampaignCreatorsCount(targetFolderId);
              } else {
                const isUnfiltered = this.creatorRoleFilter === 'all' && this.creatorSurfaceFilter === 'all' && this.competitorFilter === 'all' && !String(this.competitorSearch || '').trim();
                const unfilteredCount = isUnfiltered ? (this.folderCompetitorTotalsData?.total_creators ?? this.competitorTotal ?? null) : null;
                this._emitCampaignCounts(targetFolderId, unfilteredCount);
              }
            }
          } catch (e) {
            this.showToast('Error adding creator: ' + e.message, 'error');
          } finally {
            this.isSubmittingCreator = false;
          }
        },

        buildCreatorsCsvExportUrl() {
          const fid = String(this.scopedFolderId || this.folderFilter || '').trim();
          const qs = new URLSearchParams({ format: 'csv' });
          const sort = String(this.competitorSort || 'gain_24h_desc').trim();
          if (sort) qs.set('sort', sort);
          const filter = String(this.competitorFilter || 'all').trim().toLowerCase();
          if (filter && filter !== 'all') qs.set('filter', filter);
          const q = String(this.competitorSearch || '').trim();
          if (q) qs.set('q', q);
          if (fid) {
            qs.set('discovery', 'true');
            const surface = String(this.creatorSurfaceFilter || 'all').trim().toLowerCase();
            if (surface && surface !== 'all') qs.set('surface', surface);
            const role = String(this.creatorRoleFilter || 'all').trim().toLowerCase();
            if (role && role !== 'all') qs.set('role', role);
            return '/api/folders/' + encodeURIComponent(fid) + '/creators?' + qs.toString();
          }
          return '/api/creators?' + qs.toString();
        },

        async exportCompetitorsCsv() {
          if (this.isExportingCreatorsCsv) return false;
          this.isExportingCreatorsCsv = true;
          const url = this.buildCreatorsCsvExportUrl();
          const fid = String(this.scopedFolderId || this.folderFilter || '').trim();
          const fallbackName = (fid ? ('campaign_' + fid + '_creators_') : 'creators_radar_') + new Date().toISOString().slice(0, 10) + '.csv';
          try {
            const fetcher = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.apiFetch === 'function')
              ? window.PAE.apiFetch
              : ((typeof window !== 'undefined' && typeof window.safeApiFetch === 'function') ? window.safeApiFetch : fetch);
            const res = await fetcher(url, { headers: { Accept: 'text/csv' }, timeout: 60000 });
            if (!res || !res.ok) {
              const errMsg = res?.data?.message || res?.data?.error || ('HTTP ' + (res?.status || 'ERR'));
              this.showToast('Could not export creators CSV: ' + errMsg, 'error');
              return false;
            }
            const csvText = typeof res.text === 'function' ? await res.text() : String(res.data?.raw_text || '');
            const disp = (res.headers && typeof res.headers.get === 'function') ? (res.headers.get('content-disposition') || '') : '';
            const fnameMatch = disp.match(/filename="?([^";]+)"?/i);
            const fname = (fnameMatch && fnameMatch[1]) ? fnameMatch[1].trim() : fallbackName;
            const blobCtor = (typeof window !== 'undefined' && typeof window.Blob === 'function')
              ? window.Blob
              : (typeof Blob === 'function' ? Blob : null);
            const urlApi = (typeof window !== 'undefined' && window.URL && typeof window.URL.createObjectURL === 'function')
              ? window.URL
              : (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL : null);
            const docObj = (typeof window !== 'undefined' && window.document) ? window.document : (typeof document !== 'undefined' ? document : null);
            if (blobCtor && urlApi && docObj && typeof docObj.createElement === 'function') {
              const blob = new blobCtor([csvText], { type: 'text/csv;charset=utf-8;' });
              const objUrl = urlApi.createObjectURL(blob);
              const link = docObj.createElement('a');
              link.setAttribute('href', objUrl);
              link.setAttribute('download', fname);
              link.style.display = 'none';
              if (docObj.body && typeof docObj.body.appendChild === 'function') {
                docObj.body.appendChild(link);
                link.click();
                if (typeof docObj.body.removeChild === 'function') docObj.body.removeChild(link);
              } else if (typeof link.click === 'function') {
                link.click();
              }
              if (typeof urlApi.revokeObjectURL === 'function') urlApi.revokeObjectURL(objUrl);
            }
            const lines = String(csvText || '').split('\\n').filter((line) => line.trim() !== '');
            const rowCount = Math.max(0, lines.length - 1);
            this.showToast('Exported ' + rowCount + ' creators to CSV.', 'success');
            return true;
          } catch (e) {
            if (!this._isAbortError(e)) {
              this.showToast('Could not export creators CSV: ' + (e?.message || 'Network error'), 'error');
            }
            return false;
          } finally {
            this.isExportingCreatorsCsv = false;
          }
        }`;
}
