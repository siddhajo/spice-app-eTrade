// Lot-wise DEBIT NOTE — PLANTER — end-to-end HTTP test against a live server
// on a throwaway data dir. Mirrors tests/lotwise-bills.http.js.
//
// e-Trade: the planter debit note billed the commission + handling on a
// planter's grade-1 lots. Under the e-Trade calculation sellers are charged
// no commission or handling, so the note is RETIRED. What is pinned now is
// that it is retired CLEANLY, in both document modes:
//   • the lots carry no service charge after Calculate (com = sertax = 0),
//     so nothing is eligible
//   • bulk generation answers 200 with nothing created (the transaction
//     pipeline calls it) and says why
//   • single generation answers 410 with a reason — never a zero-value note
//   • the list route still answers (stored notes stay readable)
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lotwise-dnp-'));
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
async function setFlag(key, val) {
  const r = await api('PUT', '/api/company-settings', { settings: { [key]: String(val) } });
  if (r.status !== 200) throw new Error(`could not set ${key}: ${r.status} ${JSON.stringify(r.d)}`);
  const back = await api('GET', '/api/company-settings/flat');
  if (String(back.d && back.d[key]) !== String(val)) throw new Error(`${key} did not persist`);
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

  // Company is TAMIL NADU (state code 33); planter lots carry pst_code 33 →
  // local → CGST+SGST. Explicit service GST so the split is deterministic.
  await api('PUT', '/api/company-settings', { settings: { business_state: 'TAMIL NADU', gst_service: '18', discount_gst: '18' } });

  // ── Fixture: one trade, two planters, grade-1 lots entered OUT of order. ──
  const auc = await api('POST', '/api/trades', { ano: '9', date: '2026-08-12', state: 'TAMIL NADU' });
  const aid = auc.d && (auc.d.id || (auc.d.trade && auc.d.trade.id));
  if (!aid) { console.error('trade create failed', auc.status, auc.d); cleanup(); process.exit(1); }

  // lot_no, planter,        com, sertax   (service base = com + sertax)
  const lots = [
    ['203', 'RAMU PLANTER',  200, 30],   // RAMU second lot  → base 230
    ['201', 'RAMU PLANTER',  100, 20],   // RAMU first lot   → base 120
    ['202', 'SELVI PLANTER', 50,  5],    // SELVI            → base 55
  ];
  const lotIdByNo = {};
  for (const [lot_no, name, com, sertax] of lots) {
    const r = await api('POST', '/api/lots', { trade_id: aid, lot_no, name, grade: '1', bags: 5, qty: 100 });
    if (r.status >= 300) { console.error('lot create failed', r.status, r.d); cleanup(); process.exit(1); }
    const lotId = r.d && (r.d.id || (r.d.lot && r.d.lot.id));
    lotIdByNo[lot_no] = lotId;
    // price/amount make the lot eligible for a Bill of Supply (amount > 0),
    // which the SELLER-WISE planter-DN path derives from. The DN service base
    // is com + sertax and is independent of amount.
    const u = await api('PUT', `/api/lots/${lotId}`, { com, sertax, pst_code: '33', pstate: 'TAMIL NADU', grade: '1', price: 400, amount: 40000 });
    if (u.status >= 300) { console.error('lot service update failed', u.status, u.d); cleanup(); process.exit(1); }
  }
  await setFlag('flag_debit_note_planter', 'true');   // feature must be enabled at all

  for (const mode of ['false', 'true']) {
    console.log(`\n[${mode === 'true' ? 'B' : 'A'}] ${mode === 'true' ? 'Lot-wise' : 'Seller-wise'} mode (flag_lotwise_dn_planter=${mode})`);
    await setFlag('flag_lotwise_dn_planter', mode);
    if (mode === 'false') {
      // Bills of supply still generate (they auto-run Calculate first).
      const swBills = await api('POST', `/api/bills/generate-all/${aid}`, { startBillNo: 1 });
      check('bills of supply generated for the planters', swBills.d && swBills.d.generated === 2,
            JSON.stringify(swBills.d));
      const lotRows = (await api('GET', `/api/lots/${aid}`)).d;
      const arr = Array.isArray(lotRows) ? lotRows : (lotRows && (lotRows.lots || lotRows.rows)) || [];
      check('after Calculate the lots carry no commission / handling',
            arr.length === 3 && arr.every(l => !Number(l.com) && !Number(l.sertax)),
            JSON.stringify(arr.map(l => [l.lot_no, l.com, l.sertax])));
    }

    const bulk = await api('POST', `/api/debit-notes-planter/generate-bulk`, { ano: '9', startNoteNo: 1 });
    check('bulk generation creates nothing, cleanly (200, retired)',
          bulk.status === 200 && bulk.d && bulk.d.created === 0 && bulk.d.retired === true && /e-Trade/.test(bulk.d.note || ''),
          `${bulk.status} ${JSON.stringify(bulk.d)}`);

    const single = await api('POST', `/api/debit-notes-planter/generate`,
      { ano: '9', lotNo: '201', lotId: lotIdByNo['201'], bilno: '1', startNoteNo: 50 });
    check('single generation is refused with 410 and a reason',
          single.status === 410 && single.d && /e-Trade/.test(single.d.error || ''),
          `${single.status} ${JSON.stringify(single.d)}`);

    const elLots = await api('GET', `/api/debit-notes-planter/eligible-lots/${aid}`);
    check('no lot is eligible for a planter debit note', elLots.status === 200 && (elLots.d || []).length === 0,
          JSON.stringify(elLots.d));

    const list = await api('GET', `/api/debit-notes-planter?ano=9`);
    const rows = (list.d && (list.d.rows || list.d)) || [];
    check('the list route answers and holds no new notes', list.status === 200 && rows.length === 0,
          `${list.status} ${JSON.stringify(rows)}`);
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail) console.log('--- server log tail ---\n' + srvLog.slice(-2500));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); });
