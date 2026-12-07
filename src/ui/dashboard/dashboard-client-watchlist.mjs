/**
 * src/ui/dashboard/dashboard-client-watchlist.mjs
 *
 * Workspace Watchlist state helpers, 1-click creator/domain toggles,
 * mode switcher (`metrics_only` / `full_sweep`), and handle/domain helpers.
 * Strictly < 450 LOC.
 */

export function getDashboardClientWatchlistMembers() {
  return `        getCreatorSelectionKey(creatorOrKey) {
          if (creatorOrKey === undefined || creatorOrKey === null) return '';
          if (typeof creatorOrKey === 'object') {
            const cid = creatorOrKey.competitor_id ?? creatorOrKey.id;
            const cidStr = cid !== undefined && cid !== null ? String(cid).trim() : '';
            if (cidStr && /^\\d+$/.test(cidStr)) return cidStr;
            if (cidStr && cidStr.startsWith('serp_')) return cidStr.toLowerCase();
            const uname = this.cleanHandle(creatorOrKey.username).toLowerCase();
            return uname ? ('serp_' + uname) : '';
          }
          const raw = String(creatorOrKey).trim();
          if (/^\\d+$/.test(raw)) return raw;
          if (raw.startsWith('serp_')) return raw.toLowerCase();
          const clean = this.cleanHandle(raw).toLowerCase();
          return clean ? ('serp_' + clean) : '';
        },

        extractCreatorDomain(c) {
          if (!c) return '';
          if (c.website_domain) return String(c.website_domain).trim();
          const raw = String(c.website_url || '').trim();
          if (!raw) return '';
          try {
            const u = new URL(raw.startsWith('http') ? raw : ('https://' + raw));
            return u.hostname.replace(/^www\\./i, '');
          } catch (_) {
            return raw.replace(/^https?:\\/\\/(?:www\\.)?/i, '').replace(/\\/.*$/, '');
          }
        },

        isCreatorWatchlisted(username) {
          const clean = this.cleanHandle(username).toLowerCase();
          return Boolean(clean && this.watchlistedCreators && this.watchlistedCreators[clean]);
        },

        getCreatorWatchlistItem(username) {
          const clean = this.cleanHandle(username).toLowerCase();
          return (clean && this.watchlistedCreators && this.watchlistedCreators[clean]) || null;
        },

        isDomainWatchlisted(domain) {
          const clean = String(domain || '').trim().toLowerCase().replace(/^www\\./, '');
          return Boolean(clean && this.watchlistedDomains && this.watchlistedDomains[clean]);
        },

        async loadWatchlistStatus() {
          try {
            const res = await (window.safeApiFetch || window.apiFetch || fetch)(this.getApiUrl('/api/watchlist?limit=500'));
            if (!res.ok) return;
            const data = await res.json().catch(() => ({}));
            const items = Array.isArray(data.items) ? data.items : [];
            const creatorMap = {};
            const domainMap = {};
            for (const it of items) {
              const type = String(it.entity_type || '').toLowerCase();
              const key = this.cleanHandle(it.entity_key).toLowerCase();
              if (!key) continue;
              if (type === 'creator') {
                creatorMap[key] = { id: it.id, sweep_mode: it.sweep_mode || 'metrics_only', is_paused: Boolean(it.is_paused) };
              } else if (type === 'domain') {
                domainMap[key.replace(/^www\\./, '')] = { id: it.id };
              }
            }
            this.watchlistedCreators = creatorMap;
            this.watchlistedDomains = domainMap;
          } catch (_) {}
        },

        async _syncActiveCreatorAfterWatchlistChange(cleanHandleKey, { hasFullSweep = false, watchlistMode = null } = {}) {
          const clean = this.cleanHandle(cleanHandleKey).toLowerCase();
          if (clean && this._clientCache?.creators) {
            this._clientCache.creators.delete(clean);
          }
          this._clientCache?.boards?.clear();
          this._clientCache?.topUrls?.clear?.();
          this._clientCache?.pins?.clear?.();

          const activeHandle = this.activeCreator ? this.cleanHandle(this.activeCreator.username).toLowerCase() : '';
          if (!this.activeCreator || !clean || activeHandle !== clean) return;

          this.activeCreator = { ...this.activeCreator, has_full_sweep: Boolean(hasFullSweep) };
          if (this.activeCreatorDetail) {
            this.activeCreatorDetail = {
              ...this.activeCreatorDetail,
              has_full_sweep: Boolean(hasFullSweep),
              watchlist_mode: watchlistMode
            };
          }
          if (!hasFullSweep) {
            this.selectAllFilteredMode = false;
            this.selectedBoardIds = [];
          }
          this.expandedUrlSlug = '';
          this.expandedUrlPins = [];

          const numericId = this.getNumericCreatorId(this.activeCreator);
          const detailParams = new URLSearchParams();
          detailParams.set('username', clean);
          if (numericId) detailParams.set('id', String(numericId));
          try {
            const detailRes = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/detail?' + detailParams.toString()));
            if (detailRes && detailRes.ok) {
              const freshDetail = await detailRes.json().catch(() => null);
              if (freshDetail && (freshDetail.profile || typeof freshDetail.has_full_sweep === 'boolean' || Array.isArray(freshDetail.domains) || Array.isArray(freshDetail.boards))) {
                const effFullSweep = typeof freshDetail.has_full_sweep === 'boolean' ? freshDetail.has_full_sweep : Boolean(hasFullSweep);
                const effMode = freshDetail.watchlist_mode !== undefined ? freshDetail.watchlist_mode : watchlistMode;
                this.activeCreatorDetail = { ...freshDetail, has_full_sweep: effFullSweep, watchlist_mode: effMode };
                if (Array.isArray(freshDetail.snapshots)) this.activeCreatorSnapshots = freshDetail.snapshots;
                if (Array.isArray(freshDetail.boards)) this.activeCreatorBoards = freshDetail.boards;
                this.creatorTopUrlsTotal = Number(freshDetail.top_urls_count ?? freshDetail.domain_ecosystem?.ecosystem_unique_urls ?? 0);
                if (freshDetail.profile) {
                  this.activeCreator = { ...this.activeCreator, ...freshDetail.profile, has_full_sweep: effFullSweep };
                }
                if (this._clientCache?.creators) {
                  this._clientCache.creators.set(clean, { detail: this.activeCreatorDetail, cachedAt: Date.now() });
                }
              }
            }
          } catch (_) {}

          const fetches = [];
          if (typeof this.fetchCreatorAllPins === 'function') fetches.push(this.fetchCreatorAllPins());
          if (typeof this.fetchCreatorTrackedPins === 'function') fetches.push(this.fetchCreatorTrackedPins());
          if (typeof this.fetchCreatorBoards === 'function') fetches.push(this.fetchCreatorBoards(this.activeCreator, true));
          if (typeof this.fetchCreatorTopUrls === 'function') fetches.push(this.fetchCreatorTopUrls());
          if (fetches.length > 0) await Promise.allSettled(fetches);
          if (this.activeCreatorTab === 'top_urls' && this.externalUrlsCount <= 0) {
            this.activeCreatorTab = 'overview';
          }
        },

        async toggleCreatorWatchlist(creator) {
          const rawHandle = typeof creator === 'string' ? creator : (creator?.username || '');
          const clean = this.cleanHandle(rawHandle).toLowerCase();
          if (!clean) return;
          const existing = this.getCreatorWatchlistItem(clean);
          try {
            if (existing) {
              const res = await (window.safeApiFetch || window.apiFetch || fetch)(
                this.getApiUrl('/api/watchlist?entity_type=creator&entity_key=' + encodeURIComponent(clean)),
                { method: 'DELETE' }
              );
              const data = await res.json().catch(() => ({}));
              if (res.ok && data.success) {
                const next = { ...this.watchlistedCreators };
                delete next[clean];
                this.watchlistedCreators = next;
                await this._syncActiveCreatorAfterWatchlistChange(clean, { hasFullSweep: false, watchlistMode: null });
                this.showToast('Removed @' + clean + ' from Watchlist.', 'info');
              } else {
                this.showToast(data.error || 'Could not remove from Watchlist.', 'error');
              }
            } else {
              const res = await (window.safeApiFetch || window.apiFetch || fetch)(this.getApiUrl('/api/watchlist'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ entity_type: 'creator', entity_key: clean, sweep_mode: 'metrics_only' })
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data.success) {
                const nextMode = data.item?.sweep_mode || 'metrics_only';
                const nextPaused = Boolean(data.item?.is_paused);
                this.watchlistedCreators = {
                  ...this.watchlistedCreators,
                  [clean]: { id: data.item?.id || null, sweep_mode: nextMode, is_paused: nextPaused }
                };
                await this._syncActiveCreatorAfterWatchlistChange(clean, {
                  hasFullSweep: nextMode === 'full_sweep' && !nextPaused,
                  watchlistMode: nextMode
                });
                this.showToast('Added @' + clean + ' to Watchlist.', 'success');
              } else {
                this.showToast(data.error || 'Could not add to Watchlist.', 'error');
              }
            }
          } catch (e) {
            this.showToast('Watchlist error: ' + (e.message || 'Network error'), 'error');
          }
        },

        async setActiveCreatorWatchlistMode(mode) {
          if (!this.activeCreator) return;
          const clean = this.cleanHandle(this.activeCreator.username).toLowerCase();
          const sweepMode = mode === 'full_sweep' ? 'full_sweep' : 'metrics_only';
          const existing = this.getCreatorWatchlistItem(clean);
          try {
            let res;
            if (existing && existing.id) {
              res = await (window.safeApiFetch || window.apiFetch || fetch)(
                this.getApiUrl('/api/watchlist/' + encodeURIComponent(existing.id)),
                {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ sweep_mode: sweepMode })
                }
              );
            } else {
              res = await (window.safeApiFetch || window.apiFetch || fetch)(this.getApiUrl('/api/watchlist'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ entity_type: 'creator', entity_key: clean, sweep_mode: sweepMode })
              });
            }
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              const isPaused = Boolean(data.item?.is_paused);
              this.watchlistedCreators = {
                ...this.watchlistedCreators,
                [clean]: { id: data.item?.id || existing?.id || null, sweep_mode: sweepMode, is_paused: isPaused }
              };
              await this._syncActiveCreatorAfterWatchlistChange(clean, {
                hasFullSweep: sweepMode === 'full_sweep' && !isPaused,
                watchlistMode: sweepMode
              });
              this.showToast('Watchlist mode set to ' + (sweepMode === 'full_sweep' ? 'Full Sweep' : 'Metrics Only') + '.', 'success');
            } else {
              this.showToast(data.error || 'Could not update Watchlist mode.', 'error');
            }
          } catch (e) {
            this.showToast('Watchlist error: ' + (e.message || 'Network error'), 'error');
          }
        },

        async toggleDomainWatchlist(item) {
          const dom = String(typeof item === 'string' ? item : (item?.domain || '')).trim().toLowerCase().replace(/^www\\./, '');
          if (!dom) return;
          const already = Boolean(
            (typeof item === 'object' && (item?.is_domain_watchlisted || item?.is_watchlisted)) ||
            this.isDomainWatchlisted(dom)
          );
          const syncDetailDomains = (flag) => {
            if (Array.isArray(this.activeCreatorDetail?.domains)) {
              for (const d of this.activeCreatorDetail.domains) {
                if (String(d?.domain || '').trim().toLowerCase().replace(/^www\\./, '') === dom) {
                  d.is_watchlisted = flag;
                }
              }
            }
          };
          try {
            if (already) {
              const res = await (window.safeApiFetch || window.apiFetch || fetch)(
                this.getApiUrl('/api/watchlist?entity_type=domain&entity_key=' + encodeURIComponent(dom)),
                { method: 'DELETE' }
              );
              const data = await res.json().catch(() => ({}));
              if (res.ok && data.success) {
                const next = { ...this.watchlistedDomains };
                delete next[dom];
                this.watchlistedDomains = next;
                if (typeof item === 'object' && item) {
                  item.is_domain_watchlisted = false;
                  item.is_watchlisted = false;
                }
                syncDetailDomains(false);
                this.showToast('Removed ' + dom + ' from Watchlist.', 'info');
              } else {
                this.showToast(data.error || 'Could not remove domain from Watchlist.', 'error');
              }
            } else {
              const res = await (window.safeApiFetch || window.apiFetch || fetch)(this.getApiUrl('/api/watchlist'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ entity_type: 'domain', entity_key: dom })
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data.success) {
                this.watchlistedDomains = { ...this.watchlistedDomains, [dom]: { id: data.item?.id || null } };
                if (typeof item === 'object' && item) {
                  item.is_domain_watchlisted = true;
                  item.is_watchlisted = true;
                }
                syncDetailDomains(true);
                this.showToast('Added ' + dom + ' to Watchlist.', 'success');
              } else {
                this.showToast(data.error || 'Could not watchlist domain.', 'error');
              }
            }
          } catch (e) {
            this.showToast('Watchlist error: ' + (e.message || 'Network error'), 'error');
          }
        }`;
}
