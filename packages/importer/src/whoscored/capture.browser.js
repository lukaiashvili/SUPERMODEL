// WhoScored match-page capture (runs INSIDE a normal browser tab on whoscored.com).
// It does not bypass anything: it reads the data the page already loaded for the visitor
// (require.config.params.args -> matchCentreData) plus breadcrumb metadata, and POSTs it
// to this platform's ingest endpoint. Usage: the bookmarklet on the Data Import page, or
// paste into the DevTools console.
// window.__FA_ENDPOINT and window.__FA_TOKEN are set by the bookmarklet.
(async function faCapture() {
  const endpoint = window.__FA_ENDPOINT;
  const token = window.__FA_TOKEN;
  const say = (msg, ok) => {
    let el = document.getElementById('__fa_capture');
    if (!el) {
      el = document.createElement('div');
      el.id = '__fa_capture';
      el.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:420px;padding:12px 14px;font:13px/1.4 system-ui;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.3);color:#fff';
      document.body.appendChild(el);
    }
    el.style.background = ok === false ? '#9b1c1c' : ok ? '#14532d' : '#1f2937';
    el.textContent = 'Football Analytics: ' + msg;
    return msg;
  };
  try {
    const params = (window.require && window.require.config && window.require.config.params) || {};
    const args = params.args || null;
    if (!args || !args.matchCentreData) return say('matchCentreData not found on this page (open a WhoScored match "Live"/"Match Centre" page).', false);
    const crumbs = [...document.querySelectorAll('#breadcrumb-nav a, .breadcrumb a, a[href*="/Tournaments/"], a[href*="/tournaments/"]')]
      .map((a) => ({ text: (a.textContent || '').trim(), href: a.getAttribute('href') || '' }))
      .filter((c, i, arr) => c.href && arr.findIndex((x) => x.href === c.href) === i)
      .slice(0, 20);
    const seasonSelect = document.querySelector('#seasons option[selected], select#seasons option:checked');
    const meta = {
      url: location.href.split('#')[0],
      title: document.title,
      breadcrumb: crumbs,
      seasonName: seasonSelect ? seasonSelect.textContent.trim() : undefined,
      headerText: (document.querySelector('#match-header') || {}).innerText || undefined,
      capturedAt: new Date().toISOString(),
      userAgent: navigator.userAgent,
    };
    const payload = JSON.parse(JSON.stringify(args)); // plain data only
    if (!endpoint) { window.__FA_LAST = { payload, meta }; return say('captured (no endpoint set) — stored in window.__FA_LAST', true); }
    say('sending match ' + payload.matchId + ' …');
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ payload, meta }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return say('import failed (' + res.status + '): ' + (body.error || res.statusText), false);
    return say('match ' + payload.matchId + ' imported — status ' + body.status + ', completeness ' + (body.completeness ?? '?') + '%', body.status !== 'failed');
  } catch (e) {
    return say('capture error: ' + e.message, false);
  }
})();
