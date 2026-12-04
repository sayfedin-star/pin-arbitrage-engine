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

function renderWorkspaceSwitcherHtml({ isMobile = false } = {}) {
  const wrapClass = isMobile
    ? 'relative'
    : 'relative pb-3 border-b border-slate-200 dark:border-slate-800';
  const btnCollapseAttr = isMobile
    ? ''
    : `\n          :class="isSidebarCollapsed ? '!w-10 !h-10 !mx-auto !justify-center !p-0' : ''"`;
  const innerCollapseAttr = isMobile
    ? ''
    : ` :class="isSidebarCollapsed ? '!space-x-0 justify-center' : ''"`;
  const clickExpr = isMobile
    ? 'open = !open'
    : 'isSidebarCollapsed ? (toggleSidebar(), open = true) : (open = !open)';
  const menuShowExpr = isMobile ? 'open' : 'open && !isSidebarCollapsed';
  const menuClass = isMobile
    ? 'mt-1.5 p-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg space-y-1'
    : 'absolute left-0 right-0 mt-1.5 z-50 p-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl space-y-1';
  const labelHtml = isMobile
    ? `<span class="truncate" x-text="activeWorkspaceName()">Default Workspace</span>`
    : `<div x-show="!isSidebarCollapsed" class="min-w-0 text-left">
              <div class="text-[9px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400 leading-none mb-0.5">Workspace</div>
              <div class="truncate text-xs font-semibold leading-tight" x-text="activeWorkspaceName()">Default Workspace</div>
            </div>`;
  const chevronShow = isMobile ? '' : 'x-show="!isSidebarCollapsed" ';

  return `
        <div x-data="paeWorkspaceSwitcher()" x-init="init()" class="${wrapClass}">
          <button
            type="button"
            @click="${clickExpr}"
            :aria-expanded="open ? 'true' : 'false'"
            :title="'Workspace: ' + activeWorkspaceName()"
            aria-label="Switch Active Workspace"
            class="w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"${btnCollapseAttr}>
            <div class="flex items-center space-x-2 min-w-0"${innerCollapseAttr}>
              <span class="w-6 h-6 rounded-lg bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                <i data-lucide="layers" class="w-3.5 h-3.5" aria-hidden="true"></i>
              </span>
              ${labelHtml}
            </div>
            <i ${chevronShow}data-lucide="chevrons-up-down" class="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true"></i>
          </button>
          <div
            x-show="${menuShowExpr}"
            x-cloak
            @click.outside="open = false"
            class="${menuClass}">
            <template x-for="ws in workspaces" :key="ws.id">
              <button
                type="button"
                @click="switchWorkspace(ws.id)"
                class="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer"
                :class="ws.id === activeWorkspaceId ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                <span class="truncate" x-text="ws.name"></span>
                <span class="text-[10px] font-mono tabular-nums opacity-75" x-text="ws.campaign_count || 0"></span>
              </button>
            </template>
            <div class="pt-1 mt-1 border-t border-slate-200 dark:border-slate-800">
              <form x-show="creating" @submit.prevent="createNewWorkspace()" class="flex items-center space-x-1">
                <input
                  type="text"
                  x-model="newWorkspaceName"
                  placeholder="e.g. Home Decor"
                  aria-label="New Workspace Name"
                  maxlength="80"
                  class="flex-1 min-w-0 px-2 py-1 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                <button type="submit" :disabled="saving" class="px-2 py-1 text-[11px] font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white cursor-pointer">Add</button>
              </form>
              <button
                type="button"
                x-show="!creating"
                @click="creating = true"
                class="w-full flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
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
  const darkExpr = `(typeof isDark !== 'undefined' ? isDark : (typeof darkMode !== 'undefined' ? darkMode : false))`;
  const effectiveLoadingExpr = refreshLoadingExpr || (isDashboardSpa ? 'isLoading' : '');
  const loadingSpinAttr = effectiveLoadingExpr ? ` :class="{'animate-spin': ${effectiveLoadingExpr}}"` : '';
  const disabledRefreshAttr = effectiveLoadingExpr ? ` :disabled="${effectiveLoadingExpr}"` : '';
  const hasCustomHeader = Boolean(customHeaderLeftHtml || customHeaderRightHtml);
  const iconBtnCls = 'p-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 transition active:scale-95 shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';

  if (hasCustomHeader) {
    return `
  <header
    class="flex sticky top-0 z-30 transition-all duration-300 ease-in-out border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-xl px-4 lg:px-6 py-2.5 items-center justify-between gap-3 shadow-xs md:ml-64 lg:ml-72"
    :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="flex items-center gap-2.5 min-w-0">
      <button
        type="button"
        @click="isMobileMenuOpen = !isMobileMenuOpen"
        aria-label="Toggle Navigation Menu"
        class="md:hidden ${iconBtnCls} shrink-0"
        title="Toggle Navigation Menu">
        <i data-lucide="menu" class="w-4 h-4" aria-hidden="true"></i>
      </button>

      <button
        type="button"
        @click="toggleSidebar()"
        class="hidden md:inline-flex ${iconBtnCls} shrink-0"
        :title="isSidebarCollapsed ? 'Expand Sidebar (Ctrl+B)' : 'Collapse Sidebar (Ctrl+B)'"
        aria-label="Toggle Sidebar">
        <span x-show="!isSidebarCollapsed" class="inline-flex items-center justify-center"><i data-lucide="chevrons-left" class="w-4 h-4" aria-hidden="true"></i></span>
        <span x-show="isSidebarCollapsed" x-cloak class="inline-flex items-center justify-center"><i data-lucide="chevrons-right" class="w-4 h-4" aria-hidden="true"></i></span>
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
        <i data-lucide="search" class="w-4 h-4" aria-hidden="true"></i>
      </button>

      <button
        type="button"
        @click="toggleTheme()"
        class="${iconBtnCls}"
        :title="${darkExpr} ? 'Switch to Light Mode' : 'Switch to Dark Mode'"
        aria-label="Toggle color theme">
        <span x-show="!${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="moon" class="w-4 h-4" aria-hidden="true"></i></span>
        <span x-show="${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="sun" class="w-4 h-4" aria-hidden="true"></i></span>
      </button>

      <button
        type="button"
        @click="${refreshHandler}"${disabledRefreshAttr}
        class="${iconBtnCls}"
        title="Refresh View Data"
        aria-label="Refresh View Data">
        <i data-lucide="rotate-cw"${loadingSpinAttr} class="w-4 h-4" aria-hidden="true"></i>
      </button>
    </div>
  </header>`;
  }

  return `
  <header
    class="hidden md:flex sticky top-0 z-30 transition-all duration-300 ease-in-out border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-xl px-4 lg:px-6 py-2.5 items-center justify-between gap-4 shadow-xs md:ml-64 lg:ml-72"
    :class="isSidebarCollapsed ? '!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="flex items-center gap-3 min-w-0">
      <button
        type="button"
        @click="toggleSidebar()"
        class="${iconBtnCls} shrink-0"
        :title="isSidebarCollapsed ? 'Expand Sidebar (Ctrl+B)' : 'Collapse Sidebar (Ctrl+B)'"
        aria-label="Toggle Sidebar">
        <span x-show="!isSidebarCollapsed" class="inline-flex items-center justify-center"><i data-lucide="chevrons-left" class="w-4 h-4" aria-hidden="true"></i></span>
        <span x-show="isSidebarCollapsed" x-cloak class="inline-flex items-center justify-center"><i data-lucide="chevrons-right" class="w-4 h-4" aria-hidden="true"></i></span>
      </button>

      <button
        type="button"
        @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette'))"
        class="flex items-center justify-between gap-3 px-3.5 py-1.5 text-xs text-slate-500 dark:text-slate-400 bg-slate-50 hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl transition-all w-56 md:w-64 lg:w-80 group shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 text-left cursor-pointer"
        title="Search or Jump to Studio (Cmd+K)">
        <div class="flex items-center gap-2 truncate">
          <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 group-hover:text-slate-900 dark:group-hover:text-slate-100 transition-colors shrink-0" aria-hidden="true"></i>
          <span class="truncate text-slate-500 dark:text-slate-400">Quick search pins, creators...</span>
        </div>
        <div class="flex items-center gap-1 font-mono text-[10px] shrink-0">
          <kbd class="px-1.5 py-0.5 rounded bg-white dark:bg-slate-950 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 shadow-2xs font-semibold">Cmd+K</kbd>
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
        <span x-show="!${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="moon" class="w-4 h-4" aria-hidden="true"></i></span>
        <span x-show="${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="sun" class="w-4 h-4" aria-hidden="true"></i></span>
      </button>

      <button
        type="button"
        @click="${refreshHandler}"${disabledRefreshAttr}
        class="${iconBtnCls}"
        title="Refresh View Data"
        aria-label="Refresh View Data">
        <i data-lucide="rotate-cw"${loadingSpinAttr} class="w-4 h-4" aria-hidden="true"></i>
      </button>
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

  const inactiveClass = 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/80 hover:text-slate-900 dark:hover:text-slate-100 border border-transparent font-medium';
  const activeClass = 'bg-slate-900 text-white font-semibold border border-slate-900 shadow-xs dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100';
  const iconActive = 'text-white dark:text-slate-900 shrink-0';
  const iconInactive = 'text-slate-400 dark:text-slate-500 shrink-0';

  const darkExpr = `(typeof isDark !== 'undefined' ? isDark : (typeof darkMode !== 'undefined' ? darkMode : false))`;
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

  const renderDesktopNavItems = () => NAV_ITEMS.map((item) => `
          <a
            href="${item.href}"
            data-nav-key="${item.key}"${item.active ? '\n            aria-current="page"' : ''}
            class="relative flex items-center w-full justify-between px-3 py-2 rounded-xl text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 ${item.active ? activeClass : inactiveClass}"
            :class="isSidebarCollapsed ? '!w-10 !h-10 !justify-center !p-0' : 'w-full justify-between px-3 py-2'"
            title="${item.label}">
            <div class="flex items-center space-x-2.5" :class="isSidebarCollapsed ? '!space-x-0 justify-center' : 'space-x-2.5'">
              <i data-lucide="${item.icon}" class="w-4 h-4 shrink-0 ${item.active ? iconActive : iconInactive}" aria-hidden="true"></i>
              <span x-show="!isSidebarCollapsed" class="truncate">${item.label}</span>
            </div>
          </a>`).join('\n');

  const renderMobileNavItems = () => NAV_ITEMS.map((item) => `
          <a
            href="${item.href}"
            data-nav-key="${item.key}"${item.active ? '\n            aria-current="page"' : ''}
            @click="isMobileMenuOpen = false"
            class="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 ${item.active ? activeClass : inactiveClass}">
            <div class="flex items-center space-x-2.5">
              <i data-lucide="${item.icon}" class="w-4 h-4 shrink-0 ${item.active ? iconActive : iconInactive}" aria-hidden="true"></i>
              <span>${item.label}</span>
            </div>
          </a>`).join('\n');

  const renderFooterShortcut = (isMobile) => `
        <button
          type="button"
          @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette'))${isMobile ? '; isMobileMenuOpen = false' : ''}"
          class="flex items-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 transition active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer w-full justify-between px-3 py-2 text-xs font-medium"${isMobile ? '' : ' :class="isSidebarCollapsed ? \'!w-10 !h-10 !p-0 !justify-center mx-auto\' : \'w-full justify-between px-3 py-2\'"'}
          title="Quick Jump &amp; Search (Cmd+K)">
          <span class="flex items-center truncate space-x-2"${isMobile ? '' : ' :class="isSidebarCollapsed ? \'!space-x-0 justify-center\' : \'space-x-2\'"'}>
            <i data-lucide="command" class="w-3.5 h-3.5 shrink-0 text-slate-400 dark:text-slate-500" aria-hidden="true"></i>
            <span ${isMobile ? '' : 'x-show="!isSidebarCollapsed" '}class="truncate text-[11px]">Quick Search</span>
          </span>
          <kbd ${isMobile ? '' : 'x-show="!isSidebarCollapsed" '}class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-950 text-[10px] font-mono text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700">Cmd+K</kbd>
        </button>`;

  const mobBtnCls = 'p-2 rounded-xl border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';

  return `
  <a href="#main-content" class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:px-4 focus:py-2 focus:rounded-xl focus:bg-slate-900 focus:text-white dark:focus:bg-slate-100 dark:focus:text-slate-900 focus:text-xs focus:font-semibold focus:shadow-lg">Skip to main content</a>

  ${hasCustomHeader ? '' : `<!-- Mobile Top Header -->
  <header class="md:hidden border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-xl sticky top-0 z-40 px-4 py-2.5 flex items-center justify-between shadow-xs">
    <div class="flex items-center space-x-2.5">
      <button type="button" @click="isMobileMenuOpen = !isMobileMenuOpen" aria-label="Toggle Navigation Menu" class="${mobBtnCls}" title="Toggle Navigation Menu">
        <i data-lucide="menu" class="w-5 h-5" aria-hidden="true"></i>
      </button>
      <a href="/radar" class="flex items-center space-x-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-lg">
        <div class="h-8 w-8 rounded-lg bg-slate-900 dark:bg-slate-100 flex items-center justify-center text-white dark:text-slate-900 shadow-xs">
          <i data-lucide="cpu" class="w-4 h-4" aria-hidden="true"></i>
        </div>
        <span class="font-bold text-sm tracking-tight text-slate-900 dark:text-slate-100">Pin Arbitrage</span>
      </a>
    </div>
    <div class="flex items-center space-x-1.5">
      <button type="button" @click="window.dispatchEvent(new CustomEvent('pae:open-command-palette'))" aria-label="Search" class="${mobBtnCls}" title="Search or Jump (Cmd+K)">
        <i data-lucide="search" class="w-4 h-4" aria-hidden="true"></i>
      </button>
      <button type="button" @click="toggleTheme()" aria-label="Toggle Theme" class="${mobBtnCls}" :title="${darkExpr} ? 'Light Mode' : 'Dark Mode'">
        <span x-show="!${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="moon" class="w-4 h-4" aria-hidden="true"></i></span>
        <span x-show="${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="sun" class="w-4 h-4" aria-hidden="true"></i></span>
      </button>
      <button type="button" @click="${refreshHandler}"${disabledRefreshAttr} aria-label="Refresh Data" class="${mobBtnCls}" title="Refresh Data">
        <i data-lucide="rotate-cw"${loadingSpinAttr} class="w-4 h-4" aria-hidden="true"></i>
      </button>
    </div>
  </header>`}

  <!-- Mobile Drawer -->
  <div
    x-show="isMobileMenuOpen"
    x-cloak
    class="fixed inset-0 z-50 md:hidden bg-slate-950/60 backdrop-blur-xs transition-opacity"
    @click="isMobileMenuOpen = false"
    @keydown.escape.window="isMobileMenuOpen = false">
    <div
      class="w-72 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 h-full flex flex-col justify-between p-5 space-y-4 shadow-2xl overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-label="Navigation Menu"
      @click.stop>
      <div class="space-y-4">
        <div class="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
          <a href="/radar" class="flex items-center space-x-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-lg">
            <div class="h-9 w-9 rounded-xl bg-slate-900 dark:bg-slate-100 flex items-center justify-center text-white dark:text-slate-900 shadow-xs">
              <i data-lucide="cpu" class="w-5 h-5" aria-hidden="true"></i>
            </div>
            <div>
              <div class="font-bold text-sm text-slate-900 dark:text-slate-100">Pin Arbitrage</div>
              <div class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">Workspace</div>
            </div>
          </a>
          <button type="button" @click="isMobileMenuOpen = false" aria-label="Close Navigation Menu" class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer">
            <i data-lucide="x" class="w-5 h-5" aria-hidden="true"></i>
          </button>
        </div>
        ${renderWorkspaceSwitcherHtml({ isMobile: true })}
        <nav class="space-y-1" aria-label="Primary Mobile Navigation">
          ${renderMobileNavItems()}
        </nav>
      </div>
      <div class="pt-3 border-t border-slate-200 dark:border-slate-800">
        ${renderFooterShortcut(true)}
      </div>
    </div>
  </div>

  <!-- Desktop Permanent Sidebar -->
  <aside
    class="hidden md:flex fixed inset-y-0 left-0 z-40 w-64 lg:w-72 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex-col justify-between shadow-xs overflow-y-auto overflow-x-hidden transition-all duration-300 ease-in-out"
    :class="isSidebarCollapsed ? '!w-20' : 'w-64 lg:w-72'">

    <div class="p-4 lg:p-5 space-y-4 transition-all duration-300" :class="isSidebarCollapsed ? '!p-3 space-y-4' : 'p-4 lg:p-5 space-y-4'">
      <div class="flex items-center justify-between transition-all duration-300" :class="isSidebarCollapsed ? 'flex-col space-y-2.5 items-center !justify-center' : 'justify-between'">
        <a href="/radar" class="flex items-center space-x-3 overflow-hidden group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-xl">
          <div class="h-10 w-10 rounded-xl bg-slate-900 dark:bg-slate-100 flex items-center justify-center shadow-xs text-white dark:text-slate-900 shrink-0 transition">
            <i data-lucide="cpu" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div x-show="!isSidebarCollapsed" x-transition.opacity.duration.200ms class="overflow-hidden whitespace-nowrap">
            <span class="font-bold text-sm lg:text-base tracking-tight text-slate-900 dark:text-slate-100 truncate block">Pin Arbitrage</span>
            <span class="text-[10px] font-mono text-slate-500 dark:text-slate-400">Intelligence Studio</span>
          </div>
        </a>

        <button
          type="button"
          @click="toggleSidebar()"
          class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition active:scale-95 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer"
          :class="isSidebarCollapsed ? 'w-8 h-8 flex items-center justify-center' : ''"
          :title="isSidebarCollapsed ? 'Expand Sidebar (Ctrl+B)' : 'Collapse Sidebar (Ctrl+B)'"
          aria-label="Toggle Sidebar">
          <span x-show="!isSidebarCollapsed" class="inline-flex items-center justify-center"><i data-lucide="chevrons-left" class="w-4 h-4" aria-hidden="true"></i></span>
          <span x-show="isSidebarCollapsed" x-cloak class="inline-flex items-center justify-center"><i data-lucide="chevrons-right" class="w-4 h-4" aria-hidden="true"></i></span>
        </button>
      </div>

      ${renderWorkspaceSwitcherHtml({ isMobile: false })}

      <nav class="space-y-1 pt-1" aria-label="Primary Navigation" :class="isSidebarCollapsed ? 'flex flex-col items-center' : ''">
        ${renderDesktopNavItems()}
      </nav>
    </div>

    <div class="p-4 space-y-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 transition-all duration-300" :class="isSidebarCollapsed ? '!p-3 !space-y-2' : 'p-4 space-y-3'">
      ${renderFooterShortcut(false)}
      ${!showTopbar ? `
      <div :class="isSidebarCollapsed ? 'flex flex-col space-y-2 items-center' : 'flex items-center justify-between pt-1'">
        <button type="button" @click="toggleTheme()" class="flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 transition active:scale-95 shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" :class="isSidebarCollapsed ? 'w-10 h-10 p-0' : 'flex-1 mr-2 space-x-2 py-2 px-3'" title="Switch Theme" aria-label="Toggle theme">
          <span x-show="!${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="moon" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
          <span x-show="${darkExpr}" class="inline-flex items-center justify-center"><i data-lucide="sun" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
          <span x-show="!isSidebarCollapsed" x-text="${darkExpr} ? 'Light' : 'Dark'"></span>
        </button>
        <button type="button" @click="${refreshHandler}"${disabledRefreshAttr} class="flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 transition active:scale-95 shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" :class="isSidebarCollapsed ? 'w-10 h-10 p-0' : 'p-2'" title="Refresh Data" aria-label="Refresh Data">
          <i data-lucide="rotate-cw"${loadingSpinAttr} class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>` : ''}
    </div>
  </aside>

  ${showTopbar ? renderAppTopbar({ refreshHandler, isDashboardSpa, refreshLoadingExpr, customHeaderLeftHtml, customHeaderRightHtml }) : ''}
  ${renderCommandPaletteModalHtml()}
${renderClientJsScriptTag('command-palette')}
`;
}
