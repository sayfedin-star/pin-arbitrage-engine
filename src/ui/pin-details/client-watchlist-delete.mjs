/**
 * Pin Details Client App — Watchlist Toggles & PAE.confirm Destructive Actions
 * (`src/ui/pin-details/client-watchlist-delete.mjs`)
 */

export function getPinDetailsClientWatchlistDeleteMembers() {
  return `        async savePinToWatchlist() {
          if (this.v4WatchlistBusy || !this.pinId) return;
          this.v4WatchlistBusy = true;
          const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
          if (!fetcher) {
            this.v4WatchlistBusy = false;
            return;
          }
          try {
            if (this.isWatchlisted) {
              const delUrl = this.watchlistItemId
                ? ('/api/watchlist/' + encodeURIComponent(String(this.watchlistItemId)))
                : ('/api/watchlist?entity_type=pin&entity_key=' + encodeURIComponent(String(this.pinId)));
              const delRes = await fetcher(delUrl, { method: 'DELETE', headers: { Accept: 'application/json' } });
              const delData = await delRes.json().catch(() => ({}));
              if (delRes.ok && delData?.success !== false) {
                this.isWatchlisted = false;
                this.watchlistItemId = null;
                if (this.dossier?.watchlist) {
                  this.dossier.watchlist.is_watchlisted = false;
                  this.dossier.watchlist.item_id = null;
                }
                this.showToast('Pin #' + this.pinId + ' removed from Watchlist');
              } else {
                this.showToast(delData?.error || 'Could not remove pin from Watchlist', 'error');
              }
              return;
            }

            const res = await fetcher('/api/watchlist', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({
                entity_type: 'pin',
                entity_key: String(this.pinId),
                notes: this.dossier?.creative?.title ? this.decodeText(this.dossier.creative.title).slice(0, 140) : ''
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              const savedId = data?.item?.id ?? data?.id ?? null;
              this.isWatchlisted = true;
              this.watchlistItemId = savedId != null ? Number(savedId) : this.watchlistItemId;
              if (this.dossier) {
                this.dossier.watchlist = { is_watchlisted: true, item_id: this.watchlistItemId };
              }
              this.showToast('Pin #' + this.pinId + ' added to Watchlist');
            } else {
              this.showToast(data?.error || 'Could not add pin to Watchlist', 'error');
            }
          } catch (err) {
            this.showToast('Watchlist error: ' + err.message, 'error');
          } finally {
            this.v4WatchlistBusy = false;
          }
        },

        async toggleCreatorWatchlist(username) {
          const cleanUser = String(username || this.getCreatorUsername() || '').replace(/^@+/, '').trim();
          if (!cleanUser || this.isCreatorWatchlistBusy) return;
          this.isCreatorWatchlistBusy = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (this.isCreatorWatchlisted) {
              const res = await fetcher('/api/watchlist?entity_type=creator&entity_key=' + encodeURIComponent(cleanUser), {
                method: 'DELETE',
                headers: { Accept: 'application/json' }
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data?.success !== false) {
                this.isCreatorWatchlisted = false;
                if (this.dossier?.creator_summary) {
                  this.dossier.creator_summary.is_watchlisted = false;
                  this.dossier.creator_summary.watchlist_status = 'not_watched';
                }
                this.showToast('@' + cleanUser + ' removed from Watchlist');
                await this.loadDossier(true, true);
              } else {
                this.showToast(data?.error || 'Could not remove creator from Watchlist', 'error');
              }
            } else {
              const res = await fetcher('/api/watchlist', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                  entity_type: 'creator',
                  entity_key: cleanUser,
                  sweep_mode: 'metrics_only'
                })
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data?.success !== false) {
                this.isCreatorWatchlisted = true;
                const savedMode = data?.item?.sweep_mode || (this.dossier?.creator_summary?.watchlist_status === 'full_sweep' ? 'full_sweep' : 'metrics_only');
                if (this.dossier?.creator_summary) {
                  this.dossier.creator_summary.is_owned = true;
                  this.dossier.creator_summary.is_watchlisted = true;
                  this.dossier.creator_summary.watchlist_status = savedMode;
                }
                this.showToast('@' + cleanUser + ' added to Watchlist');
                await this.loadDossier(true, true);
              } else {
                this.showToast(data?.error || 'Could not add creator to Watchlist', 'error');
              }
            }
          } catch (err) {
            this.showToast('Watchlist error: ' + err.message, 'error');
          } finally {
            this.isCreatorWatchlistBusy = false;
          }
        },

        async toggleDomainWatchlist(domain) {
          const cleanDomain = String(domain || this.getPinDomain() || '').trim().toLowerCase();
          if (!cleanDomain || this.isDomainWatchlistBusy) return;
          this.isDomainWatchlistBusy = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (this.isDomainWatchlisted) {
              const res = await fetcher('/api/watchlist?entity_type=domain&entity_key=' + encodeURIComponent(cleanDomain), {
                method: 'DELETE',
                headers: { Accept: 'application/json' }
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data?.success !== false) {
                this.isDomainWatchlisted = false;
                if (this.dossier?.domain_summary) {
                  this.dossier.domain_summary.is_watchlisted = false;
                  if (!(Number(this.dossier.domain_summary.total_pins || 0) > 0)) {
                    this.dossier.domain_summary.has_domain_dossier = false;
                  }
                }
                this.showToast(cleanDomain + ' removed from Watchlist');
              } else {
                this.showToast(data?.error || 'Could not remove domain from Watchlist', 'error');
              }
            } else {
              const res = await fetcher('/api/watchlist', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ entity_type: 'domain', entity_key: cleanDomain })
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data?.success !== false) {
                this.isDomainWatchlisted = true;
                if (this.dossier?.domain_summary) {
                  this.dossier.domain_summary.is_watchlisted = true;
                  this.dossier.domain_summary.has_domain_dossier = true;
                }
                this.showToast(cleanDomain + ' added to Watchlist');
              } else {
                this.showToast(data?.error || 'Could not add domain to Watchlist', 'error');
              }
            }
          } catch (err) {
            this.showToast('Watchlist error: ' + err.message, 'error');
          } finally {
            this.isDomainWatchlistBusy = false;
          }
        },

        async requestDeleteSnapshot(id, date = '') {
          if (!id || this.isDeleting) return;
          const ok = await this._confirmAction({
            title: 'Remove Snapshot',
            message: 'Delete snapshot #' + id + ' from this pin history? Subsequent deltas will recalculate.',
            confirmLabel: 'Remove',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.isDeleting = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const dateQs = date && /^\\d{4}-\\d{2}-\\d{2}$/.test(String(date).slice(0, 10))
              ? ('?date=' + encodeURIComponent(String(date).slice(0, 10)))
              : '';
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/snapshots/' + encodeURIComponent(String(id)) + dateQs, { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              this.showToast('Snapshot #' + id + ' removed');
              await this.loadDossier(true);
            } else {
              this.showToast(data?.message || data?.error || 'Could not remove snapshot', 'error');
            }
          } catch (err) {
            this.showToast('Error: ' + err.message, 'error');
          } finally {
            this.isDeleting = false;
          }
        },

        async requestDeleteSerpBadge(kw, date) {
          if (!kw?.keyword_id || this.isDeleting) return;
          const ok = await this._confirmAction({
            title: 'Remove Keyword Ranking',
            message: 'Remove keyword ranking for "' + (kw.keyword || '') + '" on ' + date + '? Daily metrics remain intact.',
            confirmLabel: 'Remove',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.isDeleting = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/keywords/' + encodeURIComponent(String(kw.keyword_id)) + '/pins/' + encodeURIComponent(this.pinId), {
              method: 'DELETE'
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              this.showToast('Keyword rank "' + kw.keyword + '" removed');
              await this.loadDossier(true);
            } else {
              this.showToast(data?.message || data?.error || 'Could not remove keyword rank', 'error');
            }
          } catch (err) {
            this.showToast('Error: ' + err.message, 'error');
          } finally {
            this.isDeleting = false;
          }
        },

        async requestDeleteDay(date) {
          if (!date || this.isDeleting) return;
          const ok = await this._confirmAction({
            title: 'Remove Daily Snapshot',
            message: 'Delete snapshot metrics for ' + date + '? Subsequent deltas will recalculate automatically.',
            confirmLabel: 'Remove',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.isDeleting = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/snapshots/' + encodeURIComponent(String(date)), { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              this.showToast('Snapshot for ' + date + ' removed');
              await this.loadDossier(true);
            } else {
              this.showToast(data?.message || data?.error || 'Could not remove daily snapshot', 'error');
            }
          } catch (err) {
            this.showToast('Error: ' + err.message, 'error');
          } finally {
            this.isDeleting = false;
          }
        },

        async requestPurgePin() {
          if (!this.pinId || this.isDeleting) return;
          const ok = await this._confirmAction({
            title: 'Remove Pin',
            message: 'Remove Pin #' + this.pinId + ' from this workspace? If no other workspace tracks it, its stored telemetry will be deleted.',
            confirmLabel: 'Remove Pin',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.isDeleting = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId), { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              this.showToast('Pin #' + this.pinId + ' removed');
              if (typeof window !== 'undefined') {
                setTimeout(() => { window.location.href = this.getBackUrl(); }, 800);
              }
            } else {
              this.showToast(data?.message || data?.error || 'Could not remove pin', 'error');
            }
          } catch (err) {
            this.showToast('Removal error: ' + err.message, 'error');
          } finally {
            this.isDeleting = false;
          }
        }`;
}
