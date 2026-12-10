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

          cleanHandle(username) {
            return String(username || '').replace(/^@+/, '').trim();
          },

          pinKeywordLabel(p) {
            if (!p) return '';
            return this.decodeTitle(p.keyword_text || p.keyword || '').trim();
          },

          pinKeywordSlug(p) {
            if (!p) return '';
            var slug = String(p.keyword_slug || '').trim();
            return (Number(p.keyword_id) > 0 && Boolean(slug)) ? slug : '';
          },

          _posRank(raw) {
            if (raw === null || raw === undefined || raw === '') return null;
            var n = Number(raw);
            return (isFinite(n) && n > 0) ? Math.round(n) : null;
          },

          pinRankNum(p) {
            if (!p) return null;
            var r = this._posRank(p.rank_position);
            if (r !== null) return r;
            r = this._posRank(p.guest_rank_position);
            if (r !== null) return r;
            r = this._posRank(p.last_known_rank);
            if (r !== null) return r;
            return this._posRank(p.best_rank);
          },

          pinRankLabel(p) {
            if (!p) return '';
            var authRank = this._posRank(p.rank_position);
            var guestRank = this._posRank(p.guest_rank_position);
            var isVault = Boolean(p.is_vault_surge || p.is_displaced || this.pulseFeedView === 'vault_surges');
            if (isVault && (this.pulseFeedView === 'vault_surges' || (authRank === null && guestRank === null))) {
              var vaultRank = this._posRank(p.last_known_rank);
              if (vaultRank === null) vaultRank = this._posRank(p.best_rank);
              if (vaultRank === null && this.pulseFeedView === 'vault_surges') vaultRank = authRank !== null ? authRank : guestRank;
              return vaultRank !== null ? ('Was #' + vaultRank) : 'Vault';
            }
            if (authRank !== null && guestRank !== null && guestRank !== authRank) {
              return '#' + authRank + ' · G#' + guestRank;
            }
            if (authRank !== null) {
              return '#' + authRank;
            }
            if (guestRank !== null) {
              return 'Guest #' + guestRank;
            }
            var fallbackRank = this._posRank(p.best_rank);
            return fallbackRank !== null ? ('#' + fallbackRank) : '';
          },

          pinRankClimb(p) {
            if (!p || p.rank_climb_24h === null || p.rank_climb_24h === undefined || p.rank_climb_24h === '') return 0;
            var n = Math.round(Number(p.rank_climb_24h));
            return isFinite(n) ? n : 0;
          },

          pinRankClimbLabel(p) {
            var c = this.pinRankClimb(p);
            if (c === 0) return '';
            return (c > 0 ? '+' : '') + c;
          },

          pinOverlapExtraCount(p) {
            var n = Number(p && p.overlap_count);
            return (isFinite(n) && n > 1) ? (Math.round(n) - 1) : 0;
          },

          pinExternalDomain(p) {
            if (!p || p.is_domainless_viral === true) return '';
            var raw = String(p.clean_domain || p.domain || '')
              .trim()
              .toLowerCase()
              .replace(/^https?:\\/\\//i, '')
              .split(/[/?#:]/)[0]
              .replace(/\\.+$/, '')
              .replace(/^www\\./i, '');
            if (!raw || this.isOrganicDomain(raw)) return '';
            if (/(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$/i.test(raw)) return '';
            return raw;
          },

          formatPinAgeLabel(p) {
            if (!p) return '—';
            if (p.pin_age_days !== null && p.pin_age_days !== undefined && p.pin_age_days !== '') {
              return this.formatUniversalAge(Number(p.pin_age_days));
            }
            if (p.created_at_pinterest) return this.formatUniversalAge(p.created_at_pinterest);
            return '—';
          },

          formatCreationMethodLabel(p) {
            var raw = String((p && p.creation_method) || 'pinterest_platform').trim();
            var low = raw.toLowerCase();
            if (!low || low === 'pinterest_platform' || low === 'unhydrated_stub') return 'Pinterest Platform';
            var known = {
              uploaded: 'Uploaded',
              scraped: 'Web Saved',
              bookmarklet: 'Bookmarklet',
              extension: 'Browser Extension',
              ios: 'iOS',
              ios_share: 'iOS Share',
              android: 'Android',
              android_share: 'Android Share',
              iphone: 'iOS',
              ipad: 'iPad',
              api: 'API',
              api_external: 'External API',
              third_party_api: 'Third-Party API',
              scheduled: 'Scheduled',
              rss: 'RSS Feed',
              bulk_upload: 'Bulk Upload',
              catalog: 'Catalog Feed'
            };
            if (known[low]) return known[low];
            return low
              .replace(/[_-]+/g, ' ')
              .replace(/(^|\\s)([a-z])/g, function(_, sp, ch) { return sp + ch.toUpperCase(); })
              .replace(/\\bApi\\b/g, 'API')
              .replace(/\\bIos\\b/g, 'iOS')
              .replace(/\\bRss\\b/g, 'RSS')
              .replace(/\\bUrl\\b/g, 'URL');
          },

          pinSurfaceLabel(p) {
            if (!p) return '';
            var s = String(p.discovery_surface || '').trim().toLowerCase();
            if (s === 'newborn') return 'Newborn';
            if (s === 'related') return 'Related';
            if (s === 'vault') return 'Vault';
            if (p.is_vault_surge || this.pulseFeedView === 'vault_surges') return 'Vault';
            return '';
          },

          pinCampaigns(p) {
            var raw = (p && Array.isArray(p.campaigns)) ? p.campaigns : [];
            var out = [];
            for (var i = 0; i < raw.length; i++) {
              var c = raw[i];
              if (c && c.id !== null && c.id !== undefined && String(c.id).trim() !== '') {
                out.push({ id: c.id, name: this.decodeTitle(c.name || ('Campaign #' + c.id)) });
              }
            }
            return out;
          },

          pinPrimaryCampaignHref(p) {
            var list = this.pinCampaigns(p);
            return list.length > 0 ? ('/campaigns/' + encodeURIComponent(list[0].id)) : '/campaigns';
          },

          pinPrimaryCampaignName(p) {
            var list = this.pinCampaigns(p);
            return list.length > 0 ? list[0].name : '';
          },

          pinExtraCampaigns(p) {
            return this.pinCampaigns(p).slice(1);
          },

          pinExtraCampaignsCount(p) {
            var list = this.pinCampaigns(p);
            if (list.length === 0) return 0;
            var total = Math.max(list.length, Number(p && p.campaigns_count) || 0);
            return Math.max(0, total - 1);
          },

          pinExtraCampaignsTooltip(p) {
            var extra = this.pinExtraCampaigns(p);
            if (extra.length === 0) return '';
            return extra.map(function(c) { return c.name; }).join(', ');
          },

          isCampaignsExpanded(pinId) {
            return Boolean(this.expandedCampaigns && this.expandedCampaigns[String(pinId || '')]);
          },

          toggleCampaigns(pinId) {
            var key = String(pinId || '');
            if (!key) return;
            var next = Object.assign({}, this.expandedCampaigns || {});
            if (next[key]) delete next[key];
            else next[key] = true;
            this.expandedCampaigns = next;
          },

          pinAnnotations(p) {
            var raw = (p && Array.isArray(p.visual_annotations)) ? p.visual_annotations : [];
            var out = [];
            for (var i = 0; i < raw.length; i++) {
              var item = raw[i];
              var label = typeof item === 'string'
                ? item
                : (item && (item.display || item.name || item.norm) ? String(item.display || item.name || item.norm) : '');
              var clean = this.decodeTitle(label).trim();
              if (clean) out.push(clean);
            }
            return out;
          },

          pinPrimaryAnnotation(p) {
            var list = this.pinAnnotations(p);
            return list.length > 0 ? list[0] : '';
          },

          pinExtraAnnotations(p) {
            return this.pinAnnotations(p).slice(1);
          },

          pinExtraAnnotationsCount(p) {
            var list = this.pinAnnotations(p);
            if (list.length === 0) return 0;
            var total = Math.max(list.length, Number(p && p.annotations_total) || 0);
            return Math.max(0, total - 1);
          },

          pinUnloadedAnnotationsCount(p) {
            var list = this.pinAnnotations(p);
            var total = Math.max(list.length, Number(p && p.annotations_total) || 0);
            return Math.max(0, total - list.length);
          },

          isAnnotationsExpanded(pinId) {
            return Boolean(this.expandedAnnotations && this.expandedAnnotations[String(pinId || '')]);
          },

          toggleAnnotations(pinId) {
            var key = String(pinId || '');
            if (!key) return;
            var next = Object.assign({}, this.expandedAnnotations || {});
            if (next[key]) delete next[key];
            else next[key] = true;
            this.expandedAnnotations = next;
          },

          _paginateList(list) {
            var rows = Array.isArray(list) ? list : [];
            var size = Math.max(1, Number(this.pageSize) || 10);
            var totalPages = Math.max(1, Math.ceil(rows.length / size));
            var page = Math.min(Math.max(1, parseInt(this.currentPage, 10) || 1), totalPages);
            var start = (page - 1) * size;
            return rows.slice(start, start + size);
          },

          _filterPinList(list) {
            var rows = Array.isArray(list) ? list : [];
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return rows;
            var self = this;
            return rows.filter(function(p) {
              var campNames = Array.isArray(p.campaigns)
                ? p.campaigns.map(function(c) { return (c && c.name) ? self.decodeTitle(c.name) : ''; }).join(' ')
                : '';
              var anns = Array.isArray(p.visual_annotations) ? p.visual_annotations.join(' ') : '';
              var hay = (
                self.decodeTitle(p.title || '') + ' ' +
                String(p.domain || p.clean_domain || '') + ' ' +
                String(p.keyword_text || p.keyword || '') + ' ' +
                String(p.keyword_slug || '') + ' ' +
                campNames + ' ' +
                String(p.creation_method || '') + ' ' +
                self.formatCreationMethodLabel(p) + ' ' +
                String(p.discovery_surface || '') + ' ' +
                anns + ' ' +
                String(p.pin_id || '')
              ).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get filteredActivePulsePins() {
            if (this.pulseFeedView === 'fresh_rockets') return this._filterPinList(this.freshRocketPins);
            if (this.pulseFeedView === 'vault_surges') return this._filterPinList(this.vaultSurgePins);
            return this._filterPinList(this.pulsePins);
          },

          get paginatedActivePulsePins() {
            return this._paginateList(this.filteredActivePulsePins);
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

          get paginatedCreatorBreakouts() {
            return this._paginateList(this.filteredCreatorBreakouts);
          },

          get filteredCreators() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.creators;
            return this.creators.filter(function(c) {
              var hay = (String(c.username || '') + ' ' + String(c.display_name || c.full_name || '') + ' ' + String(c.website_url || c.domain || '')).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get paginatedCreators() {
            return this._paginateList(this.filteredCreators);
          },

          get filteredDomains() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.domains;
            return this.domains.filter(function(d) {
              return String(d.domain || d.clean_domain || '').toLowerCase().indexOf(q) !== -1;
            });
          },

          get paginatedDomains() {
            return this._paginateList(this.filteredDomains);
          }`;
}
