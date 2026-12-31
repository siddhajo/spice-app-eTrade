/**
 * booking-companies.js — companies that lots are pooled FOR.
 *
 * The model
 * ─────────
 *   booking_companies        one row per booking company (db.js)
 *   lots.booking_company_id  which company the lot was pooled for;
 *                            NULL = the main (own) company
 *
 * There are no separate logins. The main company's own staff pool lots
 * (desktop Lot Entry or the /mobile app) and pick Trade → Branch →
 * Company for each lot; the company is remembered between lots. The Lots
 * tab filters by company and shows each company's totals. Lot numbering
 * stays per BRANCH (lot_allocations) — the company is only a tag.
 *
 * A lot's company can be changed (edit, or bulk "Set company") until the
 * main company has started processing it — priced, sold, invoiced,
 * billed or locked.
 *
 * Books: company A buys the lot from the seller and sells it to the main
 * company. Company A's own documents and reports live in booking-books.js;
 * in the main company's books company A is the seller (lots_main, below).
 * Companies are managed in Settings → Booking Companies.
 *
 * `lot_branch` (DB column name kept for compatibility with installs that
 * already created the table) is the company's SHORT CODE, used where
 * space is tight (lot rows, mobile).
 */

'use strict';

const fs = require('fs');
const path = require('path');

function normCode(s) { return String(s || '').trim().toUpperCase(); }

// ── A booking company's own logo ─────────────────────────────────
// Stored as a file beside the main company's logos (data/branding), like
// every other logo in this app. Printed on ITS documents and lot receipts,
// never on the main company's.
function logoDir() {
  return path.join(process.env.SPICE_DATA_DIR || path.join(__dirname, 'data'), 'branding');
}
function logoPath(id) { return path.join(logoDir(), `bookco-${parseInt(id, 10) || 0}.png`); }
function getLogoBytes(id) {
  try { const p = logoPath(id); return fs.existsSync(p) ? fs.readFileSync(p) : null; } catch (_) { return null; }
}
function logoInfo(id) {
  try { const st = fs.statSync(logoPath(id)); return st.size > 0 ? { has: 1, at: st.mtimeMs + '/' + st.size } : { has: 0, at: null }; }
  catch (_) { return { has: 0, at: null }; }
}

