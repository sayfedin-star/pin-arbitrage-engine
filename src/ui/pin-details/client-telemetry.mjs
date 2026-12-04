/**
 * Pin Details Client App — Media, Provenance, KPI & Creator Telemetry Helpers
 * (`src/ui/pin-details/client-telemetry.mjs`)
 */

export function getPinDetailsClientTelemetryMembers() {
  return `        onImageLoad(event) {
          if (event && event.target) {
            this.realWidth = event.target.naturalWidth || 0;
            this.realHeight = event.target.naturalHeight || 0;
          }
        },

        getResolutionRatioText() {
          if (this.realWidth && this.realHeight) {
            const ratio = (this.realWidth / this.realHeight).toFixed(2);
            const ratioLabel = (ratio > 0.64 && ratio < 0.69) ? '2:3' : ((ratio > 0.95 && ratio < 1.05) ? '1:1' : (ratio + ':1'));
            return this.realWidth + ' × ' + this.realHeight + ' (' + ratioLabel + ')';
          }
          return '2:3 (Standard)';
        },

        getMediaFormatLabel() {
          if (this.dossier?.algorithmic_intelligence?.is_video) return 'Video Pin';
          if (this.dossier?.algorithmic_intelligence?.is_product) return 'Product Pin';
          const m = String(this.dossier?.algorithmic_intelligence?.creation_method || '').toLowerCase();
          if (m.includes('carousel')) return 'Carousel';
          return 'Standard Image';
        },

        getCreationMethodBadgeClass() {
          return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        formatCreationMethodLabel() {
          const m = String(this.dossier?.algorithmic_intelligence?.creation_method || 'pinterest_platform');
          return m.replace(/_/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
        },

        formatStrictUniversalAge() {
          const raw = this.dossier?.creative?.created_at_pinterest || this.dossier?.creative?.created_at;
          if (!raw) return '—';
          const t = new Date(raw).getTime();
          if (isNaN(t)) return '—';
          const diffDays = Math.max(0, Math.floor((Date.now() - t) / 86400000));
          if (diffDays >= 365) {
            return (diffDays / 365).toFixed(1) + 'y';
          }
          return diffDays + 'd';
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
          const globalSaves = Number(this.dossier?.creative?.url_global_saves ?? this.dossier?.url_global_saves ?? 0);
          const pinSaves = Math.max(1, Number(this.dossier?.creative?.save_count ?? this.dossier?.save_count ?? 0));
          return (globalSaves / pinSaves).toFixed(1);
        },

        formatViralityRatio() {
          const saves = Number(this.dossier?.creative?.save_count || 0);
          const repins = Number(this.dossier?.creative?.repin_count || 0);
          if (saves > 0) {
            return ((repins / saves) * 100).toFixed(1) + '% repin ratio';
          }
          return '0% repin ratio';
        },

        getCreatorUsername() {
          const raw = this.dossier?.pillar_1_creator_context?.creator_username || this.dossier?.creator_username || '';
          return String(raw).replace(/^@+/, '').trim();
        },

        getCreatorProfileUrl() {
          const user = this.getCreatorUsername();
          return user ? ('/creators/@' + encodeURIComponent(user)) : '/creators';
        },

        getPinDomain() {
          return String(this.dossier?.creative?.domain || '').trim().toLowerCase();
        },

        getDomainProfileUrl() {
          const domain = this.getPinDomain();
          return domain ? ('/domains/' + encodeURIComponent(domain)) : '/domains';
        },

        isExternalDomain() {
          const domain = this.getPinDomain();
          if (!domain) return false;
          if (domain === 'pinterest.com' || domain === 'uploaded by user' || domain === 'www.pinterest.com') return false;
          return true;
        },

        isTrackedCreator() {
          const ctx = this.dossier?.pillar_1_creator_context;
          return Boolean(ctx?.is_tracked_competitor || ctx?.competitor_tracked || ctx?.competitor_profile?.id);
        },

        isCreatorCeilingMetric(val) {
          const n = Number(val);
          return Number.isFinite(n) && n >= 10000001;
        },

        formatCreatorMetric(val) {
          if (val === null || val === undefined || val === '') return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          if (n >= 10000001) return '10M+';
          return this.formatNumber(n);
        },

        getCreatorDbMetrics() {
          const ctx = this.dossier?.pillar_1_creator_context || {};
          const cp = ctx.competitor_profile || null;
          const nb = this.dossier?.newborn_context || null;
          const ai = this.dossier?.algorithmic_intelligence || {};
          const pickNum = (...vals) => {
            for (const v of vals) {
              if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) return Number(v);
            }
            return null;
          };
          const totalAudience = pickNum(cp?.total_audience, cp?.monthly_reach, nb?.creator_monthly_reach);
          const impressions = pickNum(cp?.impressions, cp?.profile_views, nb?.creator_profile_views);
          const totalPins = pickNum(cp?.total_pins, nb?.creator_pin_count);
          const totalBoards = pickNum(cp?.total_boards);
          const followers = pickNum(cp?.follower_count, cp?.followers, ai?.origin_pinner_followers, nb?.effective_creator_followers);
          const isTracked = this.isTrackedCreator();
          const isSynced = Boolean(cp?.is_synced || cp?.last_synced_at);
          const hasMetrics = Boolean(
            (totalAudience !== null && totalAudience > 0) ||
            (impressions !== null && impressions > 0) ||
            (totalPins !== null && totalPins > 0) ||
            (isTracked && isSynced && (totalAudience !== null || impressions !== null || totalPins !== null))
          );
          return {
            hasMetrics,
            isTracked,
            isSynced,
            totalAudience,
            impressions,
            totalPins,
            totalBoards,
            followers,
            deltaReach24h: Number(cp?.delta_reach_24h || 0),
            deltaViews24h: Number(cp?.delta_views_24h || 0),
            trackingMode: cp?.tracking_mode || 'pulse_only',
            lastSyncedAt: cp?.last_synced_at || null,
            displayName: cp?.display_name ? this.decodeText(cp.display_name) : null
          };
        },

        isSingleDayBaseline() {
          if (this.dossier?.creative?.is_day1_baseline === true) return true;
          const traj = this.dossier?.daily_trajectory;
          if (!Array.isArray(traj) || traj.length === 0) return true;
          const distinctDays = new Set(traj.map((s) => String(s?.snapshot_date || '').slice(0, 10)).filter(Boolean));
          return distinctDays.size <= 1;
        },

        computeTrue24hWindowDelta() {
          const traj = (this.dossier?.daily_trajectory && this.dossier.daily_trajectory.length > 0)
            ? this.dossier.daily_trajectory
            : (this.dossier?.snapshots || []);
          if (!traj.length) return null;
          const head = traj[0];
          if (head?.is_hydration_jump || head?.isHydrationJump) return null;
          if (head?.window_24h_delta !== undefined && head?.window_24h_delta !== null && String(head.window_24h_delta).trim() !== '') {
            const parsedDelta = Number(head.window_24h_delta);
            return Number.isFinite(parsedDelta) ? parsedDelta : null;
          }
          const headDate = head?.snapshot_date ? String(head.snapshot_date).slice(0, 10) : '';
          const priorDaySnap = traj.find((s) => {
            const d = s?.snapshot_date ? String(s.snapshot_date).slice(0, 10) : '';
            return d && d !== headDate;
          });
          if (!priorDaySnap) return null;
          const parseSave = (v) => {
            if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const headSaves = parseSave(head.save_count);
          const priorSaves = parseSave(priorDaySnap.save_count);
          if (headSaves === null || priorSaves === null) return null;
          if (this.isHydrationJump(head, priorDaySnap)) return null;
          return headSaves - priorSaves;
        },

        getLive24hVelocityNum() {
          if (this.isSingleDayBaseline()) return null;
          const head = this.dossier?.daily_trajectory?.[0];
          if (head?.is_hydration_jump || head?.isHydrationJump) return null;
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
          const rawVel = parseOpt(this.dossier?.creative?.daily_save_velocity ?? this.dossier?.daily_trajectory?.[0]?.daily_save_velocity);
          const saves = parseOpt(this.dossier?.creative?.save_count);
          const rawDate = this.dossier?.creative?.created_at_pinterest || this.dossier?.creative?.created_at;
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
          const traj = (this.dossier?.daily_trajectory && this.dossier.daily_trajectory.length > 0)
            ? this.dossier.daily_trajectory
            : (this.dossier?.snapshots || []);
          const head = traj[0];
          const delta = this.computeTrue24hWindowDelta();
          if (delta === null) {
            const headRaw = head?.save_count;
            if (headRaw === null || headRaw === undefined || (typeof headRaw === 'string' && headRaw.trim() === '')) return '—';
            return 'Hydrated baseline';
          }
          let elapsedDays = Number(head?.window_elapsed_days || 0);
          if (!elapsedDays && head?.snapshot_date && traj.length > 1) {
            const headDate = String(head.snapshot_date).slice(0, 10);
            const priorDaySnap = traj.find((s) => {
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
          const highest = this.dossier?.pillar_2_keywords_context?.highest_rank;
          if (highest && highest < 999) return '#' + highest;
          return '—';
        },

        getSerpFootprintSummary() {
          const kws = this.dossier?.pillar_2_keywords_context?.ranking_keywords || [];
          const active = kws.filter((k) => !k.is_displaced).length;
          const displaced = kws.filter((k) => k.is_displaced).length;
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
          const ai = this.dossier?.algorithmic_intelligence;
          const cr = this.dossier?.creative;
          if (ai?.is_canonical_root !== undefined) return Boolean(ai.is_canonical_root);
          if (cr?.is_canonical_root !== undefined) return Boolean(cr.is_canonical_root);
          if (ai?.canonical_pin_id) return String(ai.canonical_pin_id) === String(this.pinId);
          return true;
        },

        canonicalPinId() {
          return this.dossier?.algorithmic_intelligence?.canonical_pin_id || this.dossier?.creative?.canonical_pin_id || null;
        },

        formatOriginPinner() {
          const op = this.dossier?.algorithmic_intelligence?.origin_pinner;
          if (!op) return 'Original Creator';
          if (typeof op === 'string') return this.decodeText(op);
          const username = op.username || op.user_name || op.full_name || '';
          const followers = op.follower_count || op.followers;
          if (username && followers) return '@' + username + ' (' + this.formatNumber(followers) + ' followers)';
          if (username) return '@' + username;
          return this.decodeText(op.name || op.title || 'Original Creator');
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
          const rx = this.dossier?.algorithmic_intelligence?.reactions;
          if (rx && typeof rx === 'object') {
            if (type === 'love') return this.formatNumber(rx['1'] || rx.love || 0);
            if (type === 'idea') return this.formatNumber(rx['12'] || rx.idea || 0);
            if (type === 'haha') return this.formatNumber(rx['2'] || rx.haha || 0);
            if (type === 'wow') return this.formatNumber(rx['3'] || rx.wow || 0);
            if (type === 'good_try') return this.formatNumber(rx['7'] || rx.good_try || 0);
          }
          return '0';
        }`;
}
