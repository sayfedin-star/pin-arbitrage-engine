/**
 * src/ui/dashboard/dashboard-client-creator-actions.mjs
 *
 * Creator removal/onboarding modals, snapshot deletion, and CSV export
 * for `dashboardApp`. Composed into `dashboard-client-creators.mjs`.
 */

export function getDashboardClientCreatorActionsMembers() {
  return `        openRemoveCreatorModal(targetInfo) {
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/creators?id=' + encodeURIComponent(numericId), {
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/creators/snapshot?id=' + encodeURIComponent(snapshotId), { method: 'DELETE' });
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/creators', {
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
              const syncRes = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/creators/dispatch-crawl', {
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
            if (targetFolderId) {
              const unfilteredCount = (this.creatorRoleFilter === 'all' && this.creatorSurfaceFilter === 'all')
                ? (this.folderCompetitorTotalsData?.total_creators ?? this.competitors?.length ?? null)
                : null;
              this._emitCampaignCounts(targetFolderId, unfilteredCount);
            }
          } catch (e) {
            this.showToast('Error adding creator: ' + e.message, 'error');
          } finally {
            this.isSubmittingCreator = false;
          }
        },

        exportCompetitorsCsv() {
          const headers = ['Creator', 'Total audience', '24h Gain', 'Impressions', '24h Delta', 'Total Pins', 'Total Boards', 'Last Pin (UTC)', 'Domain'];
          const rows = (this.filteredCompetitors || []).map(c => [
            '@' + this.cleanHandle(c.username),
            c.monthly_reach ?? 0,
            c.delta_reach_24h ?? c.delta_24h ?? '',
            c.profile_views ?? 0,
            c.delta_views_24h ?? '',
            c.total_pins != null ? c.total_pins : '—',
            c.total_boards != null ? c.total_boards : '—',
            this.formatUtcDateTime(c.last_pin_at),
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
