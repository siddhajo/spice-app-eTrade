// e-Trade calculation on the seller-side screens, routes and exports.
//
//   [api]      /api/payments rows: Purchase = Σ PurAmt, Discount = Σ
//              lots.discount, GST = GST on discount, no commission
//   [retired]  commission bill / payment voucher / commission debit notes
//              answer cleanly (410, or an empty bulk run) — no zero document
//   [exports]  payment exports carry no COMMISSION column; the payment
//              statement PDF renders
//   [ui]       Payments screen: no Commission column, "GST on Disc.", Purchase
//              = Σ PurAmt; Lots screen shows P_Qty / P_Rate / PurAmt /
//              Discount / Payable; Formulas page shows the e-Trade formula;
//              Settings → Rates shows the deduction / profit-ratio fields
//              and saves them
//
// Runs against a THROWAWAY database on its own port.
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');
const pptr = require('puppeteer-core');
const ExcelJS = require(path.join(__dirname, '..', 'node_modules', 'exceljs'));

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'etrade-paylots-'));
const PORT = 47631;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n         ' + detail : '')); }
}
const near = (a, b, eps = 0.01) => Math.abs(Number(a) - Number(b)) < eps;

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
async function raw(url) {
  const r = await fetch(B + url, { headers: { Authorization: 'Bearer ' + TOKEN } });
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') || '' };
}
async function xlsxHeaders(url) {
  const r = await raw(url);
  if (r.status !== 200) return { status: r.status, head: [] };
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.buf);
  let head = [];
  wb.worksheets[0].eachRow((row) => {
    if (head.length) return;
    const cells = [];
    row.eachCell({ includeEmpty: true }, c => cells.push(String(c.value == null ? '' : c.value).trim()));
    if (/^(POOLERNAME|SL\.NO)$/.test(cells[0])) head = cells;
  });
  return { status: r.status, head };
}

