/**
 * debit-note-pdf.js — draws one CREDIT NOTE / DEBIT NOTE page.
 *
 * Shared by the main company's debit notes (server.js) and a booking
 * company's own debit notes (booking-books.js). The layout is the dealer's
 * letterhead on top (the dealer gives the discount), the recipient in the
 * middle block, then the per-lot discount table and the tax rows.
 *
 *   drawDebitNote(doc, {
 *     dn:        { note_no, date, amount, cgst, sgst, igst, total },
 *     dealerName,
 *     dealer:    { padd, ppla, pin, pstate, cr } | null,
 *     lots:      [{ lot_no, qty, prate, puramt, discount, taxable }],
 *     recipient: { name, address1, address2, gstin, pan, state, stateCode },
 *     cfg, fmtDate,
 *   })
 *
 * Draws on the doc's current page (the caller adds pages between notes).
 */
'use strict';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function drawDebitNote(doc, opts) {
  const { dn, dealerName, lots, cfg, fmtDate } = opts;
  const buyer = opts.dealer || null;
    // ── Indian number-to-words formatter (lakhs/crores style) ──
    // Mirrors the "Rupees X Only" convention used on tax invoices.
    const ones  = ['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten',
                   'Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
    const tens  = ['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];
    const tw = (n) => { // 0..99
      if (n < 20) return ones[n];
      const t = Math.floor(n / 10), o = n % 10;
      return tens[t] + (o ? ' ' + ones[o] : '');
    };
    const th = (n) => { // 0..999
      if (n === 0) return '';
      const h = Math.floor(n / 100), r = n % 100;
      return (h ? ones[h] + ' Hundred' + (r ? ' And ' : '') : '') + (r ? tw(r) : '');
    };
    const numToIndianWords = (num) => {
      const n = Math.abs(Math.round(Number(num) || 0));
      if (n === 0) return 'Zero';
      const crore = Math.floor(n / 10000000);
      const lakh  = Math.floor((n % 10000000) / 100000);
      const thou  = Math.floor((n % 100000) / 1000);
      const rest  = n % 1000;
      const parts = [];
      if (crore) parts.push(tw(crore) + ' Crore');
      if (lakh)  parts.push(tw(lakh) + ' Lakh');
      if (thou)  parts.push(tw(thou) + ' Thousand');
      if (rest)  parts.push(th(rest));
      return parts.join(' ');
    };

    const fmtAmt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fmtQty = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    // fmtDate falls through to the module-level helper which honours
    // the user's chosen date format from Settings → Display.

    // ── Render ────────────────────────────────────────────────
    const PAGE_L = 30, PAGE_R = 565, PAGE_W = PAGE_R - PAGE_L; // ≈535pt usable

    // Top-right ORIGINAL/DUPLICATE/TRIPLICATE strip
    doc.font('Helvetica').fontSize(8).text('ORIGINAL/DUPLICATE/TRIPLICATE', PAGE_L, 32, { width: PAGE_W, align: 'right' });

    // Dealer letterhead (top): name centered bold, address + GSTIN.
    // Address resolution from traders table:
    //   padd  → place-of-business address line
    //   ppla  → city/place
    //   pstate + pin → state + pin code
    // Each piece is optional; we render only what's present, comma-joined.
    let y = 50;
    doc.font('Helvetica-Bold').fontSize(15).text(dealerName.toUpperCase(), PAGE_L, y, { width: PAGE_W, align: 'center' });
    y = doc.y + 2;
    doc.font('Helvetica').fontSize(9);
    const dealerAddrParts = buyer ? [
      buyer.padd, buyer.ppla, buyer.pin, buyer.pstate,
    ].filter(s => s && String(s).trim()) : [];
    const dealerAddr = dealerAddrParts.join(', ');
    if (dealerAddr) { doc.text(dealerAddr, PAGE_L, y, { width: PAGE_W, align: 'center' }); y = doc.y; }
    // Dealer GSTIN: traders.cr stores it (legacy "GSTIN.<15>" or bare 15-char).
    // Strip the 'GSTIN.' prefix for clean rendering.
    let dealerGstin = (buyer && buyer.cr) || '';
    if (/^GSTIN\.?/i.test(dealerGstin)) dealerGstin = dealerGstin.replace(/^GSTIN\.?/i, '');
    if (dealerGstin) { doc.font('Helvetica-Bold').text(`GSTIN: ${dealerGstin}`, PAGE_L, y, { width: PAGE_W, align: 'center' }); y = doc.y; }
    y += 6;

    // Outer frame starts here
    const FRAME_TOP = y;
    doc.lineWidth(0.7).moveTo(PAGE_L, FRAME_TOP).lineTo(PAGE_R, FRAME_TOP).stroke();
    y += 4;

    // CREDIT NOTE / DEBIT NOTE banner
    doc.font('Helvetica-Bold').fontSize(11).text('CREDIT NOTE/DEBIT NOTE', PAGE_L, y, { width: PAGE_W, align: 'center' });
    y = doc.y + 4;
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke(); y += 6;

    // Recipient block: OUR company on left, Note No / Date on right.
    // Reads from the central company-identity resolver so the address
    // appears below the company name reliably (the previous code looked
    // for `cfg.address1` / `cfg.r_address1`, neither of which exist in
    // the e-Trade single-company schema — both were always blank,
    // dropping the address line entirely).
    const _ident = opts.recipient || {};
    const company       = _ident.name || cfg.short_name || '';
    const ispGstin      = _ident.gstin;
    const ispPan        = _ident.pan;
    const ispState      = _ident.state;
    const ispStateCode  = _ident.stateCode || (ispState === 'KERALA' ? '32' : '33');
    // Company address shown directly below the company name. Pull the
    // resolved identity first; fall back to raw cfg fields so the address
    // still renders when getCompanyIdentity returns blanks for either line.
    const ispAddrLine1  = _ident.address1
      || cfg.address1 || cfg.r_address1 || cfg.tn_address1 || cfg.kl_address1 || '';
    const ispAddrLine2  = _ident.address2
      || cfg.address2 || cfg.r_address2 || cfg.tn_address2 || cfg.kl_address2 || '';

    const noteRefSuffix = (cfg.season_short || cfg.tally_season || '26-27').replace(/[^0-9-]/g,'');

    doc.font('Helvetica-Bold').fontSize(10).text(company.toUpperCase(), PAGE_L + 4, y);
    // opts.noteLabel: a number already formatted by its own prefix/suffix
    // settings (URD Service) — printed as is, without the season tail.
    const noteText = opts.noteLabel != null ? String(opts.noteLabel) : `${dn.note_no || ''}/${noteRefSuffix}`;
    doc.font('Helvetica-Bold').fontSize(10).text(`No.: ${noteText}`, PAGE_R - 200, y, { width: 196, align: 'right' });
    y = doc.y + 2;
    // Company address sits directly under the company name. Always render
    // line 1 (uses a placeholder when blank so the layout stays predictable).
    doc.font('Helvetica').fontSize(9).text(ispAddrLine1 || '', PAGE_L + 4, y, { width: PAGE_R - 200 - (PAGE_L + 4) });
    doc.font('Helvetica-Bold').fontSize(9).text(`Date :${fmtDate(dn.date)}`, PAGE_R - 200, y, { width: 196, align: 'right' });
    y = doc.y + 2;
    if (ispAddrLine2) { doc.font('Helvetica').fontSize(9).text(ispAddrLine2, PAGE_L + 4, y); y = doc.y; }
    if (ispGstin) { doc.font('Helvetica').fontSize(9).text(`GSTIN : ${ispGstin}`, PAGE_L + 4, y); y = doc.y; }
    if (ispPan)   { doc.font('Helvetica').fontSize(9).text(`PAN   : ${ispPan}`,   PAGE_L + 4, y); y = doc.y; }
    if (ispState) { doc.font('Helvetica').fontSize(9).text(`STATE : ${ispState}    CODE:${ispStateCode}`, PAGE_L + 4, y); y = doc.y; }
    y += 4;
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke(); y += 6;

    // "Discount on Sale of Cardamom HSN CODE:..." title
    const hsnCardamom = cfg.tally_hsn_cardamom || cfg.hsn_cardamom || '09083120';
    doc.font('Helvetica-Bold').fontSize(10).text((opts.title || `Commission on Sale of Cardamom    HSN CODE:${hsnCardamom}`), PAGE_L + 4, y);
    y = doc.y + 4;
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke(); y += 4;

    // ── Line items table ──
    // Column widths (sum ≈ 535pt usable). Match the reference layout:
    // Column layout:
    //   Sl | Lot | Quantity (kgs) | Rate/kg (Rs) | Value (Rs) | Discount (Rs) | [GST (Rs)?] | Taxable (Rs)
    //
    // The 7th column was previously a 40pt empty visual gap. It now shows
    // GST on the discount (taken from cfg.discount_gst, e.g. 18%) WHEN the
    // "Discount includes GST" feature flag (`flag_disc_gst`) is enabled.
    // When the flag is off, we DROP the column entirely (not just blank it)
    // so the surrounding columns redistribute the freed width — no visible
    // empty band on the PDF. The Taxable Value column also widens to keep
    // the table flush to PAGE_W.
    // Robust flag read — handles both real boolean and string-stored
    // forms. `!!cfg.flag_disc_gst` would treat the string 'false' as
    // truthy; this matches the same pattern used by the Payments-tab
    // live derivation at calculations.js so the PDF and the Payments
    // view always agree.
    const showGstCol = opts.showGst != null ? !!opts.showGst
      : (String(cfg.flag_disc_gst || '').toLowerCase() === 'true' || cfg.flag_disc_gst === true);
    const gstHeaderRate = Number(cfg.discount_gst) || Number(cfg.gst_service) || 18;
    const cols = [
      { key:'sl',       w: 32,  label1:'Sl',       label2:'No',     align:'center' },
      { key:'lot',      w: 38,  label1:'Lot',      label2:'No',     align:'center' },
      { key:'qty',      w: 76,  label1:'Quantity', label2:'(kgs)',  align:'right'  },
      { key:'rate',     w: 70,  label1:'Rate/kg',  label2:'(Rs)',   align:'right'  },
      { key:'value',    w: 100, label1:'Value',    label2:'(Rs)',   align:'right'  },
      { key:'discount', w: 80,  label1:'Discount', label2:'(Rs)',   align:'right'  },
    ];
    if (showGstCol) {
      // GST column header shows the active rate (e.g. "GST 18%") so the
      // user can immediately see what discount_gst is set to without
      // cross-checking Settings.
      cols.push({ key:'gst', w: 70,  label1:`GST ${gstHeaderRate}%`, label2:'(Rs)', align:'right' });
      cols.push({ key:'taxable', w: 69, label1:'Taxable', label2:'Value', align:'right' });
    } else {
      // Flag off — taxable column absorbs the entire 109pt slot.
      cols.push({ key:'taxable', w: 139, label1:'Taxable', label2:'Value', align:'right' });
    }
    // Compute x positions
    let xs = [PAGE_L];
    cols.forEach(c => xs.push(xs[xs.length - 1] + c.w));

    // Header rows
    const HEAD_H = 26;
    const headTop = y;
    // Vertical lines (header)
    xs.forEach(x => doc.moveTo(x, headTop).lineTo(x, headTop + HEAD_H).stroke());
    // Top + bottom of header
    doc.moveTo(PAGE_L, headTop).lineTo(PAGE_R, headTop).stroke();
    doc.moveTo(PAGE_L, headTop + HEAD_H).lineTo(PAGE_R, headTop + HEAD_H).stroke();
    doc.font('Helvetica-Bold').fontSize(9);
    cols.forEach((c, i) => {
      doc.text(c.label1, xs[i] + 3, headTop + 4,  { width: c.w - 6, align: c.align });
      doc.text(c.label2, xs[i] + 3, headTop + 14, { width: c.w - 6, align: c.align });
    });
    y = headTop + HEAD_H;

    // Resolve column indices by key — the layout is conditional on the
    // GST column flag, so we can't hardcode positions. `colIdx` returns
    // the array index of the named column or -1 if not present.
    const colIdx = (key) => cols.findIndex(c => c.key === key);
    const taxIdx = colIdx('taxable');
    const gstIdx = colIdx('gst');  // -1 when flag is off

    // Data rows
    const ROW_H = 14;
    const MAX_ROWS = 14; // matches reference pdf — page can hold ~14 line rows comfortably
    doc.font('Helvetica').fontSize(9);
    let totalQty = 0, totalValue = 0, totalDiscount = 0, totalTaxable = 0, totalGst = 0;
    // Per-row GST = discount × discount_gst%. discount_gst is the rate
    // (e.g. 18). Computed per-lot so the column sums back to the DN's
    // total GST when the flag is on.
    const gstRateFraction = gstHeaderRate / 100;
    for (let i = 0; i < Math.max(lots.length, MAX_ROWS); i++) {
      const lot = lots[i];
      // Vertical lines for this row
      xs.forEach(x => doc.moveTo(x, y).lineTo(x, y + ROW_H).stroke());
      if (lot) {
        const value    = Number(lot.qty || 0) * Number(lot.prate || 0);
        const discount = Number(lot.discount || 0);
        // GST on discount — only meaningful when the column is shown.
        const gstOnDiscount = showGstCol
          ? round2(discount * gstRateFraction)
          : 0;
        // Taxable Value historically equals the discount; with the GST
        // column visible we keep the same semantic so the existing
        // GRAND TOTAL math is unchanged.
        const taxable  = Number(lot.taxable || discount);
        totalQty      += Number(lot.qty || 0);
        totalValue    += value;
        totalDiscount += discount;
        totalGst      += gstOnDiscount;
        totalTaxable  += taxable;
        doc.text(String(i + 1),                 xs[0] + 3, y + 3, { width: cols[0].w - 6, align: cols[0].align });
        doc.text(String(lot.lot_no || ''),      xs[1] + 3, y + 3, { width: cols[1].w - 6, align: cols[1].align });
        doc.text(fmtQty(lot.qty),               xs[2] + 3, y + 3, { width: cols[2].w - 6, align: cols[2].align });
        doc.text(fmtAmt(lot.prate),             xs[3] + 3, y + 3, { width: cols[3].w - 6, align: cols[3].align });
        doc.text(fmtAmt(value),                 xs[4] + 3, y + 3, { width: cols[4].w - 6, align: cols[4].align });
        doc.text(fmtAmt(discount),              xs[5] + 3, y + 3, { width: cols[5].w - 6, align: cols[5].align });
        if (gstIdx >= 0) {
          doc.text(fmtAmt(gstOnDiscount),       xs[gstIdx] + 3, y + 3, { width: cols[gstIdx].w - 6, align: cols[gstIdx].align });
        }
        doc.text(fmtAmt(taxable),               xs[taxIdx] + 3, y + 3, { width: cols[taxIdx].w - 6, align: cols[taxIdx].align });
      }
      y += ROW_H;
    }
    // Bottom border of data area
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke();

    // TOTAL row
    const TOT_H = 16;
    doc.font('Helvetica-Bold').fontSize(9);
    // Merged "TOTAL" cell across Sl + Lot
    doc.moveTo(PAGE_L, y).lineTo(PAGE_L, y + TOT_H).stroke();
    doc.moveTo(xs[2], y).lineTo(xs[2], y + TOT_H).stroke();
    doc.text('TOTAL', PAGE_L + 3, y + 4, { width: cols[0].w + cols[1].w - 6, align: 'center' });
    doc.text(fmtQty(totalQty), xs[2] + 3, y + 4, { width: cols[2].w - 6, align: 'right' });
    doc.moveTo(xs[3], y).lineTo(xs[3], y + TOT_H).stroke();
    // Skip Rate column on totals row (no average)
    doc.moveTo(xs[4], y).lineTo(xs[4], y + TOT_H).stroke();
    doc.text(fmtAmt(totalValue), xs[4] + 3, y + 4, { width: cols[4].w - 6, align: 'right' });
    doc.moveTo(xs[5], y).lineTo(xs[5], y + TOT_H).stroke();
    doc.text(fmtAmt(totalDiscount), xs[5] + 3, y + 4, { width: cols[5].w - 6, align: 'right' });
    if (gstIdx >= 0) {
      doc.moveTo(xs[gstIdx], y).lineTo(xs[gstIdx], y + TOT_H).stroke();
      doc.text(fmtAmt(totalGst), xs[gstIdx] + 3, y + 4, { width: cols[gstIdx].w - 6, align: 'right' });
    }
    doc.moveTo(xs[taxIdx], y).lineTo(xs[taxIdx], y + TOT_H).stroke();
    doc.moveTo(PAGE_R, y).lineTo(PAGE_R, y + TOT_H).stroke();
    doc.text(fmtAmt(totalTaxable), xs[taxIdx] + 3, y + 4, { width: cols[taxIdx].w - 6, align: 'right' });
    y += TOT_H;
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke();

    // ── Tax calculation rows (mirrors purchase invoice) ──
    // Each row spans the same right-hand pair of columns as GRAND TOTAL:
    //   [discount column .. taxable column] holds the label + value.
    // Rows render only for non-zero figures so an intra-state DN doesn't
    // print an empty IGST line, and vice versa.
    const TAX_H = 14;
    const labelStartIdx = colIdx('discount');                 // left edge of label cell
    const valueIdx      = taxIdx;                              // taxable column = value
    const labelStartX   = xs[labelStartIdx];
    const labelW        = (xs[valueIdx] - xs[labelStartIdx]) - 6;
    const valueX        = xs[valueIdx] + 3;
    const valueW        = cols[valueIdx].w - 6;
    const taxableValue  = Number(dn.amount || totalTaxable) || 0;
    const cgstAmt       = Number(dn.cgst) || 0;
    const sgstAmt       = Number(dn.sgst) || 0;
    const igstAmt       = Number(dn.igst) || 0;
    // The labels carry the rate the tax was worked out at — GST on the
    // discount (discount_gst), as in the GST column above — not the 5% on goods.
    const igstRate      = gstHeaderRate;
    const cgstRate      = gstHeaderRate / 2;
    const sgstRate      = gstHeaderRate / 2;
    const taxRows = [
      { label: 'TAXABLE VALUE',           amt: taxableValue, always: true },
      { label: `CGST  ${cgstRate}%`,      amt: cgstAmt },
      { label: `SGST  ${sgstRate}%`,      amt: sgstAmt },
      { label: `IGST  ${igstRate}%`,      amt: igstAmt },
    ].filter(r => r.always || r.amt > 0);
    doc.font('Helvetica').fontSize(9);
    for (const r of taxRows) {
      doc.moveTo(PAGE_L, y).lineTo(PAGE_L, y + TAX_H).stroke();
      doc.moveTo(labelStartX, y).lineTo(labelStartX, y + TAX_H).stroke();
      doc.moveTo(xs[valueIdx], y).lineTo(xs[valueIdx], y + TAX_H).stroke();
      doc.moveTo(PAGE_R, y).lineTo(PAGE_R, y + TAX_H).stroke();
      doc.text(r.label, labelStartX + 3, y + 3, { width: labelW, align: 'right' });
      doc.text(fmtAmt(r.amt), valueX, y + 3, { width: valueW, align: 'right' });
      y += TAX_H;
      doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke();
    }

    // GRAND TOTAL row
    const GT_H = 18;
    doc.moveTo(PAGE_L, y).lineTo(PAGE_L, y + GT_H).stroke();
    doc.moveTo(xs[5], y).lineTo(xs[5], y + GT_H).stroke();
    // The total sits in the last (Taxable) column — the 7th or the 8th,
    // depending on whether the GST column is shown (flag_disc_gst).
    doc.moveTo(xs[valueIdx], y).lineTo(xs[valueIdx], y + GT_H).stroke();
    doc.moveTo(PAGE_R, y).lineTo(PAGE_R, y + GT_H).stroke();
    doc.font('Helvetica-Bold').fontSize(10).text('GRAND TOTAL', xs[5] + 3, y + 5, { width: xs[valueIdx] - xs[5] - 6, align: 'right' });
    doc.text(fmtAmt(dn.total || (taxableValue + cgstAmt + sgstAmt + igstAmt) || totalTaxable), xs[valueIdx] + 3, y + 5, { width: cols[valueIdx].w - 6, align: 'right' });
    y += GT_H;
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke();
    y += 14;

    // Amount in words
    const grandTotal = Math.round(Number(dn.total || totalTaxable) || 0);
    doc.font('Helvetica').fontSize(10).text(
      `Rupees ${numToIndianWords(grandTotal)} Only`,
      PAGE_L + 4, y,
      { width: PAGE_W - 8 }
    );
    y = doc.y + 14;

    // "For DEALER" + Authorised Signatory (right-aligned). The DN is
    // signed off by the dealer (the party crediting the discount).
    doc.font('Helvetica-Bold').fontSize(10).text(`For ${dealerName.toUpperCase()}`, PAGE_L, y, { width: PAGE_W - 8, align: 'right' });
    y += 50;
    doc.font('Helvetica').fontSize(9).text('Authorised Signatory', PAGE_L, y, { width: PAGE_W - 8, align: 'right' });
    y += 14;

    // Bottom frame line
    doc.moveTo(PAGE_L, y).lineTo(PAGE_R, y).stroke();
    // Left + right outer frame from FRAME_TOP to here
    doc.moveTo(PAGE_L, FRAME_TOP).lineTo(PAGE_L, y).stroke();
    doc.moveTo(PAGE_R, FRAME_TOP).lineTo(PAGE_R, y).stroke();
}

module.exports = { drawDebitNote };
