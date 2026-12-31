/**
 * booking-tally.js — Tally XML for a booking company's OWN books.
 *
 * Company A keeps its own Tally company. Its vouchers come from the
 * documents generated on the Booking Companies screens (table bc_docs) —
 * a document that has not been generated is not exported:
 *
 *   sales        — company A's tax invoice to the main company (Sales voucher)
 *   rd_purchase  — its purchase invoices from registered sellers
 *   urd_purchase — its bills of supply from agriculturists
 *   debit_note   — the sellers' debit notes (legacy: e-Trade charges no
 *                  commission, so none are raised any more)
 *   ledgers      — party ledgers (sellers, the main company) + the
 *                  sales / purchase / tax ledgers from Settings → To Tally
 *
 * The XML itself is written by the main company's generators (tally-xml.js)
 * from rows in the same shape its own builders produce, so both books import
 * the same way. Only the identity changes: the Tally company name, home state
 * (local vs inter-state) and voucher prefix are company A's (Settings →
 * Booking Companies → Tally). Ledger names are shared with the main company's
 * To Tally settings.
 *
 * e-Trade figures: a purchase line is the REAL seller's P_Qty / P_Rate /
 * PurAmt from calculateLot() with company A's settings (cfg._bookingCo →
 * the Deduction rule, isp_*), and its payable = PurAmt − GST on the
 * discount. The sale to the main company is at the transfer PurAmt — the
 * main company's stored lots_main pqty / prate / puramt for each lot.
 */

'use strict';

const tally = require('./tally-xml');
const { calculateLot } = require('./calculations');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round0 = (n) => Math.round(Number(n) || 0);

const KINDS = {
  ledgers:      { label: 'Ledger Masters (parties + tax + sales + purchase)', name: 'Ledgers' },
  sales:        { label: 'Sales Voucher (tax invoice to your company)', name: 'Sales', docType: 'sales' },
  rd_purchase:  { label: 'RD Purchase Vouchers', name: 'RDPurchase', docType: 'purchase' },
  urd_purchase: { label: 'URD Purchase Vouchers (Agriculturist)', name: 'URDPurchase', docType: 'bill' },
  debit_note:   { label: 'Debit Notes (Commission)', name: 'DebitNote', docType: 'debit' },
};

