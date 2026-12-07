/**
 * Campaign Folders Client App — Campaign CRUD, Shortlink & Formatting Helpers
 */
export function getFoldersClientHelperMembers() {
  return `        async createFolder() {
          if (!this.newFolderName.trim()) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: this.newFolderName.trim(),
                description: this.newFolderDesc.trim(),
                color: this.newFolderColor,
                icon: 'folder'
              })
            });
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.openNewFolderModal = false;
              this.newFolderName = '';
              this.newFolderDesc = '';
              this.showToast('Campaign created', 'success');
              if (data.folder?.id) {
                window.location.href = '/campaigns/' + data.folder.id;
              } else {
                await this.loadFolders();
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to create campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error creating campaign: ' + e.message, 'error');
          }
        },

        confirmDeleteFolder(id) {
          this.deleteModalFolderId = id;
        },

        async executeDeleteFolder() {
          const id = this.deleteModalFolderId;
          if (!id) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + id, { method: 'DELETE' });
            if (res.ok) {
              this.foldersList = this.foldersList.filter((f) => String(f.id) !== String(id));
              this.deleteModalFolderId = null;
              this.showToast('Campaign deleted', 'success');
              if (String(this.activeFolderId) === String(id)) {
                window.location.href = '/campaigns';
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to delete campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error deleting campaign: ' + e.message, 'error');
          }
        },

        async resolveShortlinkSearch(url) {
          if (!url) return;
          try {
            const res = await window.apiFetch('/api/pins/resolve-shortlink?url=' + encodeURIComponent(url), { timeout: 8000 });
            if (!res.ok) return;
            const data = await res.json().catch(() => ({}));
            if (data?.success && data.pin_id) {
              this.searchQuery = String(data.pin_id);
              this.showToast('Resolved pin.it shortlink to Pin #' + data.pin_id, 'success');
            }
          } catch (_) {}
        },

        async openCreatorVisualFeed(username) {
          const cleanUser = String(username || '').replace(/^@+/, '').trim();
          if (!cleanUser) return;
          this.boardFeedModalTitle = '';
          this.visualFeedUsername = cleanUser;
          this.visualFeedUser = { username: cleanUser };
          this.visualFeedPins = [];
          this.isVisualFeedLoading = true;
          this.isVisualFeedModalOpen = true;
          this._refreshIcons();
          try {
            const res = await window.apiFetch('/api/creators/' + encodeURIComponent(cleanUser) + '/latest-pins');
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              if (data?.success) {
                this.visualFeedPins = data.pins || [];
                if (data.user) this.visualFeedUser = data.user;
              } else {
                this.showToast('Failed to fetch visual feed: ' + (data.message || data.error || 'Unknown error'), 'error');
              }
            } else {
              this.showToast('Could not load visual feed', 'error');
            }
          } catch (err) {
            this.showToast('Network error loading visual feed: ' + err.message, 'error');
          } finally {
            this.isVisualFeedLoading = false;
            this._refreshIcons();
          }
        },

        scrollToSection(id) {
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
              if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth' });
            });
          }
        },

        formatUniversalAge(days) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatUniversalAge === 'function') {
            return window.PAEFormatters.formatUniversalAge(days);
          }
          if (days == null || isNaN(days) || days === '') return '—';
          const numDays = Number(days);
          return numDays >= 365 ? (numDays / 365).toFixed(1) + 'y' : Math.floor(numDays) + 'd';
        },

        formatNumber(n) {
          if (n === null || n === undefined || n === '') return '—';
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatNumber === 'function') {
            return window.PAEFormatters.formatNumber(n);
          }
          return Number(n).toLocaleString();
        },

        safeUrl(url) {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeUrl === 'function') {
            return window.PAEFormatters.safeUrl(url);
          }
          if (!url) return '#';
          const s = String(url).replace(/[\\u0000-\\u001F\\u007F]/g, '').trim();
          return (/^https?:\\/\\//i.test(s) || (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\\\'))) ? s : '#';
        },

        safeImg(url) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeImageUrl === 'function') {
            return window.PAE.safeImageUrl(url);
          }
          const safe = this.safeUrl(url);
          return /^https?:[/][/]/i.test(safe) ? safe : '';
        },

        safeColor(color, fallback = '#475569') {
          if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.safeColor === 'function') {
            return window.PAEFormatters.safeColor(color, fallback);
          }
          const rawFb = typeof fallback === 'string' ? fallback.trim() : '';
          const fb = /^#[0-9a-fA-F]{6}$/.test(rawFb) ? rawFb : '#475569';
          if (!color || typeof color !== 'string') return fb;
          const s = color.trim();
          if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
          if (/^#[0-9a-fA-F]{3}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
          return fb;
        }`;
}
