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
import { getKeywordsClientPromotedMembers } from './keywords-client-promoted.mjs';

export function getKeywordsClientStudioV6Members() {
  return `        get effectiveSerpTopN() {
          const raw = this.selectedKeyword?.target_pin_count
            ?? this.selectedKeywordDetails?.keyword?.target_pin_count
            ?? this.appSettings?.default_serp_top_n
            ?? 25;
          const n = Number(raw);
          return Number.isFinite(n) && n >= 5 ? Math.min(50, Math.round(n)) : 25;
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

        get taxonomyEmptyStateLabel() {
          const detKw = this.selectedKeywordDetails?.keyword || {};
          const selKw = this.selectedKeyword || {};
          const status = String(detKw.taxonomy_status || selKw.taxonomy_status || '').trim().toLowerCase();
          const hasInterestId = Boolean(detKw.interest_id || selKw.interest_id || this.trendsData?.annotation_id);
          if (status === 'mapped' || hasInterestId) return 'Mapped · Root Interest';
          const checkedAt = detKw.taxonomy_checked_at ?? selKw.taxonomy_checked_at ?? null;
          if (status === 'unmapped' || checkedAt != null) return 'Unmapped';
          return 'Taxonomy pending sync';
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
              if (Number.isFinite(n) && n > 0) return Math.round(n);
            }
          }
          return null;
        },

        get formattedLeafSearchVolume() {
          const v = this.leafSearchVolume;
          if (v !== null && v > 0) {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatKeywordSearchVolume === 'function') {
              const fmt = window.PAE.formatKeywordSearchVolume(v);
              return fmt && fmt !== '0' ? fmt : '—';
            }
            return this.formatNumber(v);
          }
          if (this.isTrendsLoading) return '...';
          return '—';
        },

        get authMovementStats() {
          const am = this.selectedKeywordDetails?.auth_movement;
          const st = this.selectedKeywordDetails?.stats;
          const s = this.dualSerpSummary;
          const authActive = Number(am?.auth_active_count ?? st?.auth_active_count ?? (Number(s.dual || 0) + Number(s.authOnly || 0)));
          return {
            climbed: Number(am?.climbed ?? st?.climbed ?? 0),
            dropped: Number(am?.dropped ?? st?.dropped ?? 0),
            stable: Number(am?.stable ?? st?.stable ?? 0),
            new_entries: Number(am?.new_entries ?? st?.new_entries ?? 0),
            auth_active_count: authActive
          };
        },

        get serpMovementRatioLabel() {
          return this.authMovementStats.auth_active_count + '/' + this.effectiveSerpTopN;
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
              grace: Number(srv.grace_count ?? 0),
              guestUnresolved: guestUnres,
              guestGemsTotal: guestOnly + guestUnres,
              promotedActive: Number(srv.promoted_active_count ?? this.promotedActiveCount ?? 0),
              promotedTotal: Number(srv.promoted_total_count ?? this.promotedTabCount ?? 0)
            };
          }
          let dual = 0;
          let authOnly = 0;
          let guestOnly = 0;
          let grace = 0;
          for (const p of current) {
            const pres = this.getPinPresence(p);
            if (pres === 'dual') dual++;
            else if (pres === 'auth_only') authOnly++;
            else if (pres === 'guest_only') guestOnly++;
            else if (pres === 'grace') grace++;
          }
          return {
            dual,
            authOnly,
            guestOnly,
            grace,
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
          if (raw === 'dual' || raw === 'auth_only' || raw === 'guest_only' || raw === 'guest_unresolved' || raw === 'grace' || raw === 'displaced') {
            return raw;
          }
          const hasAuth = pin.rank_position !== null && pin.rank_position !== undefined && pin.rank_position !== '';
          const hasGuest = pin.guest_rank_position !== null && pin.guest_rank_position !== undefined && pin.guest_rank_position !== '';
          if (hasAuth && hasGuest) return 'dual';
          if (hasAuth) return 'auth_only';
          if (hasGuest) return 'guest_only';
          return pin.is_displaced === false ? 'grace' : 'displaced';
        },

        isPinInGrace(pin) {
          if (!pin || pin.is_displaced || pin.is_newborn_only) return false;
          if (this.getPinPresence(pin) === 'grace') return true;
          return Boolean(pin.is_unresolved_guest && (pin.guest_rank_position === null || pin.guest_rank_position === undefined || pin.guest_rank_position === ''));
        },

        getGraceLabel(pin) {
          const isPos = (v) => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 1;
          const lastRank = isPos(pin?.last_known_rank)
            ? Number(pin.last_known_rank)
            : (isPos(pin?.last_known_guest_rank) ? Number(pin.last_known_guest_rank) : null);
          return lastRank != null ? ('Holding · Last #' + lastRank) : 'Holding';
        },

        getVaultLabel(pin, kind) {
          const isPos = (v) => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 1;
          const hasA = isPos(pin?.last_known_rank);
          const hasG = isPos(pin?.last_known_guest_rank);
          if (kind === 'origin') {
            const raw = pin?.displaced_origin;
            const origin = (raw === 'dual' || raw === 'auth_only' || raw === 'guest_only')
              ? raw
              : (pin?.is_unresolved_guest ? 'guest_only' : (hasA && hasG ? 'dual' : (hasA ? 'auth_only' : (hasG ? 'guest_only' : null))));
            return origin ? 'Vault · ' + ({ dual: 'Dual', auth_only: 'Auth', guest_only: 'Guest' }[origin]) : 'Vault';
          }
          if (!hasA && !hasG) return '';
          return 'Was ' + [hasA ? 'Auth #' + Number(pin.last_known_rank) : '', hasG ? 'Guest #' + Number(pin.last_known_guest_rank) : ''].filter(Boolean).join(' · ');
        },

        getPrimaryRankLabel(pin) {
          if (!pin) return '—';
          if (pin.is_newborn_only) return 'Newborn · ' + this.formatNewbornSurface(pin);
          if (pin.is_displaced) {
            return [this.getVaultLabel(pin, 'origin'), this.getVaultLabel(pin)].filter(Boolean).join(' · ');
          }
          if (this.isPinInGrace(pin)) return this.getGraceLabel(pin);
          if (pin.rank_position != null && pin.rank_position !== '') return 'Auth #' + pin.rank_position;
          if (pin.guest_rank_position != null && pin.guest_rank_position !== '') return 'Guest #' + pin.guest_rank_position;
          return this.getVaultLabel(pin) || '—';
        },

        getPinRankMovement(pin) {
          if (!pin || pin.is_displaced || pin.is_newborn_only || this.isPinInGrace(pin)) return 0;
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
            const pos = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number(v) >= 1 ? Number(v) : 999);
            return 10000 + Math.min(pos(pin.last_known_rank), pos(pin.last_known_guest_rank));
          }
          if (this.isPinInGrace(pin)) {
            const pos = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number(v) >= 1 ? Number(v) : 999);
            return 5000 + Math.min(pos(pin.last_known_rank), pos(pin.last_known_guest_rank));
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

        get guestGemPinsCount() {
          const srv = this.selectedKeywordDetails?.scope_counts;
          if (srv && srv.guest_gems != null && Number.isFinite(Number(srv.guest_gems))) return Number(srv.guest_gems);
          if (Array.isArray(this._cachedOrganicCombinedPins) && this._cachedOrganicCombinedPins.length > 0) {
            return this._cachedOrganicCombinedPins.filter(p => {
              const pres = this.getPinPresence(p);
              return !p.is_displaced && (pres === 'guest_only' || pres === 'guest_unresolved');
            }).length;
          }
          return this.guestOnlyActivePins.length + this.unresolvedGuestPins.length;
        },

${getKeywordsClientPromotedMembers()}`;
}
