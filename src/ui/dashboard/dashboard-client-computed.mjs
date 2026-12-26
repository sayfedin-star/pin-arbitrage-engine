/**
 * src/ui/dashboard/dashboard-client-computed.mjs
 *
 * Computed getters for Calm Creators Radar, Account Pins Filtering,
 * Boards Intelligence, and Board Detail views (composes Trajectory sub-module).
 * Strictly < 420 LOC.
 */
import { getDashboardClientTrajectoryMembers } from './dashboard-client-trajectory.mjs';

export function getDashboardClientComputedMembers() {
  return `        get externalUrlsCount() {
          return Number(
            this.creatorTopUrlsTotal ||
            this.activeCreatorDetail?.top_urls_count ||
            this.activeCreatorDetail?.domain_ecosystem?.ecosystem_unique_urls ||
            this.activeCreatorDetail?.domain_ecosystem?.official_urls ||
            0
          );
        },

        get activeCreatorVerifiedDomains() {
          const list = this.activeCreatorDetail?.verified_domains || this.activeCreatorDetail?.profile?.verified_domains || this.activeCreator?.verified_domains || [];
          return Array.isArray(list) ? list.filter(Boolean) : [];
        },

        get activeCreatorMeta() {
          const d = this.activeCreatorDetail || {};
          const p = d.profile || {};
          const c = this.activeCreator || {};
          const dom = d.primary_verified_domain || p.primary_verified_domain || p.website_domain || d.bio_domain || p.bio_domain || '';
          const isSharedOnly = (d.is_bio_shared_host === true || p.is_bio_shared_host === true) && !d.primary_verified_domain && !p.primary_verified_domain;
          return {
            domain: dom,
            website_url: p.website_url || d.website_url || c.website_url || (dom ? ('https://' + dom) : ''),
            verified_domain: (d.verified_domain === true || p.verified_domain === true || c.verified_domain === true) && !isSharedOnly,
            is_verified_merchant: d.is_verified_merchant === true || p.is_verified_merchant === true || c.is_verified_merchant === true,
            is_removed_404: d.is_removed_404 === true || p.is_removed_404 === true || c.is_removed_404 === true,
            removed_at: d.removed_at || p.removed_at || c.removed_at || null,
            at_reach_cap: this.isAtMetricCap(p.monthly_reach ?? c.monthly_reach, d.at_reach_cap === true || p.at_reach_cap === true || c.at_reach_cap === true),
            at_views_cap: this.isAtMetricCap(p.profile_views ?? c.profile_views, d.at_views_cap === true || p.at_views_cap === true || c.at_views_cap === true),
            last_pin_at: d.last_pin_at || p.last_pin_at || c.last_pin_at || null,
            oldest_board_at: d.oldest_board_at || p.oldest_board_at || null,
            oldest_indexed_pin_at: d.oldest_indexed_pin_at || p.oldest_indexed_pin_at || null,
            campaigns: Array.isArray(d.campaigns) ? d.campaigns : (Array.isArray(p.campaigns) ? p.campaigns : (Array.isArray(c.campaigns) ? c.campaigns : []))
          };
        },

        get curatorDomainPinsCount() {
          return Number(this.activeCreatorDetail?.curator_domain_pins_count ?? this.activeCreatorDetail?.profile?.curator_domain_pins_count ?? 0);
        },

        get creatorPinCoverageLabel() {
          const profileTotal = Number(this.activeCreatorDetail?.total_pins ?? this.activeCreatorDetail?.profile?.total_pins ?? this.activeCreator?.total_pins ?? 0);
          const indexedRaw = this.activeCreatorDetail?.indexed_public_pins_count ?? this.activeCreatorDetail?.profile?.indexed_public_pins_count ?? this.activeCreatorCatalogTotal;
          const indexedCount = Number(indexedRaw || 0);
          if (this.hasActiveCreatorFullSweep() || indexedCount > 0) {
            if (profileTotal > 0 && indexedCount > 0 && profileTotal !== indexedCount) {
              return this.formatNumber(profileTotal) + ' profile total · ' + this.formatNumber(indexedCount) + ' unique public pins indexed';
            }
            if (indexedCount > 0) return this.formatNumber(indexedCount) + ' unique public pins indexed';
          }
          return 'Profile total';
        },

        get competitorTotalCount() {
          const raw = Number(this.competitorTotal || 0);
          const loaded = Array.isArray(this.competitors) ? this.competitors.length : 0;
          return Number.isFinite(raw) && raw > 0 ? Math.max(Math.trunc(raw), loaded) : loaded;
        },

        get totalCompetitorPages() {
          const serverPages = Number(this.competitorTotalPages || 0);
          if (Number.isFinite(serverPages) && serverPages >= 1) {
            const size = Math.max(1, Number(this.competitorPageSize) || 10);
            return Math.max(Math.trunc(serverPages), Math.ceil(this.competitorTotalCount / size));
          }
          const size = Math.max(1, Number(this.competitorPageSize) || 10);
          return Math.max(1, Math.ceil(this.competitorTotalCount / size));
        },

        get paginatedCompetitors() {
          return Array.isArray(this.competitors) ? this.competitors : [];
        },

        get folderCompetitorTotals() {
          return this.folderCompetitorTotalsData || {
            combined_audience: 0,
            combined_impressions: 0,
            combined_pins: 0,
            total_creators: 0,
            delta_24h: 0,
            avg_pinning_cadence: 0
          };
        },

${getDashboardClientTrajectoryMembers()},

        _optFiniteNum(v) {
          if (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return null;
          const n = Number(v);
          return Number.isFinite(n) ? n : null;
        },

        _cmpDescNullsLast(va, vb) {
          if (va === null && vb === null) return 0;
          if (va === null) return 1;
          if (vb === null) return -1;
          return vb - va;
        },

        get filteredAccountPins() {
          let list = this.activeCreatorAllPins || [];
          const minAge = this._optFiniteNum(this.pinFilterMinAge);
          const maxAge = this._optFiniteNum(this.pinFilterMaxAge);
          const rawMinSaves = this._optFiniteNum(this.pinFilterMinSaves) !== null ? this.pinFilterMinSaves : (this.creatorAllPinMinSaves > 0 ? this.creatorAllPinMinSaves : '');
          const minSaves = this._optFiniteNum(rawMinSaves);
          const minRepins = this._optFiniteNum(this.pinFilterMinRepins);
          const minVel = this._optFiniteNum(this.pinFilterMinVelocity);
          const linkState = this.pinFilterLinkState || 'all';

          return list.filter(p => {
            const age = this._optFiniteNum(p.age_days);
            if (minAge !== null && (age === null || age < minAge)) return false;
            if (maxAge !== null && (age === null || age > maxAge)) return false;
            const saves = this._optFiniteNum(p.saves ?? p.save_count);
            if (minSaves !== null && (saves === null || saves < minSaves)) return false;
            const repins = this._optFiniteNum(p.repins ?? p.repin_count);
            if (minRepins !== null && (repins === null || repins < minRepins)) return false;
            const vel = this._optFiniteNum(p.delta_saves_24h ?? p.velocity);
            if (minVel !== null && (vel === null || vel < minVel)) return false;
            const hasLink = Boolean(p.destination_url && !p.is_linkless);
            if (linkState === 'linked' && !hasLink) return false;
            if (linkState === 'linkless' && hasLink) return false;
            return true;
          });
        },

        get filteredCreatorBoards() {
          let list = this.activeCreatorBoards || [];
          if (this.creatorBoardSearch) {
            const q = this.creatorBoardSearch.toLowerCase().trim();
            list = list.filter(b =>
              (b.name && b.name.toLowerCase().includes(q)) ||
              (b.description && b.description.toLowerCase().includes(q))
            );
          }
          return list;
        },

        get creatorBoardsTotalPages() {
          const sz = Math.max(1, Number(this.creatorBoardPageSize) || 10);
          return Math.max(1, Math.ceil((this.filteredCreatorBoards.length || 0) / sz));
        },

        get paginatedCreatorBoards() {
          const list = this.filteredCreatorBoards;
          const sz = Math.max(1, Number(this.creatorBoardPageSize) || 10);
          const page = Math.min(Math.max(1, Number(this.creatorBoardPage) || 1), this.creatorBoardsTotalPages);
          const start = (page - 1) * sz;
          return list.slice(start, start + sz);
        },

        get filteredBoardPins() {
          let list = this.boardPins || [];
          if (this._boardPinsServerPaged) return list;
          if (this.boardPinsFilter === 'qualified') list = list.filter(p => p.is_qualified);
          else if (this.boardPinsFilter === 'product') list = list.filter(p => p.is_product);
          if (this.boardPinsSearch) {
            const q = this.boardPinsSearch.toLowerCase().trim();
            list = list.filter(p =>
              (p.title && p.title.toLowerCase().includes(q)) ||
              (p.description && p.description.toLowerCase().includes(q)) ||
              (p.domain && p.domain.toLowerCase().includes(q)) ||
              (p.link_domain && p.link_domain.toLowerCase().includes(q))
            );
          }
          if (this.boardPinsSort === 'repins_desc') {
            list = [...list].sort((a, b) => this._cmpDescNullsLast(this._optFiniteNum(a.repins ?? a.repin_count), this._optFiniteNum(b.repins ?? b.repin_count)));
          } else if (this.boardPinsSort === 'velocity') {
            list = [...list].sort((a, b) => this._cmpDescNullsLast(this._optFiniteNum(a.delta_saves_24h ?? a.velocity), this._optFiniteNum(b.delta_saves_24h ?? b.velocity)));
          } else if (this.boardPinsSort === 'newest') {
            list = [...list].sort((a, b) => {
              const ta = a.created_at_pinterest ? Date.parse(a.created_at_pinterest) : NaN;
              const tb = b.created_at_pinterest ? Date.parse(b.created_at_pinterest) : NaN;
              return this._cmpDescNullsLast(Number.isFinite(ta) ? ta : null, Number.isFinite(tb) ? tb : null);
            });
          } else {
            list = [...list].sort((a, b) => this._cmpDescNullsLast(this._optFiniteNum(a.saves ?? a.save_count), this._optFiniteNum(b.saves ?? b.save_count)));
          }
          return list;
        },

        get paginatedBoardPins() {
          if (this._boardPinsServerPaged) return this.boardPins || [];
          const list = this.filteredBoardPins;
          const sz = this.boardPinsPageSize || 10;
          const start = (this.boardPinsPage - 1) * sz;
          return list.slice(start, start + sz);
        },

        get boardProductPinsCount() {
          if (this.boardPinsKpis && this.boardPinsKpis.product_pins_count != null) {
            return Number(this.boardPinsKpis.product_pins_count);
          }
          return (this.boardPins || []).filter(p => p.is_product).length;
        },

        get boardWinningPinsCount() {
          if (this.boardPinsKpis && this.boardPinsKpis.winning_pins_count != null) {
            return Number(this.boardPinsKpis.winning_pins_count);
          }
          return (this.boardPins || []).filter(p => p.is_qualified).length;
        },

        get boardPinsTotalPages() {
          if (this._boardPinsServerPaged) {
            return Math.max(1, Number(this.boardPinsTotalPagesServer || Math.ceil((Number(this.boardPinsTotal || 0)) / (this.boardPinsPageSize || 10))));
          }
          return Math.max(1, Math.ceil((this.filteredBoardPins.length || 0) / (this.boardPinsPageSize || 10)));
        },

        get boardTotalSaves() {
          if (typeof this.hasActiveCreatorFullSweep === 'function' && !this.hasActiveCreatorFullSweep()) {
            return null;
          }
          if (this.boardPinsKpis && this.boardPinsKpis.total_saves != null) {
            return Number(this.boardPinsKpis.total_saves);
          }
          if (this.activeBoard && this.activeBoard.last_swept_at && this.activeBoard.total_saves != null) {
            return Number(this.activeBoard.total_saves);
          }
          const pins = this.boardPins || [];
          if (pins.length === 0) return null;
          let sum = 0;
          let hasMeasured = false;
          for (const p of pins) {
            const s = this._optFiniteNum(p.saves ?? p.save_count);
            if (s !== null) { sum += s; hasMeasured = true; }
          }
          return hasMeasured ? sum : null;
        }`;
}
