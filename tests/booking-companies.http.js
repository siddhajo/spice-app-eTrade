// BOOKING COMPANIES — lots pooled FOR another company (ported from eTrade).
//
// A lot tagged with lots.booking_company_id is, in the MAIN company's books,
// bought from that booking company, not from the seller who brought it: every
// seller-side path reads the lots_main view. This drives the whole arrangement
// on a fresh install:
//
//   [master]   add / validate / deactivate / delete-guard a booking company
//   [tag]      lot create + edit carry the company; inactive refused
//   [lots]     the Lots list filters by company and names it; company totals
//   [frozen]   a priced lot's company can no longer change (edit or bulk)
//   [books]    the main company's purchase invoice is FROM the company,
//              the real sellers get none; bills of supply likewise
//   [pay]      Payments and the bank file pay the COMPANY, into its account —
//              never the real seller's account (user_id must not leak through)
//   [dash]     dashboard company-wise card and the insights company scope
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bookco-'));
const PORT = Number(process.env.TEST_PORT) || 47452;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '\n         ' + JSON.stringify(detail).slice(0, 600) : '')); }
}
let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) { let d = null; try { d = await r.json(); } catch (_) {} return { status: r.status, d }; }
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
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
const rowsOf = (d) => Array.isArray(d) ? d : ((d && (d.rows || d.items || d.data)) || []);

