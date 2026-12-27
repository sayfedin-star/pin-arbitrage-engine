/**
 * src/ui/app-sidebar.mjs
 *
 * Calm Slate Monochrome Unified App Sidebar, Skip-to-Content Link, Topbar,
 * and Mobile Navigation Drawer. Highlights every primary workspace and studio
 * distinctly: /radar, /discover, /campaigns, /watchlist, /creators, /keywords,
 * /domains, and /settings.
 */

import { renderClientJsScriptTag } from './client-assets.mjs';
import { renderCommandPaletteModalHtml } from './app-sidebar-palette-modal.mjs';
import { compactHtmlFragment } from './shared-head.mjs';
import { renderIcon, renderDynamicIcon } from './shared/pae-icon.mjs';
import { requestContextStorage } from '../http/security-and-response.mjs';

function renderWorkspaceSwitcherHtml() {
  return `
        <div x-data="paeWorkspaceSwitcher()" x-init="init()" class="relative pb-3 border-b pae-border">
          <button
            type="button"
            @click="(isSidebarCollapsed && !isMobileMenuOpen) ? (toggleSidebar(), open = true) : (open = !open)"
            :aria-expanded="open ? 'true' : 'false'"
            :title="'Workspace: ' + activeWorkspaceName()"
            aria-label="Switch Active Workspace"
            class="pae-btn w-full justify-between px-2.5 py-2 font-semibold bg-slate-50 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100"
            :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!w-10 !h-10 !mx-auto !justify-center !p-0' : ''">
            <div class="flex items-center space-x-2 min-w-0" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!space-x-0 justify-center' : ''">
              <span class="w-6 h-6 rounded-lg bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                ${renderIcon('layers', 'w-3.5 h-3.5')}
              </span>
              <div x-show="isMobileMenuOpen || !isSidebarCollapsed" class="min-w-0 text-left">
                <div class="text-[9px] pae-num uppercase tracking-wider pae-muted leading-none mb-0.5">Workspace</div>
                <div class="truncate text-xs font-semibold leading-tight" x-text="activeWorkspaceName()">Default Workspace</div>
              </div>
            </div>
            ${renderIcon('chevrons-up-down', 'w-3.5 h-3.5 text-slate-400 shrink-0', 'x-show="isMobileMenuOpen || !isSidebarCollapsed"')}
          </button>
          <div
            x-show="open && (isMobileMenuOpen || !isSidebarCollapsed)"
            x-cloak
            @click.outside="open = false"
            class="pae-surface absolute left-0 right-0 mt-1.5 z-50 p-1.5 rounded-xl shadow-xl space-y-1">
            <template x-for="ws in workspaces" :key="ws.id">
              <button
                type="button"
                @click="switchWorkspace(ws.id)"
                class="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer"
                :class="ws.id === activeWorkspaceId ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                <span class="truncate" x-text="ws.name"></span>
                <span class="text-[10px] pae-num opacity-75" x-text="ws.campaign_count || 0"></span>
              </button>
            </template>
            <div class="pt-1 mt-1 border-t pae-border">
              <form x-show="creating" @submit.prevent="createNewWorkspace()" class="flex items-center space-x-1">
                <input
                  type="text"
                  x-model="newWorkspaceName"
                  placeholder="e.g. Home Decor"
                  aria-label="New Workspace Name"
                  maxlength="80"
                  class="pae-input flex-1 min-w-0 px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-950" />
                <button type="submit" :disabled="saving" class="pae-btn-pri px-2 py-1 text-[11px] rounded-lg">Add</button>
              </form>
              <button
                type="button"
                x-show="!creating"
                @click="creating = true"
                class="w-full flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                ${renderIcon('plus', 'w-3.5 h-3.5')}
                <span>New Workspace</span>
              </button>
              <div x-show="errorMsg" x-cloak x-text="errorMsg" class="mt-1 px-2 text-[10px] text-slate-600 dark:text-slate-300"></div>
            </div>
          </div>
        </div>`;
}

