/**
 * booking-books.js — a booking company's OWN transactions and reports.
 *
 * The flow (seller A pools a lot for booking company A):
 *
 *   seller A ──(purchase invoice / bill of supply)──▶ company A
 *   company A ──(tax invoice)──────────────────────▶ main company
 *   main company ──(sales invoice)──────────────────▶ buyer   (unchanged)
 *
 *   • Company A's books (this module, table bc_docs):
 *       purchase — from a registered seller (GST on the goods)    "RD Purchase"
 *       bill     — bill of supply from an unregistered seller      "URD Purchase"
 *       debit    — no longer raised: e-Trade charges no commission, so there
 *                  is nothing to debit (debitFor). Notes stored before the
 *                  switch still list, print and delete.
 *       sales    — ONE tax invoice per trade to the main company
 *     plus company A's payments to its sellers (bank file, statements,
 *     table bc_pay_exports) and its reports (registers, GST summary, …),
 *     each as screen / PDF / Excel / CSV.
 *   • Main company's books: company A is the seller of those lots. Every
 *     main-company seller-side path reads lots_main (booking-companies.js),
 *     so its purchase invoice, payment, bank file, TDS, debit note and
 *     Tally purchase all name company A — never seller A.
 *
 * Pricing (e-Trade): company A's purchase invoice / bill of supply from the
 * seller is built by the SAME builders as the main company's
 * (calculations.js buildPurchaseInvoice / buildAgriBill, with
 * opts.bookingCompanyId so they read the company's raw lots) at the
 * DEDUCTION-rule figures for the real seller — calculateLot with
 * cfg._bookingCo, i.e. P_Qty = Qty + sample refund kg, P_Rate = Price less
 * Deduction %, PurAmt = P_Qty × P_Rate (the isp_* view). Its tax invoice to
 * the main company is valued at the TRANSFER PurAmt — the main company's
 * transfer puramt for those lots (asp_*, Profit Ratio rate, qty + sample refund kg, shown through lots_main) — and equals the
 * main company's purchase invoice from company A, figure for figure. The
 * seller's discount (display-only) and payable come from the same
 * calculateLot() call; there is no commission, handling or sample-refund
 * money in e-Trade.
 */

'use strict';

const {
  calculateLot, buildPurchaseInvoice, buildAgriBill, buildBankPaymentRow,
  gstinStateCode,
} = require('./calculations');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round0 = (n) => Math.round(Number(n) || 0);
const { generatePurchaseInvoicePDF, generateAgriBillPDF, generateSalesInvoicePDF, effectiveCompany } = require('./invoice-pdf');

const DOC_TYPES = ['purchase', 'bill', 'sales', 'debit'];
// What "generate everything" raises. Debit notes stay a known type (stored
// ones list / print / delete) but are not raised by default — e-Trade has no
// commission to debit.
const GEN_TYPES = ['purchase', 'bill', 'sales'];
const NO_DEBIT = 'e-Trade charges no commission — no debit note is raised';
const DOC_LABEL = { purchase: 'Purchase Invoice', bill: 'Bill of Supply', sales: 'Tax Invoice', debit: 'Debit Note' };

function stripGstin(v) {
  let s = String(v == null ? '' : v).trim().toUpperCase();
  if (s.startsWith('GSTIN.')) s = s.slice(6);
  else if (s.startsWith('GSTIN')) s = s.slice(5);
  return s.trim();
}
const partyKey = (name) => String(name || '').trim().toUpperCase().replace(/\s+/g, ' ');
const isTrue = (v) => v === true || v === 1 || String(v || '').toLowerCase() === 'true' || String(v || '') === '1';
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

function getCompany(db, id) {
  return db.get('SELECT * FROM booking_companies WHERE id = ?', [parseInt(id, 10) || 0]);
}

// Company A's uploaded logo file (data/branding/bookco-<id>.png), or ''.
function logoFileOf(co) {
  try {
    const p = require('./booking-companies').logoPath(co.id);
    return require('fs').existsSync(p) ? p : '';
  } catch (_) { return ''; }
}
// Company A's uploaded logo (Buffer), or null. Never the main company's.
function companyLogo(co) {
  try { return require('./booking-companies').getLogoBytes(co.id); } catch (_) { return null; }
}

// Company's GST state code: from its GSTIN, else the main company's state.
function companyStateCode(co, cfg) {
  const g = stripGstin(co && co.gstin);
  if (/^\d{2}/.test(g)) return g.slice(0, 2);
  return String(cfg.business_state || '').toUpperCase() === 'KERALA' ? '32' : '33';
}

/**
 * Settings as seen from company A: calculation state and the letterhead
 * identity (the bill of supply reads the s_* keys, the purchase invoice its
 * place of supply from the identity resolver).
 */
function companyCfg(cfg, co) {
  const code = companyStateCode(co, cfg);
  const gstin = stripGstin(co.gstin);
  const pan = co.pan || (gstin.length >= 12 ? gstin.slice(2, 12) : '');
  const state = co.state || (code === '32' ? 'KERALA' : code === '33' ? 'TAMIL NADU' : '');
  const logo = logoFileOf(co);
  return Object.assign({}, cfg, {
    business_state: code === '32' ? 'KERALA' : (code === '33' ? 'TAMIL NADU' : (state || cfg.business_state)),
    tally_state_code: code,
    s_company: co.name, trade_name: co.name, company_name: co.name, short_name: co.short_name || co.name,
    legal_name: co.legal_name || '', praman_company: co.nickname || co.short_name || co.name,
    tn_address1: co.address || '', address1: co.address || '', tn_address2: '', address2: '',
    s_address1: co.address || '', s_place: co.place || '', s_pin: co.pin || '',
    s_state: state, s_st_code: code, s_mobile: co.phone || '', mobile: co.phone || '', tn_phone: '',
    s_pan: pan, pan, tn_pan: pan, s_gstin: gstin, gstin, tn_gstin: gstin, kl_gstin: gstin, business_gstin: gstin,
    s_sbl: co.sbl || '', sbl: co.sbl || '', s_email: co.email || '', email: co.email || '',
    cin: co.cin || '', is_partnership: Number(co.is_partnership) ? 'true' : 'false', partnership_name: co.partnership_name || '',
    fssai: co.fssai || '', msme: co.msme || '',
    _bookingCo: true,
    // Its documents carry ITS logo — watermark and bill-of-supply letterhead —
    // or none; never the main company's (pdf/watermark.js, invoice-pdf.js).
    _watermarkFile: logo, _logoFile: logo,
  });
}

// Settings for stamping company A's own reports and registers with its logo.
function companyWatermarkCfg(cfg, co) {
  return Object.assign({}, cfg, { _watermarkFile: logoFileOf(co) });
}

// ── Company A's tax invoice to the main company, in the MAIN company's
// sales-invoice format ───────────────────────────────────────────────
// The figures are salesInvoice()'s (the transfer P_Qty / P_Rate / PurAmt
// over lots_main, GST on Σ PurAmt); only the paper is the main company's own
// sales invoice — the same renderer and the same saved layout (Settings →
// sales invoice engine / template) — with company A as the issuer and the
// main company as the buyer.
//
// Settings as company A's sales invoice reads them: its identity in BOTH
// state slots (the renderer picks Kerala / Tamil Nadu keys by state), its
// bank, its own number prefix (its Tally prefix, else its short code — the
// same prefix its Tally sales voucher carries), and its logo, never the main
// company's.
function companySalesCfg(cfg, co) {
  const prefix = String(co.tally_prefix || co.lot_branch || '').trim();
  return Object.assign(companyCfg(cfg, co), {
    kl_address1: co.address || '', kl_address2: '', tn_address1: co.address || '', tn_address2: '',
    kl_place: co.place || '', tn_place: co.place || '', kl_pin: co.pin || '', tn_pin: co.pin || '',
    kl_phone: co.phone || '', tn_phone: co.phone || '', kl_email: co.email || '', tn_email: co.email || '',
    bank_kl_name: co.bank_name || '', bank_tn_name: co.bank_name || '',
    bank_kl_acct: co.acctnum || '', bank_tn_acct: co.acctnum || '',
    bank_kl_ifsc: co.ifsc || '', bank_tn_ifsc: co.ifsc || '',
    inv_prefix: prefix, proforma_invoice_prefix: '',
    dispatched_through: '', dispatched_through_isp: '', dispatch_destination: '',
    // Goods leave from company A's own address (classic layout's Dispatch From).
    kl_dispatch: [co.address, co.place, co.pin].map(v => String(v || '').trim().replace(/^,\s*/, '')).filter(Boolean).join(', '),
    dispatch_from: '',
  });
}

