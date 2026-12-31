// URD (agriculturist) purchase Tally voucher: the per-lot payable "New Ref"
// must REUSE the whole-rupee payable calculateLot() already rounded and stored
// (lots.balance), not re-derive it at 2 decimals — so the voucher agrees with
// the Lots table and the amount actually paid. The URD ref (GST on the
// discount + rounding) absorbs the delta, so the bill allocations still sum
// EXACTLY to the party AMOUNT. e-Trade: payable = PurAmt − GST on the discount;
// no commission / handling / sample-refund ₹, no commission debit note.
// Pure-function test: generURDPurchaseXML(rows, cfg) needs no DB.
const path = require('path');
const { generURDPurchaseXML } = require(path.join(__dirname, '..', 'tally-xml.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n         ' + detail : '')); }
}

const cfg = {
  tally_purchase_detailed: 'true', tally_round_enabled: 'true',
  season_code: '2026-27', season_short: '26-27', gst_goods: '5',
};

// One lot. PurAmt = 1000; GST on the discount 0.60 (IGST, flag_disc_gst on)
// → exact payable 999.40, which calculateLot rounds to the whole rupee 999 and
// stores in lots.balance. The voucher must print 999.
function row(balance) {
  return {
    date: '2026-08-10', ano: '14', voucherNum: '799', name: 'RAMU PLANTER',
    address: 'ADDR', place: 'PLACE', pin: '',
    amounttot: 1000, qtytot: 10,
    lots: [{
      lot: '201', bag: 5, qty: 10, rate: 100, amount: 1000, bilamt: 1000,
      cgst: 0, sgst: 0, igst: 0.60,
      balance,   // the stored rounded payable (null → legacy fallback path)
    }],
  };
}

// Pull every BILLALLOCATIONS {NAME, AMOUNT} from the (single) voucher.
function billAllocs(xml) {
  const out = [];
  const re = /<BILLALLOCATIONS\.LIST>\s*<NAME>([\s\S]*?)<\/NAME>[\s\S]*?<AMOUNT>([\s\S]*?)<\/AMOUNT>/g;
  let m; while ((m = re.exec(xml))) out.push({ name: m[1], amount: Number(m[2]) });
  return out;
}
// Party ledger AMOUNT (the first LEDGERENTRIES AMOUNT is the party debit).
function partyAmount(xml) {
  const m = xml.match(/<ISPARTYLEDGER>Yes<\/ISPARTYLEDGER>[\s\S]*?<AMOUNT>([\s\S]*?)<\/AMOUNT>/)
        || xml.match(/<LEDGERENTRIES\.LIST>[\s\S]*?<AMOUNT>([\s\S]*?)<\/AMOUNT>/);
  return m ? Number(m[1]) : null;
}

// ── [1] Reuses the stored whole-rupee balance ──
console.log('[1] Per-lot "New Ref" payable reuses lots.balance (whole rupee)');
const xml = generURDPurchaseXML([row(999)], cfg);
const allocs = billAllocs(xml);
const lotAlloc = allocs.find(a => a.name.includes('/201/'));   // NAME = "14/201/2026-27"
check('a per-lot New Ref for lot 201 is present', !!lotAlloc, JSON.stringify(allocs));
check('its amount is the ROUNDED payable 999 (not the 2-decimal 999.40)',
      lotAlloc && lotAlloc.amount === 999, lotAlloc && `got ${lotAlloc.amount}`);
check('the 2-decimal 999.40 does NOT appear as a lot payable',
      !allocs.some(a => a.amount === 999.4), JSON.stringify(allocs.map(a => a.amount)));

// ── [2] Voucher still balances: allocations sum to the party AMOUNT ──
console.log('\n[2] Bill allocations still sum to the party AMOUNT');
const pAmt = partyAmount(xml);
const allocSum = Math.round(allocs.reduce((s, a) => s + a.amount, 0) * 100) / 100;
check('party AMOUNT is the rounded gross goods (1000)', pAmt === 1000, `got ${pAmt}`);
check('Σ bill allocations === party AMOUNT (URD ref absorbs the delta)',
      allocSum === pAmt, `Σallocs ${allocSum} vs party ${pAmt}`);

