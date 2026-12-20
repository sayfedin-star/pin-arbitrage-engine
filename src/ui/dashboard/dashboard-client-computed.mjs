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

        get filteredCompetitors() {
          let list = this.competitors || [];
          if (this.competitorFilter === 'surges') {
            list = list.filter(c => Number(c.delta_reach_24h ?? c.delta_24h ?? 0) > 0);
          } else if (this.competitorFilter === 'watchlisted') {
            list = list.filter(c => this.isCreatorWatchlisted(c.username));
          }

          if (this.competitorSearch) {
            const q = this.competitorSearch.toLowerCase().replace(/^@+/, '').trim();
            if (q) {
              list = list.filter(c => {
                const u = String(c.username || '').toLowerCase();
                const d = String(c.display_name || '').toLowerCase();
                const dom = this.extractCreatorDomain(c).toLowerCase();
                return u.includes(q) || d.includes(q) || dom.includes(q);
              });
            }
          }

          const sortMode = this.competitorSort || 'gain_24h_desc';
          const tieBreak = (a, b) => {
            const rDiff = (Number(b.monthly_reach) || 0) - (Number(a.monthly_reach) || 0);
            if (rDiff !== 0) return rDiff;
            return (Number(b.total_pins) || 0) - (Number(a.total_pins) || 0);
          };

          return [...list].sort((a, b) => {
            if (sortMode === 'gain_24h_desc') {
              const dA = Number(a.delta_reach_24h ?? a.delta_24h ?? 0);
              const dB = Number(b.delta_reach_24h ?? b.delta_24h ?? 0);
              return dB !== dA ? dB - dA : tieBreak(a, b);
            }
            if (sortMode === 'impressions_24h_desc') {
              const vA = Number(a.delta_views_24h ?? 0);
              const vB = Number(b.delta_views_24h ?? 0);
              return vB !== vA ? vB - vA : ((Number(b.profile_views) || 0) - (Number(a.profile_views) || 0));
            }
            if (sortMode === 'impressions_desc') {
              const vDiff = (Number(b.profile_views) || 0) - (Number(a.profile_views) || 0);
              return vDiff !== 0 ? vDiff : tieBreak(a, b);
            }
            if (sortMode === 'pins_desc') {
              return (Number(b.total_pins) || 0) - (Number(a.total_pins) || 0);
            }
            if (sortMode === 'boards_desc') {
              const bDiff = (Number(b.total_boards) || 0) - (Number(a.total_boards) || 0);
              return bDiff !== 0 ? bDiff : tieBreak(a, b);
            }
            if (sortMode === 'last_pin_desc') {
              const tA = a.last_pin_at ? Date.parse(a.last_pin_at) : NaN;
              const tB = b.last_pin_at ? Date.parse(b.last_pin_at) : NaN;
              const vA = Number.isFinite(tA) ? tA : -Infinity;
              const vB = Number.isFinite(tB) ? tB : -Infinity;
              return vB !== vA ? vB - vA : tieBreak(a, b);
            }
            return tieBreak(a, b);
          });
        },

        get totalCompetitorPages() {
          const list = this.filteredCompetitors || [];
          const size = this.competitorPageSize || 10;
          return Math.max(1, Math.ceil(list.length / size));
        },

        get paginatedCompetitors() {
          const list = this.filteredCompetitors || [];
          const size = this.competitorPageSize || 10;
          const page = Math.min(Math.max(1, this.competitorPage || 1), this.totalCompetitorPages);
          const start = (page - 1) * size;
          return list.slice(start, start + size);
        },

        get totalAudienceSum() {
          return (this.filteredCompetitors || []).reduce((acc, c) => acc + (Number(c.monthly_reach) || 0), 0);
        },

        get folderCompetitorTotals() {
          const isUnfiltered = !this.competitorSearch?.trim() && (!this.competitorFilter || this.competitorFilter === 'all');
          if (isUnfiltered && this.folderCompetitorTotalsData) {
            return this.folderCompetitorTotalsData;
          }
          const list = this.filteredCompetitors || [];
          if (!list.length) {
            return { combined_audience: 0, combined_impressions: 0, combined_pins: 0, total_creators: 0, delta_24h: 0, avg_pinning_cadence: 0 };
          }
          const combinedAudience = list.reduce((sum, c) => sum + (Number(c.monthly_reach) || 0), 0);
          const combinedImpressions = list.reduce((sum, c) => sum + (Number(c.profile_views) || 0), 0);
          const combinedPins = list.reduce((sum, c) => sum + (Number(c.total_pins) || 0), 0);
          const delta24h = list.reduce((sum, c) => sum + Number(c.delta_reach_24h ?? c.delta_24h ?? 0), 0);
          const cadenceRows = list.filter(c => Number(c.total_pins || 0) < 1000000 && (Number(c.pins_per_day || 0) > 0 || Number(c.pins_delta_7d || 0) > 0 || Number(c.delta_pins_24h || 0) > 0));
          const avgCadence = cadenceRows.length > 0
            ? Number((cadenceRows.reduce((sum, c) => sum + (c.pins_per_day != null ? Number(c.pins_per_day) : (Number(c.pins_delta_7d || 0) > 0 ? Number(c.pins_delta_7d) / 7 : Number(c.delta_pins_24h || 0))), 0) / cadenceRows.length).toFixed(1))
            : 0;
          return {
            combined_audience: combinedAudience,
            combined_impressions: combinedImpressions,
            combined_pins: combinedPins,
            total_creators: list.length,
            delta_24h: delta24h,
            avg_pinning_cadence: avgCadence
          };
        },