// salesInvoice()'s purchase-shaped invoice → the shape buildSalesInvoice()
// gives the sales renderers. Each line prints the transfer P_Qty / P_Rate /
// PurAmt as Qty / Rate / Amount; there is no gunny, transport, insurance,
// additional charge or TDS on a company-to-company sale.
function companySaleData(inv, cfg, trade) {
  const main = effectiveCompany(cfg);
  const s = inv.summary || {};
  const n = (v) => Number(v) || 0;
  const lineItems = (inv.lineItems || []).map(li => ({
    lot: li.lot, grade: li.grade, bags: n(li.bags),
    qty: n(li.pqty != null ? li.pqty : li.qty),
    price: n(li.prate != null ? li.prate : li.price),
    amount: n(li.puramt != null ? li.puramt : li.amount),
  }));
  const totalAmount = n(s.totalPuramt);
  const grandTotal = n(s.grandTotal);
  return {
    buyer: {
      buyer1: main.name, buyer: main.name,
      add1: main.address1, add2: main.address2, pla: main.place, pin: main.pin,
      state: main.stateName, st_code: main.stateCode,
      gstin: main.gstin, pan: main.pan, sbl: main.sbl,
    },
    tradeNo: trade ? trade.ano : '',
    lineItems,
    companySale: true,
    summary: {
      totalQty: n(s.totalQty), totalBags: n(s.totalBags) || lineItems.reduce((a, l) => a + l.bags, 0), totalAmount,
      noTI: true, gunnyCost: 0, transportCost: 0, insuranceCost: 0,
      taxableValue: totalAmount, cgst: n(s.totalCgst), sgst: n(s.totalSgst), igst: n(s.totalIgst),
      roundDiff: n(s.roundDiff), subtotalRounded: grandTotal,
      addlCharge: 0, addlChargeName: '', tdsRate: 0, tdsAmount: 0, tdsMode: '',
      grandTotal, isInterState: !!(s.isInter || n(s.totalIgst) > 0),
    },
  };
}

// The PDF (Buffer) of company A's tax invoice, in the main company's layout.
async function companySalePdf(inv, cfg, co, trade, invoNo, date) {
  const data = companySaleData(inv, cfg, trade);
  const scfg = companySalesCfg(cfg, co);
  const saleType = data.summary.isInterState ? 'I' : 'L';
  const useHtml = require('./pdf/engine-toggle').resolveWantHtml(cfg, {
    engineKey: 'sales_invoice_engine', templateKey: 'sales_invoice_template', tplChoice: '' });
  if (useHtml) {
    const { generateSalesInvoiceHtmlPDF } = require('./pdf/render-html-invoice');
    return generateSalesInvoiceHtmlPDF(data, scfg, saleType, invoNo, date);
  }
  return generateSalesInvoicePDF(data, scfg, saleType, invoNo, date);
}

function companyAsParty(co, cfg) {
  const gstin = stripGstin(co.gstin);
  const code = companyStateCode(co, cfg);
  return {
    name: co.name, address: co.address || '', place: co.place || '', pin: co.pin || '',
    state: co.state || '', st_code: code, gstin, cr: gstin,
    pan: co.pan || (gstin.length >= 12 ? gstin.slice(2, 12) : ''),
    _exactAddress: true,
  };
}

// Report / Excel / PDF letterhead for company A.
function companyHeader(co, cfg) {
  const gstin = stripGstin(co.gstin);
  let watermarkPath = '';
  try {
    if (cfg && require('./pdf/watermark').watermarkOn(cfg, 'reports')) watermarkPath = logoFileOf(co);
  } catch (_) { /* no mark */ }
  return {
    name: co.name,
    address1: [co.address, co.place, co.pin].filter(Boolean).join(', '),
    address2: gstin ? 'GSTIN: ' + gstin : '',
    // Its own logo (uploaded on its form) in the PDF letterhead; none ⇒ text only.
    logoPath: companyLogo(co),
    watermarkPath,
  };
}

/**
 * Company A's purchase side for one trade: its lots grouped by the REAL
 * seller. The document (purchase invoice for a registered seller, bill of
 * supply otherwise) comes from the main company's own builders; the
 * charges and payable from calculateLot() for that seller.
 */
function sellerGroups(db, cfg, co, tradeId) {
  const cfgCo = companyCfg(cfg, co);
  const coState = companyStateCode(co, cfg);
  const lots = db.all(
    `SELECT * FROM lots
      WHERE trade_id = ? AND booking_company_id = ? AND amount > 0
        AND COALESCE(reserved,0) = 0 AND COALESCE(godown,0) = 0
      ORDER BY CAST(lot_no AS INTEGER), lot_no`,
    [tradeId, co.id]
  );
  const groups = new Map();
  for (const lot of lots) {
    const key = partyKey(lot.name);
    if (!groups.has(key)) {
      const sellerState = gstinStateCode(lot.cr);
      groups.set(key, {
        key, name: String(lot.name || '').trim(), cr: lot.cr || '', registered: sellerState !== '',
        isInter: sellerState !== '' && sellerState !== coState,
        seller: {
          name: lot.name || '', address: lot.padd || '', place: lot.ppla || '', pin: lot.ppin || '',
          state: lot.pstate || '', st_code: lot.pst_code || '', cr: lot.cr || '', gstin: stripGstin(lot.cr), pan: lot.pan || '',
          aadhar: lot.aadhar || '', tel: lot.tel || '',
        },
        trader_id: lot.trader_id, bank_ids: new Set(),
        lots: 0, bags: 0, qty: 0, amount: 0,
        discount: 0, discGst: 0, payable: 0,
        calcBy: new Map(),
      });
    }
    const g = groups.get(key);
    // The REAL seller's e-Trade figures (cfgCo carries _bookingCo, so the
    // deduction rule applies and the seller's own GSTIN picks the days):
    // discount is display-only, payable = PurAmt − GST on the discount.
    const calc = calculateLot(lot, cfgCo);
    const discount = Number(calc.discount) || 0;
    const discGst = (Number(calc.cgst) || 0) + (Number(calc.sgst) || 0) + (Number(calc.igst) || 0);
    const payable = Number(calc.balance) || 0;
    g.lots++; g.bags += parseInt(lot.bags, 10) || 0;
    g.qty += Number(lot.qty) || 0; g.amount += Number(lot.amount) || 0;
    g.discount += discount; g.discGst += discGst; g.payable += payable;
    if (lot.bank_id != null) g.bank_ids.add(lot.bank_id);
    g.calcBy.set(String(lot.lot_no), {
      grade: lot.grade, bags: lot.bags, lotAmount: Number(lot.amount) || 0, rate: Number(lot.price) || 0,
      discount: round2(discount), discGst: round2(discGst), payable: round2(payable),
    });
  }

  const out = [];
  for (const g of groups.values()) {
    const opts = { bookingCompanyId: co.id };
    let lineItems = [], pqty = 0, puramt = 0, cgst = 0, sgst = 0, igst = 0, rund = 0, total = 0;
    let invoice = null, bill = null;
    if (g.registered) {
      invoice = buildPurchaseInvoice(db, tradeId, g.name, cfgCo, opts);
      if (invoice) {
        const s = invoice.summary;
        // No 194Q TDS in company A's books (the deduction is the buyer's).
        invoice.summary = Object.assign({}, s, { tdsAmount: 0, invoiceAmount: s.grandTotal });
        lineItems = invoice.lineItems; pqty = s.totalQty; puramt = s.totalPuramt;
        cgst = s.totalCgst; sgst = s.totalSgst; igst = s.totalIgst; rund = s.roundDiff; total = s.grandTotal;
      }
    } else {
      bill = buildAgriBill(db, tradeId, g.name, cfgCo, opts);
      if (bill && !bill.error) {
        const s = bill.summary;
        lineItems = bill.lineItems; pqty = s.totalQty; puramt = s.totalPuramt; rund = s.roundDiff; total = s.netAmount;
      } else bill = null;
    }
    if (!invoice && !bill) continue;   // name/case quirk — nothing the builders would print
    lineItems = lineItems.map(li => {
      const c = g.calcBy.get(String(li.lot)) || {};
      return Object.assign({}, li, {
        bags: li.bags != null ? li.bags : (c.bags != null ? c.bags : null), grade: li.grade || c.grade || '',
        cgst: Number(li.cgst) || 0, sgst: Number(li.sgst) || 0, igst: Number(li.igst) || 0,
        lotAmount: c.lotAmount || 0, rate: c.rate || 0,
        discount: c.discount || 0, discGst: c.discGst || 0, payable: c.payable || 0,
      });
    });
    out.push(Object.assign(g, {
      docType: g.registered ? 'purchase' : 'bill', invoice, bill, lineItems,
      qty: r3(g.qty), pqty: r3(pqty), amount: round2(g.amount),
      puramt: round2(puramt), cgst: round2(cgst), sgst: round2(sgst), igst: round2(igst),
      discount: round2(g.discount), discGst: round2(g.discGst), payable: round2(g.payable),
      rund: round2(rund), total: round2(total), bank_ids: [...g.bank_ids],
    }));
    delete g.calcBy;
  }
  return out;
}

