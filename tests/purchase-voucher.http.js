// PAYMENT VOUCHER (commission memorandum) for PURCHASE invoices — end-to-end
// HTTP test against a live server booted on a throwaway data dir.
// Mirrors tests/lotwise-purchase.http.js.
//
// e-Trade: the voucher was the commission memorandum — one A4 page per lot
// showing cardamom cost, sample refund, commission and GST. Under the e-Trade
// calculation no commission is charged, so the voucher is RETIRED: its route
// answers 410 with a reason (never a zero-commission page), Print Selected
// no longer offers it, and the Bill Statement — which carries no commission —
// still prints for the same rows, seller-wise and lot-wise.
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'purchase-voucher-'));
const PORT = 47315;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n         ' + detail : '')); }
}

let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' },
      TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  return { status: r.status, d };
}
async function pdf(url, body) {
  const r = await fetch(B + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify(body),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, buf };
}
// Page count straight off the PDF: count "/Type /Page" objects (not /Pages).
function pageCount(buf) {
  const m = buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g);
  return m ? m.length : 0;
}
// Page text via poppler's pdftotext when it is installed; null when it isn't
// (the text-level assertions are then skipped, not failed).
function pdfToText(buf) {
  const f = path.join(TMP, 'probe.pdf');
  try {
    fs.writeFileSync(f, buf);
    return require('child_process')
      .execFileSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' });
  } catch (_) { return null; }
}
async function setFlag(key, val) {
  const r = await api('PUT', '/api/company-settings', { settings: { [key]: String(val) } });
  if (r.status !== 200) throw new Error(`could not set ${key}: ${r.status} ${JSON.stringify(r.d)}`);
}

const srv = spawn('node', [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', b => { srvLog += b.toString(); });
srv.stderr.on('data', b => { srvLog += b.toString(); });
function cleanup() {
  try { srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

(async () => {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const login = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = login.d && (login.d.token || login.d.accessToken);
  if (!TOKEN) { console.error('login failed', login.status, login.d, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); }
  console.log('logged in\n');

  // ── Fixture: one dealer with 3 lots, one with 1 ──────────────────────
  const auc = await api('POST', '/api/trades', { ano: '9', date: '2026-08-12', state: 'TAMIL NADU' });
  const aid = auc.d && (auc.d.id || (auc.d.trade && auc.d.trade.id));
  if (!aid) { console.error('trade create failed', auc.status, auc.d); cleanup(); process.exit(1); }

  const GST = '33AAAAA0000A1Z5';
  for (const [lot_no, name, qty, price] of [
    ['201', 'AAA TRADERS', 100, 500],
    ['202', 'AAA TRADERS', 200, 500],
    ['203', 'AAA TRADERS', 150, 500],
    ['204', 'BBB TRADERS', 300, 500],
  ]) {
    const r = await api('POST', '/api/lots', {
      trade_id: aid, lot_no, name, cr: GST, qty,
      grade: '2', bags: 10, crop: 'CARDAMOM',
    });
    if (r.status >= 300) { console.error('lot create failed', r.status, r.d); cleanup(); process.exit(1); }
    const lotId = r.d && (r.d.id || (r.d.lot && r.d.lot.id));
    const u = await api('PUT', `/api/lots/${lotId}`, { price, amount: qty * price });
    if (u.status >= 300) { console.error('lot price update failed', u.status, u.d); cleanup(); process.exit(1); }
  }

  // ══ [A] Seller-wise invoices, voucher printed LOT-WISE ══════════════
  console.log('[A] Seller-wise purchases print one voucher page PER LOT');
  await setFlag('flag_lotwise_purchase', 'false');
  const gen = await api('POST', `/api/purchases/generate-all/${aid}`, { startInvoiceNo: 1 });
  check('generate-all ran seller-wise', gen.d && gen.d.mode === 'seller', JSON.stringify(gen.d));

  let list = await api('GET', `/api/purchases?trade_id=${aid}`);
  let rows = (list.d && (list.d.rows || list.d)) || [];
  const aaa = rows.find(r => r.name === 'AAA TRADERS');
  const bbb = rows.find(r => r.name === 'BBB TRADERS');
  check('AAA has ONE seller-wise invoice covering 3 lots (qty 450)',
        aaa && !String(aaa.lot_no || '').trim() && Number(aaa.qty) === 450,
        aaa && `lot_no=${JSON.stringify(aaa.lot_no)} qty=${aaa.qty}`);

  const v1 = await api('POST', '/api/purchases/commission-bulk', { ids: [aaa.id] });
  check('voucher endpoint is retired (410) with a reason',
        v1.status === 410 && v1.d && /e-Trade/.test(v1.d.error || ''), `got ${v1.status} ${JSON.stringify(v1.d)}`);
  const st1 = await pdf('/api/purchases/bill-statement-bulk', { ids: [aaa.id, bbb.id] });
  check('the Bill Statement still prints for the same rows', st1.status === 200 && st1.buf.slice(0, 4).toString() === '%PDF',
        `got ${st1.status}`);
  const ps = await api('POST', '/api/purchases/print-bulk', { ids: [aaa.id], docs: ['voucher'] });
  check('Print Selected asked for only the voucher prints nothing (400), cleanly',
        ps.status === 400, `got ${ps.status} ${JSON.stringify(ps.d)}`);

  // ══ [B] Lot-wise invoices still print their own single page ═════════
  console.log('\n[B] Lot-wise purchases print their ONE lot');
  for (const r of rows) await api('DELETE', `/api/purchases/${r.id}`);
  await setFlag('flag_lotwise_purchase', 'true');
  const batch = await api('POST', `/api/purchases/generate-all/${aid}`, { startInvoiceNo: 20 });
  check('generate-all ran lot-wise', batch.d && batch.d.mode === 'lot', JSON.stringify(batch.d));

  list = await api('GET', `/api/purchases?trade_id=${aid}`);
  rows = (list.d && (list.d.rows || list.d)) || [];
  check('4 lot-wise invoices exist', rows.length === 4, `got ${rows.length}`);

  const one = rows.find(r => String(r.lot_no || '').trim() === '202');
  const v3 = await api('POST', '/api/purchases/commission-bulk', { ids: [one.id] });
  check('a lot-wise invoice gets no voucher either (410)', v3.status === 410, `got ${v3.status}`);
  const st3 = await pdf('/api/purchases/bill-statement-bulk', { ids: rows.map(r => r.id) });
  check('the Bill Statement prints the lot-wise rows', st3.status === 200 && st3.buf.slice(0, 4).toString() === '%PDF',
        `got ${st3.status}`);

  // ══ [C] Guards ══════════════════════════════════════════════════════
  console.log('\n[C] Guards');
  const noIds = await api('POST', '/api/purchases/commission-bulk', { ids: [] });
  check('even an empty id list gets the retired answer (410), not a crash', noIds.status === 410, `got ${noIds.status}`);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail) console.log('--- server log tail ---\n' + srvLog.slice(-2500));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); });