function mountBookingTallyRoutes(app, deps) {
  const { getDb, getSettingsFlat, requireExport, getCompanyIdentity, healTradeCalc } = deps;
  const bb = require('./booking-books');
  const { sellerGroups, salesInvoice, companyCfg, stripGstin, companyStateCode } = bb;

  // Settings as company A's Tally company sees them.
  function tallyCfg(cfg, co) {
    const code = companyStateCode(co, cfg);
    const prefix = String(co.tally_prefix || co.lot_branch || '').trim();
    const stateName = tally.findState(code + 'X') || co.state || '';
    return Object.assign(companyCfg(cfg, co), {
      tally_company_name: String(co.tally_name || '').trim() || co.name,
      tally_asp_company_name: '',
      tally_state_code: code,
      tally_home_state: stateName,
      tally_urd_state: stateName,
      logo: prefix, tally_inv_prefix: prefix, tally_ainv_prefix: '',
      tally_tcs_enabled: 'false',
      // No 194Q TDS in company A's books.
      flag_tds_purchase: false,
      // generSalesXML has no aggregate stock line: with "Detailed Inv" off it
      // posts the party + GST but no goods, and the sales voucher does not
      // balance. Company A's sale always carries one stock line per lot.
      tally_detailed: 'true',
    });
  }

  function mainParty(cfg) {
    let id = {};
    try { id = getCompanyIdentity(cfg) || {}; } catch (_) {}
    const gstin = stripGstin(id.gstin || cfg.tn_gstin || cfg.kl_gstin || '');
    return {
      name: id.name || cfg.trade_name || cfg.short_name || 'Main company',
      gstin, address: [id.address1, id.address2].filter(Boolean).join(', '),
      place: cfg.tn_place || cfg.place || '', pin: cfg.tn_pin || cfg.pin || '', state: id.state || '',
    };
  }

  const r2 = round2;
  // A purchase line in the shape buildRDPurchaseRows / buildURDPurchaseRows
  // give the generators (e-Trade): the REAL seller's P_Qty / P_Rate / PurAmt
  // from calculateLot() under company A's settings (`calc`, the raw lot
  // priced with cfg._bookingCo), the GST on the discount withheld from the
  // payable, and the whole-rupee payable. No commission / handling / sample
  // refund ₹. `li` (the document line) is only the fallback.
  const purchaseLot = (li, calc) => {
    const c = calc || {};
    const qty  = c.isp_pqty   != null ? c.isp_pqty   : (li.pqty != null ? li.pqty : li.qty);
    const rate = c.isp_prate  != null ? c.isp_prate  : (li.prate != null ? li.prate : li.price);
    const amt  = c.isp_puramt != null ? c.isp_puramt : li.puramt;
    return {
      lot: li.lot, bag: li.bags, qty: Number(qty) || 0, rate: Number(rate) || 0,
      amount: r2(amt), bilamt: r2(amt),
      cgst: Number(c.cgst) || 0, sgst: Number(c.sgst) || 0, igst: Number(c.igst) || 0,
      balance: c.balance != null ? Number(c.balance) : (li.payable != null ? Number(li.payable) : null),
    };
  };
  // A sales line, as buildSalesRows gives them: the transfer P_Qty / P_Rate /
  // PurAmt the main company stored for the lot (lots_main), falling back to
  // the invoice line.
  const salesLot = (li, m) => (m ? {
    lot: li.lot, bag: li.bags != null ? li.bags : m.bags,
    qty: Number(m.pqty) || 0, rate: Number(m.prate) || 0, amount: r2(m.puramt),
  } : {
    lot: li.lot, bag: li.bags, qty: Number(li.pqty || li.qty) || 0,
    rate: Number(li.prate || li.price) || 0, amount: r2(li.puramt || li.amount),
  });
  // Company A's lots in a trade, keyed by lot number: `raw` from lots (for
  // its own purchase from the real seller), `main` from lots_main (the
  // transfer view the main company bought at).
  const lotKey = (n) => String(n == null ? '' : n).trim();
  function companyLots(db, co, tradeId, view) {
    const out = new Map();
    const src = view === 'main' ? 'lots_main' : 'lots';
    for (const l of db.all(
      `SELECT * FROM ${src} WHERE trade_id = ? AND booking_company_id = ? AND amount > 0
          AND COALESCE(reserved,0) = 0 AND COALESCE(godown,0) = 0`, [tradeId, co.id]) || []) {
      out.set(lotKey(l.lot_no), l);
    }
    return out;
  }
  const sumOf = (lots, k) => r2(lots.reduce((s, l) => s + (Number(l[k]) || 0), 0));

  // Voucher rows for one kind, in the shape tally-xml.js's generators read.
  function buildRows(db, cfg, co, trade, kind) {
    const tcfg = tallyCfg(cfg, co);
    const docs = (type) => db.all(
      'SELECT * FROM bc_docs WHERE company_id = ? AND trade_id = ? AND doc_type = ? ORDER BY CAST(invo AS INTEGER), invo',
      [co.id, trade.id, type]);
    let _groups = null;
    const groups = () => {
      if (_groups) return _groups;
      _groups = new Map();
      for (const g of sellerGroups(db, cfg, co, trade.id)) _groups.set(g.key, g);
      return _groups;
    };
    const ano = String(trade.ano == null ? '' : trade.ano).trim();

    if (kind === 'sales') {
      const d = docs('sales')[0];
      if (!d) return [];
      const inv = salesInvoice(db, cfg, co, trade.id);
      const mainLots = companyLots(db, co, trade.id, 'main');
      const lots = inv ? inv.lineItems.map(li => salesLot(li, mainLots.get(lotKey(li.lot)))) : [];
      const main = mainParty(cfg);
      // Taxable = Σ transfer PurAmt of the lines, so the stock lines and the
      // party amount agree; the stored document total is the fallback.
      const amounttot = lots.length ? sumOf(lots, 'amount') : r2(d.amount);
      const cgst = r2(d.cgst), sgst = r2(d.sgst), igst = r2(d.igst);
      const comp = r2(amounttot + cgst + sgst + igst);
      return [{
        ano, date: d.date || trade.date, trade_date: trade.date, sale: igst > 0 ? 'I' : 'L', invo: d.invo,
        buyer: main.name, partyName: main.name, address: main.address, place: main.place, pin: main.pin,
        partyGstin: d.party_gstin || main.gstin, gstin: d.party_gstin || main.gstin, vehicleNo: '', lots,
        amounttot, gunnyAmt: 0, cgst, sgst, igst, tcsamt: 0,
        total: comp, totalRounded: round0(comp),
      }];
    }
    if (kind === 'rd_purchase' || kind === 'urd_purchase') {
      const g = groups();
      const cfgCo = companyCfg(cfg, co);   // carries _bookingCo → real-seller pricing
      const rawLots = companyLots(db, co, trade.id, 'raw');
      const calcOf = (lotNo) => {
        const l = rawLots.get(lotKey(lotNo));
        return l ? calculateLot(l, cfgCo) : null;
      };
      return docs(KINDS[kind].docType).map(d => {
        const grp = g.get(d.party_key);
        const lots = grp ? grp.lineItems.map(li => purchaseLot(li, calcOf(li.lot))) : [];
        const s = grp ? grp.seller : {};
        const amounttot = lots.length ? sumOf(lots, 'amount') : r2(d.amount);
        const row = {
          id: d.id, ano, date: d.date || trade.date, partyName: d.party,
          address: s.address || '', place: s.place || d.party_place || '', pin: s.pin || '',
          lots, qtytot: sumOf(lots, 'qty'), amounttot, bilamttot: amounttot,
          voucherNum: String(d.invo),
        };
        if (kind === 'urd_purchase') {
          return Object.assign(row, {
            name: tally.urdPurchaseLedgerName(d.party, s.pan, tcfg),
            total: amounttot,
          });
        }
        const cgst = r2(d.cgst), sgst = r2(d.sgst), igst = r2(d.igst);
        const comp = r2(amounttot + cgst + sgst + igst);
        return Object.assign(row, {
          name: tally.rdPurchaseLedgerName(d.party, tcfg),
          gstin: d.party_gstin || stripGstin(grp && grp.cr), pan: s.pan || '',
          cgst, sgst, igst, tdsamt: 0,
          total: comp, totalRounded: round0(comp),
        });
      });
    }
    if (kind === 'debit_note') {
      const g = groups();
      return docs('debit').map(d => {
        const s = (g.get(d.party_key) || {}).seller || {};
        return {
          id: d.id, ano, date: d.date, name: tally.rdPurchaseLedgerName(d.party, tcfg), partyName: d.party,
          address: s.address || '', place: s.place || d.party_place || '', pin: s.pin || '',
          gstin: d.party_gstin, refundtot: r2(d.amount),
          cgsttot: r2(d.cgst), sgsttot: r2(d.sgst), igsttot: r2(d.igst),
          total: r2(d.total), voucherNum: String(d.invo), planter: false,
        };
      });
    }
    if (kind === 'ledgers') {
      const today = tally.toTallyDate(new Date());
      const rows = [];
      const have = new Set(db.all('SELECT DISTINCT doc_type, party_key FROM bc_docs WHERE company_id = ? AND trade_id = ?', [co.id, trade.id])
        .map(r => r.doc_type + '|' + r.party_key));
      if ([...have].some(k => k.startsWith('sales|'))) {
        const m = mainParty(cfg);
        rows.push(tally.buyerLedgerRow({
          buyer1: m.name, buyer: m.name, gstin: m.gstin, pan: m.gstin.length >= 12 ? m.gstin.slice(2, 12) : '',
          add1: m.address, pla: m.place, pin: m.pin, state: m.state,
        }, today, tcfg));
      }
      for (const grp of groups().values()) {
        const rd = grp.registered;
        if (!have.has((rd ? 'purchase' : 'bill') + '|' + grp.key)) continue;
        const t = {
          name: grp.name, padd: grp.seller.address, ppla: grp.seller.place, ppin: grp.seller.pin,
          pstate: grp.seller.state, cr: grp.cr, pan: grp.seller.pan, tel: grp.seller.tel,
        };
        rows.push(rd ? tally.rdLedgerRow(t, today, tcfg) : tally.urdLedgerRow(t, today, tcfg));
      }
      return rows.concat(tally.buildMasterLedgerRows(tcfg));
    }
    return [];
  }

  const GENERATOR = {
    sales: tally.generSalesXML, rd_purchase: tally.generRDPurchaseXML,
    urd_purchase: tally.generURDPurchaseXML, debit_note: tally.generDebitNoteXML, ledgers: tally.generLedgerXML,
  };

  function load(req, res) {
    const db = getDb();
    const co = db.get('SELECT * FROM booking_companies WHERE id = ?', [parseInt(req.params.companyId, 10) || 0]);
    if (!co) { res.status(404).json({ error: 'Booking company not found' }); return null; }
    const trade = db.get('SELECT id, ano, date FROM trades WHERE id = ?', [parseInt(req.query.trade_id, 10) || 0]);
    if (!trade) { res.status(400).json({ error: 'Pick a trade' }); return null; }
    const cfg = getSettingsFlat(db);
    if (healTradeCalc) healTradeCalc(db, trade.id, cfg);
    return { db, co, trade, cfg };
  }
  const safe = (label, fn) => (req, res) => {
    try { fn(req, res); }
    catch (e) {
      console.error(`[booking-tally] ${label} failed:`, e && (e.stack || e.message || e));
      if (!res.headersSent) res.status(500).json({ error: `Could not ${label}: ${(e && e.message) || e}` });
    }
  };

  // What each export would hold for one trade (voucher count + amount).
  app.get('/api/booking-books/:companyId/tally', requireExport, safe('read the Tally exports', (req, res) => {
    const ctx = load(req, res); if (!ctx) return;
    const { db, co, trade, cfg } = ctx;
    const tcfg = tallyCfg(cfg, co);
    const kinds = Object.entries(KINDS).map(([kind, def]) => {
      const rows = buildRows(db, cfg, co, trade, kind);
      return {
        kind, label: def.label,
        count: kind === 'ledgers' ? rows.filter(r => r.kind === 'party').length : rows.length,
        masters: kind === 'ledgers' ? rows.filter(r => r.kind !== 'party').length : undefined,
        total: kind === 'ledgers' ? undefined : round2(rows.reduce((s, r) => s + (Number(r.totalRounded != null ? r.totalRounded : r.total) || 0), 0)),
      };
    });
    res.json({
      company: co.name, tallyCompany: tcfg.tally_company_name, prefix: tcfg.logo,
      stateCode: tcfg.tally_state_code, stateName: tcfg.tally_home_state, ano: trade.ano, kinds,
    });
  }));

  // The XML file itself.
  app.get('/api/booking-books/:companyId/tally/:kind', requireExport, safe('build the Tally XML', (req, res) => {
    const def = KINDS[req.params.kind];
    if (!def) return res.status(400).json({ error: 'Unknown Tally export', available: Object.keys(KINDS) });
    const ctx = load(req, res); if (!ctx) return;
    const { db, co, trade, cfg } = ctx;
    const rows = buildRows(db, cfg, co, trade, req.params.kind);
    if (!rows.length || (req.params.kind === 'ledgers' && !rows.some(r => r.kind === 'party') && req.query.masters !== '1')) {
      return res.status(404).json({ error: def.docType
        ? `No ${def.label.toLowerCase()} for ${co.name} in trade ${trade.ano} — generate the documents first`
        : `No documents generated for ${co.name} in trade ${trade.ano} yet` });
    }
    const tcfg = tallyCfg(cfg, co);
    const xml = GENERATOR[req.params.kind](rows, tcfg, { companyName: tcfg.tally_company_name, tradeDate: trade.date });
    const file = `${String(co.lot_branch || 'BC').replace(/[^\w.-]+/g, '_')}_${def.name}_${String(trade.ano).replace(/[^\w.-]+/g, '_')}.xml`;
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    res.send(xml);
  }));
}

module.exports = { mountBookingTallyRoutes, KINDS };