// ── Main company's view of lots ─────────────────────────────────
// A lot pooled for booking company A is, in the MAIN company's books, a
// purchase from company A — not from the seller who brought it (company A
// buys from the seller in its own books, see booking-books.js). `lots_main`
// is `lots` with the seller columns swapped for the booking company on
// those lots, so every main-company seller-side path (purchase invoices,
// bills of supply, payments, bank file, TDS, debit notes, Tally purchase
// side, party lists) reads FROM lots_main and groups them under company A.
// Own-company lots pass through unchanged.
//   seller_name — the real seller (lots.name), kept for display
//   bc_*        — the booking company's bank details (main pays company A)
// Writes always go to `lots`; the view is read-only.
const MAIN_SELLER_OVERRIDES = {
  name:     "bc.name",
  padd:     "COALESCE(bc.address,'')",
  ppla:     "COALESCE(bc.place,'')",
  ppin:     "COALESCE(bc.pin,'')",
  pstate:   "COALESCE(bc.state,'')",
  pst_code: "SUBSTR(COALESCE(bc.gstin,''),1,2)",
  // Legacy prefixed form ("GSTIN.<15>") — the one format every GSTIN test
  // in the app recognises.
  cr:       "CASE WHEN TRIM(COALESCE(bc.gstin,'')) <> '' THEN 'GSTIN.' || TRIM(bc.gstin) ELSE '' END",
  pan:      "CASE WHEN TRIM(COALESCE(bc.pan,'')) <> '' THEN bc.pan WHEN LENGTH(COALESCE(bc.gstin,'')) >= 12 THEN SUBSTR(bc.gstin,3,10) ELSE '' END",
  tel:      "COALESCE(bc.phone,'')",
  aadhar:   "''",
  trader_id: "NULL",
  bank_id:  "NULL",
  // Seller identity is trader_id → user_id → name in this app (SELLER_KEY_SQL,
  // bank lookups): blank the real seller's user id so a booking-company row
  // is keyed — and paid — as the company, never as the seller behind it.
  user_id:  "''",
};
// The main company buys a booking-company lot from company A at the TRANSFER
// figures (Profit Ratio, calculations.js asp_*), while the lots table keeps
// the lot's own Deduction-rule figures for the Lots screen. Shown only once
// the lot has been calculated with the transfer money side (asp_balance > 0);
// before that the stored figures are shown as they are.
const T = (col, asp) => `CASE WHEN COALESCE(l.asp_balance,0) > 0 THEN ${asp} ELSE l.${col} END`;
const MAIN_TRANSFER_OVERRIDES = {
  pqty:     T('pqty', 'l.asp_pqty'),
  prate:    T('prate', 'l.asp_prate'),
  puramt:   T('puramt', 'l.asp_puramt'),
  bilamt:   T('bilamt', 'l.asp_puramt'),
  discount: T('discount', 'l.asp_discount'),
  cgst:     T('cgst', 'l.asp_cgst'),
  sgst:     T('sgst', 'l.asp_sgst'),
  igst:     T('igst', 'l.asp_igst'),
  advance:  T('advance', '(COALESCE(l.asp_cgst,0) + COALESCE(l.asp_sgst,0) + COALESCE(l.asp_igst,0))'),
  balance:  T('balance', 'l.asp_balance'),
};
function ensureMainLotsView(db) {
  const cols = db.all('PRAGMA table_info(lots)').map(c => c.name);
  if (!cols.length) return;
  const haveBc = cols.includes('booking_company_id') &&
    !!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='booking_companies'");
  if (!haveBc) {
    // A database without booking companies (e.g. a restored backup taken
    // before they existed): every lot is the main company's own, so the
    // view is lots as it is. Seller-side reads never break.
    db.exec('DROP VIEW IF EXISTS lots_main');
    db.exec(`CREATE VIEW lots_main AS SELECT l.*, l.name AS seller_name, l.cr AS seller_cr,
               '' AS bc_ifsc, '' AS bc_acctnum, '' AS bc_bank_name FROM lots l`);
    return;
  }
  const sel = cols.map(c => {
    const ov = MAIN_SELLER_OVERRIDES[c] || (cols.includes('asp_balance') ? MAIN_TRANSFER_OVERRIDES[c] : null);
    return ov ? `CASE WHEN bc.id IS NULL THEN l.${c} ELSE ${ov} END AS ${c}` : `l.${c} AS ${c}`;
  });
  // seller_cr: the REAL seller's cr, so calculateLot judges the lot's own
  // (Deduction) figures on the seller and the transfer on company A (cr).
  sel.push('l.name AS seller_name', 'l.cr AS seller_cr',
    "COALESCE(bc.ifsc,'') AS bc_ifsc", "COALESCE(bc.acctnum,'') AS bc_acctnum",
    "COALESCE(bc.bank_name,'') AS bc_bank_name");
  db.exec('DROP VIEW IF EXISTS lots_main');
  db.exec(`CREATE VIEW lots_main AS SELECT ${sel.join(', ')}
             FROM lots l LEFT JOIN booking_companies bc ON bc.id = l.booking_company_id`);
}

/** Has the main company started processing this lot? */
function lotIsProcessed(lot) {
  if (!lot) return false;
  return !!(lot.locked_at
    || (Number(lot.price) || 0) > 0
    || (Number(lot.amount) || 0) > 0
    || String(lot.invo || '').trim()
    || String(lot.asp_invo || '').trim()
    || String(lot.buyer || '').trim()
    || String(lot.code || '').trim()
    || (Number(lot.puramt) || 0) > 0
    || (Number(lot.bilamt) || 0) > 0);
}

/**
 * Turn a client-sent company value into a lots.booking_company_id.
 * '', null, 0, 'own', 'main' → null (own company). Otherwise the id must
 * name an ACTIVE booking company.
 *   → { ok: true, id: number|null } | { ok: false, error }
 */
function resolveCompanyId(db, raw) {
  if (raw === undefined || raw === null) return { ok: true, id: null };
  const s = String(raw).trim().toLowerCase();
  if (s === '' || s === '0' || s === 'own' || s === 'main' || s === 'null') return { ok: true, id: null };
  const id = parseInt(s, 10);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, error: 'Invalid company' };
  const c = db.get('SELECT id, name, active FROM booking_companies WHERE id = ?', [id]);
  if (!c) return { ok: false, error: 'That booking company no longer exists — pick the company again' };
  if (!Number(c.active)) return { ok: false, error: `${c.name} is deactivated — pick another company` };
  return { ok: true, id: c.id };
}

function sameCompany(a, b) {
  const na = a == null ? null : Number(a);
  const nb = b == null ? null : Number(b);
  return na === nb;
}