/**
 * The seller's debit note to company A. It used to charge back the
 * commission of the seller's grade-2 lots; e-Trade charges no commission,
 * so there is never anything to debit. Kept (returning the reason) so the
 * generate route reports the skip instead of raising a zero-value note.
 */
function debitFor(g) {
  if (!g.registered) return { error: 'agriculturist (no GSTIN) — no debit note' };
  return { error: NO_DEBIT };
}

/**
 * Company A's tax invoice to the main company for one trade — the same
 * figures as the main company's purchase invoice from company A (both are
 * built by buildPurchaseInvoice over lots_main).
 */
function salesInvoice(db, cfg, co, tradeId) {
  const inv = buildPurchaseInvoice(db, tradeId, co.name, cfg);
  if (!inv) return null;
  inv.lineItems = inv.lineItems || [];
  inv.summary = Object.assign({}, inv.summary, { tdsAmount: 0, invoiceAmount: inv.summary.grandTotal });
  return inv;
}

function nextNo(db, companyId, docType) {
  const r = db.get(
    `SELECT MAX(CAST(invo AS INTEGER)) AS n FROM bc_docs WHERE company_id = ? AND doc_type = ?`,
    [companyId, docType]
  );
  return (r && Number(r.n) > 0 ? Number(r.n) : 0) + 1;
}

function mainCompanyName(cfg, getCompanyIdentity) {
  try { const id = getCompanyIdentity(cfg); if (id && id.name) return id.name; } catch (_) {}
  return cfg.trade_name || cfg.short_name || 'Main company';
}

// Bank details for a seller group: the lots' own account when they agree,
// else the seller's default account.
function sellerBank(db, g, cache) {
  let bank = null;
  if (g.bank_ids.length === 1) bank = db.get('SELECT bank_name, ifsc, acctnum, holder_name FROM trader_banks WHERE id = ?', [g.bank_ids[0]]);
  if (!bank && g.trader_id != null) {
    if (!(g.trader_id in cache)) {
      cache[g.trader_id] = db.get('SELECT bank_name, ifsc, acctnum, holder_name FROM trader_banks WHERE trader_id = ? ORDER BY is_default DESC, id LIMIT 1', [g.trader_id])
        || db.get('SELECT ifsc, acctnum, holder_name FROM traders WHERE id = ?', [g.trader_id]);
    }
    bank = cache[g.trader_id];
  }
  return bank || {};
}

// Company A's bank file: the main company's bank-format profile, debited
// from company A's account.
async function buildCompanyBankSheet(db, trade, cfg, co, rows) {
  const { renderBankPaymentView } = require('./exports');
  const { getBankFormat } = require('./bank-formats');
  const cfgBank = Object.assign({}, cfg, {
    bank_tn_acct: co.acctnum, bank_kl_acct: co.acctnum, bank_tn_ifsc: co.ifsc, bank_kl_ifsc: co.ifsc,
    bank_tn_name: co.bank_name || '', bank_kl_name: co.bank_name || '',
    praman_company: co.lot_branch || co.name, short_name: co.name, trade_name: co.name, company_name: co.name,
  });
  const roundAmounts = isTrue(cfg.flag_round);
  const payments = rows.map(r => buildBankPaymentRow(
    { name: r.name, padd: r.address || '', ppla: r.place || '', pin: r.pin || '', t_tel: r.tel || '', cr: r.cr || '' },
    Number(r.payable) || 0,
    { cfg: cfgBank, trade, roundAmounts, dest: { ifsc: r.ifsc, acctnum: r.acctnum, holderNm: r.holder || r.name },
      lotList: '', rowLots: r.lotList || '', kind: 'PAYMENT' }));
  for (const p of payments) delete p._lotList;
  return renderBankPaymentView(db, trade.id, getBankFormat(cfgBank.bank_format), payments, cfgBank);
}