// ── [3] Legacy fallback (no stored balance) rounds the SAME way ──
console.log('\n[3] Fallback (balance missing) rounds to the same whole rupee');
const xml2 = generURDPurchaseXML([row(null)], cfg);
const alloc2 = billAllocs(xml2).find(a => a.name.includes('/201/'));
check('fallback still yields the whole-rupee 999 (r2→r0, matching calculateLot)',
      alloc2 && alloc2.amount === 999, alloc2 && `got ${alloc2.amount}`);

// ── [4] Configurable "A" prefix on the per-lot bill reference NAME ──
console.log('\n[4] tally_purchase_bill_ref_prefix leads the per-lot bill ref');
const uNo = (billAllocs(generURDPurchaseXML([row(999)], cfg)).find(x => x.name.includes('/201/')) || {}).name;
check('default (blank) → "14/201/2026-27" (unchanged)', uNo === '14/201/2026-27', `got ${uNo}`);
const uA = (billAllocs(generURDPurchaseXML([row(999)], { ...cfg, tally_purchase_bill_ref_prefix: 'A' })).find(x => x.name.includes('/201/')) || {}).name;
check('prefix "A" → "A14/201/2026-27"', uA === 'A14/201/2026-27', `got ${uA}`);

// ── [5] e-Trade: no commission debit note; paise in PurAmt → Round Off ──
// PurAmt 1000.40 → party 1000; payable 999 → URD ref = 1. A (legacy) debit
// note on the row is ignored. The Round Off ledger takes 1000 − 1000.40.
console.log('\n[5] URD ref = party − Σ payables; Round Off takes the paise; stale notes ignored');
function roundOff(xml) {
  const i = xml.indexOf('<LEDGERNAME>Round Off</LEDGERNAME>');
  if (i < 0) return 0;
  return Number(/<AMOUNT>(-?[\d.]+)<\/AMOUNT>/.exec(xml.slice(i))[1]);
}
const dnRow = { ...row(999), amounttot: 1000.40,
  lots: [{ ...row(999).lots[0], amount: 1000.40, bilamt: 1000.40 }],
  debitNotes: [{ amount: 742.00, cgst: 66.80, sgst: 66.80, igst: 0, total: 876 }] };
const x5 = generURDPurchaseXML([dnRow], cfg);
const a5 = billAllocs(x5);
const se5 = a5.find(a => a.name === '799/26-27');
check('URD ref = 1 (party 1000 − payable 999), not the debit note 876', se5 && se5.amount === 1, JSON.stringify(a5));
check('lot payable untouched (999)', (a5.find(a => a.name.includes('/201/')) || {}).amount === 999, JSON.stringify(a5));
const p5 = partyAmount(x5);
check('party AMOUNT = rounded PurAmt = 1000', p5 === 1000, `got ${p5}`);
check('Σ allocations === party AMOUNT', Math.round(a5.reduce((s, a) => s + a.amount, 0) * 100) / 100 === p5);
check('Round Off ledger balances the voucher (+0.40 against 1000.40 of goods)',
      Math.abs(p5 + roundOff(x5) - 1000.40) < 0.005, `party ${p5}, round off ${roundOff(x5)}`);

// Tally rounding off: party = exact PurAmt, no Round Off, still balanced.
const xOff = generURDPurchaseXML([dnRow], { ...cfg, tally_round_enabled: 'false' });
const pOff = partyAmount(xOff);
check('rounding off → party is the exact PurAmt (1000.4) and the voucher balances',
      pOff === 1000.4 && roundOff(xOff) === 0
      && Math.round(billAllocs(xOff).reduce((s, a) => s + a.amount, 0) * 100) / 100 === pOff,
      `party ${pOff}, ro ${roundOff(xOff)}`);

// No sample-refund / commission ₹ postings even if a row carries them.
const x6 = generURDPurchaseXML([{ ...row(999), refundtot: 500, comhandtot: 300 }], cfg);
check('no "Sample Refund" ledger / stock line', !/Sample Refund/i.test(x6));
check('party AMOUNT still 1000 (refundtot ignored)', partyAmount(x6) === 1000, `got ${partyAmount(x6)}`);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
