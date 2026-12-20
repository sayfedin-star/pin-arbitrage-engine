/**
 * Keywords Client App — Promoted Ads Archive ([E1..E4]) & Popular Pins ([B1..B4])
 * Composed into `getKeywordsClientStudioV6Members()` so client-assets & bare-VM rigs need zero changes.
 */
export function getKeywordsClientPromotedMembers() {
  return `        get promotedTabCount() {
          if (this.promotedLoadedForKeywordId === this.selectedKeyword?.id) {
            return Math.max(Number(this.promotedTotal || 0), (this.promotedPins || []).length);
          }
          const detailCount = this.selectedKeywordDetails?.promoted_count
            ?? this.selectedKeywordDetails?.dual_serp_stats?.promoted_total_count
            ?? (Array.isArray(this.selectedKeywordDetails?.promoted_pins) ? this.selectedKeywordDetails.promoted_pins.length : 0);
          return Number(detailCount || 0);
        },

        promotedAdHasDossier(ad) {
          return Boolean(ad && ad.has_dossier === true && this.isValidPinId(ad.pin_id));
        },

        promotedAdInternalHref(ad) {
          if (!this.promotedAdHasDossier(ad)) return '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return window.PAE.nav.pinHref(ad, { folder_id: this.activeFolderId || '' });
          }
          const raw = String(ad.internal_pin_href || '').trim();
          const base = raw.startsWith('/pin/') ? raw : ('/pin/' + encodeURIComponent(String(ad.pin_id).trim()));
          if (this.activeFolderId && !base.includes('folder_id=')) {
            return base + (base.includes('?') ? '&' : '?') + 'folder_id=' + encodeURIComponent(this.activeFolderId);
          }
          return base;
        },

        promotedAdExternalHref(ad) {
          if (!ad || typeof ad !== 'object') return '#';
          const cand = ad.external_href || ad.link || ad.destination_url || (this.isValidPinId(ad.pin_id) ? ('https://www.pinterest.com/pin/' + encodeURIComponent(String(ad.pin_id).trim()) + '/') : '');
          return this.safeUrl(cand);
        },

        promotedAdSiteHref(ad) {
          if (!ad || typeof ad !== 'object') return '#';
          const raw = ad.destination_url || ad.link || (!this.isValidPinId(ad.pin_id) ? ad.external_href : '') || '';
          const safe = this.safeUrl(raw);
          return (safe && safe !== '#' && !safe.includes('pinterest.com/pin/')) ? safe : '#';
        },

        promotedAdPrimaryHref(ad) {
          return this.promotedAdHasDossier(ad) ? this.promotedAdInternalHref(ad) : this.promotedAdExternalHref(ad);
        },

        promotedAdAdvertiserHref(ad) {
          const user = String(ad?.promoter_username || '').replace(/^@+/, '').trim();
          if (!user) return '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
            return window.PAE.nav.creatorHref({
              username: user,
              has_creator_studio: ad?.has_creator_studio === true,
              profile_status: ad?.creator_attribution?.profile_status || ad?.profile_status || null,
              creator_attribution: ad?.creator_attribution || null
            }, { folder_id: this.activeFolderId || '' });
          }
          return ad?.has_creator_studio === true
            ? ('/creators/@' + encodeURIComponent(user))
            : ('https://www.pinterest.com/' + encodeURIComponent(user) + '/');
        },

        promotedAdAdvertiserIsExternal(ad) {
          const href = this.promotedAdAdvertiserHref(ad);
          if (!href) return false;
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.isExternal === 'function') {
            return window.PAE.nav.isExternal(href);
          }
          return /^https?:\\/\\//i.test(href);
        },

        promotedAdDomainLabel(ad) {
          return String(ad?.clean_domain || ad?.domain || '').trim();
        },

        promotedAdDomainHref(ad) {
          if (ad?.has_domain_dossier !== true) return '';
          const dom = this.promotedAdDomainLabel(ad).toLowerCase().replace(/^www\\./, '');
          const isOrg = typeof this.isOrganicDomain === 'function' ? this.isOrganicDomain(dom) : Boolean(window.PAE?.isOrganicDomain?.(dom));
          if (!dom || dom === 'linkless' || isOrg) return '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
            return window.PAE.nav.domainHref(dom, { folder_id: this.activeFolderId || '' });
          }
          return '/domains/' + encodeURIComponent(dom);
        },

        get promotedKeywordOptions() {
          const seen = new Set();
          for (const ad of (Array.isArray(this.promotedPins) ? this.promotedPins : [])) {
            if (Array.isArray(ad?.matched_keywords)) {
              for (const kw of ad.matched_keywords) {
                const clean = String(kw || '').trim();
                if (clean) seen.add(clean);
              }
            }
          }
          return [...seen].sort((a, b) => a.localeCompare(b));
        },

        get filteredPromotedPins() {
          let list = Array.isArray(this.promotedPins) ? this.promotedPins : [];
          if (this.promotedActiveOnly) list = list.filter(a => Boolean(a.is_active_latest));
          const kwFilter = String(this.promotedKeywordFilter || '').trim().toLowerCase();
          if (kwFilter) {
            list = list.filter(a => Array.isArray(a?.matched_keywords) && a.matched_keywords.some(k => String(k || '').trim().toLowerCase() === kwFilter));
          }
          const q = (this.promotedSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(a => String(a.title || '').toLowerCase().includes(q)
              || String(a.advertiser_name || '').toLowerCase().includes(q)
              || String(a.promoter_username || '').toLowerCase().includes(q)
              || String(a.clean_domain || a.domain || '').toLowerCase().includes(q)
              || String(a.pin_id || '').includes(q)
              || String(a.creative_key || a.ad_identity_key || '').toLowerCase().includes(q)
              || (Array.isArray(a.matched_keywords) && a.matched_keywords.some(k => String(k || '').toLowerCase().includes(q))));
          }
          return list;
        },

        get effectivePromotedPageSize() {
          const sz = Number(this.promotedPageSize);
          return [10, 25, 50].includes(sz) ? sz : 10;
        },

        get promotedTotalPages() {
          return Math.max(1, Math.ceil(this.filteredPromotedPins.length / this.effectivePromotedPageSize));
        },

        get effectivePromotedPage() {
          return Math.min(Math.max(1, Number(this.promotedPage) || 1), this.promotedTotalPages);
        },

        get paginatedPromotedPins() {
          const sz = this.effectivePromotedPageSize;
          const start = (this.effectivePromotedPage - 1) * sz;
          return this.filteredPromotedPins.slice(start, start + sz);
        },

        get promotedRangeStart() {
          return this.filteredPromotedPins.length ? ((this.effectivePromotedPage - 1) * this.effectivePromotedPageSize) + 1 : 0;
        },

        get promotedRangeEnd() {
          return Math.min(this.filteredPromotedPins.length, this.effectivePromotedPage * this.effectivePromotedPageSize);
        },

        get promotedPageNumbers() {
          const total = this.promotedTotalPages;
          const cur = this.effectivePromotedPage;
          if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
          const pages = [1];
          if (cur > 3) pages.push('...');
          for (let p = Math.max(2, cur - 1); p <= Math.min(total - 1, cur + 1); p++) pages.push(p);
          if (cur < total - 2) pages.push('...');
          pages.push(total);
          return pages;
        },

        setPromotedPage(p) {
          const target = Math.min(Math.max(1, Number(p) || 1), this.promotedTotalPages);
          this.promotedPage = target;
        },

        _resetPromotedState() {
          this.promotedPins = this._freezeRows([]);
          this.promotedTotal = 0;
          this.promotedActiveCount = 0;
          this.promotedLoadedForKeywordId = null;
          this.promotedError = '';
          this.promotedActiveOnly = false;
          this.promotedSearch = '';
          this.promotedKeywordFilter = '';
          this.promotedPage = 1;
        },

        async openPromotedTab() {
          this.activeTab = 'promoted';
          const kwId = this.selectedKeyword?.id;
          if (kwId && this.promotedLoadedForKeywordId !== kwId) {
            await this.fetchPromotedPins(false);
          }
        },

        async fetchPromotedPins(force = false) {
          const kwId = this.selectedKeyword?.id;
          if (!kwId) return;
          if (this.isPromotedLoading && !force) return;
          const req = this._getReqGate('promoted').next();
          const wasActiveOnly = Boolean(this.promotedActiveOnly);
          this.isPromotedLoading = true;
          this.promotedError = '';
          try {
            const qs = new URLSearchParams({ keyword_id: String(kwId), limit: '250' });
            if (this.activeFolderId) qs.set('folder_id', String(this.activeFolderId));
            if (wasActiveOnly) qs.set('active_only', 'true');
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/promoted?' + qs.toString()), opts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            const rows = Array.isArray(data?.promoted_pins) ? data.promoted_pins : [];
            this.promotedPins = this._freezeRows(rows);
            if (!wasActiveOnly) this.promotedTotal = Number(data?.total ?? rows.length);
            this.promotedActiveCount = Number(data?.active_count ?? rows.filter(r => r.is_active_latest).length);
            this.promotedPage = 1;
            this.promotedLoadedForKeywordId = kwId;
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.promotedError = err.message || 'Failed to load promoted ads.';
          } finally {
            if (req.isCurrent()) this.isPromotedLoading = false;
          }
        },

        get effectivePopularPins() {
          const td = this.trendsData;
          const kwPop = Array.isArray(this.selectedKeywordDetails?.popular_pins) ? this.selectedKeywordDetails.popular_pins : [];
          const tdPop = Array.isArray(td?.popular_pins) ? td.popular_pins : [];
          const hasPinId = (arr) => arr.some((p) => this.isValidPinId(p?.resolved_pin_id || p?.pin_id));
          const rawPop = hasPinId(tdPop)
            ? [...tdPop, ...kwPop]
            : (hasPinId(kwPop) ? [...kwPop, ...tdPop] : (tdPop.length > 0 ? tdPop : kwPop));
          const collageImgs = Array.isArray(td?.collage_images) ? td.collage_images.filter(Boolean) : [];
          if (rawPop.length === 0 && collageImgs.length === 0) return [];
          const termLabel = this.decodeText(td?.term || this.selectedKeyword?.keyword || this.activeKeywordQuery || 'Popular Pin');
          const searchUrl = 'https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(termLabel);
          const metaByKey = new Map();
          const keys = [];
          const resolveExtLink = (rawLink) => {
            const raw = String(rawLink || '').trim();
            if (!raw) return '';
            const expanded = raw.startsWith('/') ? ('https://www.pinterest.com' + raw) : raw;
            const safe = this.safeUrl(expanded);
            return /^https?:\\/\\//i.test(safe) ? safe : '';
          };
          const pushEntry = (rawUrl, entry = null) => {
            if (!rawUrl || typeof rawUrl !== 'string') return;
            const hdUrl = this.safeImg(this.trendHdUrl(rawUrl)) || this.safeImg(rawUrl);
            if (!hdUrl) return;
            const sig = String(entry?.image_signature ?? entry?.meta?.image_signature ?? '').trim().toLowerCase();
            const dedupKey = sig ? ('sig:' + sig) : ('url:' + hdUrl);
            const candPid = String(entry?.resolved_pin_id || entry?.pin_id || '').trim();
            const validPid = this.isValidPinId(candPid) ? candPid : '';
            const hasDossier = Boolean(validPid && entry?.has_dossier === true);
            const rawSeen = entry?.times_seen;
            const timesSeen = rawSeen != null && Number.isFinite(Number(rawSeen)) && Number(rawSeen) > 0 ? Math.round(Number(rawSeen)) : null;
            const extLink = resolveExtLink(entry?.link);
            if (!metaByKey.has(dedupKey)) {
              keys.push(dedupKey);
              metaByKey.set(dedupKey, {
                hd_url: hdUrl,
                pin_id: validPid,
                has_dossier: hasDossier,
                image_signature: sig,
                title: entry?.title ? this.decodeText(entry.title) : '',
                times_seen: timesSeen,
                ext_link: extLink
              });
            } else {
              const cur = metaByKey.get(dedupKey);
              if (validPid && !cur.pin_id) cur.pin_id = validPid;
              if (hasDossier) cur.has_dossier = true;
              if (!cur.title && entry?.title) cur.title = this.decodeText(entry.title);
              if (timesSeen !== null && (cur.times_seen === null || timesSeen > cur.times_seen)) cur.times_seen = timesSeen;
              if (extLink && !cur.ext_link) cur.ext_link = extLink;
            }
          };
          for (const p of rawPop) pushEntry(p?.image_url || p?.image || p?.images?.['736x']?.url || p?.images?.orig?.url || '', p);
          for (const img of collageImgs) pushEntry(img, null);
          return keys.slice(0, 9).map((dedupKey, idx) => {
            const meta = metaByKey.get(dedupKey) || {};
            const pinId = meta.pin_id || '';
            const hasDossier = Boolean(pinId && meta.has_dossier === true);
            const externalPinUrl = pinId ? ('https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/') : '';
            return {
              key: dedupKey,
              pin_id: pinId,
              resolved_pin_id: pinId || null,
              has_dossier: hasDossier,
              image_signature: meta.image_signature || '',
              times_seen: meta.times_seen ?? null,
              title: meta.title || (termLabel + ' #' + (idx + 1)),
              image_url: meta.hd_url,
              hd_url: meta.hd_url,
              pinterest_url: hasDossier
                ? ('/pin/' + encodeURIComponent(pinId))
                : (externalPinUrl || meta.ext_link || searchUrl)
            };
          });
        }`;
}