// ── Column sets (screen, CSV, Excel and PDF all read these) ─────────
// kind: t = text, i = integer, q = quantity (3 dp), m = money (2 dp),
//       r = a rate (money format, never totalled)
const C = (key, header, kind, width) => ({ key, header, kind: kind || 't', width: width || (kind === 'm' ? 13 : kind === 'q' ? 11 : kind === 'i' ? 7 : 14) });
const DOC_COLS = {
  purchase: [C('invo', 'Inv No', 't', 8), C('date', 'Date', 't', 10), C('ano', 'Trade', 't', 7), C('party', 'Seller', 't', 24), C('party_gstin', 'GSTIN', 't', 17), C('lot_count', 'Lots', 'i'), C('bags', 'Bags', 'i'), C('qty', 'Qty', 'q'), C('amount', 'Amount', 'm'), C('cgst', 'CGST', 'm'), C('sgst', 'SGST', 'm'), C('igst', 'IGST', 'm'), C('total', 'Total', 'm')],
  bill:     [C('invo', 'Bill No', 't', 8), C('date', 'Date', 't', 10), C('ano', 'Trade', 't', 7), C('party', 'Seller', 't', 26), C('party_place', 'Place', 't', 14), C('lot_count', 'Lots', 'i'), C('bags', 'Bags', 'i'), C('qty', 'Qty', 'q'), C('amount', 'Amount', 'm'), C('rund', 'Round', 'm', 9), C('total', 'Total', 'm')],
  sales:    [C('invo', 'Inv No', 't', 8), C('date', 'Date', 't', 10), C('ano', 'Trade', 't', 7), C('party', 'Billed To', 't', 24), C('party_gstin', 'GSTIN', 't', 17), C('lot_count', 'Lots', 'i'), C('bags', 'Bags', 'i'), C('qty', 'Qty', 'q'), C('amount', 'Amount', 'm'), C('cgst', 'CGST', 'm'), C('sgst', 'SGST', 'm'), C('igst', 'IGST', 'm'), C('total', 'Total', 'm')],
  debit:    [C('invo', 'Note No', 't', 8), C('date', 'Date', 't', 10), C('ano', 'Trade', 't', 7), C('party', 'Seller', 't', 24), C('party_gstin', 'GSTIN', 't', 17), C('ref_invo', 'Against Inv', 't', 9), C('amount', 'Commission', 'm'), C('cgst', 'CGST', 'm'), C('sgst', 'SGST', 'm'), C('igst', 'IGST', 'm'), C('total', 'Total', 'm')],
};
const REPORTS = {
  summary:  { title: 'Trade Summary' },
  purchase: { title: 'RD Purchase Register' },
  bill:     { title: 'URD Purchase Register' },
  sales:    { title: 'Sales Register' },
  debit:    { title: 'Debit Note Register' },
  gst:      { title: 'GST Summary' },
  payments: { title: 'Seller Payments' },
  lots:     { title: 'Lot List' },
};
const REPORT_COLS = {
  summary: [C('ano', 'Trade', 't', 7), C('date', 'Date', 't', 10), C('sellers', 'Sellers', 'i'), C('lots', 'Lots', 'i'), C('bags', 'Bags', 'i'), C('qty', 'Qty', 'q'), C('purchase', 'Purchases', 'm'), C('debit', 'Debit Notes', 'm'), C('payable', 'Payable', 'm'), C('sales', 'Sales', 'm'), C('margin', 'Sales - Purchases', 'm')],
  gst: [C('ano', 'Trade', 't', 7), C('date', 'Date', 't', 10), C('out_taxable', 'Sales Taxable', 'm'), C('out_gst', 'Output GST', 'm'), C('in_taxable', 'Purchase Taxable', 'm'), C('in_gst', 'Input GST', 'm'), C('dn_gst', 'GST on Debit Notes', 'm'), C('net_gst', 'Net GST Payable', 'm')],
  // e-Trade seller side: P_Qty / P_Rate / PurAmt, the display-only discount
  // (and its GST, when Discount includes GST is on) and the payable.
  payments: [C('ano', 'Trade', 't', 7), C('date', 'Date', 't', 10), C('name', 'Seller', 't', 24), C('cr', 'GSTIN / CR', 't', 17), C('lots', 'Lots', 'i'), C('pqty', 'P_Qty', 'q'), C('puramt', 'PurAmt', 'm'), C('gst', 'GST', 'm'), C('discount', 'Discount', 'm'), C('discGst', 'GST on Discount', 'm'), C('payable', 'Payable', 'm'), C('acctnum', 'A/C No', 't', 16), C('ifsc', 'IFSC', 't', 12)],
  lots: [C('ano', 'Trade', 't', 7), C('date', 'Date', 't', 10), C('lot', 'Lot', 't', 6), C('seller', 'Seller', 't', 22), C('grade', 'Grade', 't', 8), C('bags', 'Bags', 'i'), C('qty', 'Qty', 'q'), C('price', 'Price', 'r', 10), C('pqty', 'P_Qty', 'q'), C('prate', 'P_Rate', 'r', 10), C('puramt', 'PurAmt', 'm'), C('gst', 'GST', 'm'), C('discount', 'Discount', 'm'), C('payable', 'Payable', 'm')],
};
const PAY_LOT_COLS = [C('seller', 'Seller', 't', 24), C('lot', 'Lot', 't', 6), C('bags', 'Bags', 'i'), C('pqty', 'P_Qty', 'q'), C('prate', 'P_Rate', 'r', 10), C('puramt', 'PurAmt', 'm'), C('gst', 'GST', 'm'), C('discount', 'Discount', 'm'), C('discGst', 'GST on Discount', 'm'), C('payable', 'Payable', 'm')];

