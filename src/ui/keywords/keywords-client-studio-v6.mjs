/**
 * Keywords Client App — V5.1/V6 SERP Studio Capabilities (< 380 LOC)
 *
 * Powers:
 * - Untruncated clickable `/ideas/<slug>/<id>/` taxonomy chain & leaf Search Volume (`—` when null)
 * - Compact inline SERP Movement (`25/25`) & Dual-SERP telemetry
 * - Dual-SERP `Auth` / `Guest` rank badges, `Guest Gems` (`guest_only` + `unresolved_guest_pins`)
 * - `Promoted Ads` tab (`GET /api/keywords/promoted`)
 * - SERP Matrix `Columns` picker (`board: false`, `comments: false` default)
 * - Floating hover full-image preview & `#Annotation` `+N` overflow popover
 * - Hybrid Visual Lens `Launch Related Pins Graph` (`POST /api/pins/:pin_id/related-pins/crawl`)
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

        _slugifyIdeaTerm(term) {
          return String(term || '')
            .trim()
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
            this.selectedKeywordDetails?.taxonomy_chain,
            this.selectedKeywordDetails?.keyword?.taxonomy_chain,
            this.selectedKeywordDetails?.keyword?.seo_breadcrumbs,
            this.selectedKeyword?.taxonomy_chain,
            this.selectedKeyword?.seo_breadcrumbs,
            this.trendsData?.category_tree_links,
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
            const name = this.decodeText(item.name || item.label || item.title || '').trim();
            if (!name) continue;
            const k = name.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            const idStr = String(item.id || item.interest_id || '').trim() || null;
            const url = this._canonicalIdeaCrumbUrl(item.url || item.idea_url || item.href || '', name, idStr);
            const rawVol = item.search_volume;
            const vol = (rawVol !== null && rawVol !== undefined && rawVol !== '' && Number.isFinite(Number(rawVol)))
              ? Math.max(0, Math.round(Number(rawVol)))
              : null;
            out.push({ name, url, id: idStr, search_volume: vol });
          }
          return out;
        },

        get leafSearchVolume() {
          const chain = this.taxonomyBreadcrumbs;
          const leafCrumbVol = chain.length > 0 ? chain[chain.length - 1]?.search_volume : null;
          const candidates = [
            this.selectedKeywordDetails?.keyword?.search_volume,
            this.selectedKeyword?.search_volume,
            leafCrumbVol,
            this.trendsData?.exact_volume,
            this.trendsData?.estimated_volume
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
          if (pin.is_displaced) {
            const prev = pin.last_known_rank ?? pin.last_known_guest_rank ?? pin.rank_position;
            return prev != null ? ('Vault · Was #' + prev) : 'Vault';
          }
          if (pin.rank_position != null && pin.rank_position !== '') {
            return 'Auth #' + pin.rank_position;
          }
          if (pin.guest_rank_position != null && pin.guest_rank_position !== '') {
            return 'Guest #' + pin.guest_rank_position;
          }
          if (pin.last_known_rank != null || pin.last_known_guest_rank != null) {
            return 'Was #' + (pin.last_known_rank ?? pin.last_known_guest_rank);
          }
          return '—';
        },

        getPinRankMovement(pin) {
          if (!pin || pin.is_displaced) return 0;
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
          return list.filter(u => {
            return String(u.title || '').toLowerCase().includes(q)
              || String(u.clean_domain || u.domain || '').toLowerCase().includes(q)
              || String(u.creator_username || '').toLowerCase().includes(q)
              || String(u.board_name || '').toLowerCase().includes(q)
              || String(u.image_signature || '').toLowerCase().includes(q);
          });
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

        get filteredPromotedPins() {
          let list = Array.isArray(this.promotedPins) ? this.promotedPins : [];
          if (this.promotedActiveOnly) {
            list = list.filter(a => Boolean(a.is_active_latest));
          }
          const q = (this.promotedSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(a => {
              return String(a.title || '').toLowerCase().includes(q)
                || String(a.advertiser_name || '').toLowerCase().includes(q)
                || String(a.promoter_username || '').toLowerCase().includes(q)
                || String(a.clean_domain || a.domain || '').toLowerCase().includes(q)
                || String(a.pin_id || '').includes(q);
            });
          }
          return list;
        },

        _resetPromotedState() {
          this.promotedPins = [];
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
            this.promotedPins = rows;
            if (!wasActiveOnly) {
              this.promotedTotal = Number(data?.total ?? rows.length);
            }
            this.promotedActiveCount = Number(data?.active_count ?? rows.filter(r => r.is_active_latest).length);
            this.promotedLoadedForKeywordId = kwId;
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.promotedError = err.message || 'Failed to load promoted ads.';
          } finally {
            if (req.isCurrent()) {
              this.isPromotedLoading = false;
            }
          }
        },

        get effectivePopularPins() {
          const td = this.trendsData;
          if (!td || typeof td !== 'object') return [];
          const rawPins = (Array.isArray(td.popular_pins) && td.popular_pins.length > 0)
            ? td.popular_pins
            : (Array.isArray(td.effective_popular_pins) && td.effective_popular_pins.length > 0 ? td.effective_popular_pins : []);
          const termLabel = this.decodeText(td.term || this.selectedKeyword?.keyword || this.activeKeywordQuery || 'Popular Pin');
          const fallbackSearchUrl = 'https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(termLabel);
          if (rawPins.length > 0) {
            return rawPins.map((p, idx) => {
              const rawId = String(p?.pin_id ?? p?.id ?? '').trim();
              const pinId = /^\\d{5,30}$/.test(rawId) ? rawId : '';
              const imgRaw = p?.image_url || p?.image || p?.images?.['736x']?.url || p?.images?.orig?.url || '';
              const hdRaw = this.trendHdUrl(imgRaw);
              const hdUrl = this.safeImg(hdRaw) || this.safeImg(imgRaw);
              const imgUrl = this.safeImg(imgRaw) || hdUrl;
              const rawSaves = p?.saves ?? p?.save_count ?? p?.aggregated_pin_data?.aggregated_stats?.saves ?? null;
              const saves = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves))) ? Number(rawSaves) : null;
              const linkRaw = p?.pinterest_url || p?.link || (pinId ? ('https://www.pinterest.com/pin/' + pinId + '/') : fallbackSearchUrl);
              return {
                key: pinId || ('pop-' + idx + '-' + hdUrl),
                pin_id: pinId,
                title: this.decodeText(p?.title || p?.grid_title || (termLabel + ' #' + (idx + 1))),
                image_url: imgUrl,
                hd_url: hdUrl,
                domain: String(p?.clean_domain || p?.domain || '').trim(),
                creator: this.decodeText(p?.creator || p?.pinner?.full_name || p?.pinner?.username || ''),
                saves,
                repin_count: p?.repin_count ?? null,
                pinterest_url: this.safeUrl(linkRaw)
              };
            }).filter(item => item.image_url || item.hd_url || item.pin_id);
          }
          const imgs = Array.isArray(td.collage_images) ? td.collage_images.filter(Boolean) : [];
          return imgs.map((imgRaw, idx) => {
            const hdRaw = this.trendHdUrl(imgRaw);
            const hdUrl = this.safeImg(hdRaw) || this.safeImg(imgRaw);
            return {
              key: 'col-' + idx + '-' + hdUrl,
              pin_id: '',
              title: termLabel + ' #' + (idx + 1),
              image_url: hdUrl,
              hd_url: hdUrl,
              domain: '',
              creator: '',
              saves: null,
              repin_count: null,
              pinterest_url: fallbackSearchUrl
            };
          }).filter(item => item.image_url || item.hd_url);
        },

        inspectPopularPin(p) {
          if (!p) return;
          if (p.pin_id && /^\\d{5,30}$/.test(String(p.pin_id))) {
            this.openPinInspector({
              pin_id: p.pin_id,
              title: p.title,
              image_url: p.hd_url || p.image_url,
              domain: p.domain,
              save_count: p.saves,
              repin_count: p.repin_count
            });
            return;
          }
          const safe = this.safeUrl(p.pinterest_url || p.hd_url || '');
          if (typeof window !== 'undefined' && /^https?:\\/\\//i.test(safe) && typeof window.open === 'function') {
            window.open(safe, '_blank', 'noopener,noreferrer');
          }
        }`;
}