(async () => {
  for (let i = 0; i < 200; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const login = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = login.d && login.d.token;
  if (!TOKEN) { console.error('login failed', login.status, login.d, '\n', srvLog.slice(-2000)); cleanup(); process.exit(1); }

  await api('PUT', '/api/company-settings', { settings: {
    br1: 'BODI', trade_name: 'RNS SPICES', commission: '1', gst_service: '18', gst_goods: '5',
    // e-Trade rates: P_Qty = Qty + 1 kg sample refund; P_Rate = Price less the
    // Deduction (own / real-seller purchases) or the Profit Ratio (a booking
    // company's lots in the main company's books); display-only discount.
    deduction1: '2', deduction2: '3', profit_ratio_pooler: '1', profit_ratio_dealer: '1.5', sb_refund: '1',
    discount_pct: '0.1', discount_days: '7', dealer_days: '10' } });
  await api('POST', '/api/trades', { ano: '7', date: '2026-11-02', crop_type: 'ISP' });
  const AID = 1;
  await api('POST', `/api/trades/${AID}/allocations`, { allocations: [{ branch: 'BODI', start_lot: '001', end_lot: '050' }] });
  const dealer = (await api('POST', '/api/traders', { name: 'ABSAL SPICES', tel: '9790744440',
    ppla: 'CUMBUM', cr: 'GSTIN.33ALCPU9807E1Z0', aadhar: 'SBL0' })).d.trader;
  // Planters with their own user ids and bank accounts: the money for lots
  // pooled for the company must NOT be routed to these accounts.
  const p1 = (await api('POST', '/api/traders', { name: 'RAVI PLANTER', tel: '9790744441', ppla: 'BODIMETTU',
    user_id: 'P0001', banks: [{ bank_name: 'HDFC', ifsc: 'HDFC0000111', acctnum: '111111111111', holder_name: 'RAVI PLANTER', is_default: 1 }] })).d.trader;
  const p2 = (await api('POST', '/api/traders', { name: 'MANI PLANTER', tel: '9790744442', ppla: 'BODIMETTU',
    user_id: 'P0002', banks: [{ bank_name: 'HDFC', ifsc: 'HDFC0000222', acctnum: '222222222222', holder_name: 'MANI PLANTER', is_default: 1 }] })).d.trader;

  console.log('\n[master] booking company add / validate');
  const coBody = { name: 'KAVYA TRADERS', lot_branch: 'kt', gstin: '33AAKFK1234A1Z5', state: 'TAMIL NADU',
    address: '12 MAIN ROAD', place: 'BODI', pin: '625513', phone: '9876500000',
    bank_name: 'SBI', ifsc: 'SBIN0001234', acctnum: '99887766554433' };
  let r = await api('POST', '/api/booking-companies', coBody);
  check('a booking company is added', r.status === 200 && r.d && r.d.company && r.d.company.id, r);
  const CO = r.d && r.d.company;
  check('its short code is stored upper-case', CO && CO.lot_branch === 'KT', CO && CO.lot_branch);
  r = await api('POST', '/api/booking-companies', Object.assign({}, coBody, { name: 'OTHER CO' }));
  check('a second company cannot reuse the short code', r.status === 400 && /already used/.test(r.d.error), r.d);
  r = await api('POST', '/api/booking-companies', Object.assign({}, coBody, { name: 'RAVI PLANTER', lot_branch: 'RP' }));
  check("a company cannot take a seller's name", r.status === 400 && /seller/.test(r.d.error), r.d);
  r = await api('POST', '/api/booking-companies', Object.assign({}, coBody, { name: 'IDLE CO', lot_branch: 'IC' }));
  const IDLE = r.d.company;
  await api('PUT', `/api/booking-companies/${IDLE.id}`, { active: 0 });
  const list = (await api('GET', '/api/booking-companies')).d || [];
  check('the list carries both, active first', list.length === 2 && list[0].name === 'KAVYA TRADERS', list.map(c => c.name));

  console.log('\n[tag] lots carry their company');
  const mk = (lot_no, t, extra) => api('POST', '/api/lots', Object.assign({ trade_id: AID, lot_no, trader_id: t.id,
    name: t.name, user_id: t.user_id || '', branch: 'BODI', grade: '1', bags: 10, litre: '300', qty: 400, sample_wt: 2.95, gross_wt: 402.95 }, extra || {}));
  r = await mk('001', dealer);
  check('an own-company lot is created', r.status === 200, r);
  r = await mk('002', p1, { booking_company_id: CO.id });
  check('a lot pooled for the company is created', r.status === 200, r);
  r = await mk('003', p2, { booking_company_id: CO.id });
  r = await mk('004', p1, { booking_company_id: IDLE.id });
  check('an inactive company is refused', r.status === 400 && /deactivated/.test(r.d.error), r.d);
  r = await mk('004', p1, { booking_company_id: 999 });
  check('an unknown company is refused', r.status === 400, r.d);
  r = await mk('004', p1);
  const all = (await api('GET', `/api/lots/${AID}`)).d || [];
  const byNo = Object.fromEntries(all.map(l => [l.lot_no, l]));
  check('the lot names its booking company', byNo['002'] && byNo['002'].booking_company_name === 'KAVYA TRADERS', byNo['002']);
  check('…and the real seller stays on the lot', byNo['002'] && byNo['002'].name === 'RAVI PLANTER');
  // Edit before processing: move 004 to the company and back.
  r = await api('PUT', `/api/lots/${byNo['004'].id}`, { booking_company_id: CO.id });
  check('an unprocessed lot can move to a company', r.status === 200, r.d);
  r = await api('PUT', `/api/lots/${byNo['004'].id}`, { booking_company_id: 'own' });
  check('…and back to the own company', r.status === 200, r.d);

  console.log('\n[lots] company filter and totals');
  const own = (await api('GET', `/api/lots/${AID}?booking_company_id=main`)).d || [];
  const kt  = (await api('GET', `/api/lots/${AID}?booking_company_id=${CO.id}`)).d || [];
  check('own-company filter → lots 001, 004', own.map(l => l.lot_no).sort().join() === '001,004', own.map(l => l.lot_no));
  check('company filter → lots 002, 003', kt.map(l => l.lot_no).sort().join() === '002,003', kt.map(l => l.lot_no));
  const sum = (await api('GET', `/api/lots/${AID}?booking_company_id=${CO.id}&summary=1`)).d || {};
  check('the summary counts the same set', Number(sum.n) === 2, sum);
  const cs = (await api('GET', `/api/trades/${AID}/company-summary`)).d;
  check('company totals: own first, then the company',
        cs && cs.companies && cs.companies.length === 2 && cs.companies[0].id == null && cs.companies[1].lots === 2, cs);

  console.log('\n[frozen] price, calculate, then the company is fixed');
  await api('POST', '/api/lots/bulk-price', { items: all.map(l => ({ id: l.id, price: 3000, code: 'B1', buyer: 'B1' })) });
  await api('POST', `/api/lots/calculate/${AID}`, {});
  r = await api('PUT', `/api/lots/${byNo['002'].id}`, { booking_company_id: 'own' });
  check('a priced lot cannot change company', r.status === 409, r);
  r = await api('POST', '/api/lots/bulk-company', { ids: [byNo['001'].id], booking_company_id: CO.id });
  check('bulk "Set company" skips a priced lot', r.status === 200 && r.d.updated === 0 && r.d.skipped.includes('001'), r.d);
  r = await api('DELETE', `/api/booking-companies/${CO.id}`);
  check('a company with lots cannot be deleted', r.status === 400 && /deactivate/.test(r.d.error), r.d);

  console.log("\n[books] the main company's documents name the company");
  r = await api('POST', `/api/purchases/generate-all/${AID}`, { startInvoiceNo: 1 });
  check('purchase invoices generate', r.status === 200, r.d);
  r = await api('POST', `/api/bills/generate-all/${AID}`, { startBillNo: 1 });
  check('bills of supply generate', r.status === 200, r.d);
  const purs = rowsOf((await api('GET', `/api/purchases?trade_id=${AID}`)).d);
  const bills = rowsOf((await api('GET', `/api/bills?trade_id=${AID}`)).d);
  const purNames = purs.map(p => p.name || p.seller || p.party).sort();
  const billNames = bills.map(b => b.name || b.seller || b.party).sort();
  check('a purchase invoice from KAVYA TRADERS (registered)', purNames.includes('KAVYA TRADERS'), purNames);
  check('…and from the own dealer', purNames.includes('ABSAL SPICES'), purNames);
  check('the pooled planters get no purchase invoice', !purNames.includes('RAVI PLANTER') && !purNames.includes('MANI PLANTER'), purNames);
  check("the planter's own lot (004) still gets its bill of supply", billNames.includes('RAVI PLANTER'), billNames);
  check('no bill of supply for MANI PLANTER (all lots pooled)', !billNames.includes('MANI PLANTER'), billNames);
  const ktPur = purs.find(p => (p.name || p.seller) === 'KAVYA TRADERS');
  check('the company invoice covers both pooled lots', ktPur && Math.abs(Number(ktPur.qty) - 802) < 0.01, ktPur);
  // Transfer view: P_Rate = round(3000 × (1 − (2% − 1%))) = 2970 (Deduction 1 − Profit Ratio Pooler) on P_Qty = 400 + 1 kg sample refund → 2 × 401 × 2970.
  check('…valued at the transfer PurAmt (profit ratio, with sample refund)', ktPur && Math.abs(Number(ktPur.amount) - 2381940) < 0.01, ktPur && ktPur.amount);
  const absPur = purs.find(p => (p.name || p.seller) === 'ABSAL SPICES');
  // Own dealer: P_Qty 401 × P_Rate round(3000 × 0.98) = 2940 → 1,178,940 taxable, 5% GST on it.
  check("the own dealer's invoice is Σ PurAmt (P_Qty × P_Rate)", absPur && Math.abs(Number(absPur.amount) - 1178940) < 0.01
        && Math.abs(Number(absPur.qty) - 401) < 0.001, absPur && [absPur.qty, absPur.amount]);
  check('…GST goods on the PurAmt', absPur && Math.abs((Number(absPur.cgst) + Number(absPur.sgst) + Number(absPur.igst)) - 58947) < 0.02, absPur);
  const ravBill = bills.find(b => (b.name || b.seller) === 'RAVI PLANTER');
  check("the planter's bill of supply nets Σ PurAmt", ravBill && Math.abs(Number(ravBill.net) - 1178940) < 0.5, ravBill && [ravBill.qty, ravBill.cost, ravBill.net]);

  console.log('\n[pay] the company is paid, into its own account');
  const pay = rowsOf((await api('GET', `/api/payments/${AID}`)).d);
  const payNames = pay.map(p => p.name);
  check('Payments lists the company as one seller', payNames.filter(n => n === 'KAVYA TRADERS').length === 1, payNames);
  check('…not the pooled planter MANI', !payNames.includes('MANI PLANTER'), payNames);
  const ktPay = pay.find(p => p.name === 'KAVYA TRADERS');
  check('Payments: purchase value = Σ PurAmt (transfer)', ktPay && Math.abs(Number(ktPay.purchase_value) - 2381940) < 0.01, ktPay && ktPay.purchase_value);
  // Dealer days (KAVYA has a GSTIN): round(1,190,970 / 1000 × 10 × 0.1) = 1191 per lot.
  check('Payments: lot discount = Σ lots.discount', ktPay && Math.abs(Number(ktPay.lot_discount) - 2382) < 0.01, ktPay && ktPay.lot_discount);
  check('…display-only: the payable is still Σ PurAmt', ktPay && Math.abs(Number(ktPay.total_payable) - 2381940) < 0.01, ktPay && ktPay.total_payable);
  const bank = (await api('GET', `/api/payments/bank/${AID}`)).d;
  const bankRows = rowsOf(bank);
  const ktBank = bankRows.filter(b => (b.name || b.beneficiaryName) === 'KAVYA TRADERS');
  check('the bank file has one line for the company', ktBank.length === 1, bankRows.map(b => [b.name, b.accountNo]));
  check("…paid into the company's account", ktBank[0] && ktBank[0].accountNo === '99887766554433' && ktBank[0].ifsc === 'SBIN0001234', ktBank[0]);
  check("no line is paid into MANI's account", !bankRows.some(b => b.accountNo === '222222222222'), bankRows.map(b => b.accountNo));

  console.log('\n[dash] dashboard');
  const dash = (await api('GET', `/api/dashboard/company-summary?trade_id=${AID}`)).d;
  const dk = dash && dash.rows && dash.rows.find(x => x.id === CO.id);
  check('the company-wise card has own + company rows', dash && dash.rows.length === 2 && dk && dk.lots === 2, dash);
  const insMain = (await api('GET', `/api/insights?trade_id=${AID}&booking_company_id=main`)).d;
  const insCo = (await api('GET', `/api/insights?trade_id=${AID}&booking_company_id=${CO.id}`)).d;
  const insAll = (await api('GET', `/api/insights?trade_id=${AID}`)).d;
  const lotsOf = (d) => d && d.totals ? Number(d.totals.lots) : NaN;
  check('insights scoped: own 2 + company 2 = all 4', lotsOf(insMain) === 2 && lotsOf(insCo) === 2 && lotsOf(insAll) === 4,
        [lotsOf(insMain), lotsOf(insCo), lotsOf(insAll)]);
  check('…company scope blanks the figures with no company', insCo && insCo.totals.purchase_gst === null, insCo && insCo.totals.purchase_gst);

  console.log("\n[own] the booking company's own books");
  await api('PUT', '/api/company-settings', { settings: { flag_debit_note: 'true', discount_gst: '18' } });
  const d2 = (await api('POST', '/api/traders', { name: 'SELVA SPICES', tel: '9790744443',
    ppla: 'KUMILY', cr: 'GSTIN.32ABCPS1234E1Z5', aadhar: 'SBL1' })).d.trader;
  r = await mk('006', d2, { booking_company_id: CO.id, grade: '2' });
  check('a registered dealer lot (grade 2) is pooled for the company', r.status === 200, r.d);
  const l6 = ((await api('GET', `/api/lots/${AID}`)).d || []).find(l => l.lot_no === '006');
  await api('POST', '/api/lots/bulk-price', { items: [{ id: l6.id, price: 2500, code: 'B1', buyer: 'B1' }] });
  await api('POST', `/api/lots/calculate/${AID}`, {});
  let bk = (await api('GET', `/api/booking-books/${CO.id}/trade/${AID}`)).d;
  const sel = Object.fromEntries(((bk && bk.sellers) || []).map(x => [x.name, x]));
  check('three sellers in the company books', bk && bk.sellers && bk.sellers.length === 3, bk && bk.sellers && bk.sellers.map(x => x.name));
  check('planters get a bill of supply, the dealer a purchase invoice',
        sel['RAVI PLANTER'] && sel['RAVI PLANTER'].docType === 'bill' && sel['SELVA SPICES'] && sel['SELVA SPICES'].docType === 'purchase',
        Object.values(sel).map(x => [x.name, x.docType]));
  check('the Kerala dealer is charged IGST by the Tamil Nadu company', sel['SELVA SPICES'] && sel['SELVA SPICES'].igst > 0 && sel['SELVA SPICES'].cgst === 0, sel['SELVA SPICES']);
  // Company A buys from the REAL seller at the Deduction rule (the isp_* view):
  //   RAVI (grade 1): P_Qty 401 × P_Rate round(3000 × 0.98) = 2940 → 1,178,940
  //   SELVA (grade 2): P_Qty 401 × P_Rate round(2500 × 0.97) = 2425 → 972,425
  check("company A's bill from the planter is at the deduction rule", sel['RAVI PLANTER'] && Math.abs(sel['RAVI PLANTER'].puramt - 1178940) < 0.01
        && Math.abs(sel['RAVI PLANTER'].total - 1178940) < 0.5, sel['RAVI PLANTER']);
  check("…and its purchase from the dealer (taxable = Σ PurAmt, IGST 5%)", sel['SELVA SPICES'] && Math.abs(sel['SELVA SPICES'].puramt - 972425) < 0.01
        && Math.abs(sel['SELVA SPICES'].igst - 48621.25) < 0.01, sel['SELVA SPICES']);
  // Planter: discount days 7 → round(1,178,940 / 1000 × 7 × 0.1) = 825; display-only.
  check("the seller's payable is calculateLot's per-lot payable (PurAmt; discount display-only)",
        sel['RAVI PLANTER'] && sel['RAVI PLANTER'].payable === 1178940 && sel['RAVI PLANTER'].discount === 825, sel['RAVI PLANTER']);
  check('no debit note is offered (no commission in e-Trade)', Object.values(sel).every(x => x.debit == null), Object.values(sel).map(x => [x.name, x.debit]));
  // The main company's stored transfer PurAmt: 2 × 401 × 2970 + 401 × round(2500 × (1 − (3% − 1.5%))) = 2,381,940 + 987,663.
  check('the tax invoice to the main company is offered at the transfer PurAmt', bk && bk.sales && bk.sales.lots === 3 && bk.hasGstin === true
        && Math.abs(bk.sales.amount - 3369603) < 0.01, bk && bk.sales);

  r = await api('POST', `/api/booking-books/${CO.id}/trade/${AID}/generate`, {});
  const gen = (r.d && r.d.generated) || [];
  const genBy = (t) => gen.filter(g => g.type === t).length;
  check('generate: 1 purchase, 2 bills, no debit note, 1 tax invoice',
        r.status === 200 && genBy('purchase') === 1 && genBy('bill') === 2 && genBy('debit') === 0 && genBy('sales') === 1, r.d);
  r = await api('POST', `/api/booking-books/${CO.id}/trade/${AID}/generate`, {});
  check('a second run generates nothing new', r.status === 200 && r.d.generated.length === 0 && r.d.skipped.length >= 4, r.d);
  r = await api('POST', `/api/booking-books/${CO.id}/trade/${AID}/generate`, { types: ['debit'] });
  check('asking for debit notes raises none, and says why',
        r.status === 200 && r.d.generated.length === 0 && r.d.skipped.some(x => x.type === 'debit' && x.party === 'SELVA SPICES' && /no commission/.test(x.reason)), r.d);
  const docs = {};
  for (const t of ['purchase', 'bill', 'debit', 'sales']) docs[t] = rowsOf((await api('GET', `/api/booking-books/${CO.id}/docs?type=${t}&trade_id=${AID}`)).d);
  check('the document lists carry them (no debit notes)', docs.purchase.length === 1 && docs.bill.length === 2 && docs.debit.length === 0 && docs.sales.length === 1,
        Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, v.length])));
  const inAmt = [...docs.purchase, ...docs.bill].reduce((a, d) => a + Number(d.amount), 0);
  check('company A buys at Σ deduction-rule PurAmt', Math.abs(inAmt - (2 * 1178940 + 972425)) < 0.05, inAmt);
  // The sale to the main company = the transfer (Profit Ratio) PurAmt stored for those lots (asp_puramt); the Lots screen keeps the Deduction figures.
  const lotsNow = (await api('GET', `/api/lots/${AID}`)).d || [];
  const transferAmt = lotsNow.filter(l => l.booking_company_id === CO.id).reduce((a, l) => a + Number(l.asp_puramt), 0);
  check("the tax invoice amount = the stored transfer PurAmt for the lots", docs.sales[0] && Math.abs(Number(docs.sales[0].amount) - transferAmt) < 0.05
        && Math.abs(transferAmt - 3369603) < 0.05, [docs.sales[0] && docs.sales[0].amount, transferAmt]);
  const ownAmt = lotsNow.filter(l => l.booking_company_id === CO.id).reduce((a, l) => a + Number(l.puramt), 0);
  check('the Lots screen shows the booking-company lots at the Deduction rule', Math.abs(ownAmt - (2 * 1178940 + 972425)) < 0.05, ownAmt);

  for (const t of ['purchase', 'bill', 'sales']) {
    const p = await api('GET', `/api/booking-books/docs/${docs[t][0].id}/pdf`);
    check(`the ${t} PDF renders`, p.status === 200 && p.buf && p.buf.slice(0, 4).toString() === '%PDF', p.status === 200 ? p.buf.length : p);
  }
  r = await api('POST', '/api/booking-books/docs/pdf-bulk', { company_id: CO.id, trade_id: AID });
  check('the whole trade prints as one PDF', r.status === 200 && r.buf && r.buf.slice(0, 4).toString() === '%PDF', r.status);

  const pays = (await api('GET', `/api/booking-books/${CO.id}/payments?trade_id=${AID}`)).d;
  const pr = Object.fromEntries(rowsOf(pays).map(x => [x.name, x]));
  check("payments carry each seller's own account", pr['RAVI PLANTER'] && pr['RAVI PLANTER'].acctnum === '111111111111' && pr['MANI PLANTER'].acctnum === '222222222222', pays);
  r = await api('GET', `/api/booking-books/${CO.id}/payments/export?trade_id=${AID}&kind=bank`);
  check('the company bank file builds (xlsx)', r.status === 200 && r.buf && r.buf.slice(0, 2).toString() === 'PK', r.status === 200 ? r.buf.length : r);
  const pays2 = rowsOf((await api('GET', `/api/booking-books/${CO.id}/payments?trade_id=${AID}`)).d);
  check('…and marks those sellers exported', pays2.filter(x => x.exported && x.exported.bank).length === 2, pays2.map(x => [x.name, x.exported]));
  for (const k of ['xlsx', 'pdf', 'csv']) {
    r = await api('GET', `/api/booking-books/${CO.id}/payments/export?trade_id=${AID}&kind=${k}`);
    check(`payment statement as ${k}`, r.status === 200 && r.buf && r.buf.length > 50, r.status);
  }
  for (const rep of ['summary', 'purchase', 'bill', 'sales', 'debit', 'gst', 'payments', 'lots']) {
    const j = (await api('GET', `/api/booking-books/${CO.id}/report?report=${rep}&trade_id=${AID}`)).d;
    // The debit-note register still builds, but is empty: no debit notes in e-Trade.
    if (rep === 'debit') check('report debit builds, with no rows', j && Array.isArray(j.rows) && j.rows.length === 0, j && j.rows);
    else check(`report ${rep} has rows`, j && Array.isArray(j.rows) && j.rows.length > 0, j);
  }
  for (const k of ['xlsx', 'pdf', 'csv']) {
    r = await api('GET', `/api/booking-books/${CO.id}/report?report=summary&trade_id=${AID}&format=${k}`);
    check(`summary report as ${k}`, r.status === 200 && r.buf && r.buf.length > 50, r.status);
  }

  const tl = (await api('GET', `/api/booking-books/${CO.id}/tally?trade_id=${AID}`)).d;
  const tk = Object.fromEntries(((tl && tl.kinds) || []).map(k => [k.kind, k]));
  check('Tally: the company books under its own name/state', tl && tl.tallyCompany === 'KAVYA TRADERS' && tl.stateCode === '33', tl);
  check('Tally: one voucher per generated document',
        tk.sales && tk.sales.count === 1 && tk.rd_purchase.count === 1 && tk.urd_purchase.count === 2 && (!tk.debit_note || tk.debit_note.count === 0) && tk.ledgers.count === 4, tl && tl.kinds);
  for (const k of ['ledgers', 'sales', 'rd_purchase', 'urd_purchase']) {
    r = await api('GET', `/api/booking-books/${CO.id}/tally/${k}?trade_id=${AID}`);
    const x = r.buf ? r.buf.toString() : '';
    check(`Tally ${k} XML`, r.status === 200 && /<ENVELOPE>/.test(x) && /KAVYA TRADERS/.test(x) && !/NaN|undefined/.test(x), r.status === 200 ? x.slice(0, 300) : r);
  }
  // The main company's books are untouched by any of this.
  const purs2 = rowsOf((await api('GET', `/api/purchases?trade_id=${AID}`)).d).map(p => p.name || p.seller).sort();
  check("the main company's purchases still name only KAVYA TRADERS / ABSAL SPICES", !purs2.includes('SELVA SPICES') && !purs2.includes('RAVI PLANTER'), purs2);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log(srvLog.split('\n').filter(l => /error|Error|failed/.test(l)).slice(-20).join('\n'));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); console.log(srvLog.slice(-3000)); cleanup(); process.exit(1); });
