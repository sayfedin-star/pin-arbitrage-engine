/**
 * Pin Details Client App — Media, Provenance, KPI, Creator & Domain Telemetry Helpers
 * (`src/ui/pin-details/client-telemetry.mjs`, <= 395 LOC)
 */

export function getPinDetailsClientTelemetryMembers() {
  return `        onImageLoad(event) {
          if (event && event.target) {
            this.realWidth = event.target.naturalWidth || 0;
            this.realHeight = event.target.naturalHeight || 0;
          }
        },

        getResolutionRatioText() {
          const w = this.realWidth || Number(this.dossier?.creative?.image_dimensions?.width || 0);
          const h = this.realHeight || Number(this.dossier?.creative?.image_dimensions?.height || 0);
          if (w && h) {
            const ratio = (w / h).toFixed(2);
            const ratioLabel = (ratio > 0.64 && ratio < 0.69) ? '2:3' : ((ratio > 0.95 && ratio < 1.05) ? '1:1' : (ratio + ':1'));
            return w + ' × ' + h + ' (' + ratioLabel + ')';
          }
          return '2:3 (Standard)';
        },

        getMediaFormatLabel() {
          if (this.dossier?.creative?.is_video) return 'Video Pin';
          if (this.dossier?.creative?.is_product) return 'Product Pin';
          if (this.dossier?.creative?.is_carousel) return 'Carousel';
          const m = String(this.dossier?.creative?.creation_method || '').toLowerCase();
          if (m.includes('carousel')) return 'Carousel';
          return 'Standard Image';
        },

        getCreationMethodBadgeClass() {
          return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        formatCreationMethodLabel() {
          const m = String(this.dossier?.creative?.creation_method || 'pinterest_platform');
          return m.replace(/_/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
        },

        formatStrictUniversalAge() {
          const raw = this.dossier?.creative?.created_at_pinterest;
          if (!raw) return '—';
          const t = new Date(raw).getTime();
          if (isNaN(t)) return '—';
          const diffDays = Math.max(0, Math.floor((Date.now() - t) / 86400000));
          if (diffDays >= 365) return (diffDays / 365).toFixed(1) + 'y';
          return diffDays + 'd';
        },

        formatShortDate(raw) {
          if (!raw) return '—';
          const d = new Date(raw);
          if (isNaN(d.getTime())) return '—';
          return d.toISOString().slice(0, 10);
        },

        resolveHdImageUrl(url) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolveHdImageUrl === 'function') {
            return window.PAE.resolveHdImageUrl(url);
          }
          if (!url || typeof url !== 'string') return '';
          return url.replace(/[/](236x|474x|564x|736x)[/]/, '/1200x/');
        },

        resolveLosslessImageUrl(url) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolveLosslessImageUrl === 'function') {
            return window.PAE.resolveLosslessImageUrl(url);
          }
          if (!url || typeof url !== 'string') return '';
          return url.replace(/[/](236x|474x|564x|736x|1200x)[/]/, '/originals/');
        },

        async downloadHdAsset(url, pinId) {
          if (!url) {
            this.showToast('No image asset URL available for this pin.', 'error');
            return;
          }
          const originalUrl = this.safeUrl(this.resolveLosslessImageUrl(url));
          const hdUrl = this.safeUrl(this.resolveHdImageUrl(url));
          const targetUrl = (originalUrl && originalUrl !== '#') ? originalUrl : hdUrl;
          if (!targetUrl || targetUrl === '#') {
            this.showToast('Asset URL is invalid or unsafe to download.', 'error');
            return;
          }
          try {
            const a = document.createElement('a');
            a.href = targetUrl;
            a.download = 'pin_' + (pinId || 'hd') + '_asset.jpg';
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
          } catch (_) {
            if (hdUrl && hdUrl !== '#') {
              const fallbackLink = document.createElement('a');
              fallbackLink.href = hdUrl;
              fallbackLink.target = '_blank';
              fallbackLink.rel = 'noopener noreferrer';
              document.body.appendChild(fallbackLink);
              fallbackLink.click();
              document.body.removeChild(fallbackLink);
            } else {
              this.showToast('Could not trigger HD asset download.', 'error');
            }
          }
        },

        computeViralityRatio() {
          const globalSaves = Number(this.dossier?.creative?.url_global_saves ?? 0);
          const pinSaves = Math.max(1, Number(this.dossier?.creative?.save_count ?? 0));
          return (globalSaves / pinSaves).toFixed(1);
        },

        formatViralityRatio() {
          const saves = Number(this.dossier?.creative?.save_count || 0);
          const repins = Number(this.dossier?.creative?.repin_count || 0);
          if (saves > 0) return ((repins / saves) * 100).toFixed(1) + '% repin ratio';
          return '0% repin ratio';
        },

        getCreatorUsername() {
          const raw = this.dossier?.creator_summary?.username || this.dossier?.creative?.origin_creator_username || this.dossier?.creative?.pinner_username || '';
          return String(raw).replace(/^@+/, '').trim();
        },

        getCreatorProfileUrl() {
          const user = this.getCreatorUsername();
          return user ? ('/creators/@' + encodeURIComponent(user)) : '/creators';
        },

        getPinDomain() {
          if (this.dossier?.domain_summary?.is_linkless) return '';
          return String(this.dossier?.domain_summary?.clean_domain || '').trim().toLowerCase();
        },

        getDomainProfileUrl() {
          const domain = this.getPinDomain();
          return domain ? ('/domains/' + encodeURIComponent(domain)) : '/domains';
        },

        isExternalDomain() {
          return Boolean(!this.dossier?.domain_summary?.is_linkless && this.dossier?.domain_summary?.clean_domain);
        },

        isTrackedCreator() {
          return Boolean(this.dossier?.creator_summary?.is_owned);
        },

        formatWatchlistStatusLabel(status) {
          if (status === 'full_sweep') return 'Full Sweep';
          if (status === 'metrics_only') return 'Metrics Only';
          return 'Not Watched';
        },

        formatCreatorMetric(val) {
          if (val === null || val === undefined || val === '') return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          if (n >= 10000001) return '10M+';
          return this.formatNumber(n);
        },

        formatSignedDelta(val, suffix = '') {
          if (val === null || val === undefined || val === '') return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          if (n > 0) return '+' + this.formatNumber(n) + suffix;
          if (n < 0) return this.formatNumber(n) + suffix;
          return '0' + suffix;
        },

        formatDomainAge(facts) {
          if (!facts) return '—';
          if (facts.age_years != null && Number.isFinite(Number(facts.age_years))) {
            const yr = Number(facts.age_years).toFixed(1) + ' yrs';
            return facts.domain_created_at ? (yr + ' (' + String(facts.domain_created_at).slice(0, 4) + ')') : yr;
          }
          if (facts.age_days != null && Number.isFinite(Number(facts.age_days))) {
            return this.formatNumber(facts.age_days) + ' days';
          }
          return facts.age_status || 'unchecked';
        },

        hasNonEmptySeo() {
          const seo = this.dossier?.seo || {};
          return Boolean(
            seo.seo_title ||
            seo.seo_description ||
            this.dossier?.creative?.tracked_link ||
            seo.canonical_url ||
            (Array.isArray(seo.category_breadcrumbs) && seo.category_breadcrumbs.length > 0) ||
            (Array.isArray(seo.related_interests) && seo.related_interests.length > 0) ||
            (Array.isArray(seo.visual_objects) && seo.visual_objects.length > 0)
          );
        },

        getCreatorDbMetrics() {
          const cs = this.dossier?.creator_summary || {};
          const isTracked = Boolean(cs.is_owned);
          const hasMetrics = Boolean(
            isTracked && (cs.total_audience != null || cs.impressions != null || cs.total_pins != null || cs.follower_count != null)
          );
          return {
            hasMetrics,
            isTracked,
            isSynced: Boolean(cs.last_synced_at),
            totalAudience: cs.total_audience ?? null,
            impressions: cs.impressions ?? null,
            totalPins: cs.total_pins ?? null,
            totalBoards: cs.total_boards ?? null,
            followers: cs.follower_count ?? null,
            following: cs.following_count ?? null,
            deltaReach24h: cs.delta_reach_24h ?? null,
            deltaViews24h: cs.delta_views_24h ?? null,
            deltaFollowers24h: cs.delta_followers_24h ?? null,
            watchlistStatus: cs.watchlist_status || 'not_watched',
            lastSyncedAt: cs.last_synced_at || null,
            displayName: cs.display_name ? this.decodeText(cs.display_name) : null
          };
        },

        isSingleDayBaseline() {
          if (this.dossier?.trajectory?.is_day1_baseline === true || this.dossier?.creative?.is_day1_baseline === true) return true;
          const rows = this.dossier?.trajectory?.daily_rows;
          if (!Array.isArray(rows) || rows.length === 0) return true;
          const distinctDays = new Set(rows.map((s) => String(s?.snapshot_date || '').slice(0, 10)).filter(Boolean));
          return distinctDays.size <= 1;
        },

        computeTrue24hWindowDelta() {
          const rows = this.dossier?.trajectory?.daily_rows || [];
          if (!rows.length) return null;
          const head = rows[0];
          if (head?.is_hydration_jump) return null;
          if (head?.window_24h_delta !== undefined && head?.window_24h_delta !== null && String(head.window_24h_delta).trim() !== '') {
            const parsedDelta = Number(head.window_24h_delta);
            return Number.isFinite(parsedDelta) ? parsedDelta : null;
          }
          const headDate = head?.snapshot_date ? String(head.snapshot_date).slice(0, 10) : '';
          const priorDaySnap = rows.find((s) => {
            const d = s?.snapshot_date ? String(s.snapshot_date).slice(0, 10) : '';
            return d && d !== headDate;
          });
          if (!priorDaySnap) return null;
          const headSaves = head.save_count != null ? Number(head.save_count) : null;
          const priorSaves = priorDaySnap.save_count != null ? Number(priorDaySnap.save_count) : null;
          if (headSaves === null || priorSaves === null || !Number.isFinite(headSaves) || !Number.isFinite(priorSaves)) return null;
          if (this.isHydrationJump(head, priorDaySnap)) return null;
          return headSaves - priorSaves;
        },

        getLive24hVelocityNum() {
          if (this.isSingleDayBaseline()) return null;
          const head = this.dossier?.trajectory?.daily_rows?.[0];
          if (head?.is_hydration_jump) return null;
          if (head?.window_24h_velocity !== undefined && head?.window_24h_velocity !== null && String(head.window_24h_velocity).trim() !== '') {
            const wVel = Number(head.window_24h_velocity);
            if (Number.isFinite(wVel)) return wVel;
          }
          const liveDelta = this.computeTrue24hWindowDelta();
          if (liveDelta !== null && Number.isFinite(liveDelta)) return liveDelta;
          const rawVel = this.dossier?.creative?.daily_save_velocity ?? head?.daily_save_velocity;
          if (rawVel === null || rawVel === undefined || (typeof rawVel === 'string' && rawVel.trim() === '')) return null;
          const parsed = Number(rawVel);
          return Number.isFinite(parsed) ? parsed : null;
        },

        isPositive24hGain() {
          if (this.isSingleDayBaseline()) return false;
          const delta = this.computeTrue24hWindowDelta();
          return delta !== null && Number.isFinite(delta) && delta > 0;
        },

        formatLive24hVelocity() {
          const val = this.getLive24hVelocityNum();
          if (val === null || !Number.isFinite(val)) return '—';
          if (val === 0) return '0/d';
          const fmt = Number.isInteger(val) ? val : val.toFixed(1);
          return (val > 0 ? ('+' + fmt) : String(fmt)) + '/d';
        },

        formatLifetimeVelocityCaption() {
          const parseOpt = (v) => {
            if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const rawVel = parseOpt(this.dossier?.creative?.daily_save_velocity ?? this.dossier?.trajectory?.daily_rows?.[0]?.daily_save_velocity);
          const saves = parseOpt(this.dossier?.creative?.save_count);
          const rawDate = this.dossier?.creative?.created_at_pinterest;
          if (rawDate && saves !== null) {
            const t = new Date(rawDate).getTime();
            if (!isNaN(t)) {
              const diffDays = Math.max(1, Math.floor((Date.now() - t) / 86400000));
              const amortized = (saves / diffDays).toFixed(2);
              const ageStr = diffDays >= 365 ? (diffDays / 365.25).toFixed(1) + 'y' : diffDays + 'd';
              return 'Lifetime: ' + amortized + '/d (' + ageStr + ')';
            }
          }
          if (rawVel === null) return 'Lifetime: —';
          return 'Lifetime: ' + rawVel.toFixed(1) + '/d';
        },

        format24hSaveDelta() {
          if (this.isSingleDayBaseline()) return 'Day 1 baseline';
          const rows = this.dossier?.trajectory?.daily_rows || [];
          const head = rows[0];
          const delta = this.computeTrue24hWindowDelta();
          if (delta === null) {
            const headRaw = head?.save_count;
            if (headRaw === null || headRaw === undefined || (typeof headRaw === 'string' && headRaw.trim() === '')) return '—';
            return 'Hydrated baseline';
          }
          let elapsedDays = 1;
          if (head?.snapshot_date && rows.length > 1) {
            const headDate = String(head.snapshot_date).slice(0, 10);
            const priorDaySnap = rows.find((s) => {
              const d = s?.snapshot_date ? String(s.snapshot_date).slice(0, 10) : '';
              return d && d < headDate;
            });
            if (priorDaySnap?.snapshot_date) {
              elapsedDays = Math.max(1, Math.round((new Date(headDate) - new Date(String(priorDaySnap.snapshot_date).slice(0, 10))) / 86400000));
            }
          }
          const windowSuffix = elapsedDays > 1 ? (' (' + elapsedDays + 'd)') : ' 24h';
          if (delta > 0) return '+' + this.formatNumber(delta) + windowSuffix;
          if (delta < 0) return this.formatNumber(delta) + windowSuffix;
          return '0' + windowSuffix;
        },

        getBestRankDisplay() {
          const highest = this.dossier?.dual_serp?.highest_rank;
          if (highest != null && Number(highest) > 0) return '#' + highest;
          return '—';
        },

        getSerpFootprintSummary() {
          const ds = this.dossier?.dual_serp || {};
          const active = Number(ds.active_count || 0);
          const displaced = Number(ds.displaced_count || 0);
          return 'Active: ' + active + ' · Displaced: ' + displaced;
        },

        totalComments() {
          const s = this.latestSnapshot();
          return Number(s?.comment_count ?? this.dossier?.creative?.comment_count ?? 0);
        },

        totalShares() {
          const s = this.latestSnapshot();
          return Number(s?.share_count ?? this.dossier?.creative?.share_count ?? 0);
        },

        totalReactions() {
          const s = this.latestSnapshot();
          return Number(s?.reaction_count ?? this.dossier?.creative?.reaction_count ?? 0);
        },

        totalEngagementScore() {
          return this.totalComments() + this.totalReactions() + this.totalShares();
        },

        isCanonicalRoot() {
          const cr = this.dossier?.creative;
          if (cr?.is_canonical_root !== undefined) return Boolean(cr.is_canonical_root);
          if (cr?.canonical_pin_id) return String(cr.canonical_pin_id) === String(this.pinId);
          return true;
        },

        canonicalPinId() {
          return this.dossier?.creative?.canonical_pin_id || null;
        },

        formatOriginPinner() {
          const originUser = this.dossier?.creative?.origin_creator_username || this.dossier?.creator_summary?.username || '';
          return originUser ? ('@' + String(originUser).replace(/^@+/, '')) : 'Original Creator';
        },

        formatInterestName(interest) {
          if (!interest) return '';
          if (typeof interest === 'string') return this.decodeText(interest);
          if (typeof interest === 'object') {
            return this.decodeText(interest.name || interest.title || interest.term || interest.label || '');
          }
          return this.decodeText(String(interest));
        },

        formatCategoryCrumb(crumb) {
          if (!crumb) return '';
          if (typeof crumb === 'string') return this.decodeText(crumb);
          if (typeof crumb === 'object') {
            return this.decodeText(crumb.name || crumb.title || crumb.label || crumb.value || '');
          }
          return this.decodeText(String(crumb));
        },

        formatVisualObject(obj) {
          if (!obj) return '';
          if (typeof obj === 'string') return this.decodeText(obj);
          if (typeof obj === 'object') {
            return this.decodeText(obj.label || obj.name || obj.title || obj.tag || JSON.stringify(obj));
          }
          return this.decodeText(String(obj));
        },

        getReactionCount(type) {
          const rx = this.dossier?.creative?.reactions;
          if (rx && typeof rx === 'object') {
            if (type === 'love') return this.formatNumber(rx['1'] || rx.love || 0);
            if (type === 'idea') return this.formatNumber(rx['12'] || rx.idea || rx.good_idea || 0);
            if (type === 'haha') return this.formatNumber(rx['2'] || rx.haha || 0);
            if (type === 'wow') return this.formatNumber(rx['3'] || rx.wow || 0);
            if (type === 'good_try') return this.formatNumber(rx['7'] || rx.good_try || 0);
          }
          return '0';
        }`;
}
