/**
 * src/ui/radar/radar-client-helpers.mjs
 *
 * Watchlist mutations, Dual-SERP rank badges, canonical keyword hrefs & Rising Pins filters
 * composed into `src/ui/radar/radar-client-app.mjs` (`< 450 LOC`).
 */

export function getRadarWatchlistAndFilterMembers() {
  return `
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

          pinKeywordLabel(p) {
            if (!p) return '';
            var firstKw = Array.isArray(p.keywords) && p.keywords.length > 0 ? p.keywords[0] : null;
            return this.decodeTitle(p.keyword_text || p.keyword || (firstKw && (firstKw.keyword_text || firstKw.keyword)) || '').trim();
          },

          pinKeywordSlug(p) {
            if (!p) return '';
            var directSlug = String(p.keyword_slug || '').trim();
            if (Number(p.keyword_id) > 0 && Boolean(directSlug)) return directSlug;
            var firstKw = Array.isArray(p.keywords) && p.keywords.length > 0 ? p.keywords[0] : null;
            if (firstKw) {
              var nestedSlug = String(firstKw.keyword_slug || '').trim();
              if (Number(firstKw.keyword_id) > 0 && Boolean(nestedSlug)) return nestedSlug;
            }
            return '';
          },

          pinKeywordHref(p) {
            var slug = this.pinKeywordSlug(p);
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.keywordHref === 'function') {
              return slug ? window.PAE.nav.keywordHref(slug, { folder_id: this.scopedFolderId || '' }) : '/keywords';
            }
            return slug ? (typeof this.keywordHref === 'function' ? this.keywordHref(slug) : ('/keywords/' + encodeURIComponent(slug))) : '/keywords';
          },

          pinDossierHref(p) {
            var pid = String((p && p.pin_id) || '').trim();
            if (!pid) return '#';
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
              return window.PAE.nav.pinHref(p, { folder_id: this.scopedFolderId || '' });
            }
            return '/pin/' + encodeURIComponent(pid) + (this.scopedFolderId ? ('?folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
          },

          pinDomainHref(domain) {
            var clean = domain ? String(domain).trim() : 'uploaded by user';
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
              return window.PAE.nav.domainHref(clean, {
                campaignScoped: Boolean(this.scopedFolderId),
                folder_id: this.scopedFolderId || ''
              });
            }
            if (this.scopedFolderId) {
              return '/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/domains/' + encodeURIComponent(clean);
            }
            return '/domains/' + encodeURIComponent(clean);
          },

          pinCreatorHref(p) {
            var handle = this.cleanHandle(p && p.creator_username);
            if (!handle) return '/creators';
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
              return window.PAE.nav.creatorHref(p, { folder_id: this.scopedFolderId || '' });
            }
            return '/creators/@' + encodeURIComponent(handle);
          },

          _posRank(raw) {
            if (raw === null || raw === undefined || raw === '') return null;
            var n = Number(raw);
            return (isFinite(n) && n > 0) ? Math.round(n) : null;
          },

          _isVaultOnlyPin(p) {
            if (!p) return false;
            return Boolean(p.is_vault_surge || p.is_displaced || this.pulseFeedView === 'vault_surges');
          },

          pinAuthRank(p) {
            if (!p) return null;
            if (p.is_displaced === true || this.pulseFeedView === 'vault_surges') return null;
            return this._posRank(p.rank_position);
          },

          pinGuestRank(p) {
            if (!p) return null;
            if (p.is_displaced === true || this.pulseFeedView === 'vault_surges') return null;
            return this._posRank(p.guest_rank_position);
          },

          isPinDisplaced(p) {
            if (!p) return false;
            return this._isVaultOnlyPin(p) && this.pinAuthRank(p) === null && this.pinGuestRank(p) === null;
          },

          pinLastKnownRankLabel(p) {
            if (!p) return '';
            var authRank = this.pinAuthRank(p);
            var guestRank = this.pinGuestRank(p);
            if (authRank !== null || guestRank !== null) return '';
            if (this._isVaultOnlyPin(p)) {
              var vaultRank = this._posRank(p.last_known_rank);
              if (vaultRank === null) vaultRank = this._posRank(p.best_rank);
              if (vaultRank === null && this.pulseFeedView === 'vault_surges') {
                vaultRank = this._posRank(p.rank_position) !== null ? this._posRank(p.rank_position) : this._posRank(p.guest_rank_position);
              }
              return vaultRank !== null ? ('Was #' + vaultRank) : '';
            }
            var fallback = this._posRank(p.best_rank);
            return fallback !== null ? ('#' + fallback) : '';
          },

          pinVaultRankLabel(p) {
            if (!p) return '';
            var label = this.pinLastKnownRankLabel(p);
            if (label) return label;
            return this.isPinDisplaced(p) ? 'Displaced Vault' : '';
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
            var authRank = this.pinAuthRank(p);
            var guestRank = this.pinGuestRank(p);
            if (authRank !== null && guestRank !== null) {
              return 'Auth #' + authRank + ' · Guest #' + guestRank;
            }
            if (authRank !== null) {
              return 'Auth #' + authRank;
            }
            if (guestRank !== null) {
              return 'Guest #' + guestRank;
            }
            return this.pinVaultRankLabel(p);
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

          pinSurgePct(pin) {
            if (!pin) return null;
            var explicit = pin.surge_pct !== undefined ? pin.surge_pct : (pin.save_growth_pct !== undefined ? pin.save_growth_pct : pin.growth_pct);
            if (explicit !== undefined && explicit !== null && explicit !== '') {
              if (explicit === Infinity || String(explicit).trim().toLowerCase() === 'infinity') return Infinity;
              var expNum = Number(explicit);
              if (isFinite(expNum)) return expNum;
            }
            var gain = this.pinGain(pin);
            if (gain === null || gain <= 0) return null;
            var saves = toFiniteNum(pin.save_count !== undefined ? pin.save_count : pin.saves, NaN);
            if (!isFinite(saves) || saves <= 0) return null;
            var baseline = saves - gain;
            if (baseline <= 0) return Infinity;
            return Math.round((gain / baseline) * 100);
          },

          pinSurgePctLabel(pin) {
            var pct = this.pinSurgePct(pin);
            if (pct === null) return '';
            return this.formatTrendDeltaPct(pct);
          },

          pinSurfaceLabel(p) {
            if (!p) return '';
            var s = String(p.discovery_surface || '').trim().toLowerCase();
            if (s === 'newborn') return 'Newborn';
            if (s === 'related') return 'Related';
            if (this.isPinDisplaced(p)) return '';
            if (s === 'vault') return 'Displaced Vault';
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
            var rawQ = String(this.searchQuery || '').trim().toLowerCase();
            if (!rawQ) return rows;
            var q = rawQ.replace(/^@+/, '').trim();
            if (!q) return rows;
            var self = this;
            return rows.filter(function(p) {
              var campNames = Array.isArray(p.campaigns)
                ? p.campaigns.map(function(c) { return (c && c.name) ? self.decodeTitle(c.name) : ''; }).join(' ')
                : '';
              var kwNames = Array.isArray(p.keywords)
                ? p.keywords.map(function(k) {
                    return k ? (self.decodeTitle(k.keyword_text || k.keyword || '') + ' ' + String(k.keyword_slug || '')) : '';
                  }).join(' ')
                : '';
              var anns = Array.isArray(p.visual_annotations)
                ? p.visual_annotations.map(function(a) {
                    return typeof a === 'string' ? a : (a && (a.display || a.name || a.norm) ? String(a.display || a.name || a.norm) : '');
                  }).join(' ')
                : '';
              var creatorHandle = self.cleanHandle(p.creator_username || '');
              var hay = (
                self.decodeTitle(p.title || '') + ' ' +
                String(p.clean_domain || p.domain || '') + ' ' +
                creatorHandle + ' ' +
                (creatorHandle ? ('@' + creatorHandle) : '') + ' ' +
                String(p.keyword_text || p.keyword || '') + ' ' +
                String(p.keyword_slug || '') + ' ' +
                kwNames + ' ' +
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
          }`;
}
