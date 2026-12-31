/* master-reminders-ui.js — the "update the other app too" bell.
 *
 * The seller / buyer lists of the Auction app and the Trade app are kept
 * separately. When one is added, changed or deleted in the other app, a
 * reminder lands here (server: master-reminders.js) and stays until someone
 * marks it done. Admins set up the link (other app's address + a shared
 * secret) from the same panel. The same file is served by both apps.
 *
 * Relies on the page's own globals: B (origin), T (token), go(tab), toast().
 */
(function () {
  'use strict';
  var state = { open: [], done: [], link: null, app: '', showDone: false, admin: null, linkCfg: null };
  var POLL_MS = 30000;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }
  function token() { try { return (typeof T !== 'undefined' && T) ? T : ''; } catch (_) { return ''; } }
  function call(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() };
    return fetch(location.origin + path, { method: opts.method || 'GET', headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined });
  }
  function note(msg) { try { if (typeof toast === 'function') return toast(msg); } catch (_) {} alert(msg); }
  function ago(s) {
    if (!s) return '';
    var d = new Date(String(s).replace(' ', 'T'));
    if (isNaN(d)) return s;
    var m = Math.round((Date.now() - d.getTime()) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    if (m < 1440) return Math.round(m / 60) + ' h ago';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) + ' ' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  }

  // ── The bell in the top bar ───────────────────────────────────────────
  function mountBell() {
    if (document.getElementById('mr-bell')) return true;
    var anchor = document.getElementById('user-lbl');
    if (!anchor || !anchor.parentNode) return false;
    var b = document.createElement('button');
    b.id = 'mr-bell'; b.type = 'button'; b.className = 'btn btn-o';
    b.title = 'Sellers / buyers changed in the other app — update them here too';
    b.style.cssText = 'display:none;position:relative;padding:6px 10px;align-items:center;gap:6px;font-weight:700';
    b.innerHTML = '<span style="font-size:15px">🔔</span><span id="mr-bell-lbl">Other app</span>' +
      '<span id="mr-bell-n" style="display:none;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#dc2626;color:#fff;font-size:11px;line-height:18px;text-align:center"></span>';
    b.onclick = openPanel;
    anchor.parentNode.insertBefore(b, anchor);
    return true;
  }
  function renderBell() {
    var b = document.getElementById('mr-bell');
    if (!b) return;
    var L = state.link || {};
    // Shown once the link is set up (or anything is waiting); admins also see
    // it while not set up, so they can find the Link settings.
    var show = L.enabled || state.open.length > 0 || state.admin === true;
    b.style.display = show ? 'flex' : 'none';
    var n = document.getElementById('mr-bell-n');
    n.textContent = state.open.length > 99 ? '99+' : String(state.open.length);
    n.style.display = state.open.length ? 'inline-block' : 'none';
    var warn = L.enabled && L.last_error;
    b.style.borderColor = warn ? '#dc2626' : '';
    b.title = warn ? ('Reminder link problem: ' + L.last_error) : 'Sellers / buyers changed in the other app — update them here too';
  }

  async function refresh() {
    if (!token()) return;
    if (!mountBell()) return;
    if (state.tok !== token()) { state.tok = token(); state.admin = null; state.linkCfg = null; }
    try {
      var r = await call('/api/master-reminders' + (state.showDone ? '?done=1' : ''));
      if (!r.ok) return;
      var j = await r.json();
      state.open = j.open || []; state.done = j.done || []; state.link = j.link || {}; state.app = j.app || '';
      if (state.admin === null) {
        var a = await call('/api/master-reminders/link');
        state.admin = a.ok;
        if (a.ok) state.linkCfg = await a.json();
      }
    } catch (_) { return; }
    renderBell();
    if (document.getElementById('mr-modal')) renderPanel();
  }

  // ── The panel ─────────────────────────────────────────────────────────
  function openPanel() {
    if (document.getElementById('mr-modal')) return;
    var m = document.createElement('div');
    m.id = 'mr-modal';
    m.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:9999;display:flex;align-items:flex-start;justify-content:center;padding:60px 16px;overflow:auto';
    m.onclick = function (e) { if (e.target === m) closePanel(); };
    m.innerHTML = '<div style="background:#fff;border-radius:12px;max-width:760px;width:100%;box-shadow:0 20px 50px rgba(0,0,0,.25);overflow:hidden">' +
      '<div style="display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #e5e7eb">' +
      '<div style="font-size:16px;font-weight:800;flex:1">Update the other app too</div>' +
      '<label style="font-size:12px;display:flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="mr-showdone"> Show done</label>' +
      '<button type="button" id="mr-close" class="btn btn-o" style="padding:4px 10px">✕</button></div>' +
      '<div id="mr-body" style="padding:12px 18px;max-height:60vh;overflow:auto"></div>' +
      '<div id="mr-foot" style="padding:10px 18px;border-top:1px solid #e5e7eb;background:#f9fafb;font-size:12px"></div></div>';
    document.body.appendChild(m);
    document.getElementById('mr-close').onclick = closePanel;
    var sd = document.getElementById('mr-showdone');
    sd.checked = state.showDone;
    sd.onchange = function () { state.showDone = sd.checked; refresh(); };
    renderPanel();
    refresh();
  }
  function closePanel() { var m = document.getElementById('mr-modal'); if (m) m.remove(); }

  var OP_LABEL = { added: 'added', changed: 'changed', deleted: 'deleted' };
  function rowHtml(r, isDone) {
    var what = r.kind === 'buyer' ? 'Buyer' : 'Seller';
    var ops = (r.ops || []).map(function (o) { return OP_LABEL[o] || o; }).join(' + ');
    var colour = (r.ops || []).indexOf('deleted') >= 0 ? '#b91c1c' : (r.ops || []).indexOf('added') >= 0 ? '#15803d' : '#92400e';
    var fields = (r.fields || []).length ? '<div style="font-size:12px;color:#4b5563;margin-top:2px">Changed: ' + esc(r.fields.join(', ')) + '</div>' : '';
    var count = r.changes > 1 ? ' · ' + r.changes + ' changes' : '';
    var btns = isDone
      ? '<span style="font-size:11.5px;color:#6b7280">Done ' + esc(ago(r.done_at)) + (r.done_by ? ' by ' + esc(r.done_by) : '') + '</span>' +
        ' <button type="button" class="btn btn-o" data-mr-undo="' + r.id + '" style="padding:3px 8px;font-size:12px">Undo</button>'
      : '<button type="button" class="btn btn-o" data-mr-open="' + r.id + '" style="padding:4px 10px;font-size:12px">Open ' + what.toLowerCase() + '</button>' +
        ' <button type="button" class="btn" data-mr-done="' + r.id + '" style="padding:4px 10px;font-size:12px">Mark done</button>';
    return '<div style="display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-bottom:1px solid #f1f5f9' + (isDone ? ';opacity:.65' : '') + '">' +
      '<div style="font-size:18px">' + (r.kind === 'buyer' ? '🧾' : '👤') + '</div>' +
      '<div style="flex:1;min-width:0"><div style="font-weight:700">' + esc(r.name || '(no name)') +
      (r.ref ? ' <span style="font-weight:500;color:#6b7280;font-size:12px">' + esc(r.ref) + '</span>' : '') + '</div>' +
      '<div style="font-size:12.5px"><span style="color:' + colour + ';font-weight:700">' + esc(what + ' ' + ops) + '</span> in ' +
      esc(r.origin || 'the other app') + ' · ' + esc(ago(r.last_at || r.first_at)) + esc(count) + '</div>' + fields + '</div>' +
      '<div style="white-space:nowrap">' + btns + '</div></div>';
  }
  function renderPanel() {
    var body = document.getElementById('mr-body');
    if (!body) return;
    var html = '';
    if (!state.open.length) html += '<div style="padding:18px 0;color:#6b7280;text-align:center">Nothing to update — every change from the other app has been marked done.</div>';
    else html += '<div style="font-size:12.5px;color:#4b5563;margin-bottom:4px">These sellers / buyers were changed in the other app. Make the same change here, then mark it done.</div>' +
      state.open.map(function (r) { return rowHtml(r, false); }).join('');
    if (state.showDone && state.done.length) html += '<div style="margin-top:12px;font-weight:700;font-size:12px;color:#6b7280">Done (latest 100)</div>' +
      state.done.map(function (r) { return rowHtml(r, true); }).join('');
    body.innerHTML = html;
    body.querySelectorAll('[data-mr-done]').forEach(function (b) { b.onclick = function () { markDone(b.getAttribute('data-mr-done')); }; });
    body.querySelectorAll('[data-mr-undo]').forEach(function (b) { b.onclick = function () { undo(b.getAttribute('data-mr-undo')); }; });
    body.querySelectorAll('[data-mr-open]').forEach(function (b) { b.onclick = function () { openParty(b.getAttribute('data-mr-open')); }; });
    renderFoot();
  }
  function renderFoot() {
    var f = document.getElementById('mr-foot');
    if (!f) return;
    var L = state.link || {};
    var status = !L.enabled ? '<span style="color:#92400e">Reminders are switched off in this app.</span>'
      : L.last_error ? '<span style="color:#b91c1c">Can\'t send to the other app: ' + esc(L.last_error) + '</span>'
      : '<span style="color:#15803d">Linked.</span> ' + (L.last_ok_at ? 'Last sent ' + esc(ago(L.last_ok_at)) + '.' : '');
    if (L.enabled && L.pending) status += ' ' + L.pending + ' change(s) here waiting to be sent.';
    var html = '<div>' + status + '</div>';
    if (state.admin) {
      var c = state.linkCfg || {};
      html += '<details style="margin-top:8px"' + (L.enabled ? '' : ' open') + '><summary style="cursor:pointer;font-weight:700">Link settings (admin)</summary>' +
        '<div style="display:grid;grid-template-columns:150px 1fr;gap:8px;align-items:center;margin-top:8px">' +
        '<label>Other app\'s address</label><input id="mr-url" placeholder="https://trade.example.com" value="' + esc(c.peer_url || '') + '" style="height:32px;padding:0 8px;border:1px solid #d1d5db;border-radius:6px">' +
        '<label>Link secret</label><input id="mr-secret" type="password" autocomplete="new-password" placeholder="' + (c.has_secret ? '(unchanged — type to replace)' : 'same secret in both apps, 8+ characters') + '" style="height:32px;padding:0 8px;border:1px solid #d1d5db;border-radius:6px">' +
        '<label>Send reminders</label><label style="display:flex;gap:6px;align-items:center"><input id="mr-enabled" type="checkbox"' + (c.enabled ? ' checked' : '') + '> On — send this app\'s seller/buyer changes and accept the other app\'s</label>' +
        '</div><div style="display:flex;gap:8px;margin-top:10px;justify-content:flex-end">' +
        '<button type="button" class="btn btn-o" id="mr-test" style="padding:5px 12px">Test link</button>' +
        '<button type="button" class="btn btn-o" id="mr-send" style="padding:5px 12px">Send now</button>' +
        '<button type="button" class="btn" id="mr-save" style="padding:5px 12px">Save</button></div>' +
        '<div style="color:#6b7280;margin-top:6px">Set this up in BOTH apps: each one points at the other, with the same secret.</div></details>';
    }
    f.innerHTML = html;
    if (state.admin) {
      document.getElementById('mr-save').onclick = saveLink;
      document.getElementById('mr-test').onclick = testLink;
      document.getElementById('mr-send').onclick = sendNow;
    }
  }

  async function markDone(id) {
    await call('/api/master-reminders/' + id + '/done', { method: 'POST' });
    state.open = state.open.filter(function (r) { return String(r.id) !== String(id); });
    renderBell(); renderPanel(); refresh();
  }
  async function undo(id) { await call('/api/master-reminders/' + id + '/undone', { method: 'POST' }); refresh(); }
  function openParty(id) {
    var r = state.open.filter(function (x) { return String(x.id) === String(id); })[0];
    if (!r) return;
    closePanel();
    var tab = r.kind === 'buyer' ? 'buyers' : 'traders';
    try { go(tab); } catch (_) {}
    // Opening the screen clears its search box and loads the full list, so
    // search for the party once that has settled.
    setTimeout(function () {
      var input = document.getElementById(tab === 'buyers' ? 'buyers-search' : 'traders-search');
      if (!input) return;
      input.value = r.name || '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      try { input.focus(); } catch (_) {}
    }, 500);
  }
  async function saveLink() {
    var body = { peer_url: document.getElementById('mr-url').value, enabled: document.getElementById('mr-enabled').checked };
    var s = document.getElementById('mr-secret').value;
    if (s) body.secret = s;
    var r = await call('/api/master-reminders/link', { method: 'PUT', body: body });
    var j = {}; try { j = await r.json(); } catch (_) {}
    if (!r.ok) return note(j.error || 'Could not save');
    note('Saved');
    state.admin = null; refresh();
  }
  async function testLink() {
    var r = await call('/api/master-reminders/link/test', { method: 'POST' });
    var j = {}; try { j = await r.json(); } catch (_) {}
    note(r.ok ? ('Link works — ' + (j.peer || 'the other app') + ' accepted the secret') : (j.error || 'Link test failed'));
  }
  async function sendNow() {
    var r = await call('/api/master-reminders/send-now', { method: 'POST' });
    var j = {}; try { j = await r.json(); } catch (_) {}
    note(r.ok ? ((j.sent || 0) + ' change(s) sent') : (j.error || 'Send failed'));
    refresh();
  }

  window.mrRefresh = refresh;
  window.mrOpen = openPanel;
  setInterval(refresh, POLL_MS);
  setTimeout(refresh, 3000);
  // Re-check soon after sign-in (T is set then), and whenever the tab returns.
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
  var tries = 0;
  var t = setInterval(function () { tries++; if (token()) { state.admin = null; refresh(); clearInterval(t); } else if (tries > 600) clearInterval(t); }, 1000);
})();