function renderAppTopbar({
  refreshHandler = 'window.location.reload()',
  isDashboardSpa = false,
  refreshLoadingExpr = '',
  customHeaderLeftHtml = '',
  customHeaderRightHtml = ''
} = {}) {
  const darkExpr = 'isDark';
  const effectiveLoadingExpr = refreshLoadingExpr || (isDashboardSpa ? 'isLoading' : '');
  const loadingSpinAttr = effectiveLoadingExpr ? ` :class="{'animate-spin': ${effectiveLoadingExpr}}"` : '';
  const disabledRefreshAttr = effectiveLoadingExpr ? ` :disabled="${effectiveLoadingExpr}"` : '';
  const hasCustomHeader = Boolean(customHeaderLeftHtml || customHeaderRightHtml);
  const hasRefreshHandler = Boolean(String(refreshHandler || '').trim());
  const iconBtnCls = 'pae-icon-btn h-9 w-9 active:scale-95 shadow-2xs';

  if (hasCustomHeader) {
    return `
  <header
    class="flex sticky top-0 z-30 transition-all duration-300 ease-in-out border-b pae-border bg-white/95 dark:bg-slate-950/95 backdrop-blur-xl px-4 lg:px-6 py-2.5 items-center justify-between gap-3 shadow-xs md:ml-64 lg:ml-72"
    :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="flex items-center gap-2.5 min-w-0">
      <button
        type="button"
        @click="isMobileMenuOpen = !isMobileMenuOpen"
        aria-label="Toggle Navigation Menu"
        class="md:hidden ${iconBtnCls} shrink-0"
        title="Toggle Navigation Menu">
        ${renderIcon('menu', 'w-4 h-4')}
      </button>

      ${customHeaderLeftHtml}
    </div>

    <div class="flex items-center gap-2 shrink-0">
      ${customHeaderRightHtml}

      <button
        type="button"
        @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette'))"
        aria-label="Search or Jump (Cmd+K)"
        class="${iconBtnCls}"
        title="Search or Jump to Studio (Cmd+K)">
        ${renderIcon('search', 'w-4 h-4')}
      </button>

      <button
        type="button"
        @click="toggleTheme()"
        class="${iconBtnCls}"
        :title="${darkExpr} ? 'Switch to Light Mode' : 'Switch to Dark Mode'"
        aria-label="Toggle color theme">
        <span class="inline-flex">${renderDynamicIcon(`${darkExpr} ? 'sun' : 'moon'`, 'w-4 h-4')}</span>
      </button>

      ${hasRefreshHandler ? `<button
        type="button"
        @click="${refreshHandler}"${disabledRefreshAttr}
        class="${iconBtnCls}"
        title="Refresh View Data"
        aria-label="Refresh View Data">
        ${renderIcon('rotate-cw', 'w-4 h-4', loadingSpinAttr)}
      </button>` : ''}
    </div>
  </header>`;
  }

  return `
  <header
    class="hidden md:flex sticky top-0 z-30 transition-all duration-300 ease-in-out border-b pae-border bg-white/95 dark:bg-slate-950/95 backdrop-blur-xl px-4 lg:px-6 py-2.5 items-center justify-between gap-4 shadow-xs md:ml-64 lg:ml-72"
    :class="isSidebarCollapsed ? '!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="flex items-center gap-3 min-w-0">
      <button
        type="button"
        @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette'))"
        class="pae-btn justify-between gap-3 px-3.5 py-1.5 pae-muted bg-slate-50 dark:bg-slate-900 w-56 md:w-64 lg:w-80 group shadow-2xs text-left"
        title="Search or Jump to Studio (Cmd+K)">
        <div class="flex items-center gap-2 truncate">
          ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 dark:text-slate-500 group-hover:text-slate-900 dark:group-hover:text-slate-100 transition-colors shrink-0')}
          <span class="truncate pae-muted">Quick search pins, creators...</span>
        </div>
        <div class="flex items-center gap-1 font-mono text-[10px] shrink-0">
          <kbd class="pae-surface px-1.5 py-0.5 rounded pae-muted shadow-2xs font-semibold">Cmd+K</kbd>
        </div>
      </button>
    </div>

    <div class="flex items-center gap-2 shrink-0">
      <button
        type="button"
        @click="toggleTheme()"
        class="${iconBtnCls}"
        :title="${darkExpr} ? 'Switch to Light Mode' : 'Switch to Dark Mode'"
        aria-label="Toggle color theme">
        <span class="inline-flex">${renderDynamicIcon(`${darkExpr} ? 'sun' : 'moon'`, 'w-4 h-4')}</span>
      </button>

      ${hasRefreshHandler ? `<button
        type="button"
        @click="${refreshHandler}"${disabledRefreshAttr}
        class="${iconBtnCls}"
        title="Refresh View Data"
        aria-label="Refresh View Data">
        ${renderIcon('rotate-cw', 'w-4 h-4', loadingSpinAttr)}
      </button>` : ''}
    </div>
  </header>`;
}

