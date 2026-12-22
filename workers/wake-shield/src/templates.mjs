/**
 * workers/wake-shield/src/templates.mjs
 *
 * Layer-0 script-safe JSON serializer and interstitial HTML templates for
 * Cloudflare Wake-Shield (access gate, waking progress screen, logout confirmation,
 * and origin timeout status screen).
 */

const DEFAULT_ORIGIN_TIMEOUT_MS = 15000;

const FONT_HEAD_LINKS = `  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">`;

const ACCENT_CARD_BASE_CSS = `    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background-color: #09090B; color: #FAFAFA; font-family: 'Geist', -apple-system, BlinkMacSystemFont, sans-serif; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem; -webkit-font-smoothing: antialiased; }
    .card::before { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 2px; background: linear-gradient(90deg, #E11D48, #FB7185, #E11D48); }
    .badge { display: inline-flex; align-items: center; gap: 6px; background: rgba(225, 29, 72, 0.1); border: 1px solid rgba(225, 29, 72, 0.25); color: #FB7185; font-size: 0.75rem; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; padding: 4px 10px; border-radius: 9999px; margin-bottom: 1.25rem; }`;

const SIMPLE_CARD_BASE_CSS = `    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background-color: #09090B; color: #FAFAFA; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem; }
    h1 { font-size: 1.25rem; font-weight: 600; margin-bottom: 0.5rem; }
    p { font-size: 0.875rem; color: #A1A1AA; line-height: 1.55; margin-bottom: 1.5rem; }
    .btn { display: inline-block; background: #E11D48; color: #FAFAFA; border: none; border-radius: 8px; padding: 0.65rem 1.25rem; font-size: 0.875rem; font-weight: 600; cursor: pointer; }
    .btn:hover { background: #BE123C; }`;

/**
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 for safe embedding inside HTML `<script>` blocks.
 */
