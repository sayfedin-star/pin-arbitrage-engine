/**
 * Domains Client App — Deep Dossier Lifecycle, Navigation & Expand State
 * (`src/ui/domains/domains-client-dossier.mjs`)
 */

import { getDomainsClientDossierPinningMembers } from './domains-client-dossier-pinning.mjs';

export function getDomainsClientDossierMembers() {
  return `        getBaseStudioPath() {
          if (this.scopedFolderId) {
            return '/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/domains';
          }
          return '/domains';
        },

        async openDossier(rawDomain, pushState = true, forceRefresh = false) {
          const domain = typeof this.normalizeInputDomain === 'function' ? this.normalizeInputDomain(rawDomain) : String(rawDomain || '').trim();
          if (!domain) return;
          if (this._dossierAbortController) {
            try { this._dossierAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._dossierAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          const reqSeq = ++this._dossierReqSeq;
          this.dossierDomain = domain;
          this.isDossierOpen = true;
          this.dossierLoading = true;
          this.dossierData = null;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'articles';
          this.dossierSelectedKeyword = '';
          this.dossierExpandedArticles = {};
          this.dossierExpandedKeywords = {};
          this.dossierExpandedPinKws = {};
          this.dossierExpandedArtKws = {};
          this.dossierSearch = '';
          this.dossierSort = 'saves';
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          this.dossierKeywordsPage = 1;
          this.dossierStatusFilter = 'all';

          if (pushState && typeof window !== 'undefined' && window.history && window.history.pushState) {
            const basePath = this.getBaseStudioPath();
            const targetPath = this.isOrganicDomain(domain)
              ? (basePath + '?domain_type=linkless')
              : (basePath + '/' + encodeURIComponent(domain));
            const curFull = window.location.pathname + (window.location.search || '');
            if (curFull !== targetPath) {
              window.history.pushState({ domain, folderId: this.scopedFolderId }, '', targetPath);
            }
          }

          try {
            if (forceRefresh) this.invalidateBootstrap();
            const activeFid = this.scopedFolderId || this.selectedFolderId || '';
            const folderParam = activeFid ? '&folder_id=' + encodeURIComponent(activeFid) : '';
            const apiUrl = '/api/domains/dossier?domain=' + encodeURIComponent(domain) + folderParam + (forceRefresh ? '&refresh=true' : '');
            let res = null;
            if (!forceRefresh && typeof window !== 'undefined' && typeof window.__PAE_CONSUME_PRELOAD__ === 'function') {
              const preP = window.__PAE_CONSUME_PRELOAD__(apiUrl);
              if (preP) res = await preP.catch(() => null);
            }
            if (!res) {
              res = await this.paeApiJson(apiUrl, {
                timeout: 28000,
                ...(forceRefresh ? { cache: 'no-store' } : {}),
                ...(signal ? { signal } : {})
              });
            }
            if (res.aborted || reqSeq !== this._dossierReqSeq || (signal && signal.aborted)) return;
            const data = res.data;
            if (!res.ok || !data || data.success === false) {
              throw new Error((data && (data.message || data.error)) || res.error || ('HTTP ' + res.status));
            }
            if (data && typeof data === 'object') {
              this.hydrateDossierPinRefs(data);
              if (Array.isArray(data.ranked_pins)) data.ranked_pins = this.freezeRows(data.ranked_pins);
              if (Array.isArray(data.accounts)) data.accounts = this.freezeRows(data.accounts);
              if (Array.isArray(data.keyword_monopoly)) data.keyword_monopoly = this.freezeRows(data.keyword_monopoly);
              if (Array.isArray(data.money_urls)) data.money_urls = this.freezeRows(data.money_urls);
              const domKey = typeof this.normalizeWatchDomain === 'function' ? this.normalizeWatchDomain(domain) : domain;
              if (domKey && (data.is_watchlisted === true || data.summary?.is_watchlisted === true)) {
                const nextDomWl = new Set(this.watchlistDomains);
                nextDomWl.add(domKey);
                this.watchlistDomains = nextDomWl;
              }
              if (Array.isArray(data.accounts) && data.accounts.some((a) => a && a.is_watchlisted === true)) {
                const nextCreatorWl = new Set(this.watchlistCreators);
                for (const a of data.accounts) {
                  if (a && a.is_watchlisted === true && a.username) {
                    const ck = typeof this.normalizeWatchCreator === 'function' ? this.normalizeWatchCreator(a.username) : String(a.username).toLowerCase();
                    if (ck) nextCreatorWl.add(ck);
                  }
                }
                this.watchlistCreators = nextCreatorWl;
              }
            }
            this.dossierData = data;
            if (this.isOrganicDomain(domain) && (!Array.isArray(data && data.money_urls) || data.money_urls.length === 0)) {
              this.dossierHubMode = 'pins';
            }
            this._hydrateDossierGlobalSaves(reqSeq, signal);
          } catch (err) {
            if ((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.aborted))) return;
            if (reqSeq !== this._dossierReqSeq) return;
            this.showToast('Failed to load dossier: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            if (reqSeq === this._dossierReqSeq && (!signal || !signal.aborted)) {
              this.dossierLoading = false;
              this._refreshIcons();
            }
          }
        },

        hydrateDossierPinRefs(data) {
          if (!data || typeof data !== 'object') return data;
          const rankedPins = Array.isArray(data.ranked_pins)
            ? data.ranked_pins.map((rawPin) => {
              if (!rawPin || typeof rawPin !== 'object') return rawPin;
              const apps = Array.isArray(rawPin.serp_appearances)
                ? rawPin.serp_appearances.map((a) => (a && typeof a === 'object'
                  ? { ...a, rank_position: a.rank_position ?? a.guest_rank_position ?? null }
                  : a))
                : rawPin.serp_appearances;
              let effBestRank = rawPin.best_rank ?? rawPin.guest_rank_position ?? null;
              if (effBestRank == null && Array.isArray(apps)) {
                const activeRanks = apps.filter((a) => a && !a.is_displaced && (a.rank_position ?? a.guest_rank_position) != null)
                  .map((a) => Number(a.rank_position ?? a.guest_rank_position))
                  .filter((n) => Number.isFinite(n) && n > 0);
                if (activeRanks.length) effBestRank = Math.min(...activeRanks);
              }
              return (apps !== rawPin.serp_appearances || effBestRank !== rawPin.best_rank)
                ? { ...rawPin, best_rank: effBestRank, ...(apps !== undefined ? { serp_appearances: apps } : {}) }
                : rawPin;
            })
            : [];
          if (Array.isArray(data.ranked_pins)) data.ranked_pins = rankedPins;
          const pinById = new Map();
          for (let i = 0; i < rankedPins.length; i++) {
            const p = rankedPins[i];
            if (p && p.pin_id != null) pinById.set(String(p.pin_id), p);
          }
          if (Array.isArray(data.money_urls)) {
            data.money_urls = data.money_urls.map((art) => {
              if (!art || typeof art !== 'object') return art;
              const pins = Array.isArray(art.pin_ids)
                ? art.pin_ids.map((id) => pinById.get(String(id))).filter(Boolean)
                : [];
              return { ...art, pins };
            });
          }
          if (Array.isArray(data.keyword_monopoly)) {
            data.keyword_monopoly = data.keyword_monopoly.map((kw) => {
              if (!kw || typeof kw !== 'object') return kw;
              const slots = Array.isArray(kw.slot_refs)
                ? kw.slot_refs.map((ref) => {
                  if (!ref || ref.pin_id == null) return null;
                  const pid = String(ref.pin_id);
                  const pin = pinById.get(pid);
                  if (!pin) return null;
                  const sa = Array.isArray(pin.serp_appearances)
                    ? pin.serp_appearances.find((a) => Number(a && a.keyword_id) === Number(kw.keyword_id))
                    : null;
                  const effRank = ref.rank_position ?? ref.guest_rank_position ?? (sa ? (sa.rank_position ?? sa.guest_rank_position) : null);
                  return {
                    ...pin,
                    pin_id: pid,
                    rank_position: effRank,
                    guest_rank_position: ref.guest_rank_position ?? (sa ? sa.guest_rank_position : null),
                    auth_rank_position: sa ? sa.auth_rank_position : null,
                    last_known_rank: ref.last_known_rank !== undefined ? ref.last_known_rank : (sa ? (sa.last_known_rank ?? null) : null),
                    last_known_guest_rank: ref.last_known_guest_rank !== undefined ? ref.last_known_guest_rank : (sa ? (sa.last_known_guest_rank ?? null) : null),
                    displaced_origin: ref.displaced_origin !== undefined ? ref.displaced_origin : (sa ? (sa.displaced_origin ?? null) : null),
                    is_displaced: ref.is_displaced !== undefined ? Boolean(ref.is_displaced) : Boolean(sa ? sa.is_displaced : pin.is_displaced),
                    serp_presence: ref.serp_presence ?? (sa ? sa.serp_presence : null)
                  };
                }).filter(Boolean)
                : [];
              const topId = kw.top_slot_pin_id != null ? String(kw.top_slot_pin_id) : '';
              const topAttr = (topId && slots.find((s) => String(s.pin_id) === topId))
                || slots[0]
                || (topId ? (pinById.get(topId) || null) : null);
              const out = { ...kw, slots };
              if (topAttr) out.top_slot_attribution = topAttr;
              else delete out.top_slot_attribution;
              return out;
            });
          }
          return data;
        },

        closeDossier(pushState = true) {
          if (this._dossierAbortController) {
            try { this._dossierAbortController.abort(); } catch (_) {}
            this._dossierAbortController = null;
          }
          const domainToSync = this.dossierDomain;
          if (domainToSync && this.dossierData && Array.isArray(this.domains) && this.domains.length > 0) {
            const ai = this.dossierData.age_info;
            const ad = this.dossierData.ad_info;
            if (ai || ad) {
              let updated = false;
              const nextDomains = this.domains.map((d) => {
                if (!d || d.domain !== domainToSync) return d;
                updated = true;
                const patch = { ...d };
                if (ai) {
                  if (ai.age_days != null) patch.age_days = ai.age_days;
                  if (ai.age_years != null) patch.age_years = ai.age_years;
                  if (ai.created_date || ai.registered_at) patch.domain_created_at = ai.created_date || ai.registered_at;
                  const nextAgeStatus = ai.age_status || ai.lookup_status;
                  if (nextAgeStatus && nextAgeStatus !== 'pending' && nextAgeStatus !== 'organic_vault') {
                    patch.age_status = nextAgeStatus;
                  }
                }
                if (ad) {
                  if (ad.current_ad_network || ad.ad_network) patch.ad_network = ad.current_ad_network || ad.ad_network;
                  if (ad.ad_manager_domain) patch.ad_manager_domain = ad.ad_manager_domain;
                  if (ad.previous_ad_network) patch.previous_ad_network = ad.previous_ad_network;
                }
                return patch;
              });
              if (updated) this.domains = this.freezeRows(nextDomains);
            }
          }
          this.isDossierOpen = false;
          this.dossierData = null;
          this.dossierDomain = '';
          this.dossierSearch = '';
          this.dossierSelectedKeyword = '';
          if (pushState && typeof window !== 'undefined' && window.history && window.history.pushState) {
            const basePath = this.getBaseStudioPath();
            if (window.location.pathname !== basePath) {
              window.history.pushState({ folderId: this.scopedFolderId }, '', basePath);
            }
          }
          if (!this._leaderboardLoadedOnce && typeof this.loadDomains === 'function') {
            this.loadDomains();
          }
          if (!this.watchlistLoaded && typeof this.fetchWatchlist === 'function') {
            this.fetchWatchlist();
          }
        },

        navigateDossierView(tab = 'hub', hubMode = null, sortBy = null) {
          let resolvedTab = tab;
          let resolvedHubMode = hubMode;
          if (tab === 'urls') {
            resolvedTab = 'hub';
            resolvedHubMode = resolvedHubMode || 'articles';
          } else if (tab === 'pins') {
            resolvedTab = 'hub';
            resolvedHubMode = resolvedHubMode || 'pins';
          } else if (tab === 'keywords' || tab === 'monopoly') {
            resolvedTab = 'hub';
            resolvedHubMode = resolvedHubMode || 'keywords';
          }
          this.dossierTab = resolvedTab;
          if (resolvedHubMode) {
            this.dossierHubMode = resolvedHubMode;
          }
          if (sortBy) this.dossierSort = sortBy;
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          this.dossierKeywordsPage = 1;
          this._refreshIcons();
        },

        clearDossierFilters() {
          this.dossierSearch = '';
          this.dossierSelectedKeyword = '';
          this.dossierStatusFilter = 'all';
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          this.dossierKeywordsPage = 1;
        },

        toggleArticleExpand(slug) {
          if (!slug) return;
          this.dossierExpandedArticles = { ...this.dossierExpandedArticles, [slug]: !this.dossierExpandedArticles[slug] };
          this._refreshIcons();
        },

        areAllArticlesExpanded() {
          const visible = this.paginatedDossierArticles();
          return visible.length > 0 && visible.every(a => Boolean(this.dossierExpandedArticles[a.clean_slug]));
        },

        toggleAllArticlesExpand() {
          const visible = this.paginatedDossierArticles();
          const expandAll = !this.areAllArticlesExpanded();
          const nextMap = { ...this.dossierExpandedArticles };
          for (const a of visible) {
            if (a.clean_slug) nextMap[a.clean_slug] = expandAll;
          }
          this.dossierExpandedArticles = nextMap;
          this._refreshIcons();
        },

        toggleKeywordExpand(kwId) {
          if (kwId == null) return;
          this.dossierExpandedKeywords = { ...this.dossierExpandedKeywords, [kwId]: !this.dossierExpandedKeywords[kwId] };
          this._refreshIcons();
        },

        areAllKeywordsExpanded() {
          const visible = this.paginatedDossierKeywords();
          return visible.length > 0 && visible.every(k => Boolean(this.dossierExpandedKeywords[k.keyword_id]));
        },

        toggleAllKeywordsExpand() {
          const visible = this.paginatedDossierKeywords();
          const expandAll = !this.areAllKeywordsExpanded();
          const nextMap = { ...this.dossierExpandedKeywords };
          for (const k of visible) {
            if (k.keyword_id != null) nextMap[k.keyword_id] = expandAll;
          }
          this.dossierExpandedKeywords = nextMap;
          this._refreshIcons();
        },

        togglePinKeywordsExpand(pinId) {
          if (!pinId) return;
          this.dossierExpandedPinKws = { ...this.dossierExpandedPinKws, [pinId]: !this.dossierExpandedPinKws[pinId] };
        },

        toggleArticleKeywordsExpand(slug) {
          if (!slug) return;
          this.dossierExpandedArtKws = { ...this.dossierExpandedArtKws, [slug]: !this.dossierExpandedArtKws[slug] };
        },

        onCloseDossierLinkClick(ev) {
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.closeDossier();
        },

        getKeywordHref(slugOrTerm) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.keywordHref === 'function') {
            return window.PAE.nav.keywordHref(slugOrTerm, { folder_id: this.scopedFolderId || this.selectedFolderId || '' });
          }
          return this.keywordHref(slugOrTerm);
        },

        getCreatorHref(username, contextObj = null, mode = 'pin') {
          const clean = this.cleanHandle(username);
          if (!clean) return '/creators';
          if (typeof this.getCreatorNavHref === 'function') {
            return this.getCreatorNavHref(clean, contextObj, mode);
          }
          return this.creatorProfileHref(clean);
        },

        getPinInspectUrl(pinId) {
          const dom = encodeURIComponent(this.dossierDomain || '');
          const fid = this.scopedFolderId ? String(this.scopedFolderId) : '';
          const ret = encodeURIComponent(fid ? ('/campaigns/' + encodeURIComponent(fid) + '/domains/' + dom) : ('/domains/' + dom));
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return this.safeUrl(window.PAE.nav.pinHref(pinId, { folder_id: fid, query: { domain: this.dossierDomain || '', return_url: decodeURIComponent(ret) } }));
          }
          return this.safeUrl('/pin/' + encodeURIComponent(String(pinId || '')) + '?domain=' + dom + (fid ? '&folder_id=' + encodeURIComponent(fid) : '') + '&return_url=' + ret);
        },

        getPinExternalUrl(pinId) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return this.safeUrl(window.PAE.nav.pinHref(pinId, { external: true }));
          }
          const clean = String(pinId || '').trim();
          return clean ? ('https://www.pinterest.com/pin/' + encodeURIComponent(clean) + '/') : '#';
        },

        filterToArticle(urlOrSlug) {
          if (!urlOrSlug || String(urlOrSlug).trim() === '/') return;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'articles';
          if (this.dossierStatusFilter === 'catalog') this.dossierStatusFilter = 'all';
          this.dossierSelectedKeyword = '';
          this.dossierSearch = urlOrSlug;
          this.dossierArticlesPage = 1;
          if (String(urlOrSlug).startsWith('/')) {
            this.dossierExpandedArticles = { ...this.dossierExpandedArticles, [urlOrSlug]: true };
          }
        },

${getDomainsClientDossierPinningMembers()}`;
}