const NUMFMT = { i: '#,##0', q: '#,##0.000', m: '#,##,##0.00', r: '#,##,##0.00' };
function totalsOf(cols, rows) {
  const t = {};
  for (const c of cols) {
    if (c.kind === 't' || c.kind === 'r') continue;
    const v = rows.filter(r => !r._isSubtotal).reduce((s, r) => s + (Number(r[c.key]) || 0), 0);
    t[c.key] = c.kind === 'q' ? r3(v) : c.kind === 'i' ? Math.round(v) : round2(v);
  }
  return t;
}
function toCsv(cols, rows, totals) {
  const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = [cols.map(c => q(c.header)).join(',')];
  for (const r of rows) lines.push(cols.map(c => q(r[c.key])).join(','));
  if (totals) lines.push(cols.map((c, i) => q(i === 0 ? 'TOTAL' : (c.key in totals ? totals[c.key] : ''))).join(','));
  return '\uFEFF' + lines.join('\r\n');
}
async function toXlsx(co, title, metaLines, cols, rows, totals, db) {
  const { createExcelBuffer } = require('./exports');
  return createExcelBuffer(title.slice(0, 31), cols.map(c => ({ key: c.key, header: c.header, width: c.width, numFmt: NUMFMT[c.kind] })), rows, {
    db, companyHeader: companyHeader(co, null), metaLines: [title].concat(metaLines || []),
    grandTotal: totals ? { label: 'TOTAL', values: totals } : undefined,
  });
}
async function toPdf(co, title, subtitle, cols, rows, totals, cfg) {
  const { renderTablePdf } = require('./exports-pdf');
  return renderTablePdf({
    title, subtitle, columns: cols.map(c => ({ key: c.key, header: c.header, width: c.width })),
    rows, totals, layout: cols.length > 10 ? 'landscape' : 'portrait',
    // Company A's letterhead, and its logo as the reports watermark.
    companyHeader: companyHeader(co, cfg),
  });
}
const safeName = (s) => String(s || '').replace(/[^\w.-]+/g, '_');
function sendFile(res, buf, name, type, inline) {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName(name)}"`);
  res.send(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
}
const MIME = {
  pdf: 'application/pdf', csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function mountBookingBookRoutes(app, deps) {
  const {
    getDb, getSettingsFlat, requireView, requireInvoiceWrite, requireDelete, requireExport,
    healTradeCalc, enrichPurchaseForPDF, fmtDate, getCompanyIdentity, addDays,
  } = deps;
  const canExport = requireExport || requireView;
  // Spreadsheet / CSV downloads need the export permission (like the main
  // exports); the screen and its PDF print need only view.
  const viewOrExport = (req, res, next) =>
    (/^(xlsx|csv)$/.test(String(req.query.format || '')) ? canExport : requireView)(req, res, next);
  // The bank file and the spreadsheets are exports; the PDF statement is a print.
  const payExportGate = (req, res, next) =>
    (String(req.query.kind || 'xlsx') === 'pdf' ? requireView : canExport)(req, res, next);

  const safe = (label, fn) => async (req, res) => {
    try { return await fn(req, res); }
    catch (e) {
      console.error(`[booking-books] ${label} failed:`, e && (e.stack || e.message || e));
      if (!res.headersSent) res.status(500).json({ error: `Could not ${label}: ${(e && e.message) || e}` });
    }
  };
  function load(req, res) {
    const db = getDb();
    const co = getCompany(db, req.params.companyId);
    if (!co) { res.status(404).json({ error: 'Booking company not found' }); return null; }
    return { db, co, cfg: getSettingsFlat(db) };
  }
  const mainIdent = (cfg) => { try { return getCompanyIdentity(cfg) || {}; } catch (_) { return {}; } };
  const keysOf = (v) => (Array.isArray(v) ? v : String(v || '').split('|')).map(partyKey).filter(Boolean);

  // ── One trade in company A's books ──────────────────────────
  // Everything the Transactions screens need to offer "generate": each
  // seller's purchase / bill and debit note (with its document if any) and
  // the tax invoice to the main company.
  app.get('/api/booking-books/:companyId/trade/:tradeId', requireView, safe('load the company books', (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co, cfg } = ctx;
    const tradeId = parseInt(req.params.tradeId, 10);
    const trade = db.get('SELECT id, ano, date FROM trades WHERE id = ?', [tradeId]);
    if (!trade) return res.status(404).json({ error: 'Trade not found' });
    healTradeCalc(db, tradeId, cfg);
    const docs = db.all('SELECT * FROM bc_docs WHERE company_id = ? AND trade_id = ? ORDER BY doc_type, CAST(invo AS INTEGER)', [co.id, tradeId]);
    const docBy = {};
    for (const d of docs) docBy[d.doc_type + '|' + d.party_key] = d;
    const sellers = sellerGroups(db, cfg, co, tradeId).map(g => {
      // No debit note is raised in e-Trade; one stored before the switch is
      // still shown (with the reason none would be raised now).
      const dnDoc = docBy['debit|' + g.key] || null;
      return {
        key: g.key, name: g.name, cr: g.cr, registered: g.registered, docType: g.docType,
        place: g.seller.place, lots: g.lots, bags: g.bags, qty: g.qty, amount: round2(g.amount), puramt: g.puramt,
        cgst: g.cgst, sgst: g.sgst, igst: g.igst, total: g.total,
        discount: g.discount, discGst: g.discGst, payable: g.payable,
        doc: docBy[g.docType + '|' + g.key] || null,
        debit: dnDoc ? { error: NO_DEBIT, doc: dnDoc } : null,
      };
    });
    const inv = salesInvoice(db, cfg, co, tradeId);
    const mainName = mainCompanyName(cfg, getCompanyIdentity);
    const sales = inv ? {
      party: mainName, lots: inv.lineItems.length, bags: inv.summary.totalBags, qty: inv.summary.totalQty,
      amount: round2(inv.summary.totalPuramt), cgst: round2(inv.summary.totalCgst), sgst: round2(inv.summary.totalSgst),
      igst: round2(inv.summary.totalIgst), total: inv.summary.grandTotal,
      doc: docs.find(d => d.doc_type === 'sales') || null,
    } : null;
    res.json({
      company: co, trade, sellers, sales, docs,
      hasGstin: !!stripGstin(co.gstin),
      next: { purchase: nextNo(db, co.id, 'purchase'), bill: nextNo(db, co.id, 'bill'), sales: nextNo(db, co.id, 'sales'), debit: nextNo(db, co.id, 'debit') },
    });
  }));

  // ── Generate company A's documents for a trade ──────────────
  // Body: { types?: ['purchase','bill','sales','debit'], keys?: [seller keys],
  //         start?: { purchase, bill, sales, debit } }
  // Parties that already have their document are skipped (reported).
  app.post('/api/booking-books/:companyId/trade/:tradeId/generate', requireInvoiceWrite, safe('generate the company documents', (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co, cfg } = ctx;
    const tradeId = parseInt(req.params.tradeId, 10);
    const trade = db.get('SELECT id, ano, date FROM trades WHERE id = ?', [tradeId]);
    if (!trade) return res.status(404).json({ error: 'Trade not found' });
    healTradeCalc(db, tradeId, cfg);
    const body = req.body || {};
    const types = (Array.isArray(body.types) && body.types.length ? body.types : GEN_TYPES).filter(t => DOC_TYPES.includes(t));
    const onlyKeys = body.keys ? new Set(keysOf(body.keys)) : null;
    const start = body.start || {};
    const counters = {};
    for (const t of DOC_TYPES) {
      const s = parseInt(start[t], 10);
      counters[t] = s > 0 ? s : nextNo(db, co.id, t);
    }
    const taken = (t, n) => !!db.get('SELECT 1 FROM bc_docs WHERE company_id = ? AND doc_type = ? AND invo = ?', [co.id, t, String(n)]);
    const claim = (t) => { while (taken(t, counters[t])) counters[t]++; return String(counters[t]++); };
    const exists = (t, key) => db.get('SELECT invo FROM bc_docs WHERE company_id = ? AND trade_id = ? AND doc_type = ? AND party_key = ?', [co.id, tradeId, t, key]);
    const ins = (t, invo, p, date) => db.run(
      `INSERT INTO bc_docs (company_id, trade_id, doc_type, invo, date, party, party_key, party_gstin, party_place,
         lot_count, bags, qty, amount, cgst, sgst, igst, rund, total, ref_invo)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [co.id, tradeId, t, invo, date || trade.date || '', p.party, p.key, p.gstin || '', p.place || '',
       p.lots, p.bags, p.qty, p.amount, p.cgst, p.sgst, p.igst, p.rund || 0, p.total, p.ref || '']
    );
    const generated = [], skipped = [];
    const groups = sellerGroups(db, cfg, co, tradeId).filter(g => !onlyKeys || onlyKeys.has(g.key));
    for (const g of groups) {
      if (!types.includes(g.docType)) continue;
      const have = exists(g.docType, g.key);
      if (have) { skipped.push({ party: g.name, type: g.docType, reason: `already has ${DOC_LABEL[g.docType]} #${have.invo}` }); continue; }
      const invo = claim(g.docType);
      ins(g.docType, invo, {
        party: g.name, key: g.key, gstin: g.registered ? stripGstin(g.cr) : '', place: g.seller.place,
        lots: g.lots, bags: g.bags, qty: g.pqty, amount: g.puramt, cgst: g.cgst, sgst: g.sgst, igst: g.igst,
        rund: g.rund, total: g.total,
      });
      generated.push({ type: g.docType, invo, party: g.name, total: g.total });
    }
    // Debit notes: none in e-Trade (no commission to charge back). Asked for
    // explicitly, each registered seller is reported as skipped, with why.
    if (types.includes('debit')) {
      for (const g of groups) {
        if (!g.registered) continue;
        const have = exists('debit', g.key);
        skipped.push({ party: g.name, type: 'debit', reason: have ? `already has Debit Note #${have.invo}` : debitFor(g).error });
      }
    }
    if (types.includes('sales') && !onlyKeys) {
      const mainName = mainCompanyName(cfg, getCompanyIdentity);
      const key = partyKey(mainName);
      const inv = salesInvoice(db, cfg, co, tradeId);
      if (!inv) {
        if (!stripGstin(co.gstin)) skipped.push({ party: mainName, type: 'sales', reason: `${co.name} has no GSTIN — add it in Settings → Booking Companies to raise its tax invoice` });
        else skipped.push({ party: mainName, type: 'sales', reason: 'no priced lots for this company in the trade yet' });
      } else {
        const have = db.get('SELECT invo FROM bc_docs WHERE company_id = ? AND trade_id = ? AND doc_type = ?', [co.id, tradeId, 'sales']);
        if (have) skipped.push({ party: mainName, type: 'sales', reason: `already has Tax Invoice #${have.invo}` });
        else {
          const s = inv.summary;
          const invo = claim('sales');
          ins('sales', invo, {
            party: mainName, key, gstin: stripGstin(mainIdent(cfg).gstin || cfg.tn_gstin || cfg.kl_gstin || ''), place: '',
            lots: inv.lineItems.length, bags: s.totalBags, qty: s.totalQty, amount: round2(s.totalPuramt),
            cgst: round2(s.totalCgst), sgst: round2(s.totalSgst), igst: round2(s.totalIgst), rund: round2(s.roundDiff), total: s.grandTotal,
          });
          generated.push({ type: 'sales', invo, party: mainName, total: s.grandTotal });
        }
      }
    }
    res.json({ success: true, generated, skipped });
  }));

  // ── Document lists (one screen per document type) ───────────
  // ?type=purchase|bill|sales|debit &trade_id= &q=
  app.get('/api/booking-books/:companyId/docs', requireView, safe('list the documents', (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co } = ctx;
    const type = String(req.query.type || 'purchase');
    if (!DOC_TYPES.includes(type)) return res.status(400).json({ error: 'Unknown document type' });
    const tradeId = parseInt(req.query.trade_id, 10) || 0;
    let rows = db.all(
      `SELECT d.*, a.ano FROM bc_docs d JOIN trades a ON a.id = d.trade_id
        WHERE d.company_id = ? AND d.doc_type = ?${tradeId ? ' AND d.trade_id = ?' : ''}
        ORDER BY a.date DESC, CAST(d.invo AS INTEGER)`,
      tradeId ? [co.id, type, tradeId] : [co.id, type]
    );
    const q = String(req.query.q || '').trim().toUpperCase();
    if (q) rows = rows.filter(r => [r.invo, r.party, r.party_gstin, r.ref_invo].some(v => String(v || '').toUpperCase().includes(q)));
    rows = rows.map(r => Object.assign(r, { date: fmtDate(r.date) }));
    const cols = DOC_COLS[type];
    res.json({ company: co, type, label: DOC_LABEL[type], columns: cols, rows, totals: totalsOf(cols, rows) });
  }));

  // Register download of the list above: ?type= &trade_id= &format=xlsx|csv|pdf
  app.get('/api/booking-books/:companyId/docs/export', viewOrExport, safe('export the register', async (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const report = String(req.query.type || 'purchase');
    if (!DOC_TYPES.includes(report)) return res.status(400).json({ error: 'Unknown document type' });
    req.query.report = report;
    return sendReport(req, res, ctx);
  }));

  // ── Delete ──────────────────────────────────────────────────
  // A purchase that a debit note refers to can't go before the note.
  function deleteDocs(db, ids) {
    const docs = ids.map(id => db.get('SELECT * FROM bc_docs WHERE id = ?', [id])).filter(Boolean);
    const going = new Set(docs.map(d => d.id));
    const blocked = [];
    for (const d of docs) {
      if (d.doc_type !== 'purchase') continue;
      const dn = db.get(`SELECT id, invo FROM bc_docs WHERE company_id = ? AND trade_id = ? AND doc_type = 'debit' AND party_key = ?`, [d.company_id, d.trade_id, d.party_key]);
      if (dn && !going.has(dn.id)) blocked.push(`Purchase #${d.invo} (${d.party}) has Debit Note #${dn.invo} — delete the debit note first`);
    }
    if (blocked.length) return { error: blocked.join('\n') };
    for (const d of docs) db.run('DELETE FROM bc_docs WHERE id = ?', [d.id]);
    return { deleted: docs.length };
  }
  app.delete('/api/booking-books/docs/:id', requireDelete, safe('delete the document', (req, res) => {
    const db = getDb();
    const id = parseInt(req.params.id, 10) || 0;
    if (!db.get('SELECT id FROM bc_docs WHERE id = ?', [id])) return res.status(404).json({ error: 'Document not found' });
    const r = deleteDocs(db, [id]);
    if (r.error) return res.status(409).json({ error: r.error });
    res.json({ success: true });
  }));
  app.post('/api/booking-books/docs/delete-bulk', requireDelete, safe('delete the documents', (req, res) => {
    const ids = ((req.body || {}).ids || []).map(n => parseInt(n, 10)).filter(Boolean);
    if (!ids.length) return res.status(400).json({ error: 'Nothing selected' });
    const r = deleteDocs(getDb(), ids);
    if (r.error) return res.status(409).json({ error: r.error });
    res.json({ success: true, deleted: r.deleted });
  }));

  // ── PDFs ────────────────────────────────────────────────────
  // Every document is rebuilt from the lots (like the main company's);
  // it falls back to the stored totals when the lots are gone. With
  // `doc` (a PDFKit document) it draws there — a merged print — else it
  // resolves to the PDF buffer.
  function drawDoc(db, cfg, d, doc) {
    const co = getCompany(db, d.company_id);
    if (!co) throw new Error('Booking company not found');
    const trade = db.get('SELECT id, ano, date FROM trades WHERE id = ?', [d.trade_id]);
    const invoiceDate = fmtDate(d.date || (trade && trade.date) || '');
    const eTradeNo = trade ? String(trade.ano) : '';
    const storedSummary = {
      totalQty: d.qty, totalBags: d.bags, totalPuramt: d.amount, totalCgst: d.cgst, totalSgst: d.sgst, totalIgst: d.igst,
      roundDiff: d.rund, grandTotal: d.total, tdsAmount: 0, invoiceAmount: d.total, isInter: d.igst > 0,
    };
    const storedLine = [{ lot: '—', qty: d.qty, pqty: d.qty, price: 0, prate: 0, amount: d.amount, puramt: d.amount, cgst: d.cgst, sgst: d.sgst, igst: d.igst }];
    if (d.doc_type === 'sales') {
      // The main company's own sales-invoice format (companySalePdf), with
      // company A as the issuer and the main company as the buyer.
      let inv = trade ? salesInvoice(db, cfg, co, trade.id) : null;
      if (!inv) inv = { lineItems: storedLine, summary: storedSummary };
      return companySalePdf(inv, cfg, co, trade, d.invo, d.date || (trade && trade.date) || '');
    }
    const cfgCo = companyCfg(cfg, co);
    const g = trade ? sellerGroups(db, cfg, co, trade.id).find(x => x.key === d.party_key) : null;
    if (d.doc_type === 'purchase') {
      // The main company's purchase-invoice builder, over company A's lots.
      const inv = g && g.invoice ? Object.assign({}, g.invoice, { seller: Object.assign({}, g.seller, g.invoice.seller || {}, { gstin: g.seller.gstin }) }) : { seller: { name: d.party, place: d.party_place, cr: d.party_gstin }, lineItems: storedLine, summary: storedSummary };
      inv.buyer = companyAsParty(co, cfg);
      inv.invoiceDate = invoiceDate; inv.eTradeNo = eTradeNo;
      inv.hideTds = true;
      return generatePurchaseInvoicePDF(inv, cfgCo, d.invo, doc);
    }
    if (d.doc_type === 'bill') {
      // The main company's bill-of-supply builder, over company A's lots.
      const bill = g && g.bill ? Object.assign({}, g.bill, { seller: Object.assign({}, g.seller, g.bill.seller || {}, { crno: g.seller.cr }) }) : {
        seller: { name: d.party, place: d.party_place }, lineItems: storedLine,
        summary: { totalQty: d.qty, totalPuramt: d.amount, roundDiff: d.rund, netAmount: d.total, cgst: 0, sgst: 0, igst: 0, tax: 0 },
      };
      bill.billDate = invoiceDate; bill.eTradeNo = eTradeNo;
      return generateAgriBillPDF(bill, cfgCo, d.invo, doc);
    }
    // Debit note — only a reprint of one stored before the e-Trade switch
    // (none is raised now). The seller's letterhead, company A as the
    // recipient; the lots no longer carry commission, so it prints as the
    // stored amount on one line.
    const { drawDebitNote } = require('./debit-note-pdf');
    const items = g ? g.lineItems.filter(l => String(l.grade == null ? '' : l.grade).trim() === '2' && Number(l.com) > 0) : [];
    const totalP = items.reduce((s, l) => s + (Number(l.com) || 0), 0);
    let alloc = 0;
    const lots = items.length && totalP > 0
      ? items.map((l, i) => {
          const share = i === items.length - 1 ? round2(d.amount - alloc) : round2(d.amount * l.com / totalP);
          alloc += share;
          return { lot_no: l.lot, qty: l.qty, prate: l.prate, puramt: l.puramt, discount: share, taxable: share };
        })
      : [{ lot_no: '—', qty: 0, prate: 0, puramt: 0, discount: d.amount, taxable: d.amount }];
    const s = g ? g.seller : { address: '', place: d.party_place, pin: '', state: '', cr: d.party_gstin };
    const cp = companyAsParty(co, cfg);
    const draw = (pdf) => drawDebitNote(pdf, {
      dn: { note_no: d.invo, date: d.date, amount: d.amount, cgst: d.cgst, sgst: d.sgst, igst: d.igst, total: d.total },
      dealerName: d.party,
      dealer: { padd: s.address, ppla: s.place, pin: s.pin, pstate: s.state, cr: s.cr || d.party_gstin },
      lots, cfg: cfgCo, fmtDate, showGst: true,
      recipient: {
        name: co.name, address1: [co.address, co.place, co.pin].filter(Boolean).join(', '), address2: '',
        gstin: cp.gstin, pan: cp.pan, state: cfgCo.s_state, stateCode: cp.st_code,
      },
    });
    const { attachPdfkitWatermark } = require('./pdf/watermark');
    if (doc) { attachPdfkitWatermark(doc, cfgCo, 'debit_note'); draw(doc); return null; }
    const PDFDocument = require('pdfkit');
    const pdf = new PDFDocument({ size: 'A4', margin: 30 });
    attachPdfkitWatermark(pdf, cfgCo, 'debit_note');
    const bufs = [];
    pdf.on('data', b => bufs.push(b));
    const done = new Promise(resolve => pdf.on('end', () => resolve(Buffer.concat(bufs))));
    draw(pdf); pdf.end();
    return done;
  }
  const docFileName = (co, d) => `${co ? co.lot_branch : 'BC'}_${DOC_LABEL[d.doc_type].replace(/\s+/g, '')}_${d.invo}.pdf`;

  app.get('/api/booking-books/docs/:id/pdf', requireView, safe('build the PDF', async (req, res) => {
    const db = getDb(); const cfg = getSettingsFlat(db);
    const d = db.get('SELECT * FROM bc_docs WHERE id = ?', [parseInt(req.params.id, 10) || 0]);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    const pdf = await drawDoc(db, cfg, d, null);
    sendFile(res, pdf, docFileName(getCompany(db, d.company_id), d), MIME.pdf, !req.query.download);
  }));

  // Several documents merged into one PDF (Print selected / Download all).
  // Body: { ids: [...] } or { company_id, trade_id, type? } for a whole trade.
  app.post('/api/booking-books/docs/pdf-bulk', requireView, safe('build the merged PDF', async (req, res) => {
    const db = getDb(); const cfg = getSettingsFlat(db);
    const body = req.body || {};
    let docs;
    if (Array.isArray(body.ids) && body.ids.length) {
      docs = body.ids.map(id => db.get('SELECT * FROM bc_docs WHERE id = ?', [parseInt(id, 10) || 0])).filter(Boolean);
    } else {
      const coId = parseInt(body.company_id, 10) || 0, aid = parseInt(body.trade_id, 10) || 0;
      const types = (body.type ? [body.type] : ['purchase', 'bill', 'debit', 'sales']).filter(t => DOC_TYPES.includes(t));
      docs = db.all(`SELECT * FROM bc_docs WHERE company_id = ? AND trade_id = ? AND doc_type IN (${types.map(() => '?').join(',')})`, [coId, aid, ...types]);
      const order = { purchase: 0, bill: 1, debit: 2, sales: 3 };
      docs.sort((a, b) => (order[a.doc_type] - order[b.doc_type]) || (parseInt(a.invo, 10) - parseInt(b.invo, 10)));
    }
    if (!docs.length) return res.status(400).json({ error: 'No documents to print' });
    // Each document is rendered on its own and the PDFs merged in order: the
    // tax invoice uses the main company's sales-invoice layout, which may be
    // the HTML engine — that cannot draw into a shared PDFKit document.
    const parts = [];
    for (const d of docs) parts.push(await drawDoc(db, cfg, d, null));
    const { mergePdfs } = require('./pdf/merge-pdf');
    const merged = await mergePdfs(parts);
    const co = getCompany(db, docs[0].company_id);
    const one = new Set(docs.map(d => d.doc_type)).size === 1 ? DOC_LABEL[docs[0].doc_type].replace(/\s+/g, '') + 's' : 'Documents';
    sendFile(res, Buffer.from(merged), `${co ? co.lot_branch : 'BC'}_${one}_${docs.length}.pdf`, MIME.pdf, !body.download);
  }));

  // ── Payments (company A → its sellers) ──────────────────────
  function paymentRows(db, cfg, co, tradeId) {
    const cache = {};
    const exp = db.all('SELECT party_key, kind, MAX(exported_at) AS at FROM bc_pay_exports WHERE company_id = ? AND trade_id = ? GROUP BY party_key, kind', [co.id, tradeId]);
    return sellerGroups(db, cfg, co, tradeId).map(g => {
      const bank = sellerBank(db, g, cache);
      const exported = {};
      for (const e of exp) if (e.party_key === g.key) exported[e.kind] = e.at;
      return {
        key: g.key, name: g.name, cr: g.cr, registered: g.registered, lots: g.lots, bags: g.bags, qty: g.qty, pqty: g.pqty,
        puramt: g.puramt, gst: round2(g.cgst + g.sgst + g.igst), discount: g.discount, discGst: g.discGst,
        address: g.seller.address, place: g.seller.place, pin: g.seller.pin, tel: g.seller.tel,
        payable: isTrue(cfg.flag_round) ? round0(g.payable) : g.payable,
        ifsc: bank.ifsc || '', acctnum: bank.acctnum || '', bank_name: bank.bank_name || '', holder: bank.holder_name || g.name,
        lotList: g.lineItems.map(l => l.lot).join(','), lineItems: g.lineItems, exported,
      };
    });
  }
  app.get('/api/booking-books/:companyId/payments', requireView, safe('load the payments', (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co, cfg } = ctx;
    const tradeId = parseInt(req.query.trade_id, 10) || 0;
    if (!tradeId) return res.status(400).json({ error: 'Pick a trade' });
    healTradeCalc(db, tradeId, cfg);
    const rows = paymentRows(db, cfg, co, tradeId).map(r => { const o = Object.assign({}, r); delete o.lineItems; return o; });
    res.json({ company: co, rows, companyBank: { bank_name: co.bank_name || '', ifsc: co.ifsc || '', acctnum: co.acctnum || '' } });
  }));
  // ?trade_id= &kind=bank|xlsx|pdf|csv &keys=KEY1|KEY2 (blank = every seller)
  app.get('/api/booking-books/:companyId/payments/export', payExportGate, safe('export the payments', async (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co, cfg } = ctx;
    const tradeId = parseInt(req.query.trade_id, 10) || 0;
    const trade = db.get('SELECT id, ano, date FROM trades WHERE id = ?', [tradeId]);
    if (!trade) return res.status(400).json({ error: 'Pick a trade' });
    healTradeCalc(db, tradeId, cfg);
    const kind = String(req.query.kind || 'xlsx');
    const want = req.query.keys ? new Set(keysOf(req.query.keys)) : null;
    let rows = paymentRows(db, cfg, co, tradeId).filter(r => !want || want.has(r.key));
    if (!rows.length) return res.status(400).json({ error: 'No sellers to export' });
    const base = `${co.lot_branch}_T${trade.ano}`;
    if (kind === 'bank') {
      if (!co.acctnum || !co.ifsc) return res.status(400).json({ error: `${co.name} has no bank account — add its bank, account number and IFSC in Settings → Booking Companies` });
      const noBank = rows.filter(r => !r.acctnum || !r.ifsc).map(r => r.name);
      rows = rows.filter(r => r.acctnum && r.ifsc && r.payable > 0);
      if (!rows.length) return res.status(400).json({ error: 'None of these sellers has bank details' + (noBank.length ? ` (missing: ${noBank.join(', ')})` : '') });
      const buf = await buildCompanyBankSheet(db, trade, cfg, co, rows);
      for (const r of rows) db.run('INSERT INTO bc_pay_exports (company_id, trade_id, party_key, kind, amount) VALUES (?,?,?,?,?)', [co.id, tradeId, r.key, 'bank', r.payable]);
      if (noBank.length) res.setHeader('X-Skipped', encodeURIComponent(noBank.join(', ')));
      return sendFile(res, buf, `${base}_BankPayment.xlsx`, MIME.xlsx);
    }
    // Per-lot payment breakdown, a subtotal under each seller.
    const out = [];
    for (const r of rows) {
      for (const l of r.lineItems) {
        out.push({ seller: r.name, lot: l.lot, bags: parseInt(l.bags, 10) || 0, pqty: Number(l.pqty) || 0, prate: Number(l.prate) || 0, puramt: l.puramt,
          gst: round2(l.cgst + l.sgst + l.igst), discount: l.discount, discGst: l.discGst, payable: l.payable });
      }
      out.push({ _isSubtotal: true, seller: `Total — ${r.name}`, lot: '', bags: r.bags, pqty: r.pqty, prate: '', puramt: r.puramt,
        gst: r.gst, discount: r.discount, discGst: r.discGst, payable: r.payable });
    }
    const totals = totalsOf(PAY_LOT_COLS, out);
    totals.payable = round2(rows.reduce((s, r) => s + r.payable, 0));
    const title = 'Seller Payments';
    const sub = `e-TRADE No: ${trade.ano} — Date: ${fmtDate(trade.date)}`;
    if (kind === 'pdf') return sendFile(res, await toPdf(co, title, sub, PAY_LOT_COLS, out, totals, cfg), `${base}_Payments.pdf`, MIME.pdf, !req.query.download);
    if (kind === 'csv') return sendFile(res, toCsv(PAY_LOT_COLS, out, totals), `${base}_Payments.csv`, MIME.csv);
    return sendFile(res, await toXlsx(co, title, [sub.replace(' — ', '    ')], PAY_LOT_COLS, out, totals, db), `${base}_Payments.xlsx`, MIME.xlsx);
  }));
  app.post('/api/booking-books/:companyId/payments/undo', requireInvoiceWrite, safe('undo the payment export', (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co } = ctx;
    const tradeId = parseInt((req.body || {}).trade_id, 10) || 0;
    const keys = keysOf((req.body || {}).keys);
    if (!tradeId || !keys.length) return res.status(400).json({ error: 'Pick the sellers' });
    for (const k of keys) db.run('DELETE FROM bc_pay_exports WHERE company_id = ? AND trade_id = ? AND party_key = ?', [co.id, tradeId, k]);
    res.json({ success: true });
  }));

  // ── Reports ─────────────────────────────────────────────────
  // ?report=summary|purchase|bill|sales|debit|gst|payments|lots
  //  &trade_id=  | &from=&to=   &format=json|xlsx|pdf|csv
  function scopeOf(q, db) {
    const tradeId = parseInt(q.trade_id, 10) || 0;
    const from = String(q.from || ''), to = String(q.to || '');
    if (tradeId) {
      const a = db.get('SELECT ano, date FROM trades WHERE id = ?', [tradeId]);
      return { sql: ' AND a.id = ?', p: [tradeId], label: a ? `e-TRADE No: ${a.ano} — Date: ${fmtDate(a.date)}` : '', file: a ? `T${a.ano}` : '' };
    }
    if (from && to) return { sql: ' AND a.date BETWEEN ? AND ?', p: [from, to], label: `${fmtDate(from)} to ${fmtDate(to)}`, file: `${from}_${to}` };
    return { sql: '', p: [], label: 'All trades', file: 'All' };
  }
  function buildReport(db, cfg, co, report, scope) {
    if (DOC_COLS[report]) {
      const rows = db.all(
        `SELECT d.*, a.ano FROM bc_docs d JOIN trades a ON a.id = d.trade_id
          WHERE d.company_id = ? AND d.doc_type = ?${scope.sql}
          ORDER BY a.date, a.ano, CAST(d.invo AS INTEGER)`,
        [co.id, report, ...scope.p]
      ).map(r => Object.assign(r, { date: fmtDate(r.date) }));
      return { columns: DOC_COLS[report], rows };
    }
    const trades = db.all(
      `SELECT DISTINCT a.id, a.ano, a.date FROM trades a JOIN lots l ON l.trade_id = a.id
        WHERE l.booking_company_id = ?${scope.sql} ORDER BY a.date, a.ano`,
      [co.id, ...scope.p]
    );
    const docSum = (aid, type) => db.get(
      `SELECT COALESCE(SUM(amount),0) AS amount, COALESCE(SUM(cgst+sgst+igst),0) AS gst, COALESCE(SUM(total),0) AS total
         FROM bc_docs WHERE company_id = ? AND trade_id = ? AND doc_type = ?`, [co.id, aid, type]);
    const rows = [];
    for (const t of trades) {
      healTradeCalc(db, t.id, cfg);
      const date = fmtDate(t.date);
      if (report === 'payments') {
        for (const r of paymentRows(db, cfg, co, t.id)) {
          const o = Object.assign({ ano: t.ano, date }, r); delete o.lineItems; rows.push(o);
        }
      } else if (report === 'lots') {
        for (const g of sellerGroups(db, cfg, co, t.id)) {
          for (const l of g.lineItems) rows.push({ ano: t.ano, date, lot: l.lot, seller: g.name, grade: l.grade || '', bags: parseInt(l.bags, 10) || 0,
            qty: Number(l.qty) || 0, price: Number(l.price) || 0, pqty: Number(l.pqty) || 0, prate: Number(l.prate) || 0, puramt: l.puramt,
            gst: round2(l.cgst + l.sgst + l.igst), discount: l.discount, payable: l.payable });
        }
      } else if (report === 'gst') {
        const s = docSum(t.id, 'sales'), p = docSum(t.id, 'purchase'), b = docSum(t.id, 'bill'), d = docSum(t.id, 'debit');
        rows.push({ ano: t.ano, date, out_taxable: round2(s.amount), out_gst: round2(s.gst),
          in_taxable: round2(p.amount + b.amount), in_gst: round2(p.gst), dn_gst: round2(d.gst),
          net_gst: round2(s.gst - p.gst + d.gst) });
      } else {
        const gs = sellerGroups(db, cfg, co, t.id);
        const inv = salesInvoice(db, cfg, co, t.id);
        const purchase = round2(gs.reduce((a, g) => a + g.total, 0));
        const sales = inv ? inv.summary.grandTotal : 0;
        rows.push({
          ano: t.ano, date, sellers: gs.length, lots: gs.reduce((a, g) => a + g.lots, 0), bags: gs.reduce((a, g) => a + g.bags, 0),
          qty: r3(gs.reduce((a, g) => a + g.qty, 0)), purchase, debit: round2(docSum(t.id, 'debit').total),
          payable: round2(gs.reduce((a, g) => a + g.payable, 0)), sales, margin: round2(sales - purchase),
        });
      }
    }
    return { columns: REPORT_COLS[report] || REPORT_COLS.summary, rows };
  }
  async function sendReport(req, res, ctx) {
    const { db, co, cfg } = ctx;
    const report = REPORTS[req.query.report] ? String(req.query.report) : 'summary';
    const scope = scopeOf(req.query, db);
    const { columns, rows } = buildReport(db, cfg, co, report, scope);
    const totals = totalsOf(columns, rows);
    const title = REPORTS[report].title;
    const format = String(req.query.format || 'json');
    const file = `${co.lot_branch}_${title.replace(/\s+/g, '')}_${scope.file}`;
    if (format === 'csv') return sendFile(res, toCsv(columns, rows, totals), file + '.csv', MIME.csv);
    if (format === 'xlsx') return sendFile(res, await toXlsx(co, title, [scope.label.replace(' — ', '    ')], columns, rows, totals, db), file + '.xlsx', MIME.xlsx);
    if (format === 'pdf') return sendFile(res, await toPdf(co, title, scope.label, columns, rows, totals, cfg), file + '.pdf', MIME.pdf, !req.query.download);
    res.json({ company: co, report, title, scope: scope.label, columns, rows, totals });
  }
  app.get('/api/booking-books/:companyId/report', viewOrExport, safe('build the report', async (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    return sendReport(req, res, ctx);
  }));
}

module.exports = {
  mountBookingBookRoutes, sellerGroups, salesInvoice, companyCfg, debitFor,
  stripGstin, companyStateCode, partyKey,
};
