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
          const cr = this.dossier?.creative;
          if (!cr) return 'Standard Image';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinFormat === 'function') {
            return window.PAE.resolvePinFormat(cr, { style: 'title' });
          }
          if (cr.is_video) return 'Video Pin';
          if (cr.is_idea_pin && cr.is_linkless !== false && !cr.clean_domain && !cr.destination_url) return 'Idea Pin';
          if (cr.is_product) return 'Product Pin';
          if (cr.is_carousel) return 'Carousel';
          const m = String(cr.creation_method || '').toLowerCase();
          if (m.includes('carousel')) return 'Carousel';
          return 'Standard Image';
        },

        getCreationMethodBadgeClass() {
          return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        },

        formatCreationMethodLabel() {
          const cr = this.dossier?.creative;
          const raw = String(cr?.creation_method || 'pinterest_platform');
          const low = raw.trim().toLowerCase();
          if ((low === 'idea_pin' || low === 'story_pin') && typeof window !== 'undefined' && window.PAE && typeof window.PAE.isTrueIdeaPin === 'function' && !window.PAE.isTrueIdeaPin(cr)) {
            return cr?.is_video ? 'Video' : 'Pinterest Platform';
          }
          return raw.replace(/_/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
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

        formatPublishedUtc(raw) {
          const src = raw !== undefined ? raw : this.dossier?.creative?.created_at_pinterest;
          if (!src) return '—';
          const d = new Date(src);
          if (isNaN(d.getTime())) return '—';
          const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
          const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
          const dd = String(d.getUTCDate()).padStart(2, '0');
          const hh = String(d.getUTCHours()).padStart(2, '0');
          const mi = String(d.getUTCMinutes()).padStart(2, '0');
          return yyyy + '-' + mm + '-' + dd + ' ' + hh + ':' + mi + ' UTC';
        },

        formatShortDate(raw) {
          if (!raw) return '—';
          const d = new Date(raw);
          if (isNaN(d.getTime())) return '—';
          return d.toISOString().slice(0, 10);
        },

        async downloadHdAsset(url, pinId) {
          return window.PAE.downloadHdAsset(url, { pinId, notifyOnError: true });
        },

        computeViralityRatio() {
          const globalSaves = Number(this.dossier?.creative?.url_global_saves ?? 0);
          const pinSaves = Math.max(1, Number(this.dossier?.creative?.save_count ?? 0));
          return (globalSaves / pinSaves).toFixed(1);
        },

        formatViralityRatio() {
          const rawRepins = this.dossier?.creative?.repin_count;
          if (rawRepins === null || rawRepins === undefined) return '— repin ratio';
          const saves = Number(this.dossier?.creative?.save_count || 0);
          const repins = Number(rawRepins);
          if (!Number.isFinite(repins)) return '— repin ratio';
          if (saves > 0) return ((repins / saves) * 100).toFixed(1) + '% repin ratio';
          return '0% repin ratio';
        },

        getOriginCreatorUsername() {
          const raw = this.dossier?.creative?.origin_creator_username || '';
          return String(raw).replace(/^@+/, '').trim();
        },

        getCuratorUsername() {
          const raw = this.dossier?.creative?.pinner_username || '';
          return String(raw).replace(/^@+/, '').trim();
        },

        getCreatorProfileUrlFor(handle) {
          const user = String(handle || '').replace(/^@+/, '').trim();
          return user ? ('/creators/@' + encodeURIComponent(user)) : '/creators';
        },

        getCreatorUsername() {
          const raw = this.dossier?.creator_summary?.username || this.dossier?.creative?.origin_creator_username || this.dossier?.creative?.pinner_username || '';
          return String(raw).replace(/^@+/, '').trim();
        },

        getCreatorProfileUrl() {
          const user = this.getCreatorUsername();
          return user ? ('/creators/@' + encodeURIComponent(user)) : '/creators';
        },

        getCreatorPinterestProfileUrl() {
          const user = this.getCreatorUsername();
          return user ? ('https://www.pinterest.com/' + encodeURIComponent(user) + '/') : 'https://www.pinterest.com/';
        },

        getPinDomain() {
          if (this.dossier?.domain_summary?.is_linkless) return '';
          return String(this.dossier?.domain_summary?.clean_domain || '').trim().toLowerCase();
        },

        hasDomainDossier() {
          return Boolean(!this.dossier?.domain_summary?.is_linkless && this.dossier?.domain_summary?.has_domain_dossier === true && this.getPinDomain());
        },

        hasDomainDossierFor(domain) {
          const clean = String(domain || '').trim().toLowerCase();
          if (!clean) return false;
          if (this.dossier?.domain_summary && clean === this.getPinDomain()) {
            return this.hasDomainDossier();
          }
          return false;
        },

        getExternalDomainUrl(domainOverride = '') {
          const pinDom = this.getPinDomain();
          const d = String(domainOverride || pinDom || '').trim().toLowerCase();
          if (!domainOverride || d === pinDom) {
            const dest = this.safeUrl(this.dossier?.creative?.destination_url || '');
            if (dest && dest !== '#') return dest;
          }
          return d ? this.safeUrl('https://' + d) : '#';
        },

        getDomainProfileUrl() {
          const domain = this.getPinDomain();
          if (!domain) return '/domains';
          if (this.hasDomainDossier()) return '/domains/' + encodeURIComponent(domain);
          return this.getExternalDomainUrl();
        },

        getDomainHrefFor(domain) {
          const clean = String(domain || '').trim().toLowerCase();
          if (!clean) return '/domains';
          if (this.hasDomainDossierFor(clean)) return '/domains/' + encodeURIComponent(clean);
          return this.getExternalDomainUrl(clean);
        },

        isExternalDomain() {
          return Boolean(!this.dossier?.domain_summary?.is_linkless && this.dossier?.domain_summary?.clean_domain);
        },

        formatWatchlistStatusLabel(status) {
          if (status === 'full_sweep') return 'Full Sweep';
          if (status === 'metrics_only') return 'Metrics Only';
          return 'Not Watched';
        },

        formatCreatorMetric(val) {
          return window.PAE.formatCeilingMetric(val);
        },

        formatSignedDelta(val, suffix = '') {
          return window.PAE.formatSignedDelta(val, { suffix, round: false });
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

        getDominantCategoryTrees() {
          const trees = this.dossier?.seo?.dominant_category_trees;
          if (Array.isArray(trees) && trees.length > 0) return trees;
          const crumbs = Array.isArray(this.dossier?.seo?.category_breadcrumbs)
            ? this.dossier.seo.category_breadcrumbs.map((c) => this.formatCategoryCrumb(c)).filter(Boolean)
            : [];
          if (crumbs.length > 0) {
            return [{ root: crumbs[0], path: crumbs, path_text: crumbs.join(' > '), matched_annotations: [], hit_count: 1, max_search_volume: 0 }];
          }
          return [];
        },

        hasNonEmptySeo() {
          const seo = this.dossier?.seo || {};
          return Boolean(
            seo.seo_title ||
            seo.seo_description ||
            this.dossier?.creative?.tracked_link ||
            seo.canonical_url ||
            (Array.isArray(seo.related_interests) && seo.related_interests.length > 0) ||
            (Array.isArray(seo.visual_objects) && seo.visual_objects.length > 0)
          );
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

        canonicalHasDossier() {
          return Boolean(this.dossier?.creative?.canonical_has_dossier === true);
        },

        getCanonicalPinHref() {
          const cid = this.canonicalPinId();
          if (!cid) return '#';
          if (this.canonicalHasDossier()) return '/pin/' + encodeURIComponent(cid);
          return 'https://www.pinterest.com/pin/' + encodeURIComponent(cid) + '/';
        },

        formatOriginPinner() {
          const originUser = this.getOriginCreatorUsername();
          if (originUser) return '@' + originUser;
          if (this.dossier?.creative?.is_repin) return 'Unknown (Repin)';
          const fallbackUser = this.dossier?.creator_summary?.username || this.getCuratorUsername();
          return fallbackUser ? ('@' + String(fallbackUser).replace(/^@+/, '')) : 'Original Creator';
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
