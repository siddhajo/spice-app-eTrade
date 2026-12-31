// Three things the customer reported, and the rules behind them.
//
//  1. SEPARATE PDFs. "Print Selected" returns ONE merged PDF, which is right
//     for a print run and wrong for sending each party their own copy. The
//     new /api/documents/pdf-zip returns the same documents as a .zip of one
//     PDF each, named "<doc no>_<PARTY>.pdf". It asks this server's own bulk
//     route for one id at a time so a party's copy cannot drift from the
//     office copy.
//
//  2. ONE INVOICE PER PAGE in the merged PDF. The report was invoices running
//     continuously down the sheet. This pins the property for EVERY engine —
//     PDFKit and the HTML templates — because the two reach it by different
//     means (doc.addPage() vs .pi-page + .pi-page { page-break-before }), and
//     a regression in either is invisible until somebody prints.
//
//  3. DEBIT-NOTE NUMBERS CONTINUE across trades. They used to restart at 1 for
//     every trade: the series is scoped per trade for COLLISION purposes (and
//     existing data relies on that), but what the operator is OFFERED now runs
//     on from the highest note anywhere.
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'printsel-'));
const PORT = 47394;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n         ' + JSON.stringify(detail) : '')); }
}

let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' },
      TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) { let d = null; try { d = await r.json(); } catch (_) {} return { status: r.status, d, headers: r.headers }; }
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), headers: r.headers };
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
const pageCount = async (buf) => (await require('pdf-lib').PDFDocument.load(buf)).getPageCount();

