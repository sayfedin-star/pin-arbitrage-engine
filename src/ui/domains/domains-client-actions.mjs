/**
 * Domains Client App — Watchlist, Folder Pinning (paginated >25 + nested header_counts)
 * & Rollup Refresh Actions (`src/ui/domains/domains-client-actions.mjs`)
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
          const res = await this.paeApiJson('/api/watchlist?limit=500');
          if (!res.ok) return;
          const items = Array.isArray(res.data?.items) ? res.data.items : [];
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
            const res = alreadyWatched
              ? await this.paeApiJson('/api/watchlist?entity_type=domain&entity_key=' + encodeURIComponent(key), { method: 'DELETE' })
              : await this.paeApiJson('/api/watchlist', {
                  method: 'POST',
                  json: {
                    entity_type: 'domain',
                    entity_key: key,
                    added_from_folder_id: this.scopedFolderId || this.selectedFolderId || undefined
                  }
                });
            if (!res.ok) {
              if (!res.aborted) {
                this.showToast('Watchlist update failed: ' + (res.data?.error || res.data?.message || res.error || ('HTTP ' + res.status)), 'error');
              }
              return;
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
            const res = alreadyWatched
              ? await this.paeApiJson('/api/watchlist?entity_type=creator&entity_key=' + encodeURIComponent(key), { method: 'DELETE' })
              : await this.paeApiJson('/api/watchlist', {
                  method: 'POST',
                  json: {
                    entity_type: 'creator',
                    entity_key: key,
                    sweep_mode: 'metrics_only',
                    added_from_folder_id: this.scopedFolderId || this.selectedFolderId || undefined
                  }
                });
            if (!res.ok) {
              if (!alreadyWatched && this.isPersonalAccountApiRejection(res.status, res.data)) {
                this.markCreatorPersonal(key);
              }
              if (!res.aborted) {
                this.showToast('Watchlist update failed: ' + (res.data?.error || res.data?.message || res.error || ('HTTP ' + res.status)), 'error');
              }
              return;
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
            const res = await this.paeApiJson('/api/domains/refresh-rollup', { method: 'POST', json: {} });
            const rollupOk = Boolean(res.ok && res.data?.success !== false);
            await this.loadDomains(true, true);
            if (rollupOk && !this.loadError) {
              const dispatched = Boolean(res.data?.enrichment_dispatch?.dispatched === true);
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
            const collected = new Set();
            const pageLimit = 50;
            let offset = 0;
            for (let pageIdx = 0; pageIdx < 20; pageIdx++) {
              const qs = new URLSearchParams({ limit: String(pageLimit), offset: String(offset) });
              const res = await this.paeApiJson('/api/folders/' + encodeURIComponent(targetFid) + '/domains?' + qs.toString());
              if (res.aborted || reqSeq !== this._pinnedReqSeq) return;
              if (!res.ok) break;
              const data = res.data || {};
              const list = Array.isArray(data.pinned_domains) ? data.pinned_domains : (Array.isArray(data.domains) ? data.domains : []);
              for (const p of list) {
                const dom = (typeof p === 'string' ? p : (p && p.domain ? p.domain : '')).toLowerCase().trim();
                if (dom) collected.add(dom);
              }
              const reportedTotal = Number(data.total ?? data.pinned_domain_count ?? data.pagination?.total ?? 0);
              const hasMore = data.has_more === true
                || data.pagination?.has_more === true
                || (reportedTotal > offset + list.length && list.length > 0);
              offset += list.length;
              if (!hasMore || list.length === 0) break;
            }
            if (reqSeq !== this._pinnedReqSeq) return;
            this.pinnedDomains = collected;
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
          const url = isPinned
            ? '/api/folders/' + encodeURIComponent(targetFolderId) + '/domains/' + encodeURIComponent(cleanDomain)
            : '/api/folders/' + encodeURIComponent(targetFolderId) + '/domains';

          try {
            const res = await this.paeApiJson(url, isPinned ? { method: 'DELETE' } : { method: 'POST', json: { domain: cleanDomain } });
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
                  header_counts: { pinned_domain_count: this.pinnedDomains.size },
                  pinned_domain_count: this.pinnedDomains.size,
                  action: isPinned ? 'domain_unpinned' : 'domain_pinned',
                  domain: cleanDomain
                });
              }
            } else if (!res.aborted) {
              this.showToast('Failed to update domain pin: ' + (res.data?.error || res.error || ('HTTP ' + res.status)), 'error');
            }
          } finally {
            delete this._pinningDomains[cleanDomain];
          }
        }`;
}
