/**
 * Pin Details Client App — Watchlist Toggles & PAE.confirm Destructive Actions
 * (`src/ui/pin-details/client-watchlist-delete.mjs`)
 */

export function getPinDetailsClientWatchlistDeleteMembers() {
  return `        async savePinToWatchlist() {
          if (this.v4WatchlistBusy || !this.pinId) return;
          this.v4WatchlistBusy = true;
          try {
            if (this.isWatchlisted) {
              const delUrl = this.watchlistItemId
                ? ('/api/watchlist/' + encodeURIComponent(String(this.watchlistItemId)))
                : ('/api/watchlist?entity_type=pin&entity_key=' + encodeURIComponent(String(this.pinId)));
              const delRes = await this.paeApiJson(delUrl, { method: 'DELETE' });
              if (delRes.ok) {
                this.isWatchlisted = false;
                this.watchlistItemId = null;
                if (this.dossier?.watchlist) {
                  this.dossier.watchlist.is_watchlisted = false;
                  this.dossier.watchlist.item_id = null;
                }
                this.showToast('Pin #' + this.pinId + ' removed from Watchlist');
              } else if (!delRes.aborted) {
                this.showToast(delRes.data?.error || delRes.error || 'Could not remove pin from Watchlist', 'error');
              }
              return;
            }

            const res = await this.paeApiJson('/api/watchlist', {
              method: 'POST',
              json: {
                entity_type: 'pin',
                entity_key: String(this.pinId),
                notes: this.dossier?.creative?.title ? this.decodeText(this.dossier.creative.title).slice(0, 140) : ''
              }
            });
            const data = res.data || {};
            if (res.ok) {
              const savedId = data?.item?.id ?? data?.id ?? null;
              this.isWatchlisted = true;
              this.watchlistItemId = savedId != null ? Number(savedId) : this.watchlistItemId;
              if (this.dossier) {
                this.dossier.watchlist = { is_watchlisted: true, item_id: this.watchlistItemId };
              }
              this.showToast('Pin #' + this.pinId + ' added to Watchlist');
            } else if (!res.aborted) {
              this.showToast(data?.error || res.error || 'Could not add pin to Watchlist', 'error');
            }
          } finally {
            this.v4WatchlistBusy = false;
          }
        },

        async toggleCreatorWatchlist(username) {
          const cleanUser = this.cleanHandle(username || this.getSavedByUsername() || this.getCreatorUsername() || '');
          const key = cleanUser.toLowerCase();
          if (!cleanUser || this.isHandleWatchlistBusy(cleanUser)) return false;
          const saver = this.getSavedByUsername().toLowerCase();
          const isPrimary = !saver || key === saver;
          const currentlyWatchlisted = isPrimary ? Boolean(this.isCreatorWatchlisted) : this.isHandleWatchlisted(cleanUser);
          if (isPrimary) this.isCreatorWatchlistBusy = true;
          this.creatorWatchlistBusyMap = { ...(this.creatorWatchlistBusyMap || {}), [key]: true };
          try {
            if (currentlyWatchlisted) {
              const res = await this.paeApiJson('/api/watchlist?entity_type=creator&entity_key=' + encodeURIComponent(cleanUser), { method: 'DELETE' });
              const data = res.data || {};
              if (res.ok) {
                this.watchlistedCreatorsMap = { ...(this.watchlistedCreatorsMap || {}), [key]: false };
                if (isPrimary) {
                  this.isCreatorWatchlisted = false;
                  if (this.dossier?.creator_summary && !Object.isFrozen(this.dossier.creator_summary)) {
                    this.dossier.creator_summary.is_watchlisted = false;
                    this.dossier.creator_summary.watchlist_status = 'not_watched';
                  }
                }
                const cs = this.dossier?.creator_summary;
                const ds = this.dossier?.domain_summary;
                if (cs?.origin_creator && this.cleanHandle(cs.origin_creator.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
                  cs.origin_creator = { ...cs.origin_creator, is_watchlisted: false };
                }
                if (cs?.official_domain_owner && this.cleanHandle(cs.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
                  cs.official_domain_owner = { ...cs.official_domain_owner, is_watchlisted: false };
                }
                if (ds?.official_domain_owner && this.cleanHandle(ds.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(ds)) {
                  ds.official_domain_owner = { ...ds.official_domain_owner, is_watchlisted: false };
                }
                this.showToast('@' + cleanUser + ' removed from Watchlist');
                if (this.dossier && isPrimary) await this.loadDossier(true, true);
                return true;
              }
              if (!res.aborted) this.showToast(data?.message || data?.error || res.error || 'Could not remove creator from Watchlist', 'error');
              return false;
            }
            const res = await this.paeApiJson('/api/watchlist', {
              method: 'POST',
              json: { entity_type: 'creator', entity_key: cleanUser, sweep_mode: 'metrics_only' }
            });
            const data = res.data || {};
            if (res.ok) {
              this.watchlistedCreatorsMap = { ...(this.watchlistedCreatorsMap || {}), [key]: true };
              const savedMode = data?.item?.sweep_mode || (this.dossier?.creator_summary?.watchlist_status === 'full_sweep' ? 'full_sweep' : 'metrics_only');
              if (isPrimary) {
                this.isCreatorWatchlisted = true;
                if (this.dossier?.creator_summary && !Object.isFrozen(this.dossier.creator_summary)) {
                  this.dossier.creator_summary.is_watchlisted = true;
                  this.dossier.creator_summary.watchlist_status = savedMode;
                }
              }
              const cs = this.dossier?.creator_summary;
              const ds = this.dossier?.domain_summary;
              if (cs?.origin_creator && this.cleanHandle(cs.origin_creator.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
                cs.origin_creator = { ...cs.origin_creator, is_watchlisted: true };
              }
              if (cs?.official_domain_owner && this.cleanHandle(cs.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
                cs.official_domain_owner = { ...cs.official_domain_owner, is_watchlisted: true };
              }
              if (ds?.official_domain_owner && this.cleanHandle(ds.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(ds)) {
                ds.official_domain_owner = { ...ds.official_domain_owner, is_watchlisted: true };
              }
              this.showToast('@' + cleanUser + ' added to Watchlist');
              if (this.dossier && isPrimary) await this.loadDossier(true, true);
              return true;
            }
            if (this._isPersonalAccount422Response(res, data)) {
              this.markHandlePersonalAccount(cleanUser);
              this.showToast(data?.message || data?.error || ('@' + cleanUser + ' is a Personal Account.'), 'error');
              return false;
            }
            if (!res.aborted) this.showToast(data?.message || data?.error || res.error || 'Could not add creator to Watchlist', 'error');
            return false;
          } finally {
            if (isPrimary) this.isCreatorWatchlistBusy = false;
            const nextBusy = { ...(this.creatorWatchlistBusyMap || {}) };
            delete nextBusy[key];
            this.creatorWatchlistBusyMap = nextBusy;
          }
        },

        async toggleDomainWatchlist(domain) {
          const cleanDomain = String(domain || this.getPinDomain() || '').trim().toLowerCase();
          if (!cleanDomain || this.isOrganicDomain(cleanDomain) || this.isDomainWatchlistBusy) return;
          this.isDomainWatchlistBusy = true;
          try {
            if (this.isDomainWatchlisted) {
              const res = await this.paeApiJson('/api/watchlist?entity_type=domain&entity_key=' + encodeURIComponent(cleanDomain), { method: 'DELETE' });
              if (res.ok) {
                this.isDomainWatchlisted = false;
                if (this.dossier?.domain_summary) {
                  this.dossier.domain_summary.is_watchlisted = false;
                  if (!(Number(this.dossier.domain_summary.total_pins || 0) > 0)) {
                    this.dossier.domain_summary.has_domain_dossier = false;
                  }
                }
                this.showToast(cleanDomain + ' removed from Watchlist');
              } else if (!res.aborted) {
                this.showToast(res.data?.error || res.error || 'Could not remove domain from Watchlist', 'error');
              }
            } else {
              const res = await this.paeApiJson('/api/watchlist', {
                method: 'POST',
                json: { entity_type: 'domain', entity_key: cleanDomain }
              });
              if (res.ok) {
                this.isDomainWatchlisted = true;
                if (this.dossier?.domain_summary) {
                  this.dossier.domain_summary.is_watchlisted = true;
                  this.dossier.domain_summary.has_domain_dossier = true;
                }
                this.showToast(cleanDomain + ' added to Watchlist');
              } else if (!res.aborted) {
                this.showToast(res.data?.error || res.error || 'Could not add domain to Watchlist', 'error');
              }
            }
          } finally {
            this.isDomainWatchlistBusy = false;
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
            const res = await this.paeApiJson('/api/pins/' + encodeURIComponent(this.pinId), { method: 'DELETE' });
            if (res.ok) {
              this.showToast('Pin #' + this.pinId + ' removed');
              if (typeof window !== 'undefined') {
                setTimeout(() => { window.location.href = this.getBackUrl(); }, 800);
              }
            } else if (!res.aborted) {
              this.showToast(res.data?.message || res.data?.error || res.error || 'Could not remove pin', 'error');
            }
          } finally {
            this.isDeleting = false;
          }
        }`;
}
