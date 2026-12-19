/**
 * Domains Client App — Watchlist, Folder Pinning & Rollup Refresh Actions
 * (`src/ui/domains/domains-client-actions.mjs`)
 */

export function getDomainsClientLeaderboardActionsMembers() {
  return `        normalizeWatchDomain(domain) {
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/watchlist?limit=500', {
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
            const fetchFn = (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch);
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
            const fetchFn = (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch);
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

        async refreshDomains() {
          if (this.refreshingRollup) return;
          this.refreshingRollup = true;
          this.invalidateBootstrap();
          this.showToast('Refreshing domain intelligence from latest rankings...', 'info');
          try {
            const fetchFn = (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch);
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

        async fetchPinnedDomains(folderId = null) {
          const reqSeq = ++this._pinnedReqSeq;
          const targetFid = folderId !== null ? folderId : (this.scopedFolderId || this.selectedFolderId);
          if (!targetFid) { this.pinnedDomains = new Set(); return; }
          this.pinnedDomains = new Set();
          try {
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/folders/' + encodeURIComponent(targetFid) + '/domains');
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
            const res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(url, {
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
              if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.emitCampaignCountsUpdated === 'function') {
                window.PAE.emitCampaignCountsUpdated({
                  folder_id: Number(targetFolderId),
                  pinned_domain_count: this.pinnedDomains.size,
                  action: isPinned ? 'domain_unpinned' : 'domain_pinned',
                  domain: cleanDomain
                });
              }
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
