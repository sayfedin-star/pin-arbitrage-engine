/**
 * Operator Sign-In SSR Page (src/ui/login/index.mjs)
 *
 * Layer-5d SSR UI view rendered on `GET /login`.
 * Light-Mode Bento SaaS baseline (`Geist` + `JetBrains Mono` `tabular-nums`, `#E11D48` accent),
 * zero raw-HTML injection directives, strictly 1 `<main>`, balanced `<div>`, accessible
 * `<label for="pae-shield-pin">`, and safe client-side redirect sanitization.
 */

import { renderSharedDocumentHead } from '../shared-head.mjs';
import { serializeSafeJsonForInlineScript } from '../client-assets.mjs';
import { sanitizeNextRedirectPath } from '../../lib/validators.mjs';
import { CSRF_META_NAME } from '../../http/auth-gate.mjs';

export function getLoginPageHtml({ nextPath = '/' } = {}) {
  const safeNext = sanitizeNextRedirectPath(nextPath, '/');
  const nextJson = serializeSafeJsonForInlineScript(safeNext);
  const csrfMetaNameJson = serializeSafeJsonForInlineScript(CSRF_META_NAME);

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Sign In — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer',
  tailwindScriptHtml: `  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          fontFamily: {
            sans: ['Geist', 'system-ui', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace']
          }
        }
      }
    };
  </script>`
})}
</head>
<body class="bg-[#F8FAFC] dark:bg-[#09090B] text-[#0F172A] dark:text-[#FAFAFA] font-sans antialiased min-h-screen transition-colors duration-200 motion-reduce:transition-none">
  <main class="min-h-screen flex items-center justify-center px-4 py-10">
    <div class="w-full max-w-md space-y-5">
      <div class="bg-white dark:bg-[#121215] border border-[#E2E8F0] dark:border-[#27272A] rounded-2xl shadow-xs overflow-hidden">
        <div class="px-6 py-5 border-b border-[#F1F5F9] dark:border-[#1E1E22] flex items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <div class="w-9 h-9 rounded-xl bg-[#FFF1F2] dark:bg-rose-950/50 border border-[#FECDD3] dark:border-rose-500/30 flex items-center justify-center text-[#E11D48] shrink-0">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
              </svg>
            </div>
            <div>
              <p class="text-[11px] font-semibold uppercase tracking-wider text-[#64748B] dark:text-[#A1A1AA]">Operator Access</p>
              <h1 class="text-lg font-bold tracking-tight text-[#0F172A] dark:text-[#FAFAFA] leading-tight">Pin Arbitrage Engine</h1>
            </div>
          </div>
          <span class="px-2.5 py-1 rounded-lg bg-[#F1F5F9] dark:bg-[#18181B] border border-[#E2E8F0] dark:border-[#27272A] text-[11px] font-mono tabular-nums font-medium text-[#64748B] dark:text-[#A1A1AA]">V4</span>
        </div>

        <form id="pae-login-form" class="p-6 space-y-4" novalidate>
          <p class="text-[13px] text-[#64748B] dark:text-[#A1A1AA] leading-relaxed">
            Enter your workspace access PIN to start an authenticated browser session.
          </p>

          <div class="space-y-1.5">
            <label for="pae-shield-pin" class="block text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-[#A1A1AA]">
              Access PIN
            </label>
            <input
              id="pae-shield-pin"
              name="pin"
              type="password"
              inputmode="numeric"
              autocomplete="current-password"
              required
              autofocus
              placeholder="Enter PIN"
              class="w-full px-3.5 py-2.5 rounded-xl bg-[#F8FAFC] dark:bg-[#18181B] border border-[#E2E8F0] dark:border-[#27272A] text-[#0F172A] dark:text-[#FAFAFA] font-mono tabular-nums text-sm tracking-widest placeholder:tracking-normal placeholder:font-sans placeholder:text-[#94A3B8] focus:outline-none focus:ring-2 focus:ring-[#E11D48]/25 focus:border-[#E11D48] transition motion-reduce:transition-none"
            >
          </div>

          <div
            id="pae-login-error"
            role="alert"
            aria-live="polite"
            class="hidden px-3.5 py-2.5 rounded-xl bg-[#FFF1F2] dark:bg-rose-950/40 border border-[#FECDD3] dark:border-rose-500/30 text-xs font-medium text-[#9F1239] dark:text-rose-200"
          ></div>

          <button
            id="pae-login-submit"
            type="submit"
            class="w-full px-4 py-2.5 rounded-xl bg-[#E11D48] hover:bg-[#BE123C] disabled:opacity-60 disabled:cursor-not-allowed text-white text-sm font-semibold tracking-tight transition shadow-xs cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#E11D48]/40 focus:ring-offset-2 focus:ring-offset-white dark:focus:ring-offset-[#121215] motion-reduce:transition-none"
          >
            Sign in
          </button>
        </form>
      </div>

      <div class="px-2 flex items-center justify-between text-[11px] font-mono tabular-nums text-[#94A3B8] dark:text-[#71717A]">
        <span>Session TTL: 7d · SameSite=Strict</span>
        <span>CSRF Protected</span>
      </div>
    </div>
  </main>

  <script>
    (function() {
      var NEXT_PATH = ${nextJson};
      var CSRF_META = ${csrfMetaNameJson};
      var form = document.getElementById('pae-login-form');
      var pinInput = document.getElementById('pae-shield-pin');
      var errorBox = document.getElementById('pae-login-error');
      var submitBtn = document.getElementById('pae-login-submit');
      if (!form || !pinInput || !errorBox || !submitBtn) return;

      function sanitizeClientRedirect(raw) {
        if (typeof raw !== 'string') return '/';
        var trimmed = raw.trim();
        if (!trimmed || trimmed.charAt(0) !== '/') return '/';
        if (trimmed.indexOf('//') === 0 || trimmed.indexOf('/\\\\') === 0 || trimmed.indexOf('\\\\') !== -1) {
          return '/';
        }
        if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return '/';
        if (/^\\/login(?:[/?#]|$)/i.test(trimmed)) return '/';
        return trimmed;
      }

      function showError(msg) {
        errorBox.textContent = msg;
        errorBox.classList.remove('hidden');
      }

      function clearError() {
        errorBox.textContent = '';
        errorBox.classList.add('hidden');
      }

      function setSubmitting(active) {
        submitBtn.disabled = active;
        pinInput.disabled = active;
        submitBtn.textContent = active ? 'Signing in...' : 'Sign in';
      }

      form.addEventListener('submit', async function(ev) {
        ev.preventDefault();
        clearError();
        var pin = String(pinInput.value || '').trim();
        if (!pin) {
          showError('Enter your access PIN to continue.');
          pinInput.focus();
          return;
        }

        setSubmitting(true);
        try {
          var res = await fetch('/api/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: pin, next: NEXT_PATH })
          });
          var data = {};
          try {
            data = await res.json();
          } catch (_) {}

          if (res.ok && data && data.authenticated) {
            if (data.csrf_token && typeof document !== 'undefined') {
              var meta = document.querySelector('meta[name="' + CSRF_META + '"]');
              if (meta) meta.setAttribute('content', String(data.csrf_token));
            }
            var target = sanitizeClientRedirect(data.redirect_to || NEXT_PATH);
            window.location.assign(target);
            return;
          }

          if (res.status === 429) {
            showError('Too many failed attempts. Wait 10 minutes before trying again.');
          } else if (res.status === 503) {
            showError('Sign-in is unavailable because server authentication is not configured.');
          } else {
            showError((data && data.message) || 'Invalid PIN. Check your code and try again.');
          }
          setSubmitting(false);
          pinInput.focus();
          pinInput.select();
        } catch (_) {
          showError('Unable to reach the server. Check your connection and try again.');
          setSubmitting(false);
          pinInput.focus();
        }
      });
    })();
  </script>
</body>
</html>`;
}
