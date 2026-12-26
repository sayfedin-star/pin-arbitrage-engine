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
          if (saves > 0) {
            const pct = (repins / saves) * 100;
            const formatted = repins <= saves && typeof this.formatNon100Pct === 'function'
              ? this.formatNon100Pct(pct, repins, saves)
              : (pct.toFixed(1) + '%');
            return formatted + ' repin ratio';
          }
          return '0% repin ratio';
        },

        getOriginCreatorUsername() { return this.cleanHandle(this.dossier?.creative?.origin_creator_username || ''); },
        getCuratorUsername() { return this.cleanHandle(this.dossier?.creative?.pinner_username || ''); },
        getCreatorProfileUrlFor(handle) { return this.creatorProfileHref(handle); },
        getCreatorUsername() { return this.resolveCanonicalCreatorHandle(this.dossier); },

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
          if (!d || this.isOrganicDomain(d)) return '#';
          if (!domainOverride || d === pinDom) {
            const dest = this.safeUrl(this.dossier?.creative?.destination_url || '');
            if (dest && dest !== '#') return dest;
          }
          return this.safeUrl('https://' + d);
        },

        getDomainProfileUrl() {
          const domain = this.getPinDomain();
          if (!domain || this.isOrganicDomain(domain)) return '/domains?domain_type=linkless';
          if (this.hasDomainDossier()) return '/domains/' + encodeURIComponent(domain);
          return this.getExternalDomainUrl();
        },

        getDomainHrefFor(domain) {
          const clean = String(domain || '').trim().toLowerCase();
          if (!clean || this.isOrganicDomain(clean)) return '/domains?domain_type=linkless';
          if (this.hasDomainDossierFor(clean)) return '/domains/' + encodeURIComponent(clean);
          return this.getExternalDomainUrl(clean);
        },

        formatWatchlistStatusLabel(status) {
          if (status === 'full_sweep') return 'Full Sweep';
          if (status === 'metrics_only') return 'Metrics Only';
          return 'Not Watched';
        },

        hasNonEmptySeo() {
          const seo = this.dossier?.seo || {};
          return Boolean(
            seo.seo_title ||
            seo.seo_description ||
            this.dossier?.creative?.tracked_link ||
            seo.canonical_url ||
            typeof seo.is_indexed_google === 'boolean' ||
            seo.noindex_reason ||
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

        isLive24hTelemetryStale() {
          if (this.isSingleDayBaseline()) return false;
          const head = this.dossier?.trajectory?.daily_rows?.[0];
          if (head?.is_hydration_jump) return false;
          const cr = this.dossier?.creative;
          if (!cr || typeof cr !== 'object') return false;
          if (!Object.prototype.hasOwnProperty.call(cr, 'daily_save_velocity')) return false;
          return cr.daily_save_velocity === null;
        },

        computeTrue24hWindowDelta() {
          if (this.isLive24hTelemetryStale()) return null;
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
          if (this.isSingleDayBaseline() || this.isLive24hTelemetryStale()) return null;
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

        isNegative24hGain() {
          if (this.isSingleDayBaseline()) return false;
          const delta = this.computeTrue24hWindowDelta();
          return delta !== null && Number.isFinite(delta) && delta < 0;
        },

        _signedDisplaySign(val, decimals = 1) {
          if (val === null || val === undefined || typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) return 0;
          const n = Number(val);
          if (!Number.isFinite(n)) return 0;
          const d = Number.isInteger(decimals) && decimals >= 0 ? decimals : 1;
          if (Number(Math.abs(n).toFixed(d)) === 0) return 0;
          return n > 0 ? 1 : -1;
        },

        isNegativeMetric(val, decimals = 0) {
          return this._signedDisplaySign(val, decimals) < 0;
        },

        getLive24hVelocitySign() {
          return this._signedDisplaySign(this.getLive24hVelocityNum(), 1);
        },

        getSignedPillClass(val, neutral = 'pd-m', decimals = 1) {
          const s = this._signedDisplaySign(val, decimals);
          if (s > 0) return 'pd-pos-pill';
          if (s < 0) return 'pd-neg-pill';
          return neutral;
        },

        getSignedTextClass(val, neutral = 'pd-i', decimals = 1) {
          const s = this._signedDisplaySign(val, decimals);
          if (s > 0) return 'pd-pos';
          if (s < 0) return 'pd-neg';
          return neutral;
        },

        isAltTextMatchingDescription() {
          const norm = (s) => this.decodeText(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const alt = norm(this.dossier?.creative?.alt_text);
          const desc = norm(this.dossier?.creative?.description);
          return Boolean(alt && desc && alt === desc);
        },

        formatLifetimeVelocityCaption() {
          const parseOpt = (v) => {
            if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const rawVel = parseOpt(
            this.isLive24hTelemetryStale()
              ? null
              : (this.dossier?.creative?.daily_save_velocity ?? this.dossier?.trajectory?.daily_rows?.[0]?.daily_save_velocity)
          );
          const saves = parseOpt(this.dossier?.creative?.save_count);
          const rawDate = this.dossier?.creative?.created_at_pinterest;
          if (rawDate && saves !== null) {
            const t = new Date(rawDate).getTime();
            if (!isNaN(t)) {
              const diffDays = Math.max(1, Math.floor((Date.now() - t) / 86400000));
              const amortized = (saves / diffDays).toFixed(2);
              const ageStr = diffDays >= 365 ? (diffDays / 365).toFixed(1) + 'y' : diffDays + 'd';
              return 'Lifetime: ' + amortized + '/d (' + ageStr + ')';
            }
          }
          if (rawVel === null) return 'Lifetime: —';
          return 'Lifetime: ' + rawVel.toFixed(1) + '/d';
        },

        format24hSaveDelta() {
          if (this.isSingleDayBaseline()) return 'Day 1 baseline';
          if (this.isLive24hTelemetryStale()) return '—';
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

        _nullableMetricCount(key) {
          const snap = this.latestSnapshot();
          const creative = this.dossier?.creative;
          const isUnhydrated = creative?.is_hydrated === false && creative?.save_count == null;
          const snapRaw = (snap && (!isUnhydrated || (snap[key] != null && Number(snap[key]) > 0))) ? snap[key] : null;
          const raw = snapRaw ?? creative?.[key];
          if (raw === null || raw === undefined || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) return null;
          const n = Number(raw);
          if (!Number.isFinite(n)) return null;
          if (isUnhydrated && n === 0) return null;
          return n;
        },

        totalComments() { return this._nullableMetricCount('comment_count'); },
        totalShares() { return this._nullableMetricCount('share_count'); },
        totalReactions() { return this._nullableMetricCount('reaction_count'); },
        totalEngagementScore() {
          const vals = [this.totalComments(), this.totalReactions(), this.totalShares()].filter((v) => v !== null);
          return vals.length > 0 ? vals.reduce((acc, v) => acc + v, 0) : null;
        },
        formatEngagementBreakdown() {
          const parts = [];
          const rx = this.totalReactions();
          const cm = this.totalComments();
          const sh = this.totalShares();
          if (rx !== null) parts.push(this.formatNumber(rx) + ' reactions');
          if (cm !== null) parts.push(this.formatNumber(cm) + ' comments');
          if (sh !== null) parts.push(this.formatNumber(sh) + ' shares');
          return parts.length > 0 ? parts.join(' · ') : '—';
        },

        _formatLabelItem(item, keys, fallbackJson = false) {
          if (!item) return '';
          if (typeof item === 'string') return this.decodeText(item);
          if (typeof item === 'object') {
            for (const k of keys) { if (item[k]) return this.decodeText(item[k]); }
            return fallbackJson ? this.decodeText(JSON.stringify(item)) : '';
          }
          return this.decodeText(String(item));
        },

        formatInterestName(interest) { return this._formatLabelItem(interest, ['name', 'title', 'term', 'label']); },
        formatVisualObject(obj) { return this._formatLabelItem(obj, ['label', 'name', 'title', 'tag'], true); },

        getReactionCount(type) {
          const rx = this.dossier?.creative?.reactions;
          if (rx && typeof rx === 'object') {
            const map = { love: rx['1'] ?? rx.love, idea: rx['12'] ?? rx.idea ?? rx.good_idea, haha: rx['2'] ?? rx.haha, wow: rx['3'] ?? rx.wow, good_try: rx['7'] ?? rx.good_try };
            if (type in map && map[type] != null) return this.formatNumber(map[type]);
          }
          return '—';
        },

        _freezeLeafRows(rows) {
          if (!Array.isArray(rows)) return rows;
          return (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
            ? window.PAE.freezeRows(rows)
            : rows;
        },

        _freezeLeafRow(row) {
          if (!row || typeof row !== 'object') return row;
          return (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeShallow === 'function')
            ? window.PAE.freezeShallow(row)
            : row;
        },

        _extractTagNames(rawTags) {
          if (!Array.isArray(rawTags)) return [];
          const out = [];
          for (const t of rawTags) {
            const name = typeof t === 'object' && t !== null
              ? String(t.name || t.tag || t.label || t.term || '').trim()
              : String(t || '').trim();
            if (name) out.push(name);
          }
          return out;
        },

        _prepareRelatedNodeForFreeze(node) {
          if (!node || typeof node !== 'object') return node;
          const tags = this._extractTagNames(node.visual_annotations || node.tags);
          const preview = tags.slice(0, 5);
          return {
            ...node,
            _visual_tags_preview: this._freezeLeafRows(preview),
            _visual_tags_count: tags.length,
            _visual_tags_extra_count: Math.max(0, tags.length - preview.length),
            _has_visual_tags: tags.length > 0
          };
        },

        _prepareRelatedNodes(nodes) {
          return Array.isArray(nodes) ? nodes.map((n) => this._prepareRelatedNodeForFreeze(n)) : [];
        },

        _prepareDailyRows(rows) {
          if (!Array.isArray(rows)) return [];
          return rows.map((day) => {
            if (!day || typeof day !== 'object') return day;
            const kws = this._freezeLeafRows(Array.isArray(day.ranking_keywords) ? day.ranking_keywords : []);
            const preview = this._freezeLeafRows(kws.slice(0, 4));
            return {
              ...day,
              ranking_keywords: kws,
              _keywords_preview: preview,
              _keywords_count: kws.length,
              _keywords_extra_count: Math.max(0, kws.length - preview.length),
              _has_keywords: kws.length > 0
            };
          });
        }`;
}