function mountBookingCompanyRoutes(app, { getDb, requireView, requireViewOrLotEntry, requireUserManage, requireLotWrite, upload }) {
  // Unexpected failures are logged with context and returned as JSON with
  // their message, so the admin sees WHY instead of a bare 500.
  const safe = (label, fn) => (req, res) => {
    try { return fn(req, res); }
    catch (e) {
      console.error(`[booking-companies] ${label} failed:`, e && (e.stack || e.message || e));
      if (!res.headersSent) res.status(500).json({ error: `Could not ${label}: ${(e && e.message) || e}` });
    }
  };

  function clean(body) {
    const b = body || {};
    return {
      name: String(b.name || '').trim(),
      lot_branch: normCode(b.lot_branch != null ? b.lot_branch : b.code),
      gstin: String(b.gstin || '').trim().toUpperCase(),
      contact_name: String(b.contact_name || '').trim(),
      phone: String(b.phone || '').trim(),
      address: String(b.address || '').trim(),
      place: String(b.place || '').trim(),
      pin: String(b.pin || '').trim(),
      state: String(b.state || '').trim().toUpperCase(),
      pan: String(b.pan || '').trim().toUpperCase(),
      email: String(b.email || '').trim(),
      bank_name: String(b.bank_name || '').trim(),
      ifsc: String(b.ifsc || '').trim().toUpperCase(),
      acctnum: String(b.acctnum || '').trim(),
      tally_name: String(b.tally_name || '').trim(),
      tally_prefix: String(b.tally_prefix || '').trim().toUpperCase(),
      // Same identity fields as Settings → Company Details.
      legal_name: String(b.legal_name || '').trim(),
      short_name: String(b.short_name || '').trim(),
      nickname: String(b.nickname || '').trim(),
      is_partnership: (b.is_partnership === true || b.is_partnership === 1 || /^(1|true)$/i.test(String(b.is_partnership || ''))) ? 1 : 0,
      partnership_name: String(b.partnership_name || '').trim(),
      cin: String(b.cin || '').trim().toUpperCase(),
      fssai: String(b.fssai || '').trim(),
      sbl: String(b.sbl || '').trim().toUpperCase(),
      msme: String(b.msme || '').trim().toUpperCase(),
    };
  }
  const FIELDS = ['name', 'lot_branch', 'gstin', 'contact_name', 'phone', 'address',
    'place', 'pin', 'state', 'pan', 'email', 'bank_name', 'ifsc', 'acctnum',
    'tally_name', 'tally_prefix',
    'legal_name', 'short_name', 'nickname', 'is_partnership', 'partnership_name', 'cin', 'fssai', 'sbl', 'msme'];

  function validate(db, c, selfId) {
    if (!c.name) return 'Company name is required';
    if (c.name.length > 100) return 'Company name is too long';
    if (!c.lot_branch) return 'Short code is required';
    if (!/^[A-Z0-9][A-Z0-9 _.-]{0,29}$/.test(c.lot_branch)) {
      return 'Short code: up to 30 letters/digits (spaces, _ . - allowed)';
    }
    const dupCode = db.get(
      'SELECT name FROM booking_companies WHERE UPPER(TRIM(lot_branch)) = ? AND id != ?',
      [c.lot_branch, selfId || 0]
    );
    if (dupCode) return `Short code "${c.lot_branch}" is already used by ${dupCode.name}`;
    const dupName = db.get(
      'SELECT id FROM booking_companies WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ?',
      [c.name, selfId || 0]
    );
    if (dupName) return `A booking company called "${c.name}" already exists`;
    if (c.gstin && !/^[0-9A-Z]{15}$/.test(c.gstin)) return 'GSTIN must be 15 letters/digits';
    if (c.pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(c.pan)) return 'PAN must look like ABCDE1234F';
    if (c.pin && !/^[0-9]{6}$/.test(c.pin)) return 'PIN code must be 6 digits';
    if (c.ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(c.ifsc)) return 'IFSC must look like SBIN0001234';
    if (c.tally_name.length > 100) return 'Tally company name is too long';
    for (const [k, label] of [['legal_name', 'Legal name suffix'], ['short_name', 'Short name'], ['nickname', 'Nickname'],
      ['partnership_name', 'Partnership name / no.'], ['cin', 'CIN'], ['fssai', 'FSSAI no.'], ['sbl', 'SBL no.'], ['msme', 'MSME / Udyam no.']]) {
      if (c[k].length > 100) return `${label} is too long`;
    }
    if (c.tally_prefix && !/^[A-Z0-9][A-Z0-9_.\/-]{0,9}$/.test(c.tally_prefix)) return 'Tally voucher prefix: up to 10 letters/digits (_ . / - allowed)';
    // In the main company's books the company is a seller, grouped by name —
    // it must not share a name with one of the sellers.
    const dupSeller = db.get('SELECT name FROM traders WHERE UPPER(TRIM(name)) = UPPER(?) LIMIT 1', [c.name]);
    if (dupSeller) return `"${c.name}" is already a seller's name — use a different company name`;
    return null;
  }

  // List — everyone who pools lots needs it for the Company picker.
  app.get('/api/booking-companies', requireViewOrLotEntry, safe('load booking companies', (req, res) => {
    const db = getDb();
    // has_logo / logo_at: whether it has its own logo, and when that changed,
    // so the list can show it and refresh it.
    res.json(db.all(`
      SELECT c.*,
        (SELECT COUNT(*) FROM lots l WHERE l.booking_company_id = c.id) AS lot_count
      FROM booking_companies c
      ORDER BY c.active DESC, c.name COLLATE NOCASE`).map(c => {
        const li = logoInfo(c.id);
        return Object.assign(c, { has_logo: li.has, logo_at: li.at });
      }));
  }));

  app.post('/api/booking-companies', requireUserManage, safe('add the booking company', (req, res) => {
    const db = getDb();
    const c = clean(req.body);
    const err = validate(db, c, 0);
    if (err) return res.status(400).json({ error: err });
    const r = db.run(
      `INSERT INTO booking_companies (${FIELDS.join(', ')}, active)
       VALUES (${FIELDS.map(() => '?').join(', ')}, 1)`,
      FIELDS.map(f => c[f])
    );
    res.json({ success: true, company: db.get('SELECT * FROM booking_companies WHERE id = ?', [r.lastInsertRowid]) });
  }));

  app.put('/api/booking-companies/:id', requireUserManage, safe('update the booking company', (req, res) => {
    const db = getDb();
    const id = parseInt(req.params.id, 10);
    const cur = db.get('SELECT * FROM booking_companies WHERE id = ?', [id]);
    if (!cur) return res.status(404).json({ error: 'Booking company not found' });
    const c = clean(Object.assign({}, cur, req.body));
    const err = validate(db, c, id);
    if (err) return res.status(400).json({ error: err });
    const active = (req.body && req.body.active != null) ? (Number(req.body.active) ? 1 : 0) : Number(cur.active);
    db.run(
      `UPDATE booking_companies SET ${FIELDS.map(f => f + ' = ?').join(', ')}, active = ?
        WHERE id = ?`,
      [...FIELDS.map(f => c[f]), active, id]
    );
    res.json({ success: true, company: db.get('SELECT * FROM booking_companies WHERE id = ?', [id]) });
  }));

  app.delete('/api/booking-companies/:id', requireUserManage, safe('delete the booking company', (req, res) => {
    const db = getDb();
    const id = parseInt(req.params.id, 10);
    const cur = db.get('SELECT * FROM booking_companies WHERE id = ?', [id]);
    if (!cur) return res.status(404).json({ error: 'Booking company not found' });
    const lots = db.get('SELECT COUNT(*) AS n FROM lots WHERE booking_company_id = ?', [id]).n;
    if (lots > 0) {
      return res.status(400).json({ error: `${cur.name} has ${lots} lot(s) — deactivate it instead (its lots and totals stay).` });
    }
    db.run('DELETE FROM booking_companies WHERE id = ?', [id]);
    try { fs.unlinkSync(logoPath(id)); } catch (_) {}
    res.json({ success: true });
  }));

  // ── Its logo ─────────────────────────────────────────────────
  // GET …/logo  → { exists, size, mtime } (same shape as the main logo probe)
  // GET …/logo.png → the image (lot-entry users see it beside the picker)
  // POST (multipart "file", PNG/JPG) / DELETE — user managers only.
  const findCo = (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    if (!getDb().get('SELECT id FROM booking_companies WHERE id = ?', [id])) { res.status(404).json({ error: 'Booking company not found' }); return null; }
    return id;
  };
  app.get('/api/booking-companies/:id/logo', requireView || requireViewOrLotEntry, safe('load the logo', (req, res) => {
    const id = findCo(req, res); if (id == null) return;
    try { const st = fs.statSync(logoPath(id)); return res.json({ exists: true, size: st.size, mtime: st.mtime }); }
    catch (_) { return res.json({ exists: false }); }
  }));
  app.get('/api/booking-companies/:id/logo.png', requireViewOrLotEntry, safe('load the logo', (req, res) => {
    const id = findCo(req, res); if (id == null) return;
    const buf = getLogoBytes(id);
    if (!buf) return res.status(404).json({ error: 'No logo' });
    const isJpg = buf[0] === 0xFF && buf[1] === 0xD8;
    res.setHeader('Content-Type', isJpg ? 'image/jpeg' : 'image/png');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(buf);
  }));
  const single = upload ? upload.single('file') : (req, res, next) => next();
  app.post('/api/booking-companies/:id/logo', requireUserManage, single, safe('save the logo', (req, res) => {
    const id = findCo(req, res);
    const drop = () => { try { if (req.file) fs.unlinkSync(req.file.path); } catch (_) {} };
    if (id == null) { drop(); return; }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const ext = String(req.file.originalname || '').split('.').pop().toLowerCase();
    if (!['png', 'jpg', 'jpeg'].includes(ext)) { drop(); return res.status(400).json({ error: 'Only PNG or JPG images allowed' }); }
    fs.mkdirSync(logoDir(), { recursive: true });
    fs.copyFileSync(req.file.path, logoPath(id));
    drop();
    const st = fs.statSync(logoPath(id));
    res.json({ success: true, size: st.size });
  }));
  app.delete('/api/booking-companies/:id/logo', requireUserManage, safe('remove the logo', (req, res) => {
    const id = findCo(req, res); if (id == null) return;
    try { fs.unlinkSync(logoPath(id)); } catch (_) {}
    res.json({ success: true });
  }));

  // Per-company totals for one trade (optionally one branch) — drives the
  // Lots tab's company filter chips. Own company is id null.
  app.get('/api/trades/:id/company-summary', requireViewOrLotEntry, safe('load company totals', (req, res) => {
    const db = getDb();
    const aid = parseInt(req.params.id, 10);
    const branch = String(req.query.branch || '').trim();
    const rows = db.all(
      `SELECT l.booking_company_id AS id,
              bc.name AS name, bc.lot_branch AS code,
              COUNT(*) AS lots,
              COALESCE(SUM(CAST(l.bags AS INTEGER)), 0) AS bags,
              COALESCE(SUM(l.qty), 0) AS qty,
              COALESCE(SUM(l.amount), 0) AS amount,
              COALESCE(SUM(CASE WHEN COALESCE(l.price,0) > 0 THEN 1 ELSE 0 END), 0) AS priced
         FROM lots l
         LEFT JOIN booking_companies bc ON bc.id = l.booking_company_id
        WHERE l.trade_id = ? ${branch ? 'AND l.branch = ?' : ''}
        GROUP BY l.booking_company_id
        ORDER BY (l.booking_company_id IS NOT NULL), bc.name COLLATE NOCASE`,
      branch ? [aid, branch] : [aid]
    );
    res.json({ companies: rows.map(r => Object.assign(r, { qty: Math.round(r.qty * 1000) / 1000, amount: Math.round(r.amount * 100) / 100 })) });
  }));

  // Bulk "Set company" on ticked lots. Lots the main company has already
  // started processing are skipped and reported, never changed.
  app.post('/api/lots/bulk-company', requireLotWrite, safe('set the company', (req, res) => {
    const db = getDb();
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : [])
      .map(n => parseInt(n, 10)).filter(n => n > 0);
    if (!ids.length) return res.status(400).json({ error: 'Tick at least one lot' });
    const r = resolveCompanyId(db, req.body.booking_company_id);
    if (!r.ok) return res.status(400).json({ error: r.error });
    let updated = 0; const skipped = [];
    for (const id of ids) {
      const lot = db.get('SELECT * FROM lots WHERE id = ?', [id]);
      if (!lot) continue;
      if (sameCompany(lot.booking_company_id, r.id)) continue;
      if (lotIsProcessed(lot)) { skipped.push(lot.lot_no); continue; }
      db.run('UPDATE lots SET booking_company_id = ? WHERE id = ?', [r.id, id]);
      updated++;
    }
    res.json({ success: true, updated, skipped });
  }));
}

module.exports = {
  ensureMainLotsView,
  logoPath,
  getLogoBytes,
  normCode,
  lotIsProcessed,
  resolveCompanyId,
  sameCompany,
  mountBookingCompanyRoutes,
};
