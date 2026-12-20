/**
 * src/ui/radar/radar-client-watchlist.mjs
 *
 * Watchlist mutations & Zero-404 entity navigation helpers composed into
 * `src/ui/radar/radar-client-helpers.mjs` (`< 420` NL).
 */

export function getRadarWatchlistAndNavMembers() {
  return `
          _hydrateWatchlistFromPulse(data) {
            var seed = [];
            var lists = [this.pulsePins, this.freshRocketPins, this.vaultSurgePins];
            for (var li = 0; li < lists.length; li++) {
              var arr = Array.isArray(lists[li]) ? lists[li] : [];
              for (var pi = 0; pi < arr.length; pi++) {
                var item = arr[pi];
                if (item && item.is_watchlisted === true && item.pin_id) {
                  seed.push({ entity_type: 'pin', entity_key: String(item.pin_id) });
                }
              }
            }
            if (data && Array.isArray(data.watchlist_items)) {
              for (var wi = 0; wi < data.watchlist_items.length; wi++) seed.push(data.watchlist_items[wi]);
            }
            if (typeof this.hydrateWatchlistKeys === 'function') {
              this.hydrateWatchlistKeys(seed, false);
            }
          },

          async addToWatchlist(entityType, entityKey, displayName, sweepMode) {
            if (!entityKey || this.isWatched(entityType, entityKey)) return false;
            return this.toggleWatchlist(entityType, entityKey, displayName, sweepMode);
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
