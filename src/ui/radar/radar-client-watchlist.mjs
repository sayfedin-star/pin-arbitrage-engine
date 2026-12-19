/**
 * src/ui/radar/radar-client-watchlist.mjs
 *
 * Watchlist mutations & Zero-404 entity navigation helpers composed into
 * `src/ui/radar/radar-client-helpers.mjs` (`< 420` NL).
 */

export function getRadarWatchlistAndNavMembers() {
  return `
          isWatched(entityType, entityKey) {
            return Boolean(this.watchlistKeys[String(entityType) + ':' + String(entityKey || '').toLowerCase()]);
          },

          async toggleWatchlist(entityType, entityKey, displayName, sweepMode) {
            if (!entityKey) return;
            if (entityType === 'domain' && this.isOrganicDomain(entityKey)) return;
            var key = String(entityType) + ':' + String(entityKey).toLowerCase();
            var reqFn = window.apiFetch || window.safeApiFetch || (window.PAE && window.PAE.apiFetch);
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
              var reqFn = window.apiFetch || window.safeApiFetch || (window.PAE && window.PAE.apiFetch);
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
            var clean = domain ? String(domain).trim() : '';
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
              return window.PAE.nav.domainHref(clean, {
                campaignScoped: Boolean(this.scopedFolderId),
                folder_id: this.scopedFolderId || ''
              });
            }
            var isLinkless = !clean || this.isOrganicDomain(clean);
            if (isLinkless) {
              return this.scopedFolderId
                ? ('/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/domains?domain_type=linkless')
                : '/domains?domain_type=linkless';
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
          }`;
}
