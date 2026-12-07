/**
 * src/ui/radar/radar-client-helpers.mjs
 *
 * Watchlist mutations & multi-section Pulse/Creator/Domain filter getters
 * composed into `src/ui/radar/radar-client-app.mjs` to stay well below `< 485 LOC`.
 */

export function getRadarWatchlistAndFilterMembers() {
  return `
          async loadWatchlistIndex() {
            this._generalError = '';
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var res = await reqFn('/api/watchlist?limit=500', { credentials: 'same-origin' });
              if (!res.ok) {
                this._generalError = 'Failed to load Watchlist state (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              var items = Array.isArray(data.items) ? data.items : [];
              var map = {};
              for (var i = 0; i < items.length; i++) {
                var it = items[i];
                map[String(it.entity_type) + ':' + String(it.entity_key).toLowerCase()] = true;
              }
              this.watchlistKeys = map;
              this._generalError = '';
            } catch (err) {
              this._generalError = String((err && err.message) || 'Failed to load Watchlist state.');
            }
          },

          isWatched(entityType, entityKey) {
            return Boolean(this.watchlistKeys[String(entityType) + ':' + String(entityKey || '').toLowerCase()]);
          },

          async toggleWatchlist(entityType, entityKey, displayName, sweepMode) {
            if (!entityKey) return;
            if (entityType === 'domain' && this.isOrganicDomain(entityKey)) return;
            var key = String(entityType) + ':' + String(entityKey).toLowerCase();
            var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
            if (this.watchlistKeys[key]) {
              try {
                var delRes = await reqFn(
                  '/api/watchlist?entity_type=' + encodeURIComponent(entityType) + '&entity_key=' + encodeURIComponent(String(entityKey)),
                  { method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' } }
                );
                if (delRes.ok) {
                  var nextMap = Object.assign({}, this.watchlistKeys);
                  delete nextMap[key];
                  this.watchlistKeys = nextMap;
                  this.showToast('Removed from Watchlist', 'info');
                } else {
                  var delErr = await delRes.json().catch(function() { return {}; });
                  this.showToast(delErr.message || delErr.error || 'Could not remove from Watchlist', 'error');
                }
              } catch (_) {
                this.showToast('Network error updating Watchlist', 'error');
              }
              return;
            }
            await this.addToWatchlist(entityType, entityKey, displayName, sweepMode);
          },

          async addToWatchlist(entityType, entityKey, displayName, sweepMode) {
            if (!entityKey) return;
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var payload = {
                entity_type: entityType,
                entity_key: String(entityKey),
                sweep_mode: sweepMode === 'full_sweep' ? 'full_sweep' : 'metrics_only'
              };
              if (displayName && String(displayName).trim() && String(displayName).trim() !== String(entityKey).trim()) {
                payload.notes = String(displayName).trim();
              }
              var res = await reqFn('/api/watchlist', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(payload)
              });
              if (res.ok) {
                this.watchlistKeys = Object.assign({}, this.watchlistKeys, {
                  [String(entityType) + ':' + String(entityKey).toLowerCase()]: true
                });
                this.showToast('Added to Workspace Watchlist', 'success');
              } else {
                var err = await res.json().catch(function() { return {}; });
                this.showToast(err.message || err.error || 'Could not add to Watchlist', 'error');
              }
            } catch (_) {
              this.showToast('Network error adding to Watchlist', 'error');
            }
          },

          _filterPinList(list) {
            var rows = Array.isArray(list) ? list : [];
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return rows;
            var self = this;
            return rows.filter(function(p) {
              var hay = (self.decodeTitle(p.title || '') + ' ' + String(p.domain || p.clean_domain || '') + ' ' + String(p.keyword_text || p.keyword || '') + ' ' + String(p.pin_id || '')).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get filteredPulse() {
            return this._filterPinList(this.pulsePins);
          },

          get filteredActivePulsePins() {
            if (this.pulseFeedView === 'fresh_rockets') return this._filterPinList(this.freshRocketPins);
            if (this.pulseFeedView === 'vault_surges') return this._filterPinList(this.vaultSurgePins);
            return this._filterPinList(this.pulsePins);
          },

          get filteredCreatorBreakouts() {
            var rows = Array.isArray(this.creatorBreakouts) ? this.creatorBreakouts : [];
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return rows;
            return rows.filter(function(c) {
              var hay = (String(c.username || '') + ' ' + String(c.display_name || '') + ' ' + String(c.website_url || '') + ' ' + String(c.milestone_tier || '')).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get filteredCreators() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.creators;
            return this.creators.filter(function(c) {
              var hay = (String(c.username || '') + ' ' + String(c.display_name || c.full_name || '') + ' ' + String(c.website_url || c.domain || '')).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get filteredDomains() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.domains;
            return this.domains.filter(function(d) {
              return String(d.domain || d.clean_domain || '').toLowerCase().indexOf(q) !== -1;
            });
          }`;
}
