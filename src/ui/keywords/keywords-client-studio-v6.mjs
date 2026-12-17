/**
 * Keywords Client App — V6 SERP Studio Capabilities (< 420 LOC)
 *
 * Powers:
 * - Untruncated clickable `/ideas/<slug>/<id>/` taxonomy chain & Trends-prioritized leaf Search Volume
 * - Signed 7d/30d/1y Trends momentum badges
 * - Compact inline SERP Movement (`25/25`) & Dual-SERP telemetry
 * - Dual-SERP `Auth` / `Guest` / `Newborn` rank badges & `Guest Gems` (`guest_only` + `unresolved_guest_pins`)
 * - `Promoted Ads` tab (`GET /api/keywords/promoted`) with workspace-visible Dossier telemetry & Zero-404 links
 * - Official 9-Pin `/736x/` Popular Pins (`keyword_popular_pins_history` with Tier-2 `/pin/:id` links)
 */
export function getKeywordsClientStudioV6Members() {
  return `        get effectiveSerpTopN() {
          const raw = this.selectedKeyword?.target_pin_count
            ?? this.selectedKeywordDetails?.keyword?.target_pin_count
            ?? this.appSettings?.default_serp_top_n
            ?? 25;
          const n = Number(raw);
          return Number.isFinite(n) && n >= 5 ? Math.min(100, Math.round(n)) : 25;
        },

        isValidPinId(pinId) {
          return /^\\d{10,30}$/.test(String(pinId ?? '').trim());
        },

        hasSignedPct(val) {
          if (val === Infinity || (typeof val === 'string' && val.trim().toLowerCase() === 'infinity')) return true;
          return val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val));
        },

        signedPctBadgeClass(val) {
          if (!this.hasSignedPct(val)) return 'kw-p';
          if (val === Infinity || (typeof val === 'string' && val.trim().toLowerCase() === 'infinity')) return 'kw-em';
          const n = Number(val);
          if (n > 0) return 'kw-em';
          if (n < 0) return 'kw-rose';
          return 'kw-p';
        },

        _slugifyIdeaTerm(term) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.slugifyInterestTerm === 'function') {
            return window.PAE.slugifyInterestTerm(term);
          }
          return String(term || '')
            .replace(/\\u00B4+/g, '')
            .toLowerCase()
            .normalize('NFKD')
            .replace(/[\\u0300-\\u036f]+/g, '')
            .replace(/['\\u2019\\u2018\\u201B\\u02BC\`\\u00B4]+/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
        },

        _canonicalIdeaCrumbUrl(rawUrl, name, id) {
          const raw = String(rawUrl || '').trim();
          if (raw) {
            const expanded = raw.startsWith('/ideas/') ? ('https://www.pinterest.com' + raw) : raw;
            const safe = this.safeUrl(expanded);
            if (/^https?:\\/\\//i.test(safe)) return safe;
          }
          const slug = this._slugifyIdeaTerm(name);
          const idStr = String(id || '').trim();
          if (slug && /^\\d{4,30}$/.test(idStr)) {
            return 'https://www.pinterest.com/ideas/' + encodeURIComponent(slug) + '/' + idStr + '/';
          }
          return '';
        },

        get taxonomyBreadcrumbs() {
          const sources = [
            this.trendsData?.category_tree_links,
            this.selectedKeywordDetails?.taxonomy_chain,
            this.selectedKeywordDetails?.keyword?.taxonomy_chain,
            this.selectedKeywordDetails?.keyword?.seo_breadcrumbs,
            this.selectedKeyword?.taxonomy_chain,
            this.selectedKeyword?.seo_breadcrumbs,
            this.trendsData?.category_tree
          ];
          let rawList = [];
          for (const src of sources) {
            if (Array.isArray(src) && src.length > 0) {
              rawList = src;
              break;
            }
          }
          const out = [];
          const seen = new Set();
          for (const item of rawList) {
            if (typeof item === 'string') {
              const name = this.decodeText(item).trim();
              if (!name) continue;
              const k = name.toLowerCase();
              if (seen.has(k)) continue;
              seen.add(k);
              out.push({ name, url: '', id: null, search_volume: null });
              continue;
            }
            if (!item || typeof item !== 'object') continue;
            const rawName = String(item.name || item.label || item.title || '').trim();
            const name = this.decodeText(rawName).trim();
            if (!name) continue;
            const k = name.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            const idStr = String(item.id || item.interest_id || '').trim() || null;
            const url = this._canonicalIdeaCrumbUrl(item.url || item.idea_url || item.href || '', rawName, idStr);
            const rawVol = item.search_volume;
            const vol = (rawVol !== null && rawVol !== undefined && rawVol !== '' && Number.isFinite(Number(rawVol)))
              ? Math.max(0, Math.round(Number(rawVol)))
              : null;
            out.push({ name, url, id: idStr, search_volume: vol });
          }
          return out;
        },

        get leafSearchVolume() {
          const tExact = this.trendsData?.exact_volume;
          if (tExact !== null && tExact !== undefined && tExact !== '' && Number.isFinite(Number(tExact)) && Number(tExact) > 0) {
            return Math.round(Number(tExact));
          }
          const tEst = this.trendsData?.estimated_volume;
          if (tEst !== null && tEst !== undefined && tEst !== '' && Number.isFinite(Number(tEst)) && Number(tEst) > 0) {
            return Math.round(Number(tEst));
          }
          const chain = this.taxonomyBreadcrumbs;
          const leafCrumbVol = chain.length > 0 ? chain[chain.length - 1]?.search_volume : null;
          const candidates = [
            this.selectedKeywordDetails?.keyword?.search_volume,
            this.selectedKeyword?.search_volume,
            leafCrumbVol
          ];
          for (const c of candidates) {
            if (c !== null && c !== undefined && c !== '') {
              const n = Number(c);
              if (Number.isFinite(n) && n >= 0) return Math.round(n);
            }
          }
          return null;
        },

        get formattedLeafSearchVolume() {
          if (this.leafSearchVolume !== null) return this.formatNumber(this.leafSearchVolume);
          if (this.isTrendsLoading) return '...';
          return '—';
        },

        get serpMovementRatioLabel() {
          const s = this.dualSerpSummary;
          const authActiveCount = Number(s.dual || 0) + Number(s.authOnly || 0);
          return authActiveCount + '/' + this.effectiveSerpTopN;
        },

        get dualSerpSummary() {
          const srv = this.selectedKeywordDetails?.dual_serp_stats;
          const current = Array.isArray(this.selectedKeywordDetails?.current_pins)
            ? this.selectedKeywordDetails.current_pins
            : [];
          const unresolved = this.unresolvedGuestPins;
          if (srv && typeof srv === 'object') {
            const guestOnly = Number(srv.guest_only_count ?? 0);
            const guestUnres = Number(srv.guest_unresolved_total ?? unresolved.length);
            return {
              dual: Number(srv.dual_count ?? 0),
              authOnly: Number(srv.auth_only_count ?? 0),
              guestOnly,
              guestUnresolved: guestUnres,
              guestGemsTotal: guestOnly + guestUnres,
              promotedActive: Number(srv.promoted_active_count ?? this.promotedActiveCount ?? 0),
              promotedTotal: Number(srv.promoted_total_count ?? this.promotedTabCount ?? 0)
            };
          }
          let dual = 0;
          let authOnly = 0;
          let guestOnly = 0;
          for (const p of current) {
            const pres = this.getPinPresence(p);
            if (pres === 'dual') dual++;
            else if (pres === 'auth_only') authOnly++;
            else if (pres === 'guest_only') guestOnly++;
          }
          return {
            dual,
            authOnly,
            guestOnly,
            guestUnresolved: unresolved.length,
            guestGemsTotal: guestOnly + unresolved.length,
            promotedActive: this.promotedActiveCount,
            promotedTotal: this.promotedTabCount
          };
        },

        getPinPresence(pin) {
          if (!pin) return 'displaced';
          if (pin.is_newborn_only) return 'newborn';
          if (pin.is_displaced) return 'displaced';
          const raw = String(pin.serp_presence || '').trim().toLowerCase();
          if (raw === 'dual' || raw === 'auth_only' || raw === 'guest_only' || raw === 'guest_unresolved' || raw === 'displaced') {
            return raw;
          }
          const hasAuth = pin.rank_position !== null && pin.rank_position !== undefined && pin.rank_position !== '';
          const hasGuest = pin.guest_rank_position !== null && pin.guest_rank_position !== undefined && pin.guest_rank_position !== '';
          if (hasAuth && hasGuest) return 'dual';
          if (hasAuth) return 'auth_only';
          if (hasGuest) return 'guest_only';
          return 'displaced';
        },

        getPrimaryRankLabel(pin) {
          if (!pin) return '—';
          if (pin.is_newborn_only) return 'Newborn · ' + this.formatNewbornSurface(pin);
          if (pin.is_displaced) {
            const prev = pin.last_known_rank ?? pin.last_known_guest_rank ?? pin.rank_position;
            return prev != null ? ('Vault · Was #' + prev) : 'Vault';
          }
          if (pin.rank_position != null && pin.rank_position !== '') return 'Auth #' + pin.rank_position;
          if (pin.guest_rank_position != null && pin.guest_rank_position !== '') return 'Guest #' + pin.guest_rank_position;
          if (pin.last_known_rank != null || pin.last_known_guest_rank != null) {
            return 'Was #' + (pin.last_known_rank ?? pin.last_known_guest_rank);
          }
          return '—';
        },

        getPinRankMovement(pin) {
          if (!pin || pin.is_displaced || pin.is_newborn_only) return 0;
          if (pin.rank_position != null && pin.rank_position !== '') {
            if (pin.rank_movement != null) return Number(pin.rank_movement) || 0;
            if (pin.prev_rank_position != null) return Number(pin.prev_rank_position) - Number(pin.rank_position);
            return Number(pin.metadata?.rank_delta || 0);
          }
          if (pin.guest_rank_position != null && pin.guest_rank_position !== '') {
            if (pin.guest_rank_movement != null) return Number(pin.guest_rank_movement) || 0;
            if (pin.prev_guest_rank_position != null) return Number(pin.prev_guest_rank_position) - Number(pin.guest_rank_position);
          }
          return 0;
        },

        getEffectiveSortRank(pin) {
          if (!pin) return 99999;
          if (pin.is_newborn_only) return 9500;
          if (pin.is_displaced) {
            return 10000 + Number(pin.catalog_rank || pin.last_known_rank || pin.last_known_guest_rank || 999);
          }
          if (pin.rank_position != null && pin.rank_position !== '') return Number(pin.rank_position);
          if (pin.guest_rank_position != null && pin.guest_rank_position !== '') return Number(pin.guest_rank_position);
          return 9999;
        },

        get guestOnlyActivePins() {
          const active = Array.isArray(this.selectedKeywordDetails?.current_pins)
            ? this.selectedKeywordDetails.current_pins
            : [];
          return active.filter(p => this.getPinPresence(p) === 'guest_only');
        },

        get unresolvedGuestPins() {
          const list = this.selectedKeywordDetails?.unresolved_guest_pins;
          return Array.isArray(list) ? list : [];
        },

        get filteredUnresolvedGuestPins() {
          const list = this.unresolvedGuestPins;
          const q = (this.pinSearch || '').trim().toLowerCase();
          if (!q) return list;
          return list.filter(u => String(u.title || '').toLowerCase().includes(q)
            || String(u.clean_domain || u.domain || '').toLowerCase().includes(q)
            || String(u.creator_username || '').toLowerCase().includes(q)
            || String(u.board_name || '').toLowerCase().includes(q)
            || String(u.image_signature || '').toLowerCase().includes(q));
        },

        get guestGemPinsCount() {
          return this.guestOnlyActivePins.length + this.unresolvedGuestPins.length;
        },

        get promotedTabCount() {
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
          const raw = String(ad.internal_pin_href || '').trim();
          const base = raw.startsWith('/pin/') ? raw : ('/pin/' + encodeURIComponent(String(ad.pin_id).trim()));
          if (this.activeFolderId && !base.includes('folder_id=')) {
            return base + (base.includes('?') ? '&' : '?') + 'folder_id=' + encodeURIComponent(this.activeFolderId);
          }
          return base;
        },

        promotedAdExternalHref(ad) {
          if (!ad || typeof ad !== 'object') return '#';
          const cand = ad.external_href || ad.destination_url || (this.isValidPinId(ad.pin_id) ? ('https://www.pinterest.com/pin/' + encodeURIComponent(String(ad.pin_id).trim()) + '/') : '');
          return this.safeUrl(cand);
        },

        promotedAdPrimaryHref(ad) {
          return this.promotedAdHasDossier(ad) ? this.promotedAdInternalHref(ad) : this.promotedAdExternalHref(ad);
        },

        get filteredPromotedPins() {
          let list = Array.isArray(this.promotedPins) ? this.promotedPins : [];
          if (this.promotedActiveOnly) list = list.filter(a => Boolean(a.is_active_latest));
          const q = (this.promotedSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(a => String(a.title || '').toLowerCase().includes(q)
              || String(a.advertiser_name || '').toLowerCase().includes(q)
              || String(a.promoter_username || '').toLowerCase().includes(q)
              || String(a.clean_domain || a.domain || '').toLowerCase().includes(q)
              || String(a.pin_id || '').includes(q));
          }
          return list;
        },

        _resetPromotedState() {
          this.promotedPins = this._freezeRows([]);
          this.promotedTotal = 0;
          this.promotedActiveCount = 0;
          this.promotedLoadedForKeywordId = null;
          this.promotedError = '';
          this.promotedActiveOnly = false;
          this.promotedSearch = '';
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
            const qs = new URLSearchParams({ keyword_id: String(kwId) });
            if (wasActiveOnly) qs.set('active_only', 'true');
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/promoted?' + qs.toString()), opts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            const rows = Array.isArray(data?.promoted_pins) ? data.promoted_pins : [];
            this.promotedPins = this._freezeRows(rows);
            if (!wasActiveOnly) this.promotedTotal = Number(data?.total ?? rows.length);
            this.promotedActiveCount = Number(data?.active_count ?? rows.filter(r => r.is_active_latest).length);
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
          const rawPop = tdPop.length > 0 ? tdPop : kwPop;
          const collageImgs = Array.isArray(td?.collage_images) ? td.collage_images.filter(Boolean) : [];
          if (rawPop.length === 0 && collageImgs.length === 0) return [];
          const termLabel = this.decodeText(td?.term || this.selectedKeyword?.keyword || this.activeKeywordQuery || 'Popular Pin');
          const searchUrl = 'https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(termLabel);
          const metaByUrl = new Map();
          const urls = [];
          const seen = new Set();
          const pushEntry = (rawUrl, entry = null) => {
            if (!rawUrl || typeof rawUrl !== 'string') return;
            const hdUrl = this.safeImg(this.trendHdUrl(rawUrl)) || this.safeImg(rawUrl);
            if (!hdUrl) return;
            const candPid = String(entry?.resolved_pin_id || entry?.pin_id || '').trim();
            const validPid = this.isValidPinId(candPid) ? candPid : '';
            const sig = String(entry?.image_signature || '').trim().toLowerCase();
            if (entry && !metaByUrl.has(hdUrl)) metaByUrl.set(hdUrl, { pin_id: validPid, image_signature: sig, title: entry?.title || '' });
            else if (validPid && metaByUrl.has(hdUrl) && !metaByUrl.get(hdUrl).pin_id) metaByUrl.get(hdUrl).pin_id = validPid;
            if (!seen.has(hdUrl)) {
              seen.add(hdUrl);
              urls.push(hdUrl);
            }
          };
          for (const p of rawPop) pushEntry(p?.image_url || p?.image || p?.images?.['736x']?.url || p?.images?.orig?.url || '', p);
          for (const img of collageImgs) pushEntry(img, null);
          return urls.slice(0, 9).map((hdUrl, idx) => {
            const meta = metaByUrl.get(hdUrl) || {};
            const pinId = meta.pin_id || '';
            return {
              key: 'pop-' + idx + '-' + hdUrl,
              pin_id: pinId,
              resolved_pin_id: pinId || null,
              image_signature: meta.image_signature || '',
              title: meta.title || (termLabel + ' #' + (idx + 1)),
              image_url: hdUrl,
              hd_url: hdUrl,
              pinterest_url: pinId ? ('/pin/' + encodeURIComponent(pinId)) : searchUrl
            };
          });
        },

        inspectPopularPin(p) {
          if (!p) return;
          if (p.pin_id && this.isValidPinId(p.pin_id) && typeof window !== 'undefined') {
            window.location.href = this.getPinDossierUrl(p);
            return;
          }
          const safe = this.safeUrl(p.pinterest_url || '');
          if (typeof window !== 'undefined' && /^https?:\\/\\//i.test(safe) && typeof window.open === 'function') {
            window.open(safe, '_blank', 'noopener,noreferrer');
          }
        }`;
}
