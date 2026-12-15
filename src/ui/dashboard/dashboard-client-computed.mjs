/**
 * src/ui/dashboard/dashboard-client-computed.mjs
 *
 * Computed getters for Calm Creators Radar, Account Studio Trajectory Spline
 * (Slate Monochrome), MoM Comparison, Account Pins Filtering, Boards Intelligence,
 * and Board Detail views. Strictly < 450 LOC.
 */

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
            last_pin_at: d.last_pin_at || p.last_pin_at || p.last_pin_date || null,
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
            return tieBreak(a, b);
          });
        },

        get totalCompetitorPages() {
          const list = this.filteredCompetitors || [];
          const size = this.competitorPageSize || 50;
          return Math.max(1, Math.ceil(list.length / size));
        },

        get paginatedCompetitors() {
          const list = this.filteredCompetitors || [];
          const size = this.competitorPageSize || 50;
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

        get availableCreatorMonths() {
          const set = new Set();
          for (const s of (this.activeCreatorSnapshots || [])) {
            const d = s.recorded_date || s.created_at;
            if (d) {
              const dt = new Date(d);
              if (!Number.isNaN(dt.getTime())) {
                set.add(dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0'));
              }
            }
          }
          return Array.from(set).sort().reverse();
        },

        get filteredCreatorSnapshots() {
          const snaps = this.activeCreatorSnapshots || [];
          if (!snaps.length) return [];
          const now = Date.now();
          let filtered = [...snaps].sort((a, b) => new Date(a.recorded_date || a.created_at) - new Date(b.recorded_date || b.created_at));
          if (this.creatorTimeRange === '7D') {
            filtered = filtered.filter(s => now - new Date(s.recorded_date || s.created_at).getTime() <= 7 * 86400000);
          } else if (this.creatorTimeRange === '30D') {
            filtered = filtered.filter(s => now - new Date(s.recorded_date || s.created_at).getTime() <= 30 * 86400000);
          } else if (this.creatorTimeRange === '90D') {
            filtered = filtered.filter(s => now - new Date(s.recorded_date || s.created_at).getTime() <= 90 * 86400000);
          } else if (this.creatorTimeRange === 'YTD') {
            const yr = new Date(new Date().getFullYear(), 0, 1).getTime();
            filtered = filtered.filter(s => new Date(s.recorded_date || s.created_at).getTime() >= yr);
          }
          if (this.creatorSelectedMonth !== 'all') {
            filtered = filtered.filter(s => {
              const d = new Date(s.recorded_date || s.created_at);
              return (d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')) === this.creatorSelectedMonth;
            });
          }
          return filtered;
        },

        get creatorMoMStats() {
          const snaps = this.activeCreatorSnapshots || [];
          const months = this.availableCreatorMonths;
          const targetMonth = this.creatorMoMTargetMonth || (months[0] || '');
          const baseMonth = this.creatorMoMBaseMonth || (months.length > 1 ? months[1] : (months[0] || ''));

          const getMonthAgg = (m) => {
            if (!m) return null;
            const filtered = snaps.filter(s => {
              const d = new Date(s.recorded_date || s.created_at);
              if (Number.isNaN(d.getTime())) return false;
              return (d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')) === m;
            }).sort((a, b) => new Date(a.recorded_date || a.created_at).getTime() - new Date(b.recorded_date || b.created_at).getTime());
            if (!filtered.length) return null;
            const last = filtered[filtered.length - 1];
            return {
              reach: Number(last.monthly_reach || 0),
              views: Number(last.profile_views || 0),
              followers: Number(last.follower_count || 0),
              pins: Number(last.total_pins || 0)
            };
          };

          const aggA = getMonthAgg(baseMonth);
          const aggB = getMonthAgg(targetMonth);
          const calc = (key) => {
            if (!aggA || !aggB) return { diff: 0, pct: 0, atCap: false };
            const vA = aggA[key] || 0;
            const vB = aggB[key] || 0;
            const atCap = (key === 'reach' || key === 'views') && (this.isAtMetricCap(vA) || this.isAtMetricCap(vB));
            if (atCap) return { diff: 0, pct: 0, atCap: true };
            const diff = vB - vA;
            const pct = vA > 0 ? Number(((diff / vA) * 100).toFixed(1)) : 0;
            return { diff, pct, atCap: false };
          };
          return { reach: calc('reach'), views: calc('views'), followers: calc('followers'), pins: calc('pins') };
        },

        get creatorSnapshotsWithDeltas() {
          const list = [...(this.activeCreatorSnapshots || [])].sort((a, b) => new Date(a.recorded_date || a.created_at || 0) - new Date(b.recorded_date || b.created_at || 0));
          return list.map((s, idx) => {
            const prev = idx > 0 ? list[idx - 1] : null;
            const reachCap = this.isAtMetricCap(s.monthly_reach, s.at_reach_cap) || Boolean(prev && this.isAtMetricCap(prev.monthly_reach, prev.at_reach_cap));
            const viewsCap = this.isAtMetricCap(s.profile_views, s.at_views_cap) || Boolean(prev && this.isAtMetricCap(prev.profile_views, prev.at_views_cap));
            return {
              ...s,
              reach_at_cap: reachCap,
              views_at_cap: viewsCap,
              delta_pins: prev ? (Number(s.total_pins || 0) - Number(prev.total_pins || 0)) : null,
              delta_reach: (prev && !reachCap) ? (Number(s.monthly_reach || 0) - Number(prev.monthly_reach || 0)) : null,
              delta_views: (prev && !viewsCap) ? (Number(s.profile_views || 0) - Number(prev.profile_views || 0)) : null
            };
          });
        },

        get filteredCreatorSnapshotRows() {
          let list = [...this.creatorSnapshotsWithDeltas];
          if (this.creatorSelectedMonth !== 'all') {
            list = list.filter(s => {
              const d = new Date(s.recorded_date || s.created_at);
              return (d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')) === this.creatorSelectedMonth;
            });
          }
          return list.reverse();
        },

        get creatorSnapshotsTotalPages() {
          const sz = Math.max(1, Number(this.creatorSnapTimeframe) || 10);
          return Math.max(1, Math.ceil((this.filteredCreatorSnapshotRows.length || 0) / sz));
        },

        get paginatedCreatorSnapshots() {
          const list = this.filteredCreatorSnapshotRows;
          const sz = Math.max(1, Number(this.creatorSnapTimeframe) || 10);
          const page = Math.min(Math.max(1, Number(this.creatorSnapPage) || 1), this.creatorSnapshotsTotalPages);
          const start = (page - 1) * sz;
          return list.slice(start, start + sz);
        },

        get creatorSnapshotsNetChange() {
          const slice = this.paginatedCreatorSnapshots;
          if (!slice || slice.length < 2) {
            return { reach: '—', views: '—', pins: '—' };
          }
          const latest = slice[0];
          const earliest = slice[slice.length - 1];
          const reachAtCap = this.isAtMetricCap(latest.monthly_reach, latest.at_reach_cap) || this.isAtMetricCap(earliest.monthly_reach, earliest.at_reach_cap);
          const viewsAtCap = this.isAtMetricCap(latest.profile_views, latest.at_views_cap) || this.isAtMetricCap(earliest.profile_views, earliest.at_views_cap);
          const reachDiff = Number(latest.monthly_reach || 0) - Number(earliest.monthly_reach || 0);
          const viewsDiff = Number(latest.profile_views || 0) - Number(earliest.profile_views || 0);
          const pinsDiff = Number(latest.total_pins || 0) - Number(earliest.total_pins || 0);
          return {
            reach: (reachAtCap || reachDiff === 0) ? '—' : this.formatDelta(reachDiff),
            views: (viewsAtCap || viewsDiff === 0) ? '—' : this.formatDelta(viewsDiff),
            pins: pinsDiff === 0 ? '—' : this.formatDelta(pinsDiff)
          };
        },

        get creatorChartData() {
          const snaps = this.filteredCreatorSnapshots;
          const strokeMono = this.isDark ? '#e2e8f0' : '#0f172a';
          if (!snaps || !snaps.length) {
            return { min: 0, max: 0, latest: 0, points: [], strokePath: '', areaPath: '', strokeColor: strokeMono, dual: false, pointsA: [], pointsB: [], strokePathA: '', strokePathB: '', areaPathA: '' };
          }
          const width = 800;
          const height = 220;
          const padL = 50;
          const padR = 30;
          const padT = 20;
          const padB = 40;
          const cW = width - padL - padR;
          const cH = height - padT - padB;
          const finiteNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
          const buildSpline = (pts) => {
            if (pts.length <= 1) return pts.length === 1 ? 'M ' + pts[0].x + ' ' + pts[0].y + ' L ' + (pts[0].x + 1) + ' ' + pts[0].y : '';
            let d = 'M ' + pts[0].x + ' ' + pts[0].y;
            for (let i = 0; i < pts.length - 1; i++) {
              const p0 = pts[i];
              const p1 = pts[i + 1];
              const mx = Number(((p0.x + p1.x) / 2).toFixed(2));
              d += ' C ' + mx + ' ' + p0.y + ', ' + mx + ' ' + p1.y + ', ' + p1.x + ' ' + p1.y;
            }
            return d;
          };
          const mapSeries = (vals, minVal, rangeVal) => snaps.map((s, idx) => {
            const rawX = padL + (snaps.length === 1 ? cW / 2 : (idx / Math.max(1, snaps.length - 1)) * cW);
            const rawY = padT + cH - ((vals[idx] - minVal) / rangeVal) * cH;
            const dt = new Date(s.recorded_date || s.created_at);
            const label = !Number.isNaN(dt.getTime()) ? dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'Day ' + (idx + 1);
            return { x: Number(rawX.toFixed(2)), y: Number(rawY.toFixed(2)), val: vals[idx], label };
          });

          if (this.creatorChartMode === 'dual') {
            const valsReach = snaps.map(s => finiteNum(s.monthly_reach));
            const valsViews = snaps.map(s => finiteNum(s.profile_views));
            const allVals = [...valsReach, ...valsViews];
            const min = Math.min(...allVals);
            const max = Math.max(...allVals);
            const range = (max - min) || 1;
            const ptsReach = mapSeries(valsReach, min, range);
            const ptsViews = mapSeries(valsViews, min, range);
            const strokeReach = buildSpline(ptsReach);
            const strokeViews = buildSpline(ptsViews);
            const lastPt = ptsReach[ptsReach.length - 1] || { x: padL + cW, y: padT + cH };
            const firstPt = ptsReach[0] || { x: padL, y: padT + cH };
            const areaReach = strokeReach ? (strokeReach + ' L ' + lastPt.x + ' ' + (padT + cH) + ' L ' + firstPt.x + ' ' + (padT + cH) + ' Z') : '';
            return {
              dual: true, min, max, latest: valsReach[valsReach.length - 1] || 0,
              points: ptsReach, pointsA: ptsReach, pointsB: ptsViews,
              strokePath: strokeReach, strokePathA: strokeReach, strokePathB: strokeViews,
              areaPath: areaReach, areaPathA: areaReach, strokeColor: strokeMono
            };
          }

          let vals = snaps.map(s => finiteNum(s.monthly_reach));
          if (this.creatorChartMode === 'views') vals = snaps.map(s => finiteNum(s.profile_views));
          else if (this.creatorChartMode === 'followers') vals = snaps.map(s => finiteNum(s.follower_count));
          else if (this.creatorChartMode === 'pins') vals = snaps.map(s => finiteNum(s.total_pins));
          const min = Math.min(...vals);
          const max = Math.max(...vals);
          const range = (max - min) || 1;
          const pts = mapSeries(vals, min, range);
          const strokePath = buildSpline(pts);
          const lastPt = pts[pts.length - 1] || { x: padL + cW, y: padT + cH };
          const firstPt = pts[0] || { x: padL, y: padT + cH };
          const areaPath = strokePath ? (strokePath + ' L ' + lastPt.x + ' ' + (padT + cH) + ' L ' + firstPt.x + ' ' + (padT + cH) + ' Z') : '';
          return { dual: false, min, max, latest: vals[vals.length - 1] || 0, points: pts, strokePath, areaPath, strokeColor: strokeMono };
        },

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
          const list = this.filteredBoardPins;
          const sz = this.boardPinsPageSize || 24;
          const start = (this.boardPinsPage - 1) * sz;
          return list.slice(start, start + sz);
        },

        get boardProductPinsCount() {
          return (this.boardPins || []).filter(p => p.is_product).length;
        },

        get boardWinningPinsCount() {
          return (this.boardPins || []).filter(p => p.is_qualified).length;
        },

        get boardPinsTotalPages() {
          return Math.max(1, Math.ceil((this.filteredBoardPins.length || 0) / (this.boardPinsPageSize || 24)));
        },

        get boardTotalSaves() {
          if (typeof this.hasActiveCreatorFullSweep === 'function' && !this.hasActiveCreatorFullSweep()) {
            return null;
          }
          const pins = this.boardPins || [];
          if (pins.length === 0) {
            if (this.activeBoard && this.activeBoard.last_swept_at && this.activeBoard.total_saves != null) {
              return Number(this.activeBoard.total_saves);
            }
            return null;
          }
          return pins.reduce((acc, p) => acc + (Number(p.saves ?? p.save_count) || 0), 0);
        }`;
}
