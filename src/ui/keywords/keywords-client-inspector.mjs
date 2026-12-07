/**
 * Keywords Client App — Visual Lens, Downloads, Formatters & SVG Helpers
 */
export function getKeywordsClientInspectorMembers() {
  return `        async openVisualLens(pin, refresh = false) {
          if (!pin?.pin_id) return;
          const req = this._getReqGate('visualLens').next();
          this.visualLensPin = pin;
          if (!refresh) this.visualLensResults = [];
          this.visualLensError = '';
          this.relatedGraphLaunchStatus = '';
          this.visualLensMeta = {
            source_mode: '',
            related_graph_count: 0,
            cached: false,
            seed_deep_launch_url: '/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins/crawl',
            related_pins_url: '/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins'
          };
          this.isVisualLensModalOpen = true;
          this.isVisualLensLoading = true;
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          try {
            const qs = 'pin_id=' + encodeURIComponent(pin.pin_id) + (refresh ? '&refresh=true' : '');
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/visual-search?' + qs), opts);
            if (!req.isCurrent()) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent()) return;
            if (!res.ok) throw new Error(data.error || data.message || ('HTTP ' + res.status));
            this.visualLensResults = data.matches || data.results || data.pins || [];
            if (data.seed_pin && typeof data.seed_pin === 'object') {
              this.visualLensPin = { ...pin, ...data.seed_pin };
            }
            this.visualLensMeta = {
              source_mode: data.source_mode || '',
              related_graph_count: Number(data.related_graph_count || 0),
              cached: Boolean(data.cached),
              seed_deep_launch_url: data.seed_deep_launch_url || ('/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins/crawl'),
              related_pins_url: data.related_pins_url || ('/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins')
            };
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.visualLensError = err.message || 'Visual similarity scan failed.';
          } finally {
            if (req.isCurrent()) {
              this.isVisualLensLoading = false;
              this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        closeVisualLens() {
          this._abortReqGate('visualLens');
          this.isVisualLensLoading = false;
          this.isVisualLensModalOpen = false;
        },

        getPinDossierUrl(pin) {
          if (!pin?.pin_id) return '#';
          const base = '/pin/' + encodeURIComponent(pin.pin_id);
          return this.selectedKeyword?.id ? (base + '?keyword_id=' + encodeURIComponent(this.selectedKeyword.id)) : base;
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
          if (!url) return;
          const safeOriginal = this.safeUrl(this.resolveLosslessImageUrl(url));
          const safeHd = this.safeUrl(this.resolveHdImageUrl(url));
          const targetUrl = /^https?:\\/\\//i.test(safeOriginal)
            ? safeOriginal
            : (/^https?:\\/\\//i.test(safeHd) ? safeHd : '');
          if (!targetUrl) return;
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
            if (/^https?:\\/\\//i.test(safeHd)) {
              const fallbackLink = document.createElement('a');
              fallbackLink.href = safeHd;
              fallbackLink.target = '_blank';
              fallbackLink.rel = 'noopener noreferrer';
              document.body.appendChild(fallbackLink);
              fallbackLink.click();
              document.body.removeChild(fallbackLink);
            }
          }
        },

        copyToClipboard(text, msg = 'Copied to clipboard') {
          const clean = String(text || '').trim();
          if (!clean) return;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(clean).then(() => this.showToast(msg, 'success')).catch(() => this.fallbackCopyText(clean, msg));
          } else {
            this.fallbackCopyText(clean, msg);
          }
        },

        fallbackCopyText(text, msg) {
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            this.showToast(msg, 'success');
          } catch (_) {
            this.showToast('Copy failed', 'error');
          }
        },

        cleanControlChars(str) {
          return String(str || '').replace(/[\\r\\n\\t]+/g, ' ').trim();
        },

        copySEOFormula() {
          const kw = this.selectedKeyword?.keyword || this.activeKeywordQuery || '';
          const guides = (this.selectedKeywordDetails?.guides || []).slice(0, 6).map(g => g.display_label || g.term).filter(Boolean);
          const formula = guides.length ? (kw + ' | ' + guides.join(', ')) : kw;
          this.copyToClipboard(formula, 'Copied SEO title formula.');
        },

        formatNumber(num) {
          if (num === null || num === undefined || num === '' || Number.isNaN(Number(num))) return '—';
          return Number(num).toLocaleString('en-US');
        },

        formatDate(d) {
          if (!d) return '—';
          const dt = new Date(d);
          if (Number.isNaN(dt.getTime())) return '—';
          return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        },

        formatRelativeTime(d) {
          if (!d) return 'Never';
          const dt = new Date(d);
          if (Number.isNaN(dt.getTime())) return '—';
          const diffMin = Math.floor((Date.now() - dt.getTime()) / 60000);
          if (diffMin < 1) return 'Just now';
          if (diffMin < 60) return diffMin + 'm ago';
          const hrs = Math.floor(diffMin / 60);
          if (hrs < 24) return hrs + 'h ago';
          return Math.floor(hrs / 24) + 'd ago';
        },

        getPinMethod(pin) {
          return String(pin?.creation_method || pin?.method || pin?.metadata?.creation_method || pin?.metadata?.method || 'uploaded').toLowerCase();
        },

        formatPinMethodLabel(pin) {
          const m = this.getPinMethod(pin);
          if (m.includes('scraped') || m.includes('bookmark')) return 'Web Saved';
          if (m.includes('api')) return 'Scheduled API';
          return 'Direct Upload';
        },

        getPinMethodBadgeClass() {
          return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700';
        },

        getPinCreatedDate(pin) {
          return pin?.created_at_pinterest || pin?.pin_created_at || pin?.created_at || pin?.metadata?.created_at_pinterest || pin?.metadata?.created_at || null;
        },

        formatPinCreated(pin) {
          return this.formatDate(this.getPinCreatedDate(pin));
        },

        formatPinAge(pin) {
          const d = this.getPinCreatedDate(pin);
          if (!d) return '';
          const ms = Date.now() - new Date(d).getTime();
          if (!Number.isFinite(ms) || ms < 0) return '';
          const days = Math.floor(ms / 86400000);
          return this.formatAge(days);
        },

        formatAge(days) {
          if (days === null || days === undefined || !Number.isFinite(Number(days))) return '—';
          const d = Math.max(0, Math.floor(Number(days)));
          if (d < 30) return d + 'd';
          if (d < 365) return Math.floor(d / 30) + 'mo';
          return (d / 365).toFixed(1) + 'y';
        },

        getSparklinePoints(kw) {
          const arr = kw?.sparkline || kw?.velocity_history || [];
          return Array.isArray(arr) ? arr.map(Number).filter(Number.isFinite) : [];
        },

        generateSparklinePath(points, width = 80, height = 20) {
          if (!Array.isArray(points) || points.length < 2) return '';
          const nums = points.map(Number).filter(Number.isFinite);
          if (nums.length < 2) return '';
          const min = Math.min(...nums);
          const max = Math.max(...nums);
          const span = Math.max(1, max - min);
          return nums.map((v, i) => {
            const x = ((i / (nums.length - 1)) * width).toFixed(1);
            const y = (height - ((v - min) / span) * (height - 4) - 2).toFixed(1);
            return (i === 0 ? 'M' : 'L') + x + ',' + y;
          }).join(' ');
        },

        getTrendsAreaPath(points, width = 800, height = 180) {
          if (!Array.isArray(points) || points.length < 2) return { line: '', area: '' };
          const nums = points.map(p => {
            const raw = (p !== null && typeof p === 'object') ? (p.value ?? p.count ?? 0) : p;
            const n = Number(raw);
            return Number.isFinite(n) ? Math.max(0, n) : 0;
          });
          const max = Math.max(100, ...nums);
          const coords = nums.map((v, i) => [
            Number(((i / (nums.length - 1)) * width).toFixed(1)),
            Number((height - (v / max) * (height - 16) - 8).toFixed(1))
          ]);
          const line = coords.map((c, i) => (i === 0 ? 'M' : 'L') + c[0] + ',' + c[1]).join(' ');
          const area = line + ' L' + width + ',' + height + ' L0,' + height + ' Z';
          return { line, area };
        },

        getTrajectoryDualSvg(snapshots, width = 600, height = 180) {
          if (!Array.isArray(snapshots) || snapshots.length < 2) {
            return { savesLine: '', savesArea: '', repinsLine: '', savesMax: 0, repinsMax: 0 };
          }
          const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, n) : 0; };
          const saves = snapshots.map(s => toNum(s?.save_count ?? s?.saves ?? 0));
          const repins = snapshots.map(s => toNum(s?.repin_count ?? s?.repins ?? 0));
          const savesMax = Math.max(1, ...saves);
          const repinsMax = Math.max(1, ...repins);
          const mk = (vals, maxVal) => vals.map((v, i) => {
            const x = ((i / (vals.length - 1)) * width).toFixed(1);
            const y = (height - ((v / maxVal) * (height - 16)) - 8).toFixed(1);
            return (i === 0 ? 'M' : 'L') + x + ',' + y;
          }).join(' ');
          const savesLine = mk(saves, savesMax);
          return { savesLine, savesArea: savesLine + ' L' + width + ',' + height + ' L0,' + height + ' Z', repinsLine: mk(repins, repinsMax), savesMax, repinsMax };
        },

        getVelocityAreaPath(points, width = 500, height = 75) {
          return this.getTrendsAreaPath(points, width, height);
        },

        formatVelocitySafe(val) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatVelocity === 'function') {
            return window.PAE.formatVelocity(val);
          }
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          const abs = Math.abs(n);
          const disp = Number.isInteger(n) ? Math.round(abs) : Number(abs.toFixed(1));
          if (disp === 0) return '0/d';
          return (n > 0 ? '+' : '-') + (Number.isInteger(n) ? String(disp) : disp.toFixed(1)) + '/d';
        },

        safeUrl(url) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeUrl === 'function') {
            return window.PAE.safeUrl(url);
          }
          const s = String(url || '').replace(/[\\u0000-\\u001F\\u007F]/g, '').trim().replace(/'/g, '%27');
          if (!s || /["<>]/.test(s) || s.startsWith('//') || s.startsWith('/\\\\')) return '#';
          if (s.startsWith('/') || /^https?:\\/\\//i.test(s)) return s;
          return '#';
        },

        safeImg(url) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeImageUrl === 'function') {
            return window.PAE.safeImageUrl(url);
          }
          const safe = this.safeUrl(url);
          return /^https?:[/][/]/i.test(safe) ? safe : '';
        },

        safeColor(color, fallback = '#334155') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeColor === 'function') {
            return window.PAE.safeColor(color, fallback);
          }
          const rawFb = typeof fallback === 'string' ? fallback.trim() : '';
          const fb = /^#[0-9a-fA-F]{6}$/.test(rawFb) ? rawFb : '#334155';
          const s = String(color || '').trim();
          if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
          if (/^#[0-9a-fA-F]{3}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
          return fb;
        },

        sanitizeCsvCell(val) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.sanitizeCsvCell === 'function') {
            return window.PAE.sanitizeCsvCell(val);
          }
          const raw = String(val ?? '');
          const guarded = /^[=+\\-@\\t\\r\\n]/.test(raw) ? ("'" + raw) : raw;
          return '"' + guarded.replace(/"/g, '""') + '"';
        }`;
}