export function serializeSafeJsonForScript(value) {
  const json = JSON.stringify(value);
  return (json === undefined ? 'null' : json)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderAuthGateHtml() {
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Access Gate — Pin Arbitrage Engine</title>
${FONT_HEAD_LINKS}
  <style>
${ACCENT_CARD_BASE_CSS}
    .card { background: #121215; border: 1px solid #27272A; border-radius: 14px; max-width: 420px; width: 100%; padding: 2.25rem 2rem; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.85); position: relative; overflow: hidden; }
    .lock-dot { width: 6px; height: 6px; border-radius: 50%; background: #E11D48; box-shadow: 0 0 8px #E11D48; }
    h1 { font-size: 1.35rem; font-weight: 600; letter-spacing: -0.02em; color: #FAFAFA; margin-bottom: 0.5rem; }
    p { font-size: 0.875rem; color: #A1A1AA; line-height: 1.5; margin-bottom: 1.75rem; }
    .input-group { position: relative; margin-bottom: 1.25rem; }
    .pin-input { width: 100%; background: #18181B; border: 1px solid #27272A; border-radius: 8px; padding: 0.875rem 1rem; font-family: 'JetBrains Mono', monospace; font-size: 1.05rem; color: #FAFAFA; letter-spacing: 0.1em; outline: none; transition: border-color 0.15s ease, box-shadow 0.15s ease; }
    .pin-input:focus { border-color: #E11D48; box-shadow: 0 0 0 2px rgba(225, 29, 72, 0.25); }
    .btn-submit { width: 100%; background: #E11D48; border: none; border-radius: 8px; padding: 0.875rem 1rem; font-size: 0.9375rem; font-weight: 600; color: #FAFAFA; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; transition: background 0.15s ease, transform 0.05s ease; }
    .btn-submit:hover { background: #BE123C; }
    .btn-submit:active { transform: scale(0.99); }
    .error-msg { display: none; margin-top: 1rem; padding: 0.625rem 0.75rem; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.25); border-radius: 6px; color: #F87171; font-size: 0.8125rem; text-align: center; }
    .footer-note { margin-top: 1.5rem; font-size: 0.75rem; color: #52525B; text-align: center; font-family: 'JetBrains Mono', monospace; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge"><span class="lock-dot"></span>Protected Operator Gateway</div>
    <h1>Pin Arbitrage Engine</h1>
    <p>Authentication required. Enter your security PIN to unlock the workspace.</p>
    <form id="authForm" onsubmit="handleAuth(event)">
      <div class="input-group">
        <input id="pinInput" type="password" class="pin-input" placeholder="Enter Access PIN..." autocomplete="current-password" required autofocus />
      </div>
      <button id="submitBtn" type="submit" class="btn-submit">Unlock Engine</button>
      <div id="errorMsg" class="error-msg"></div>
    </form>
    <div class="footer-note">Cloudflare Edge Verification • 0ms Wake Shield</div>
  </div>
  <script>
    async function handleAuth(e) {
      e.preventDefault();
      const pin = document.getElementById('pinInput').value.trim();
      const btn = document.getElementById('submitBtn');
      const err = document.getElementById('errorMsg');
      btn.disabled = true;
      btn.textContent = 'Verifying & Waking Engine...';
      err.style.display = 'none';
      try {
        const res = await fetch('/api/shield-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin })
        });
        const data = await res.json();
        if (data.success) {
          btn.textContent = 'Authorized! Connecting...';
          window.location.reload();
        } else {
          err.textContent = data.message || data.error || 'Invalid PIN entered. Access denied.';
          err.style.display = 'block';
          btn.disabled = false;
          btn.textContent = 'Unlock Engine';
        }
      } catch (ex) {
        err.textContent = 'Connection error. Please try again.';
        err.style.display = 'block';
        btn.disabled = false;
        btn.textContent = 'Unlock Engine';
      }
    }
  </script>
</body>
</html>`;
}

export function renderWakingHtml(initialWakeInfo = null) {
  const initialDataJson = serializeSafeJsonForScript({
    state: initialWakeInfo?.state || 'resuming',
    phase: initialWakeInfo?.phase || 'booting',
    errorCode: initialWakeInfo?.errorCode || null,
    retryAfterSeconds: initialWakeInfo?.retryAfterSeconds || null
  });

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Waking Engine — Pin Arbitrage Engine</title>
${FONT_HEAD_LINKS}
  <style>
${ACCENT_CARD_BASE_CSS}
    .card { background: #121215; border: 1px solid #27272A; border-radius: 12px; max-width: 460px; width: 100%; padding: 2rem; box-shadow: 0 20px 40px -15px rgba(0,0,0,0.7); text-align: center; position: relative; overflow: hidden; }
    .pulse-dot { width: 6px; height: 6px; border-radius: 50%; background: #E11D48; box-shadow: 0 0 8px #E11D48; animation: pulse 1.5s infinite; }
    @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(0.85); } }
    h1 { font-size: 1.25rem; font-weight: 600; letter-spacing: -0.02em; color: #FAFAFA; margin-bottom: 0.5rem; }
    p { font-size: 0.875rem; color: #A1A1AA; line-height: 1.5; margin-bottom: 1.5rem; }
    .telemetry-row { display: flex; justify-content: space-between; background: #18181B; border: 1px solid #27272A; border-radius: 8px; padding: 0.75rem 1rem; margin-bottom: 0.75rem; font-family: 'JetBrains Mono', monospace; font-size: 0.75rem; color: #71717A; }
    .telemetry-val { color: #FAFAFA; font-weight: 500; }
    .progress-bar-container { background: #18181B; border: 1px solid #27272A; height: 6px; border-radius: 9999px; overflow: hidden; margin: 1.25rem 0; position: relative; }
    .progress-fill { background: #E11D48; height: 100%; width: 8%; border-radius: 9999px; transition: width 1.8s cubic-bezier(0.22, 1, 0.36, 1); }
    .status-text { font-size: 0.8125rem; font-family: 'JetBrains Mono', monospace; color: #A1A1AA; display: flex; align-items: center; justify-content: center; gap: 6px; }
    .countdown { color: #FB7185; font-weight: 600; }
    .btn-retry { display: none; margin: 1rem auto 0; background: #27272A; border: 1px solid #3F3F46; color: #FAFAFA; font-family: 'Geist', sans-serif; font-size: 0.8125rem; font-weight: 500; padding: 0.5rem 1rem; border-radius: 6px; cursor: pointer; }
    .btn-retry:hover { background: #3F3F46; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge"><span class="pulse-dot"></span>Instant Wake Protocol</div>
    <h1 id="titleText">Waking Engine Instance</h1>
    <p id="descText">The dedicated PAE database and crawler instance is resuming from idle state. Your workspace will open automatically as soon as the tunnel connects.</p>
    <div class="telemetry-row"><span>Target Instance</span><span class="telemetry-val">pae-dedicated-origin</span></div>
    <div class="telemetry-row"><span>Lifecycle Phase</span><span id="phaseLabel" class="telemetry-val">Dispatching Start...</span></div>
    <div class="progress-bar-container"><div id="pfill" class="progress-fill"></div></div>
    <div id="statusLine" class="status-text">Verifying tunnel readiness (<span id="sec" class="countdown">0s</span> elapsed)...</div>
    <button id="retryBtn" class="btn-retry" onclick="window.location.reload()">Retry Connection Now</button>
  </div>
  <script>
    const initialInfo = ${initialDataJson};
    const bar = document.getElementById('pfill');
    const secEl = document.getElementById('sec');
    const phaseEl = document.getElementById('phaseLabel');
    const titleEl = document.getElementById('titleText');
    const descEl = document.getElementById('descText');
    const statusLine = document.getElementById('statusLine');
    const retryBtn = document.getElementById('retryBtn');
    let elapsedSec = 0;
    let pollTick = 0;
    let isRedirecting = false;
    let isCooldown = false;
    let maxPollSec = 120;

    function applyStatusUI(info) {
      if (!info) return;
      if (info.errorCode === 'machine_cooldown') {
        isCooldown = true;
        const retrySec = Number(info.retryAfterSeconds);
        const safeRetrySec = Number.isFinite(retrySec) && retrySec > 0 ? Math.ceil(retrySec) : 300;
        maxPollSec = Math.max(maxPollSec, safeRetrySec + 60, 360);
        const waitMin = Math.ceil(safeRetrySec / 60);
        if (titleEl) titleEl.textContent = 'Instance Cooldown Active';
        if (descEl) descEl.textContent = 'InstaBox enforced a brief cooldown after reaching the continuous runtime limit. Will resume automatically once cooldown clears.';
        if (phaseEl) phaseEl.textContent = 'Cooldown (~' + waitMin + ' min)';
        if (retryBtn) retryBtn.style.display = 'inline-block';
        return;
      }
      isCooldown = false;
      if (info.runtimeReady || info.phase === 'waiting_tunnel') {
        if (phaseEl) phaseEl.textContent = 'VM Ready • Connecting Tunnel';
        if (bar) bar.style.width = '85%';
      } else if (info.state === 'running') {
        if (phaseEl) phaseEl.textContent = 'Starting Services...';
        if (bar) bar.style.width = '70%';
      } else if (info.state === 'resuming' || info.state === 'starting' || info.state === 'pausing' || info.state === 'suspending' || info.state === 'stopping') {
        if (phaseEl) phaseEl.textContent = 'Transitioning Sandbox (' + (info.phase || info.state || 'booting') + ')';
      }
    }

    applyStatusUI(initialInfo);

    async function pollWakeStatus() {
      if (isRedirecting) return;
      pollTick += 1;
      const query = (pollTick % 3 === 0) ? '?meta=1' : '';
      try {
        const res = await fetch('/api/shield-wake-status' + query, { headers: { 'Accept': 'application/json' }, cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (data.ready) {
          isRedirecting = true;
          clearInterval(pollTimer);
          clearInterval(secTimer);
          if (bar) bar.style.width = '100%';
          if (phaseEl) phaseEl.textContent = 'Tunnel Connected • Ready';
          if (statusLine) statusLine.textContent = 'Connected! Launching workspace...';
          window.location.reload();
          return;
        }
        applyStatusUI(data);
      } catch (_) {}
    }

    const secTimer = setInterval(() => {
      if (isRedirecting) return;
      elapsedSec += 1;
      if (secEl) secEl.textContent = elapsedSec + 's';
      if (bar && elapsedSec <= 18) {
        const pct = Math.min(82, 12 + Math.round((elapsedSec / 18) * 68));
        if (parseFloat(bar.style.width || '8') < pct) bar.style.width = pct + '%';
      }
      if (elapsedSec >= 30 && retryBtn) retryBtn.style.display = 'inline-block';
    }, 1000);

    const pollTimer = setInterval(() => {
      if (isRedirecting) {
        clearInterval(pollTimer);
        clearInterval(secTimer);
        return;
      }
      if (elapsedSec < maxPollSec) {
        pollWakeStatus();
      } else {
        clearInterval(pollTimer);
        clearInterval(secTimer);
        if (phaseEl) phaseEl.textContent = isCooldown ? 'Cooldown Poll Paused' : 'Wake Timed Out';
        if (statusLine) statusLine.textContent = 'Auto-polling paused after ' + elapsedSec + 's. Click Retry Connection Now to check again.';
        if (retryBtn) retryBtn.style.display = 'inline-block';
      }
    }, 2000);

    setTimeout(pollWakeStatus, 1500);
  </script>
</body>
</html>`;
}

export function renderLogoutConfirmHtml() {
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign Out — Pin Arbitrage Engine</title>
  <style>
${SIMPLE_CARD_BASE_CSS}
    .card { background: #121215; border: 1px solid #27272A; border-radius: 12px; max-width: 420px; width: 100%; padding: 2rem; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign Out of Pin Arbitrage Engine</h1>
    <p>Confirm to clear your edge access session cookie and lock this browser.</p>
    <form method="POST" action="/logout"><button type="submit" class="btn">Sign out</button></form>
  </div>
</body>
</html>`;
}

export function renderOriginTimeoutHtml(timeoutMs = DEFAULT_ORIGIN_TIMEOUT_MS) {
  const safeMs = Number.isFinite(Number(timeoutMs)) ? Math.max(1000, Math.round(Number(timeoutMs))) : DEFAULT_ORIGIN_TIMEOUT_MS;
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Origin Request Timeout — Pin Arbitrage Engine</title>
  <style>
${SIMPLE_CARD_BASE_CSS}
    .card { background: #121215; border: 1px solid #27272A; border-radius: 12px; max-width: 440px; width: 100%; padding: 2rem; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Origin Request Timeout</h1>
    <p>The request timed out after ${safeMs}ms, but the server is awake and healthy. Please reload to try again.</p>
    <button type="button" class="btn" onclick="window.location.reload()">Reload Page</button>
  </div>
</body>
</html>`;
}