const srv = spawn('node', [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', b => { srvLog += b.toString(); });
srv.stderr.on('data', b => { srvLog += b.toString(); });
let browser = null;
function cleanup() {
  try { if (browser) browser.close(); } catch (_) {}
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
  if (!TOKEN) { console.error('login failed', login.status, '\n', srvLog.slice(-2000)); cleanup(); process.exit(1); }

  await api('PUT', '/api/company-settings', { settings: {
    deduction1: '2', deduction2: '1.5', sb_refund: '2.85',
    discount_pct: '1', discount_days: '10', dealer_days: '7',
    flag_disc_gst: 'true', gst_service: '18',
    flag_debit_note: 'true', flag_debit_note_planter: 'true',
  } });

  const auc = await api('POST', '/api/trades', { ano: '61', date: '2026-12-20', state: 'KERALA' });
  const aid = auc.d && (auc.d.id || (auc.d.trade && auc.d.trade.id));
  const LOTS = [
    { lot_no: '1', name: 'PLANTER ONE', cr: '',                       grade: '1', qty: 100, price: 1000 },
    { lot_no: '2', name: 'DEALER TWO',  cr: 'GSTIN.32AAHCE4551A1Z8', grade: '2', qty: 50,  price: 2000 },
  ];
  for (const s of LOTS) {
    const r = await api('POST', '/api/lots', { trade_id: aid, lot_no: s.lot_no, name: s.name, cr: s.cr,
      bags: 2, qty: s.qty, grade: s.grade, crop: 'CARDAMOM' });
    const id = r.d && (r.d.id || (r.d.lot && r.d.lot.id));
    await api('PUT', `/api/lots/${id}`, { price: s.price, amount: s.qty * s.price, code: 'B1',
      buyer: 'B1', buyer1: 'SOME BUYER', sale: 'L' });
  }
  const calc = await api('POST', '/api/lots/calculate-all', {});
  check('Calculate All runs', calc.status === 200, JSON.stringify(calc.d));
  const lotsResp = (await api('GET', `/api/lots/${aid}`)).d;
  const lots = Array.isArray(lotsResp) ? lotsResp : (lotsResp && (lotsResp.lots || lotsResp.rows)) || [];
  const L = Object.fromEntries(lots.map(l => [String(l.lot_no), l]));
  check('lots carry e-Trade figures (PurAmt > 0, no commission)',
        lots.length === 2 && lots.every(l => Number(l.puramt) > 0 && !Number(l.com)),
        JSON.stringify(lots.map(l => [l.lot_no, l.pqty, l.prate, l.puramt, l.discount, l.com, l.balance])));

  console.log('\n[api] /api/payments');
  const pay = (await api('GET', `/api/payments/${aid}`)).d || [];
  const P = Object.fromEntries(pay.map(p => [p.name, p]));
  for (const s of LOTS) {
    const p = P[s.name], l = L[s.lot_no];
    if (!p || !l) { check(`${s.name} listed`, false, JSON.stringify(pay)); continue; }
    const gst = Number(l.cgst || 0) + Number(l.sgst || 0) + Number(l.igst || 0);
    check(`${s.name}: Purchase = PurAmt`, near(p.purchase_value, l.puramt), `${p.purchase_value} vs ${l.puramt}`);
    check(`${s.name}: Discount = lots.discount`, near(p.total_discount, l.discount), `${p.total_discount} vs ${l.discount}`);
    check(`${s.name}: GST column = GST on discount`, near(p.total_tax, gst), `${p.total_tax} vs ${gst}`);
    check(`${s.name}: no commission`, Number(p.total_commission) === 0, String(p.total_commission));
    check(`${s.name}: Net = PurAmt − GST (lots.balance)`, near(p.net_amount, l.balance), `${p.net_amount} vs ${l.balance}`);
  }

  console.log('\n[retired] commission documents');
  let r = await api('POST', '/api/bills/commission-bos-bulk', { ids: [1] });
  check('Commission Bill (BoS) → 410', r.status === 410 && r.d && r.d.retired, `${r.status} ${JSON.stringify(r.d)}`);
  r = await api('POST', '/api/purchases/commission-bulk', { ids: [1] });
  check('Payment Voucher → 410', r.status === 410, `${r.status}`);
  r = await raw(`/api/bills/commission-bill-f2/${aid}?format=pdf&token=${TOKEN}`);
  check('Commission Bill F2 → 410', r.status === 410, `${r.status}`);
  r = await api('POST', '/api/debit-notes/generate', { purchno: '1', ano: '61' });
  check('dealer commission DN (single) → 410', r.status === 410, `${r.status}`);
  r = await api('POST', '/api/debit-notes/generate-bulk', { ano: '61' });
  check('dealer commission DN (bulk) → nothing created, cleanly',
        r.status === 200 && r.d.created === 0 && r.d.retired === true, `${r.status} ${JSON.stringify(r.d)}`);
  r = await api('POST', '/api/debit-notes-planter/generate-bulk', { ano: '61' });
  check('planter commission DN (bulk) → nothing created, cleanly',
        r.status === 200 && r.d.created === 0 && r.d.retired === true, `${r.status} ${JSON.stringify(r.d)}`);
  r = await raw(`/api/exports/commission_bill_csv/${aid}`);
  check('Commission Bill CSV → 410', r.status === 410, `${r.status}`);

  console.log('\n[exports]');
  let h = await xlsxHeaders(`/api/exports/payment_party_wise/${aid}`);
  check('party-wise payment export: no COMMISSION, has PURCHASE + GST ON DISC',
        h.status === 200 && !h.head.includes('COMMISSION') && h.head.includes('PURCHASE') && h.head.includes('GST ON DISC'),
        `${h.status} ${h.head.join('|')}`);
  h = await xlsxHeaders(`/api/exports/payment/${aid}`);
  check('payment export: P_QTY / P_RATE / PURAMT, no COMMISSION',
        h.status === 200 && !h.head.includes('COMMISSION') && ['P_QTY', 'P_RATE', 'PURAMT'].every(k => h.head.includes(k)),
        `${h.status} ${h.head.join('|')}`);
  for (const t of ['payment', 'payment_party_wise']) {
    const p = await raw(`/api/exports/${t}/${aid}?format=pdf`);
    check(`${t} PDF renders`, p.status === 200 && p.buf.slice(0, 4).toString() === '%PDF', `${p.status}`);
  }
  r = await raw(`/api/payments/pdf/${aid}/${encodeURIComponent('PLANTER ONE')}`);
  check('payment statement PDF renders', r.status === 200 && r.buf.slice(0, 4).toString() === '%PDF', `${r.status}`);

  // ── UI ──────────────────────────────────────────────────────────
  let chrome = null;
  for (const p of [process.env.PUPPETEER_EXECUTABLE_PATH,
                   '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                   '/Applications/Chromium.app/Contents/MacOS/Chromium'].filter(Boolean)) {
    if (fs.existsSync(p)) { chrome = p; break; }
  }
  if (!chrome) {
    console.log('  skip no Chrome available — UI checks not run');
    console.log(`\n${pass} passed, ${fail} failed`); cleanup(); process.exit(fail ? 1 : 0);
  }
  browser = await pptr.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'], headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1000 });
  page.on('pageerror', e => { fail++; console.log('  FAIL page error: ' + e.message); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.goto(B + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(tok => { localStorage.setItem('t', tok); }, TOKEN);
  await page.goto(B + '/', { waitUntil: 'networkidle2' });

  console.log('\n[ui] Payments');
  await page.evaluate(() => go('payments'));
  await page.waitForFunction(a => {
    const s = document.getElementById('pay-trade');
    return s && [...s.options].some(o => o.value === String(a));
  }, { timeout: 10000 }, aid);
  await page.evaluate(a => { const s = document.getElementById('pay-trade'); s.value = String(a); return loadPayments(); }, aid);
  await page.waitForFunction(() => document.querySelectorAll('#payments-list tr .pay-select-cb').length >= 2, { timeout: 10000 });
  const payUi = await page.evaluate(() => {
    const table = document.getElementById('payments-list').closest('table');
    const heads = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
    const rows = [...document.querySelectorAll('#payments-list tr')].filter(tr => tr.querySelector('.pay-select-cb'))
      .map(tr => [...tr.children].map(td => td.textContent.trim()));
    const kpi = document.querySelector('#pay-kpi-commission')?.closest('.kpi')?.querySelector('.kpi-label')?.textContent.trim();
    const discBtn = document.getElementById('pay-calc-discount');
    return { heads, rows, kpi, discBtnHidden: !discBtn || getComputedStyle(discBtn).display === 'none' };
  });
  check('no Commission column', !payUi.heads.some(x => /commission/i.test(x)), payUi.heads.join('|'));
  check('GST column relabelled "GST on Disc."', payUi.heads.includes('GST on Disc.'), payUi.heads.join('|'));
  check('third KPI tile is Total Purchase', payUi.kpi === 'Total Purchase', payUi.kpi);
  check('"Calculate All Discounts" is hidden', payUi.discBtnHidden);
  const iPur = payUi.heads.indexOf('Purchase'), iDisc = payUi.heads.indexOf('Discount');
  const num = (s) => Number(String(s).replace(/[^\d.\-]/g, ''));
  for (const row of payUi.rows) {
    const s = LOTS.find(x => row.some(c => c.startsWith(x.name)));
    if (!s) continue;
    check(`${s.name}: Purchase cell = PurAmt`, near(num(row[iPur]), L[s.lot_no].puramt), `${row[iPur]} vs ${L[s.lot_no].puramt}`);
    check(`${s.name}: Discount cell = lots.discount`, near(num(row[iDisc]), L[s.lot_no].discount), `${row[iDisc]} vs ${L[s.lot_no].discount}`);
  }
  await page.screenshot({ path: path.join(os.tmpdir(), 'etrade-payments.png'), fullPage: false });

  console.log('\n[ui] Lots');
  await page.evaluate(() => go('lots'));
  await page.waitForFunction(a => {
    const s = document.getElementById('lot-trade');
    return s && [...s.options].some(o => o.value === String(a));
  }, { timeout: 10000 }, aid);
  await page.evaluate(a => { const s = document.getElementById('lot-trade'); s.value = String(a); return loadLots(); }, aid);
  await new Promise(r => setTimeout(r, 1200));
  const lotHeads = await page.evaluate(() => {
    const t = document.getElementById('lots-list')?.closest('table') || document.querySelector('#tc-lots table');
    return t ? [...t.querySelectorAll('thead th')].map(th => th.textContent.trim()) : [];
  });
  check('Lots table shows P_Qty, P_Rate, PurAmt, Discount, Payable',
        ['P_Qty', 'P_Rate', 'PurAmt', 'Discount', 'Payable'].every(k => lotHeads.includes(k)), lotHeads.join('|'));
  check('Lots table has no Commission column', !lotHeads.some(x => /commission/i.test(x)), lotHeads.join('|'));
  await page.screenshot({ path: path.join(os.tmpdir(), 'etrade-lots.png'), fullPage: false });

  console.log('\n[ui] Formulas');
  const fText = await page.evaluate(async () => { await loadFormulas(); return document.getElementById('tc-formulas').textContent; });
  check('Formulas show the e-Trade lot formula', /PurAmt = P_Qty × P_Rate/.test(fText) && /Payable = round\( PurAmt − \( CGST \+ SGST \+ IGST \) \)/.test(fText),
        fText.slice(0, 300));
  check('Formulas no longer show the commission formula', !/Commission = \(/.test(fText) && !/Total Commission/.test(fText));

  console.log('\n[ui] Settings → Rates');
  await page.evaluate(() => go('settings'));
  await page.waitForFunction(() => typeof selectCat === 'function' && typeof _sdata !== 'undefined' && _sdata && _sdata.rates, { timeout: 10000 });
  // The settings screen can finish its own first render (General) after we
  // pick Rates, so keep picking Rates until its fields are on screen.
  await page.waitForFunction(() => {
    if (document.querySelector('#settings-root [data-key="deduction1"]')) return true;
    selectCat('rates'); return false;
  }, { timeout: 10000, polling: 250 });
  const rates = await page.evaluate(() => {
    const keys = ['deduction1', 'deduction2', 'profit_ratio_pooler', 'profit_ratio_dealer'];
    const o = {};
    for (const k of keys) { const el = document.querySelector(`#settings-root [data-key="${k}"]`); o[k] = el ? el.value : null; }
    o._commission = !!document.querySelector('#settings-root [data-key="commission"]');
    o._sections = [...document.querySelectorAll('#settings-root .set-group-head')].map(x => x.textContent.trim()).join(' | ');
    return o;
  });
  check('Rates shows the four e-Trade rate fields with their values',
        rates.deduction1 === '2' && rates.deduction2 === '1.5' && rates.profit_ratio_pooler != null && rates.profit_ratio_dealer != null,
        JSON.stringify(rates));
  check('Rates no longer shows Commission %', !rates._commission, rates._sections);
  await page.evaluate(() => { document.querySelector('#settings-root [data-key="profit_ratio_pooler"]').value = '3.5'; return saveSettings(); });
  const flat = (await api('GET', '/api/company-settings/flat')).d || {};
  check('Profit Ratio (Pooler) saves from the Rates screen', String(flat.profit_ratio_pooler) === '3.5', String(flat.profit_ratio_pooler));
  await page.evaluate(() => selectCat('flags'));
  await new Promise(r => setTimeout(r, 300));
  const discGst = await page.evaluate(() => !!document.querySelector('#settings-root [data-key="flag_disc_gst"]'));
  check('Flags shows "Discount includes GST" (flag_disc_gst)', discGst);

  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e && e.stack || e); console.error(srvLog.slice(-1500)); cleanup(); process.exit(1); });