export function renderAppSidebar({
  activeNav = 'radar',
  refreshHandler = 'window.location.reload()',
  isDashboardSpa = false,
  showTopbar = true,
  refreshLoadingExpr = '',
  customHeaderLeftHtml = '',
  customHeaderRightHtml = ''
} = {}) {
  const hasCustomHeader = Boolean(customHeaderLeftHtml || customHeaderRightHtml);
  const hasRefreshHandler = Boolean(String(refreshHandler || '').trim());
  const norm = String(activeNav || 'radar').trim().toLowerCase();

  const resolvedNavKey = (() => {
    if (norm === 'discover' || norm === 'newborn' || norm === 'discovery') return 'discover';
    if (norm === 'campaigns' || norm === 'folders' || norm === 'folder') return 'campaigns';
    if (norm === 'watchlist') return 'watchlist';
    if (norm === 'creators' || norm === 'creator') return 'creators';
    if (norm === 'keywords' || norm === 'keyword' || norm === 'related_pins') return 'keywords';
    if (norm === 'domains' || norm === 'domain') return 'domains';
    if (norm === 'settings') return 'settings';
    return 'radar';
  })();

  const activeClass = ' bg-slate-900 text-white font-semibold border-slate-900 shadow-xs hover:bg-slate-800 hover:text-white dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 dark:hover:bg-white dark:hover:text-slate-900';
  const iconActive = 'text-white dark:text-slate-900';
  const iconInactive = 'text-slate-400 dark:text-slate-500';

  const darkExpr = 'isDark';
  const loadingExpr = refreshLoadingExpr || (isDashboardSpa ? 'isLoading' : '');
  const loadingSpinAttr = loadingExpr ? ` :class="{'animate-spin': ${loadingExpr}}"` : '';
  const disabledRefreshAttr = loadingExpr ? ` :disabled="${loadingExpr}"` : '';

  const NAV_ITEMS = [
    { key: 'radar', href: '/radar', label: 'Radar', icon: 'radar', active: resolvedNavKey === 'radar' },
    { key: 'discover', href: '/discover', label: 'Discover', icon: 'sparkles', active: resolvedNavKey === 'discover' },
    { key: 'campaigns', href: '/campaigns', label: 'Campaigns', icon: 'folder-kanban', active: resolvedNavKey === 'campaigns' },
    { key: 'watchlist', href: '/watchlist', label: 'Watchlist', icon: 'bookmark', active: resolvedNavKey === 'watchlist' },
    { key: 'creators', href: '/creators', label: 'Creators', icon: 'users', active: resolvedNavKey === 'creators' },
    { key: 'keywords', href: '/keywords', label: 'Keywords', icon: 'search', active: resolvedNavKey === 'keywords' },
    { key: 'domains', href: '/domains', label: 'Domains', icon: 'globe', active: resolvedNavKey === 'domains' },
    { key: 'settings', href: '/settings', label: 'Settings', icon: 'settings', active: resolvedNavKey === 'settings' }
  ];

  const renderNavItems = () => NAV_ITEMS.map((item) => `
          <a
            href="${item.href}"
            data-nav-key="${item.key}"${item.active ? ' aria-current="page"' : ''}
            @click="isMobileMenuOpen = false"
            class="pae-nav-link${item.active ? activeClass : ''}"
            :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!w-10 !h-10 !justify-center !p-0' : ''"
            title="${item.label}">
            <div class="flex items-center space-x-2.5" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!space-x-0 justify-center' : ''">
              ${renderIcon(item.icon, `w-4 h-4 shrink-0 ${item.active ? iconActive : iconInactive}`)}
              <span x-show="isMobileMenuOpen || !isSidebarCollapsed" class="truncate">${item.label}</span>
            </div>
          </a>`).join('\n');

  const renderFooterShortcut = () => `
        <button
          type="button"
          @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette')); isMobileMenuOpen = false"
          class="pae-btn w-full justify-between px-3 py-2 active:scale-95"
          :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!w-10 !h-10 !p-0 !justify-center mx-auto' : ''"
          title="Quick Jump &amp; Search (Cmd+K)">
          <span class="flex items-center truncate space-x-2" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!space-x-0 justify-center' : ''">
            ${renderIcon('command', 'w-3.5 h-3.5 shrink-0 text-slate-400 dark:text-slate-500')}
            <span x-show="isMobileMenuOpen || !isSidebarCollapsed" class="truncate text-[11px]">Quick Search</span>
          </span>
          <kbd x-show="isMobileMenuOpen || !isSidebarCollapsed" class="pae-badge rounded px-1.5 py-0.5 text-[10px] font-mono">Cmd+K</kbd>
        </button>`;

  const hasSessionCsrf = Boolean(String(requestContextStorage.getStore()?.csrfToken || '').trim());

  const renderLogoutButton = () => `
        <button
          type="button"
          @click="isMobileMenuOpen = false; window.PAE && typeof window.PAE.logout === 'function' && window.PAE.logout()"
          class="pae-btn w-full justify-start px-3 py-2 active:scale-95"
          :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!w-10 !h-10 !p-0 !justify-center mx-auto' : ''"
          title="Sign Out"
          aria-label="Sign Out">
          <span class="flex items-center truncate space-x-2" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!space-x-0 justify-center' : ''">
            ${renderIcon('log-out', 'w-3.5 h-3.5 shrink-0 text-slate-400 dark:text-slate-500')}
            <span x-show="isMobileMenuOpen || !isSidebarCollapsed" class="truncate text-[11px]">Sign Out</span>
          </span>
        </button>`;

  const mobBtnCls = 'pae-icon-btn h-9 w-9';

  const html = `
  <a href="#main-content" class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:px-4 focus:py-2 focus:rounded-xl focus:bg-slate-900 focus:text-white dark:focus:bg-slate-100 dark:focus:text-slate-900 focus:text-xs focus:font-semibold focus:shadow-lg">Skip to main content</a>

  ${hasCustomHeader ? '' : `<!-- Mobile Top Header -->
  <header class="md:hidden border-b pae-border bg-white/95 dark:bg-slate-950/95 backdrop-blur-xl sticky top-0 z-40 px-4 py-2.5 flex items-center justify-between shadow-xs">
    <div class="flex items-center space-x-2.5">
      <button type="button" @click="isMobileMenuOpen = !isMobileMenuOpen" aria-label="Toggle Navigation Menu" class="${mobBtnCls}" title="Toggle Navigation Menu">
        ${renderIcon('menu', 'w-5 h-5')}
      </button>
      <a href="/radar" class="flex items-center space-x-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-lg">
        <div class="h-8 w-8 rounded-lg bg-slate-900 dark:bg-slate-100 flex items-center justify-center text-white dark:text-slate-900 shadow-xs">
          ${renderIcon('cpu', 'w-4 h-4')}
        </div>
        <span class="font-bold text-sm tracking-tight pae-text">Pin Arbitrage</span>
      </a>
    </div>
    <div class="flex items-center space-x-1.5">
      <button type="button" @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette'))" aria-label="Search" class="${mobBtnCls}" title="Search or Jump (Cmd+K)">
        ${renderIcon('search', 'w-4 h-4')}
      </button>
      <button type="button" @click="toggleTheme()" aria-label="Toggle Theme" class="${mobBtnCls}" :title="${darkExpr} ? 'Light Mode' : 'Dark Mode'">
        <span class="inline-flex">${renderDynamicIcon(`${darkExpr} ? 'sun' : 'moon'`, 'w-4 h-4')}</span>
      </button>
      ${hasRefreshHandler ? `<button type="button" @click="${refreshHandler}"${disabledRefreshAttr} aria-label="Refresh Data" class="${mobBtnCls}" title="Refresh Data">
        ${renderIcon('rotate-cw', 'w-4 h-4', loadingSpinAttr)}
      </button>` : ''}
    </div>
  </header>`}

  <!-- Mobile Drawer Backdrop -->
  <div
    x-show="isMobileMenuOpen"
    x-cloak
    class="pae-backdrop z-40 md:hidden transition-opacity"
    @click="isMobileMenuOpen = false"
    @keydown.escape.window="isMobileMenuOpen = false"></div>

  <!-- Unified Responsive Sidebar (Desktop Permanent + Mobile Slide-Over) -->
  <aside
    aria-label="Navigation Menu"
    class="fixed inset-y-0 left-0 z-50 md:z-40 bg-white dark:bg-slate-900 border-r pae-border flex-col justify-between shadow-2xl md:shadow-xs overflow-y-auto overflow-x-hidden transition-all duration-300 ease-in-out"
    :class="isMobileMenuOpen ? 'flex w-72' : (isSidebarCollapsed ? 'hidden md:flex !w-20' : 'hidden md:flex w-64 lg:w-72')">

    <div class="p-4 lg:p-5 space-y-4 transition-all duration-300" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!p-3 space-y-4' : 'p-4 lg:p-5 space-y-4'">
      <div class="flex items-center justify-between transition-all duration-300" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? 'flex-col space-y-2.5 items-center !justify-center' : 'justify-between'">
        <a href="/radar" @click="isMobileMenuOpen = false" class="flex items-center space-x-3 overflow-hidden group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-xl">
          <div class="h-10 w-10 rounded-xl bg-slate-900 dark:bg-slate-100 flex items-center justify-center shadow-xs text-white dark:text-slate-900 shrink-0 transition">
            ${renderIcon('cpu', 'w-5 h-5')}
          </div>
          <div x-show="isMobileMenuOpen || !isSidebarCollapsed" x-transition.opacity.duration.200ms class="overflow-hidden whitespace-nowrap">
            <span class="font-bold text-sm lg:text-base tracking-tight pae-text truncate block">Pin Arbitrage</span>
            <span class="text-[10px] font-mono pae-muted">Intelligence Studio</span>
          </div>
        </a>

        <button
          type="button"
          @click="isMobileMenuOpen = false"
          aria-label="Close Navigation Menu"
          class="md:hidden text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer">
          ${renderIcon('x', 'w-5 h-5')}
        </button>

        <button
          type="button"
          @click="toggleSidebar()"
          class="hidden md:inline-flex p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition active:scale-95 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer"
          :class="isSidebarCollapsed ? 'w-8 h-8 items-center justify-center' : ''"
          :title="isSidebarCollapsed ? 'Expand Sidebar (Ctrl+B)' : 'Collapse Sidebar (Ctrl+B)'"
          :aria-expanded="(!isSidebarCollapsed).toString()"
          aria-label="Toggle Sidebar">
          <span x-show="!isSidebarCollapsed" class="inline-flex">${renderIcon('chevrons-left', 'w-4 h-4')}</span>
          <span x-show="isSidebarCollapsed" x-cloak class="inline-flex">${renderIcon('chevrons-right', 'w-4 h-4')}</span>
        </button>
      </div>

      ${renderWorkspaceSwitcherHtml()}

      <nav class="space-y-1 pt-1" aria-label="Primary Navigation" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? 'flex flex-col items-center' : ''">
        ${renderNavItems()}
      </nav>
    </div>

    <div class="p-4 space-y-3 border-t pae-border bg-slate-50/70 dark:bg-slate-950/60 transition-all duration-300" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? '!p-3 !space-y-2' : 'p-4 space-y-3'">
      ${renderFooterShortcut()}
      ${hasSessionCsrf ? renderLogoutButton() : ''}
      ${!showTopbar ? `
      <div :class="(isSidebarCollapsed && !isMobileMenuOpen) ? 'flex flex-col space-y-2 items-center' : 'flex items-center justify-between pt-1'">
        <button type="button" @click="toggleTheme()" class="pae-btn active:scale-95 shadow-xs" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? 'w-10 h-10 p-0' : 'flex-1 mr-2 space-x-2 py-2 px-3'" title="Switch Theme" aria-label="Toggle theme">
          <span class="inline-flex">${renderDynamicIcon(`${darkExpr} ? 'sun' : 'moon'`, 'w-3.5 h-3.5')}</span>
          <span x-show="isMobileMenuOpen || !isSidebarCollapsed" x-text="${darkExpr} ? 'Light' : 'Dark'"></span>
        </button>
        ${hasRefreshHandler ? `<button type="button" @click="${refreshHandler}"${disabledRefreshAttr} class="pae-icon-btn active:scale-95 shadow-xs" :class="(isSidebarCollapsed && !isMobileMenuOpen) ? 'w-10 h-10 p-0' : 'p-2'" title="Refresh Data" aria-label="Refresh Data">
          ${renderIcon('rotate-cw', 'w-4 h-4', loadingSpinAttr)}
        </button>` : ''}
      </div>` : ''}
    </div>
  </aside>

  ${showTopbar ? renderAppTopbar({ refreshHandler, isDashboardSpa, refreshLoadingExpr, customHeaderLeftHtml, customHeaderRightHtml }) : ''}
  ${renderCommandPaletteModalHtml()}
`;
  return `${compactHtmlFragment(html)}\n${renderClientJsScriptTag('command-palette')}\n`;
}