(async () => {
  for (let i = 0; i < 200; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const login = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = login.d && login.d.token;
  if (!TOKEN) { console.error('login failed', login.status, login.d, '\n', srvLog.slice(-2000)); cleanup(); process.exit(1); }

  await api('PUT', '/api/company-settings', { settings: {
    br1: 'BODI', trade_name: 'RNS SPICES', flag_debit_note: 'true', flag_debit_note_planter: 'true',
    // A service debit note bills the COMMISSION on a dealer's lots — with the
    // rate at 0 there is nothing to raise and every purchase is skipped.
    commission: '1', gst_service: '18', gst_goods: '5',
  }});
  await api('POST', '/api/trades', { ano: '20', date: '2026-10-17', crop_type: 'ISP' });
  await api('POST', '/api/trades/1/allocations', { allocations: [{ branch: 'BODI', start_lot: '001', end_lot: '050' }] });
  // Three DEALERS (GSTIN + SBL) — a purchase invoice is a dealer document.
  const names = ['ABSAL SPICES', 'ANAKKARA TRADERS', 'ASMI SPICES'];
  for (let i = 0; i < names.length; i++) {
    const t = (await api('POST', '/api/traders', {
      name: names[i], tel: '979074444' + i, ppla: 'CUMBUM',
      cr: 'GSTIN.33ALCPU9807E1Z' + i, aadhar: 'SBL' + i })).d.trader;
    for (let k = 0; k < 2; k++) {
      await api('POST', '/api/lots', { trade_id: 1, lot_no: String(1 + i * 2 + k).padStart(3, '0'),
        // Grade 2 = the dealer class, which is what a service debit note bills
        // commission on (gradedCommission reads lots.grade).
        trader_id: t.id, branch: 'BODI', grade: '2', bags: 10, litre: '300',
        qty: 500, sample_wt: 2.95, gross_wt: 502.95 });
    }
  }
  let all = (await api('GET', '/api/lots/1')).d || [];
  await api('POST', '/api/lots/bulk-price', { items: all.map(l => ({ id: l.id, price: 3152, code: 'B1', buyer: 'B1' })) });
  await api('POST', '/api/lots/calculate/1', {});
  let r = await api('POST', '/api/purchases/generate-all/1', { startInvoiceNo: 1 });
  check('three purchase invoices exist to print', r.status === 200 && r.d.generated === 3, r.d);
  const purchases = (await api('GET', '/api/purchases?trade_id=1')).d || [];
  const ids = purchases.map(p => p.id);

  console.log('[1] One invoice per page in the merged PDF');
  // Every engine, because they reach it differently: PDFKit calls addPage()
  // per document, the HTML templates rely on .pi-page + .pi-page.
  for (const [label, body] of [
    ['default layout',      { ids }],
    ['classic (PDFKit)',    { ids, template: 'classic' }],
    ['modern (HTML)',       { ids, template: 'modern' }],
    ['letterhead (HTML)',   { ids, template: 'letterhead' }],
  ]) {
    const res = await api('POST', '/api/purchases/pdf-bulk', body);
    if (res.status !== 200) { check(`${label} renders`, false, { status: res.status }); continue; }
    const pages = await pageCount(res.buf);
    check(`${label}: 3 invoices → 3 pages, never run together`, pages === 3, { label, pages });
  }

  console.log('\n[2] Separate PDFs — one file per party, named for them');
  r = await api('POST', '/api/documents/pdf-zip', { kind: 'purchases', ids });
  check('the zip builds', r.status === 200 && r.buf && r.buf.length > 1000, { status: r.status });
  const zipPath = path.join(TMP, 'sep.zip');
  fs.writeFileSync(zipPath, r.buf);
  const listing = require('child_process').execSync(`unzip -Z1 "${zipPath}"`).toString().trim().split('\n');
  check('one file per selected document', listing.length === 3, listing);
  // NAME_TRADENO.pdf — the party first (that is what somebody hunting for
  // the file knows) and the TRADE number after it. The document number is
  // deliberately absent: the operator files by party and trade, and the
  // number that matters is the one printed inside.
  check('each is named "NAME_TRADENO.pdf"',
        listing.includes('ABSAL_SPICES_20.pdf') && listing.includes('ANAKKARA_TRADERS_20.pdf')
        && listing.includes('ASMI_SPICES_20.pdf'), listing);
  check('…with no document number in the name', !listing.some(n => /^\d+_/.test(n)), listing);
  const cd = r.headers.get('content-disposition') || '';
  check('the archive names the trade, like every other download', /20/.test(cd) && /\.zip/.test(cd), cd);
  // Each member must be a real, single-invoice PDF — not a copy of the merged one.
  const one = require('child_process').execSync(`unzip -p "${zipPath}" ABSAL_SPICES_20.pdf`, { maxBuffer: 1 << 26 });
  check('a member is a one-invoice PDF', (await pageCount(one)) === 1, { pages: await pageCount(one) });

  console.log('\n[2b] One party, several documents in the same trade');
  // Dropping the document number from the name made this ORDINARY: lot-wise
  // purchase invoices give one dealer a document per lot, and all of them
  // want the same file name. The archive must keep every file.
  await api('PUT', '/api/company-settings', { settings: { flag_lotwise_purchase: 'true' } });
  // Read the id back rather than guessing it — this block sits before the
  // one that adds trade 21, so a hard-coded id silently targets nothing.
  const made = await api('POST', '/api/trades', { ano: '31', date: '2026-10-24', crop_type: 'ISP' });
  const A2 = made.d && made.d.id;
  check('a second trade exists for the clash test', !!A2, made.d);
  await api('POST', `/api/trades/${A2}/allocations`, { allocations: [{ branch: 'BODI', start_lot: '001', end_lot: '020' }] });
  for (const lot of ['001', '002']) {
    await api('POST', '/api/lots', { trade_id: A2, lot_no: lot, trader_id: 1, branch: 'BODI',
      grade: '2', bags: 10, litre: '300', qty: 500, sample_wt: 2.95, gross_wt: 502.95 });
  }
  const lots2 = (await api('GET', `/api/lots/${A2}`)).d || [];
  await api('POST', '/api/lots/bulk-price', { items: lots2.map(l => ({ id: l.id, price: 3152, code: 'B1', buyer: 'B1' })) });
  await api('POST', `/api/lots/calculate/${A2}`, {});
  r = await api('POST', `/api/purchases/generate-all/${A2}`, { startInvoiceNo: 50 });
  const lw = ((await api('GET', `/api/purchases?trade_id=${A2}`)).d || []);
  check('one dealer has two lot-wise invoices in one trade', lw.length === 2, lw.map(x => x.invo));
  r = await api('POST', '/api/documents/pdf-zip', { kind: 'purchases', ids: lw.map(x => x.id) });
  const zip2 = path.join(TMP, 'sep2.zip');
  fs.writeFileSync(zip2, r.buf);
  const listing2 = require('child_process').execSync(`unzip -Z1 "${zip2}"`).toString().trim().split('\n');
  check('both files survive the name clash', listing2.length === 2, listing2);
  check('…the first keeps the plain name', listing2.includes('ABSAL_SPICES_31.pdf'), listing2);
  check('…and the second is numbered, not overwritten',
        listing2.includes('ABSAL_SPICES_31 (2).pdf'), listing2);
  await api('PUT', '/api/company-settings', { settings: { flag_lotwise_purchase: 'false' } });

  console.log('\n[2c] URD Purchase prints the document that screen issues');
  // The screen shows exactly ONE print button — flag_bos_purchase_bill picks
  // whether it is a Bill of Supply or a Commission Bill — so Separate PDFs
  // has to produce the same one. A zip of the document the site does not
  // issue is a stack of paper the operator cannot use.
  const planter = (await api('POST', '/api/traders', { name: 'RAVI PLANTER', tel: '9790744477', ppla: 'BODIMETTU' })).d.trader;
  await api('POST', '/api/lots', { trade_id: 1, lot_no: '030', trader_id: planter.id, branch: 'BODI',
    grade: '1', bags: 10, litre: '300', qty: 400, sample_wt: 2.95, gross_wt: 402.95 });
  const pl = ((await api('GET', '/api/lots/1')).d || []).filter(l => l.lot_no === '030');
  await api('POST', '/api/lots/bulk-price', { items: pl.map(l => ({ id: l.id, price: 3152, code: 'B1', buyer: 'B1' })) });
  await api('POST', '/api/lots/calculate/1', {});
  r = await api('POST', '/api/bills/generate-all/1', { startBillNo: 1 });
  const billIds = ((await api('GET', '/api/bills?trade_id=1')).d || []).map(b => b.id);
  check('a bill of supply exists for the planter', billIds.length === 1, { billIds, gen: r.d && r.d.error });

  const zipNames = async (kind) => {
    const res = await api('POST', '/api/documents/pdf-zip', { kind, ids: billIds });
    if (res.status !== 200) return { status: res.status, err: res.d };
    const f = path.join(TMP, kind + '.zip');
    fs.writeFileSync(f, res.buf);
    return {
      status: 200,
      names: require('child_process').execSync(`unzip -Z1 "${f}"`).toString().trim().split('\n'),
      archive: (res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || '',
      first: require('child_process').execSync(`unzip -p "${f}" "RAVI_PLANTER_20.pdf"`, { maxBuffer: 1 << 26 }),
    };
  };
  const bos = await zipNames('bills');
  check('the bill-of-supply kind zips', bos.status === 200, bos);
  check('…under a readable archive name', /^BillsOfSupply_/.test(bos.archive || ''), bos.archive);
  // e-Trade: the commission bill is retired, so its Separate-PDFs kind is
  // refused up front (410) rather than zipping zero-commission pages. The
  // Bill of Supply is the one document URD Purchase issues.
  const com = await api('POST', '/api/documents/pdf-zip', { kind: 'bills_commission', ids: billIds });
  check('the commission kind is retired (410)', com.status === 410, { status: com.status, d: com.d });
  check('the bill of supply names its file by party and trade',
        (bos.names || []).includes('RAVI_PLANTER_20.pdf'), { bos: bos.names });
  check('and it is a real PDF', bos.first && bos.first.slice(0, 4).toString() === '%PDF',
        { bos: bos.first && bos.first.length });

  console.log('\n[3] The rails on separate PDFs');
  r = await api('POST', '/api/documents/pdf-zip', { kind: 'nonsense', ids });
  check('an unknown document kind is refused', r.status === 400, r.d);
  r = await api('POST', '/api/documents/pdf-zip', { kind: 'purchases', ids: [] });
  check('an empty selection is refused', r.status === 400, r.d);
  r = await api('POST', '/api/documents/pdf-zip', { kind: 'purchases', ids: Array.from({ length: 301 }, (_, i) => i + 1) });
  check('an oversized run is refused with a number, not a timeout',
        r.status === 400 && /301/.test((r.d && r.d.error) || ''), r.d);

  // e-Trade: the (commission) debit notes are retired — sellers are charged
  // no commission. The numbering and SB-tag naming these sections used to
  // exercise only applied to notes this build can no longer raise, so what
  // is pinned now is that the series is left alone and the retirement is
  // clean everywhere an operator could ask for a note.
  console.log('\n[4] Debit notes are retired under e-Trade — the series is untouched');
  r = await api('GET', '/api/debit-notes/next-note-no?ano=20');
  check('the dealer series still answers (starts at 1)', r.d && r.d.next === 1, r.d);
  r = await api('POST', '/api/debit-notes/generate-bulk', { ano: '20', startNoteNo: 41 });
  check('bulk generation raises nothing, cleanly', r.status === 200 && r.d.retired === true && (r.d.generated || []).length === 0,
        { status: r.status, d: r.d });
  r = await api('GET', '/api/debit-notes/next-note-no?ano=20');
  check('…so the series does not move', r.d && r.d.next === 1, r.d);
  await api('POST', '/api/trades', { ano: '21', date: '2026-10-24', crop_type: 'ISP' });
  r = await api('GET', '/api/debit-notes-planter/next-note-no?ano=21');
  check('the planter series is untouched too', r.d && r.d.next === 1, r.d);
  r = await api('GET', '/api/trades/2/transaction-plan');
  const steps = (r.d && r.d.steps) || [];
  const dnStep = steps.find(s => s.id === 'debit_notes');
  check('Generate All shows the DN step unavailable, with no start number',
        dnStep && dnStep.enabled === false && dnStep.suggestedStart === null, dnStep);

  console.log('\n[5] A single debit note is refused with a reason, not a zero-value note');
  r = await api('POST', '/api/debit-notes/generate', { purchno: '1', ano: '20', startNoteNo: 41 });
  check('single dealer DN → 410', r.status === 410 && /e-Trade/.test((r.d && r.d.error) || ''), { status: r.status, d: r.d });
  r = await api('POST', '/api/debit-notes-planter/generate', { ano: '20', bilno: '1', startNoteNo: 1 });
  check('single planter DN → 410', r.status === 410, { status: r.status, d: r.d });

  console.log('\n[6] Separate PDFs');
  const dnIds = ((await api('GET', '/api/debit-notes?ano=20')).d || []).map(x => x.id);
  check('no debit notes were written for trade 20', dnIds.length === 0, dnIds);

  // The tag belongs to debit notes ALONE — adding it everywhere would defeat
  // the point of having it.
  r = await api('POST', '/api/documents/pdf-zip', { kind: 'purchases', ids });
  const pZip = path.join(TMP, 'pur-notag.zip');
  fs.writeFileSync(pZip, r.buf);
  const pNames = require('child_process').execSync(`unzip -Z1 "${pZip}"`).toString().trim().split('\n');
  check('purchase invoices are NOT tagged', pNames.every(n => !/_SB_/.test(n)), pNames);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail) console.log('--- server log tail ---\n' + srvLog.split('\n').slice(-25).join('\n'));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e); console.log(srvLog.slice(-2000)); cleanup(); process.exit(1); });