${getDashboardClientTrajectoryMembers()},

        get filteredAccountPins() {
          let list = this.activeCreatorAllPins || [];
          const minAge = this.pinFilterMinAge !== '' ? Number(this.pinFilterMinAge) : null;
          const maxAge = this.pinFilterMaxAge !== '' ? Number(this.pinFilterMaxAge) : null;
          const rawMinSaves = this.pinFilterMinSaves !== '' ? this.pinFilterMinSaves : (this.creatorAllPinMinSaves > 0 ? this.creatorAllPinMinSaves : '');
          const minSaves = rawMinSaves !== '' ? Number(rawMinSaves) : null;
          const minRepins = this.pinFilterMinRepins !== '' ? Number(this.pinFilterMinRepins) : null;
          const minVel = this.pinFilterMinVelocity !== '' ? Number(this.pinFilterMinVelocity) : null;
          const linkState = this.pinFilterLinkState || 'all';

          return list.filter(p => {
            if (minAge !== null && Number.isFinite(minAge) && (p.age_days == null || Number(p.age_days) < minAge)) return false;
            if (maxAge !== null && Number.isFinite(maxAge) && (p.age_days == null || Number(p.age_days) > maxAge)) return false;
            if (minSaves !== null && Number.isFinite(minSaves) && Number(p.saves ?? p.save_count ?? 0) < minSaves) return false;
            if (minRepins !== null && Number.isFinite(minRepins) && Number(p.repins ?? p.repin_count ?? 0) < minRepins) return false;
            if (minVel !== null && Number.isFinite(minVel) && Number(p.delta_saves_24h ?? p.velocity ?? 0) < minVel) return false;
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
            list = [...list].sort((a, b) => (Number(b.repins ?? b.repin_count) || 0) - (Number(a.repins ?? a.repin_count) || 0));
          } else if (this.boardPinsSort === 'velocity') {
            list = [...list].sort((a, b) => (Number(b.delta_saves_24h ?? b.velocity) || 0) - (Number(a.delta_saves_24h ?? a.velocity) || 0));
          } else if (this.boardPinsSort === 'newest') {
            list = [...list].sort((a, b) => new Date(b.created_at_pinterest || 0) - new Date(a.created_at_pinterest || 0));
          } else {
            list = [...list].sort((a, b) => (Number(b.saves ?? b.save_count) || 0) - (Number(a.saves ?? a.save_count) || 0));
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
          return pins.reduce((acc, p) => acc + (Number(p.saves ?? p.save_count) || 0), 0);
        }`;
}
