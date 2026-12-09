// CrewUp public trial — standalone Node + SQLite server (no npm deps)
// Data lives in crewup.db next to this file. Photos stored as compressed data URLs in DB.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
// Billable hours round to the nearest ROUND_MINUTES (15 min = 0.25h).
// Set to 30 to round per half hour instead.
const ROUND_MINUTES = 15;
const DIR = __dirname;
const DB_PATH = process.env.DB_PATH || path.join(DIR, 'crewup.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS shops(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, color TEXT, agent_rate REAL, worker_rate REAL, active INTEGER DEFAULT 1, company_name TEXT DEFAULT '', company_address TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS shop_rules(shop_id INTEGER PRIMARY KEY, open_weekdays TEXT, close_weekday TEXT, close_sat_phe TEXT, location TEXT, taxi_cap_per_head REAL);
CREATE TABLE IF NOT EXISTS ph_eves(date TEXT PRIMARY KEY, label TEXT);
CREATE TABLE IF NOT EXISTS staff(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, active INTEGER DEFAULT 1, direct_company INTEGER DEFAULT 0, worker_rate_override REAL);
CREATE TABLE IF NOT EXISTS staff_shop_rates(staff_id INTEGER, shop_id INTEGER, worker_rate REAL, PRIMARY KEY(staff_id, shop_id));
CREATE TABLE IF NOT EXISTS pins(role TEXT PRIMARY KEY, salt TEXT, hash TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, role TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS clock_records(id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, shop_id INTEGER, date TEXT, clock_in TEXT, clock_out TEXT, hours REAL, is_15x INTEGER DEFAULT 0, covers_for_id INTEGER, taxi_amount REAL DEFAULT 0, taxi_payer TEXT DEFAULT '', taxi_receipt_no TEXT DEFAULT '', taxi_remark TEXT DEFAULT '', riders TEXT DEFAULT '[]', photo_in TEXT DEFAULT '', photo_out TEXT DEFAULT '', receipt_photo TEXT DEFAULT '', source TEXT DEFAULT 'app', created_at TEXT);
CREATE TABLE IF NOT EXISTS receipt_photos(id INTEGER PRIMARY KEY AUTOINCREMENT, record_id INTEGER, photo TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS shifts(id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, shop_id INTEGER, date TEXT, time_start TEXT, time_end TEXT, covers_for_id INTEGER, created_by TEXT DEFAULT '', status TEXT DEFAULT 'scheduled');
CREATE TABLE IF NOT EXISTS availability(staff_id INTEGER, date TEXT, available INTEGER, PRIMARY KEY(staff_id, date));
CREATE TABLE IF NOT EXISTS leaves(id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, date TEXT, type TEXT, reason TEXT DEFAULT '', created_at TEXT);
CREATE TABLE IF NOT EXISTS cover_requests(id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, shop_id INTEGER, date TEXT, reason TEXT DEFAULT '', status TEXT DEFAULT 'open', cover_staff_id INTEGER, created_at TEXT);
CREATE TABLE IF NOT EXISTS pay_status(month TEXT, staff_id INTEGER, paid INTEGER DEFAULT 0, paid_at TEXT, PRIMARY KEY(month, staff_id));
CREATE TABLE IF NOT EXISTS requirements(shop_id INTEGER, weekday INTEGER, required_count INTEGER, PRIMARY KEY(shop_id, weekday));
CREATE TABLE IF NOT EXISTS req_dates(shop_id INTEGER, date TEXT, required_count INTEGER, PRIMARY KEY(shop_id, date));
CREATE TABLE IF NOT EXISTS special_days(date TEXT PRIMARY KEY, label TEXT);
CREATE TABLE IF NOT EXISTS rate_history(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT, scope_id INTEGER, agent_rate REAL, worker_rate REAL, effective_from TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS activity_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, detail TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS transfers(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, ref_id INTEGER, from_shop_id INTEGER, to_shop_id INTEGER, staff_id INTEGER, date TEXT, created_at TEXT);
`);

function seed() {
  const n = db.prepare('SELECT COUNT(*) c FROM shops').get().c;
  if (n === 0) {
    const ins = db.prepare('INSERT INTO shops(name,color,agent_rate,worker_rate,company_name,company_address) VALUES (?,?,?,?,?,?)');
    ins.run("Bae's", '#0d7a5f', 45, 30, 'Baes Hospitality Pte Ltd', '21 Tanjong Pagar Road #01-04-05');
    ins.run('Milli', '#7a4fd0', 45, 35, 'BNG Hospitality Pte Ltd', '');
    ins.run('Bungalow', '#c47a1a', 45, 35, '', '');
  }
  const ph = db.prepare('INSERT OR IGNORE INTO shops(name,color,agent_rate,worker_rate,active) VALUES (?,?,?,?,0)');
  ph.run('ร้านใหม่ 1', '#888888', 45, 35);
  ph.run('ร้านใหม่ 2', '#888888', 45, 35);
  ph.run('ร้านใหม่ 3', '#888888', 45, 35);
  const m = db.prepare('SELECT COUNT(*) c FROM staff').get().c;
  if (m === 0) {
    const names = ['Ariel','Bell','Celine','Chloe','Gift','Ivy','Janice','Jaslyn','Jay','Jee','KK','Kate','Koiz','Namwan','Natty','Nicha','Nonney','Oil','Pear','Phinya','Ploy','Rene','Scarlett','Venus'];
    const ins = db.prepare('INSERT INTO staff(name,direct_company) VALUES (?,?)');
    for (const nm of names) ins.run(nm, nm === 'Nicha' ? 1 : 0);
  }
}
seed();
// Access control: staff must log in with registered name + mobile number.
// Owner enters each staff member's phone in the owner area; no phone on file = no access.
try { db.exec("ALTER TABLE staff ADD COLUMN phone TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE staff ADD COLUMN paynow TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE staff ADD COLUMN payname TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE staff ADD COLUMN notes TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE staff ADD COLUMN login_code_hash TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE staff ADD COLUMN login_code_salt TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE sessions ADD COLUMN staff_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE sessions ADD COLUMN admin_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE otp_codes ADD COLUMN code TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN transport_mode TEXT DEFAULT 'taxi'"); } catch (e) {}
// GPS captured at clock-in/out (fraud check): lat/lng/accuracy + status
// ('ok' | 'denied' | 'unavailable' | 'timeout' | '' when the old app did not send one).
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_in_lat REAL"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_in_lng REAL"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_in_acc REAL"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_in_status TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_out_lat REAL"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_out_lng REAL"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_out_acc REAL"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN loc_out_status TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN company_transport_at TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN taxi_warning TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE clock_records ADD COLUMN edit_note TEXT DEFAULT ''"); } catch (e) {}
// Bae's shop rules: open Tue-Sat, 11pm-3am Tue-Fri, 11pm-4am Sat & public-holiday eve, Tanjong Pagar.
// Taxi home reimbursed max $20/head with receipt; otherwise company transport 0.5-1h after close.
try {
  const baes = db.prepare("SELECT id FROM shops WHERE name=?").get("Bae's");
  if (baes && !db.prepare('SELECT 1 FROM shop_rules WHERE shop_id=?').get(baes.id)) {
    db.prepare('INSERT INTO shop_rules(shop_id,open_weekdays,close_weekday,close_sat_phe,location,taxi_cap_per_head) VALUES (?,?,?,?,?,?)')
      .run(baes.id, JSON.stringify([2, 3, 4, 5, 6]), '03:00', '04:00', 'Tanjong Pagar', 20);
  }
  // Bae's opened Tue-Sat from 24 Nov 2026 (was Wed-Sat): migrate existing rows.
  if (baes) db.prepare('UPDATE shop_rules SET open_weekdays=? WHERE shop_id=? AND open_weekdays=?').run(JSON.stringify([2, 3, 4, 5, 6]), baes.id, JSON.stringify([3, 4, 5, 6]));
  for (const [d, label] of [['2026-11-07', 'Deepavali eve'], ['2026-12-24', 'Christmas eve'], ['2026-12-31', "New Year's eve"]])
    db.prepare('INSERT OR IGNORE INTO ph_eves(date,label) VALUES (?,?)').run(d, label);
  // Bae's pays 1.5x on 24 & 31 Dec — mark them as special (1.5x) days too, so pay
  // projections and the owner summary count them. 7 Nov stays as-is (PH eve close only).
  for (const d of ['2026-12-24', '2026-12-31'])
    db.prepare('INSERT OR IGNORE INTO special_days(date,label) VALUES (?,?)').run(d, '1.5x (PH eve)');
} catch (e) {}
function isPHEve(date) { return !!db.prepare('SELECT 1 FROM ph_eves WHERE date=?').get(date); }
function baesRule() { const b = db.prepare("SELECT id FROM shops WHERE name=?").get("Bae's"); return b ? db.prepare('SELECT * FROM shop_rules WHERE shop_id=?').get(b.id) : null; }
function baesOpen(date) { const wd = new Date(date + 'T12:00:00').getDay(); return [2, 3, 4, 5, 6].includes(wd); }
function baesClose(date) { const wd = new Date(date + 'T12:00:00').getDay(); return (wd === 6 || isPHEve(date)) ? '04:00' : '03:00'; }
function taxiPerHead(amount, riders) { const heads = 1 + (riders || []).length; return { heads, per_head: +(amount / heads).toFixed(2) }; }
// Taxi receipt photos: up to 5 per shift. The legacy single receipt_photo
// column on clock_records stays for old cached pages; new photos go in
// receipt_photos rows. Re-submits APPEND — they never delete existing rows.
const MAX_RECEIPT_PHOTOS = 5;
function appendReceiptPhotos(recordId, photos) {
  if (!Array.isArray(photos)) return 0;
  const have = db.prepare('SELECT COUNT(*) c FROM receipt_photos WHERE record_id=?').get(recordId).c;
  const room = MAX_RECEIPT_PHOTOS - have;
  if (room <= 0) return 0;
  const ins = db.prepare('INSERT INTO receipt_photos(record_id, photo, created_at) VALUES (?,?,?)');
  let n = 0;
  for (const p of photos.slice(0, MAX_RECEIPT_PHOTOS)) {
    if (n >= room) break;
    if (typeof p !== 'string' || !p) continue;
    ins.run(recordId, p.slice(0, 500000), new Date().toISOString());
    n++;
  }
  return n;
}
function cappedTaxi(rec) {
  // Bae's taxi reimbursement is capped at $20/head (with receipt); excess is not claimable.
  if (rec.transport_mode === 'company') return 0;
  const shop = db.prepare('SELECT name FROM shops WHERE id=?').get(rec.shop_id);
  if (shop && shop.name === "Bae's") {
    const riders = JSON.parse(rec.riders || '[]');
    const { heads } = taxiPerHead(rec.taxi_amount || 0, riders);
    return Math.min(rec.taxi_amount || 0, 20 * heads);
  }
  return rec.taxi_amount || 0;
}
// Migrate a legacy single admin PIN (pins.role='admin') into the admins table.
try {
  const legacy = db.prepare("SELECT * FROM pins WHERE role='admin'").get();
  if (legacy) {
    const n = db.prepare('SELECT COUNT(*) c FROM admins').get().c;
    if (!n) db.prepare("INSERT INTO admins(name,salt,hash,created_at) VALUES ('Admin',?,?,?)").run(legacy.salt, legacy.hash, new Date().toISOString());
    db.prepare("DELETE FROM pins WHERE role='admin'").run();
  }
} catch (e) {}
// Clock times are stored as UTC ISO strings; display them in Singapore time (UTC+8).
function sgtHHMM(iso) { if (!iso) return ''; const d = new Date(new Date(iso).getTime() + 8 * 3600e3); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); }
const TH_M_S = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
function thDateShort(iso) { if (!iso) return ''; const p = String(iso).split('-'); if (p.length < 3) return String(iso); return Number(p[2]) + ' ' + TH_M_S[Number(p[1]) - 1] + ' ' + (Number(p[0]) + 543); }
function normPhone(p) { const d = String(p || '').replace(/\D/g, ''); return d.length > 8 ? d.slice(-8) : d; }
function staffAuth(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!tok) return null;
  const row = db.prepare('SELECT role, staff_id FROM sessions WHERE token=?').get(tok);
  if (!row || row.role !== 'staff' || !row.staff_id) return null;
  const st = db.prepare('SELECT * FROM staff WHERE id=?').get(row.staff_id);
  if (!st || !st.active) return null;
  return st;
}
function requireStaff(req, res) {
  const st = staffAuth(req);
  if (!st) { send(res, 401, { error: 'staff login required — enter your registered name and mobile number' }); return null; }
  return st;
}
// Issue a staff session exactly like a successful login: a session token plus a
// trusted-device token remembered for 30 days. Shared by OTP verify and personal-code login.
function issueStaffSession(st) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions(token,role,staff_id,created_at) VALUES(?,?,?,?)').run(token, 'staff', st.id, new Date().toISOString());
  const deviceToken = crypto.randomBytes(24).toString('hex');
  const devExp = new Date(Date.now() + 30 * 86400e3).toISOString();
  db.prepare('INSERT INTO trusted_devices(device_token,staff_id,expires_at,created_at,last_seen) VALUES (?,?,?,?,?)').run(deviceToken, st.id, devExp, new Date().toISOString(), new Date().toISOString());
  return { token, device_token: deviceToken };
}

const STAFF_NAMES = () => db.prepare('SELECT id,name,active,direct_company FROM staff ORDER BY name').all();
const SHOPS = () => db.prepare('SELECT id,name,color,agent_rate,worker_rate,active,company_name,company_address FROM shops ORDER BY id').all();
function log(actor, action, detail) { db.prepare('INSERT INTO activity_log(actor,action,detail,created_at) VALUES (?,?,?,?)').run(actor, action, detail || '', new Date().toISOString()); }
function hashPin(pin, salt) { return crypto.createHash('sha256').update(salt + ':' + pin).digest('hex'); }
function auth(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!tok) return null;
  const row = db.prepare('SELECT role FROM sessions WHERE token=?').get(tok);
  return row ? row.role : null;
}
function requireRole(req, res, roles) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!tok) { send(res, 401, { error: 'unauthorized' }); return null; }
  const s = db.prepare('SELECT role, admin_id FROM sessions WHERE token=?').get(tok);
  if (!s) { send(res, 401, { error: 'unauthorized' }); return null; }
  if (!roles.includes(s.role)) { send(res, 403, { error: 'forbidden' }); return null; }
  // Admin sessions carry the admin's name so the activity log shows WHO acted.
  if (s.role === 'admin' && s.admin_id) {
    const a = db.prepare('SELECT name, active FROM admins WHERE id=?').get(s.admin_id);
    if (!a || !a.active) { send(res, 403, { error: 'admin deactivated' }); return null; }
    return 'admin:' + a.name;
  }
  return s.role;
}
function send(res, code, obj, headers = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': typeof obj === 'string' ? 'text/html; charset=utf-8' : 'application/json', ...headers });
  res.end(body);
}
function bodyJson(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 8 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  });
}
// --- rates / pay ---
function rateFor(shopId, staffId, date) {
  const shop = db.prepare('SELECT agent_rate,worker_rate FROM shops WHERE id=?').get(shopId);
  let agent = shop ? shop.agent_rate : 45, worker = shop ? shop.worker_rate : 35;
  const rh = db.prepare("SELECT agent_rate,worker_rate FROM rate_history WHERE scope='shop' AND scope_id=? AND effective_from<=? ORDER BY effective_from DESC LIMIT 1").get(shopId, date);
  if (rh) { if (rh.agent_rate != null) agent = rh.agent_rate; if (rh.worker_rate != null) worker = rh.worker_rate; }
  const st = db.prepare('SELECT worker_rate_override FROM staff WHERE id=?').get(staffId);
  if (st && st.worker_rate_override != null) worker = st.worker_rate_override;
  const rh2 = db.prepare("SELECT worker_rate FROM rate_history WHERE scope='staff' AND scope_id=? AND effective_from<=? ORDER BY effective_from DESC LIMIT 1").get(staffId, date);
  if (rh2 && rh2.worker_rate != null) worker = rh2.worker_rate;
  // Most specific wins: a per-person rate for THIS shop overrides everything else.
  const mx = db.prepare('SELECT worker_rate FROM staff_shop_rates WHERE staff_id=? AND shop_id=?').get(staffId, shopId);
  if (mx && mx.worker_rate != null) worker = mx.worker_rate;
  return { agent, worker };
}
function is15x(date) { return !!db.prepare('SELECT 1 FROM special_days WHERE date=?').get(date); }
function calcPay(rec) {
  const r = rateFor(rec.shop_id, rec.staff_id, rec.date);
  const hrs = rec.hours || 0;
  const mult = rec.is_15x ? 1.5 : 1;
  return { workerPay: +(hrs * r.worker * mult).toFixed(2), agentAmount: +(hrs * r.agent * mult).toFixed(2), workerRate: r.worker, agentRate: r.agent, normalHrs: rec.is_15x ? 0 : hrs, hrs15: rec.is_15x ? hrs : 0 };
}
function shiftHours(ts, te) { // 'HH:MM' times, overnight aware
  if (!ts || !te) return null;
  const [h1, m1] = ts.split(':').map(Number), [h2, m2] = te.split(':').map(Number);
  let mins = (h2 * 60 + m2) - (h1 * 60 + m1);
  if (mins <= 0) mins += 24 * 60;
  return +(mins / 60).toFixed(2);
}
function hoursBetween(a, b) {
  const ms = new Date(b) - new Date(a);
  return ms > 0 ? +(ms / 3600000).toFixed(2) : 0;
}
function addDays(dateStr, n) { const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function shiftWindow(shopId, date, staffId) {
  // Scheduled shift window (SGT HH:MM) for this shop+date. Prefer the roster
  // shift row when it exists; otherwise the shop default (Bae's/Milli
  // 23:00-03:00, 23:00-04:00 Sat & public-holiday eve; Bungalow 22:30-03:00).
  const shop = shopName(shopId);
  let start = '23:00', end = baesClose(date);
  if (shop === 'Bungalow') { start = '22:30'; end = '03:00'; }
  if (staffId) {
    const s = db.prepare('SELECT time_start, time_end FROM shifts WHERE staff_id=? AND date=? AND shop_id=?').get(staffId, date, shopId);
    if (s && s.time_start && s.time_end) return { start: s.time_start, end: s.time_end };
  }
  return { start, end };
}
// Shop locations for the clock-in/out fraud check: GPS captured at clock-in
// and clock-out is compared against the shop. Only Bae's has verified
// coordinates (21 Tanjong Pagar Rd, geocoded 2026-11-26); add Milli and
// Bungalow here when their addresses are confirmed.
// Clock-ins farther than SHOP_RADIUS_M from the shop are flagged for the owner.
const SHOP_COORDS = { "Bae's": [1.27948, 103.84412] };
const SHOP_RADIUS_M = 300;
function distM(lat1, lng1, lat2, lng2) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}
function parseLoc(v) {
  // GPS from the phone: {lat, lng, acc} plus a status when unavailable.
  // Invalid values are dropped, never stored; a location is only 'ok' when
  // its coordinates are valid, otherwise the reason is kept ('denied' /
  // 'unavailable' / 'timeout' / 'missing').
  if (!v || typeof v !== 'object') return { lat: null, lng: null, acc: null, status: '' };
  const lat = Number(v.lat), lng = Number(v.lng), acc = Number(v.acc);
  const ok = Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  const status = typeof v.status === 'string' ? v.status.slice(0, 20) : '';
  if (!ok) return { lat: null, lng: null, acc: null, status: ['denied', 'unavailable', 'timeout'].includes(status) ? status : 'missing' };
  return { lat, lng, acc: Number.isFinite(acc) && acc >= 0 ? Math.round(acc) : null, status: 'ok' };
}
function locInfo(r, which) {
  const lat = r['loc_' + which + '_lat'], lng = r['loc_' + which + '_lng'];
  if (lat == null || lng == null) return { status: r['loc_' + which + '_status'] || 'missing' };
  const out = { status: 'ok', lat, lng, acc: r['loc_' + which + '_acc'] || null };
  const c = SHOP_COORDS[shopName(r.shop_id)];
  if (c) { out.dist_m = distM(lat, lng, c[0], c[1]); out.far = out.dist_m > SHOP_RADIUS_M; }
  return out;
}
function clampedHours(inISO, outISO, shopId, date, staffId) {
  // Hours counted = time actually inside the scheduled shift window.
  // Clocking in early or out late no longer inflates a 4h shift; clocking
  // in late still prorates (e.g. 23:40 in -> 3.33h).
  // Billable hours are rounded to the nearest ROUND_MINUTES (15 min = 0.25h)
  // so the numbers stay clean for the shop bills (4, 4.25, 3.75...) instead
  // of odd decimals like 3.94. E.g. in 22:55, out 02:58 -> 3.97h -> 4h.
  // 15 min is fairer than 30 min (max error 7.5 min, not 15) and still
  // keeps a small late penalty: 10 min late (3.83h) rounds to 3.75h, while
  // 30-min rounding would erase it to a full 4h. Change ROUND_MINUTES to 30
  // to round per half hour instead.
  const w = shiftWindow(shopId, date, staffId);
  const ws = new Date(date + 'T' + w.start + ':00+08:00').getTime();
  let we = new Date(date + 'T' + w.end + ':00+08:00').getTime();
  if (we <= ws) we += 24 * 3600e3;
  const a = Math.max(new Date(inISO).getTime(), ws);
  const b = Math.min(new Date(outISO).getTime(), we);
  if (b <= a) return 0;
  const step = ROUND_MINUTES / 60;
  return +(Math.round(((b - a) / 3600000) / step) * step).toFixed(2);
}
function shopName(id) { const s = db.prepare('SELECT name FROM shops WHERE id=?').get(id); return s ? s.name : ''; }
function staffName(id) { const s = db.prepare('SELECT name FROM staff WHERE id=?').get(id); return s ? s.name : ''; }
function monthRange(month) { // 'YYYY-MM'
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`;
  const last = new Date(y, m, 0).getDate();
  const to = `${month}-${String(last).padStart(2, '0')}`;
  return { from, to };
}

// --- security: access lock / revocable public link ---
db.exec(`CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
INSERT OR IGNORE INTO settings(key,value) VALUES('public_access','1');
CREATE TABLE IF NOT EXISTS otp_codes(id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, code_hash TEXT, code TEXT, expires_at TEXT, attempts INTEGER DEFAULT 0, used INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS trusted_devices(device_token TEXT PRIMARY KEY, staff_id INTEGER, expires_at TEXT, created_at TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS code_login_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, created_at TEXT);
CREATE TABLE IF NOT EXISTS admins(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, salt TEXT, hash TEXT, active INTEGER DEFAULT 1, created_at TEXT);
CREATE TABLE IF NOT EXISTS shop_rules(shop_id INTEGER PRIMARY KEY, open_weekdays TEXT, close_weekday TEXT, close_sat_phe TEXT, location TEXT, taxi_cap_per_head REAL);
CREATE TABLE IF NOT EXISTS ph_eves(date TEXT PRIMARY KEY, label TEXT);`);
function publicAccessOn() { const r = db.prepare("SELECT value FROM settings WHERE key='public_access'").get(); return !r || r.value === '1'; }
function csvEscape(v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function csv(rows) { return rows.map(r => r.map(csvEscape).join(',')).join('\n'); }

async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/' || p === '/index.html') { send(res, 200, fs.readFileSync(path.join(DIR, 'index.html'), 'utf8'), { 'Cache-Control': 'no-store' }); return; }
    if (p === '/api/health') { send(res, 200, { ok: true, public_access: publicAccessOn() }); return; }
    if (p === '/api/directory') {
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      // Never return rates/pay, and never return the staff list publicly.
      // Staff log in by typing their own name + phone; the server checks it.
      send(res, 200, { shops: SHOPS().filter(s => s.active).map(s => ({ id: s.id, name: s.name, color: s.color })) });
      return;
    }
    if (p === '/api/staff-list') {
      const st = requireStaff(req, res); if (!st) return;
      send(res, 200, { staff: db.prepare('SELECT id,name FROM staff WHERE active=1 ORDER BY name').all() }); return;
    }
    if (p === '/api/night-crew') {
      // Staff-visible: who clocked in at a given shop on a given date.
      // Names + ids only — no phones, money or photos. Used to build the
      // rider pills when adding taxi for a past shift. Same visibility as
      // the Today board, which already shows staff who worked today.
      const me = requireStaff(req, res); if (!me) return;
      const date = String(u.searchParams.get('date') || '');
      const shopId = Number(u.searchParams.get('shop_id'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !shopId) return send(res, 400, { error: 'date (YYYY-MM-DD) and shop_id required' });
      const crew = db.prepare('SELECT DISTINCT staff_id FROM clock_records WHERE shop_id=? AND date=? AND clock_in IS NOT NULL').all(shopId, date)
        .map(r => { const s = db.prepare('SELECT id,name FROM staff WHERE id=? AND active=1').get(r.staff_id); return s ? { id: s.id, name: s.name } : null; })
        .filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
      send(res, 200, { date, shop_id: shopId, shop: shopName(shopId), crew }); return;
    }
    if (p === '/api/staff-login' && req.method === 'POST') {
      // Step 1 of OTP login: name + registered phone. No real SMS is sent in
      // this trial — the 6-digit code is shown to the OWNER in the owner area
      // (labelled "trial OTP") so the owner can send it to the staff member
      // (e.g. via WhatsApp). The code itself is never returned to the requester.
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const b = await bodyJson(req);
      const name = String(b.name || '').trim().toLowerCase();
      const phone = normPhone(b.phone);
      if (!name || !phone) return send(res, 400, { error: 'name and mobile number required' });
      const st = db.prepare('SELECT * FROM staff WHERE lower(name)=?').get(name);
      if (!st || !st.active || !st.phone || normPhone(st.phone) !== phone) {
        log(name || 'unknown', 'login_failed', 'name/phone did not match registered staff');
        return send(res, 403, { error: 'name or mobile number not registered — ask the owner to add your number' });
      }
      const hourAgo = new Date(Date.now() - 3600e3).toISOString();
      const recent = db.prepare('SELECT COUNT(*) c FROM otp_codes WHERE staff_id=? AND created_at>?').get(st.id, hourAgo).c;
      if (recent >= 5) return send(res, 429, { error: 'too many codes requested — try again later' });
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expires = new Date(Date.now() + 10 * 60e3).toISOString();
      db.prepare('INSERT INTO otp_codes(staff_id,code_hash,code,expires_at,created_at) VALUES (?,?,?,?,?)').run(st.id, crypto.createHash('sha256').update(code).digest('hex'), code, expires, new Date().toISOString());
      log(st.name, 'otp_sent', 'trial OTP issued (owner-visible only), expires in 10 min');
      send(res, 200, { ok: true, step: 'otp', staff_id: st.id, name: st.name, expires_in_seconds: 600, trial_note: 'Trial OTP: no SMS is sent. The owner can see the code in the owner area and send it to you.' }); return;
    }
    if (p === '/api/staff-verify-otp' && req.method === 'POST') {
      // Step 2: staff enters the 6-digit code. On success the device is
      // remembered for 30 days (trusted device token).
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const b = await bodyJson(req);
      const name = String(b.name || '').trim().toLowerCase();
      const phone = normPhone(b.phone);
      const code = String(b.code || '').trim();
      const st = db.prepare('SELECT * FROM staff WHERE lower(name)=?').get(name);
      if (!st || !st.active || !st.phone || normPhone(st.phone) !== phone) return send(res, 403, { error: 'name or mobile number not registered' });
      const row = db.prepare('SELECT * FROM otp_codes WHERE staff_id=? AND used=0 ORDER BY id DESC LIMIT 1').get(st.id);
      if (!row) return send(res, 403, { error: 'no OTP requested — request a code first' });
      if (new Date(row.expires_at) < new Date()) return send(res, 403, { error: 'OTP expired — request a new code' });
      if (row.attempts >= 5) return send(res, 403, { error: 'too many wrong attempts — request a new code' });
      if (crypto.createHash('sha256').update(code).digest('hex') !== row.code_hash) {
        db.prepare('UPDATE otp_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
        log(st.name, 'otp_failed', 'wrong OTP attempt');
        return send(res, 403, { error: 'wrong OTP code' });
      }
      db.prepare('UPDATE otp_codes SET used=1 WHERE id=?').run(row.id);
      const sess = issueStaffSession(st);
      log(st.name, 'otp_verified', 'OTP verified, device remembered for 30 days');
      send(res, 200, { ok: true, token: sess.token, device_token: sess.device_token, staff_id: st.id, name: st.name }); return;
    }
    if (p === '/api/staff-login-code' && req.method === 'POST') {
      // Personal-code login: name + registered phone + the staff member's own
      // 4-digit code (initially the last 4 digits of their phone number; the
      // owner can change it). Same session + 30-day remembered device as OTP.
      // NOTE: /api/staff-login is already OTP step 1, so this is a separate path.
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const b = await bodyJson(req);
      const name = String(b.name || '').trim().toLowerCase();
      const phone = normPhone(b.phone);
      const code = String(b.code || '').trim();
      if (!name || !phone || !code) return send(res, 400, { error: 'กรุณากรอกชื่อ เบอร์มือถือ และรหัสส่วนตัว' });
      const st = db.prepare('SELECT * FROM staff WHERE lower(name)=?').get(name);
      if (!st || !st.active || !st.phone || normPhone(st.phone) !== phone) {
        log(name || 'unknown', 'login_failed', 'name/phone did not match registered staff');
        return send(res, 403, { error: 'name or mobile number not registered — ask the owner to add your number' });
      }
      if (!st.login_code_hash || !st.login_code_salt) return send(res, 400, { error: 'ยังไม่มีรหัสส่วนตัว — ขอให้เจ้าของตั้งรหัสให้ หรือกด "ขอ OTP แทน"' });
      const hourAgo = new Date(Date.now() - 3600e3).toISOString();
      const fails = db.prepare('SELECT COUNT(*) c FROM code_login_attempts WHERE staff_id=? AND created_at>?').get(st.id, hourAgo).c;
      if (fails >= 5) return send(res, 429, { error: 'ใส่รหัสผิดหลายครั้งเกินไป — รอ 1 ชั่วโมง หรือขอ OTP แทน' });
      if (hashPin(code, st.login_code_salt) !== st.login_code_hash) {
        db.prepare('INSERT INTO code_login_attempts(staff_id,created_at) VALUES (?,?)').run(st.id, new Date().toISOString());
        log(st.name, 'code_login_failed', 'wrong personal code attempt');
        return send(res, 401, { error: 'รหัสส่วนตัวไม่ถูกต้อง' });
      }
      db.prepare('DELETE FROM code_login_attempts WHERE staff_id=?').run(st.id);
      const sess = issueStaffSession(st);
      log(st.name, 'code_login', 'personal code login, device remembered for 30 days');
      send(res, 200, { ok: true, token: sess.token, device_token: sess.device_token, staff_id: st.id, name: st.name }); return;
    }
    if (p === '/api/staff-device-login' && req.method === 'POST') {
      // Remembered device: skip OTP if the device token is still valid and
      // the staff member is still active with a registered phone.
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const b = await bodyJson(req);
      const dev = db.prepare('SELECT * FROM trusted_devices WHERE device_token=?').get(b.device_token || '');
      if (!dev || new Date(dev.expires_at) < new Date()) return send(res, 403, { error: 'device not remembered — log in with OTP' });
      const st = db.prepare('SELECT * FROM staff WHERE id=?').get(dev.staff_id);
      if (!st || !st.active || !st.phone) return send(res, 403, { error: 'staff deactivated or phone removed — log in with OTP' });
      db.prepare('UPDATE trusted_devices SET last_seen=? WHERE device_token=?').run(new Date().toISOString(), b.device_token);
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('INSERT INTO sessions(token,role,staff_id,created_at) VALUES(?,?,?,?)').run(token, 'staff', st.id, new Date().toISOString());
      log(st.name, 'app_entry', 'remembered device login');
      send(res, 200, { ok: true, token, staff_id: st.id, name: st.name }); return;
    }
    if (p === '/api/owner/otps') {
      // Owner-only: trial OTP codes so the owner can send them to staff.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const rows = db.prepare('SELECT * FROM otp_codes ORDER BY id DESC LIMIT 50').all();
      send(res, 200, { trial_note: 'TRIAL OTP — no real SMS is sent. Codes below are visible to the owner only; send a code to the staff member yourself (e.g. WhatsApp). Codes expire after 10 minutes.', otps: rows.map(r => ({ id: r.id, staff: staffName(r.staff_id), staff_id: r.staff_id, code: r.code, expires_at: r.expires_at, attempts: r.attempts, used: !!r.used, created_at: r.created_at })) });
      return;
    }
    if (p === '/api/pin-status') { const owner = !!db.prepare("SELECT 1 FROM pins WHERE role='owner'").get(); const admins = db.prepare('SELECT COUNT(*) c FROM admins WHERE active=1').get().c; send(res, 200, { owner, admin: admins > 0, admin_count: admins }); return; }
    if (p === '/api/pin/setup' && req.method === 'POST') {
      const b = await bodyJson(req); const { role, pin, current_pin } = b;
      if (!pin || String(pin).length < 4) return send(res, 400, { error: 'pin must be at least 4 digits' });
      const owner = db.prepare("SELECT * FROM pins WHERE role='owner'").get();
      // --- admins: up to 3 named admins, each with their own PIN (owner sets them) ---
      if (role === 'admin') {
        if (!owner || hashPin(String(current_pin || ''), owner.salt) !== owner.hash) return send(res, 403, { error: 'owner PIN required to set an admin PIN' });
        if (b.name) {
          const active = db.prepare('SELECT COUNT(*) c FROM admins WHERE active=1').get().c;
          if (active >= 3) return send(res, 400, { error: 'max 3 admins' });
          const salt = crypto.randomBytes(8).toString('hex');
          try { db.prepare('INSERT INTO admins(name,salt,hash,created_at) VALUES (?,?,?,?)').run(String(b.name).trim(), salt, hashPin(String(pin), salt), new Date().toISOString()); }
          catch (e) { return send(res, 400, { error: 'admin name already exists' }); }
          log('owner', 'admin_add', 'admin ' + b.name + ' added');
          send(res, 200, { ok: true }); return;
        }
        const a = db.prepare('SELECT * FROM admins WHERE active=1 ORDER BY id LIMIT 1').get();
        if (!a) return send(res, 400, { error: 'no admin yet — add one with a name' });
        const salt = crypto.randomBytes(8).toString('hex');
        db.prepare('UPDATE admins SET salt=?, hash=? WHERE id=?').run(salt, hashPin(String(pin), salt), a.id);
        log('owner', 'pin_change', 'admin ' + a.name + ' PIN changed');
        send(res, 200, { ok: true }); return;
      }
      if (role !== 'owner') return send(res, 400, { error: 'unknown role' });
      const existing = db.prepare('SELECT * FROM pins WHERE role=?').get(role);
      if (existing) {
        if (!owner || hashPin(String(current_pin || ''), owner.salt) !== owner.hash) return send(res, 403, { error: 'current owner PIN required to change a PIN' });
      }
      const salt = crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO pins(role,salt,hash) VALUES(?,?,?) ON CONFLICT(role) DO UPDATE SET salt=excluded.salt, hash=excluded.hash').run(role, salt, hashPin(String(pin), salt));
      log('owner', 'pin_change', role + ' PIN set/changed');
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/pin/verify' && req.method === 'POST') {
      const b = await bodyJson(req); const { role, pin } = b;
      if (role === 'admin') {
        // Admins log in with their own name + PIN; the session records which admin.
        let a = null;
        if (b.name) a = db.prepare('SELECT * FROM admins WHERE lower(name)=? AND active=1').get(String(b.name).trim().toLowerCase());
        if (!a) { const list = db.prepare('SELECT * FROM admins WHERE active=1 ORDER BY id').all(); if (list.length === 1) a = list[0]; }
        if (!a || hashPin(String(pin || ''), a.salt) !== a.hash) { log(b.name || 'unknown', 'pin_failed', 'failed PIN attempt for admin'); return send(res, 403, { error: 'wrong admin name or PIN' }); }
        const token = crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO sessions(token,role,admin_id,created_at) VALUES(?,?,?,?)').run(token, 'admin', a.id, new Date().toISOString());
        log('admin:' + a.name, 'pin_verified', 'admin area entered');
        send(res, 200, { ok: true, token, role: 'admin', admin_name: a.name }); return;
      }
      const row = db.prepare('SELECT * FROM pins WHERE role=?').get(role);
      if (!row || hashPin(String(pin || ''), row.salt) !== row.hash) { log(role || 'unknown', 'pin_failed', 'failed PIN attempt for ' + role); return send(res, 403, { error: 'wrong PIN' }); }
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('INSERT INTO sessions(token,role,created_at) VALUES(?,?,?)').run(token, role, new Date().toISOString());
      log(role, 'pin_verified', role + ' area entered');
      send(res, 200, { ok: true, token, role }); return;
    }
    if (p === '/api/log-entry' && req.method === 'POST') {
      // Staff opening the app / picking their name is logged for the owner.
      const b = await bodyJson(req);
      if (b && b.actor) log(String(b.actor).slice(0, 60), 'app_entry', String(b.action || 'opened app').slice(0, 120));
      send(res, 200, { ok: true }); return;
    }
    // Staff clock-in (public, but blocked if access disabled or staff deactivated)
    if (p === '/api/clock-in' && req.method === 'POST') {
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const me = requireStaff(req, res); if (!me) return;
      const b = await bodyJson(req);
      const ids = (b.staff_ids || (b.staff_id ? [b.staff_id] : [])).map(Number);
      if (!ids.includes(me.id)) return send(res, 403, { error: 'you can only clock in yourself (or a group you are part of)' });
      if (!ids.length || !b.shop_id) return send(res, 400, { error: 'staff and shop required' });
      const shop = db.prepare('SELECT * FROM shops WHERE id=? AND active=1').get(b.shop_id);
      if (!shop) return send(res, 400, { error: 'shop not found' });
      const now = new Date(); const date = now.toISOString().slice(0, 10);
      const locIn = parseLoc(b.loc);
      const out = [];
      for (const sid of ids) {
        const st = db.prepare('SELECT * FROM staff WHERE id=?').get(sid);
        if (!st || !st.active) { out.push({ staff_id: sid, error: 'staff deactivated — cannot clock in' }); continue; }
        const open = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND clock_out IS NULL').get(sid);
        let forgot = null;
        if (open) {
          // Same-day open record = already clocked in tonight: block a duplicate.
          if (open.date === date) { out.push({ staff_id: sid, error: 'already clocked in', record_id: open.id }); continue; }
          // Open record from a PREVIOUS date = forgot to clock out. Allow
          // tonight's clock-in, but warn the staff member and flag the old
          // record for the owner to close.
          forgot = { record_id: open.id, date: open.date, shop: shopName(open.shop_id) };
        }
        const r = db.prepare('INSERT INTO clock_records(staff_id,shop_id,date,clock_in,is_15x,covers_for_id,photo_in,source,created_at,loc_in_lat,loc_in_lng,loc_in_acc,loc_in_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(sid, b.shop_id, date, now.toISOString(), is15x(date) ? 1 : 0, b.covers_for_id || null, (b.photo || '').slice(0, 500000), ids.length > 1 ? 'group' : 'app', now.toISOString(), locIn.lat, locIn.lng, locIn.acc, locIn.status);
        log(st.name, 'clock_in', shopName(b.shop_id) + ' ' + date + (b.covers_for_id ? ' covers ' + staffName(b.covers_for_id) : '') + (forgot ? ' (forgot clock-out ' + forgot.date + ' ' + forgot.shop + ')' : ''));
        const res = { staff_id: sid, record_id: Number(r.lastInsertRowid) };
        if (forgot) res.forgot_clock_out = forgot;
        out.push(res);
      }
      send(res, 200, { ok: true, results: out }); return;
    }
    if (p === '/api/clock-out' && req.method === 'POST') {
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const me = requireStaff(req, res); if (!me) return;
      const b = await bodyJson(req);
      const rec = db.prepare('SELECT * FROM clock_records WHERE id=?').get(b.record_id);
      if (!rec || rec.staff_id !== me.id) return send(res, 403, { error: 'you can only clock out your own shift' });
      if (!rec || rec.clock_out) return send(res, 400, { error: 'record not found or already clocked out' });
      const st = db.prepare('SELECT * FROM staff WHERE id=?').get(rec.staff_id);
      if (!st || !st.active) return send(res, 403, { error: 'staff deactivated' });
      const now = new Date();
      const hrs = clampedHours(rec.clock_in, now.toISOString(), rec.shop_id, rec.date, rec.staff_id);
      const locOut = parseLoc(b.loc);
      // Clock-out must never fail because of taxi: the taxi is saved
      // separately (see /api/clock-record/taxi), so a duplicate-car problem
      // only drops the taxi amount here and warns — the out-time is recorded.
      const warnings = [];
      const simple = !!b.simple;
      const riders = simple ? [] : (b.riders || []);
      const transportMode = simple ? 'taxi' : (b.transport_mode || 'taxi');
      let taxiAmt = simple ? 0 : Number(b.taxi_amount || 0);
      if (transportMode === 'company') taxiAmt = 0;
      // One car, one total, one payer: the full cab fare is entered once, on the
      // payer's own record (reimburse = min(total, $20 x heads) to that payer).
      // Stop the same car being entered a second time by a rider.
      if (!simple && transportMode === 'taxi' && taxiAmt > 0) {
        const tonight = db.prepare("SELECT * FROM clock_records WHERE shop_id=? AND date=? AND clock_out IS NOT NULL AND taxi_amount>0").all(rec.shop_id, rec.date);
        const riderIds = riders.map(Number);
        const paidByOther = tonight.find(r => r.staff_id !== rec.staff_id && JSON.parse(r.riders || '[]').map(Number).includes(rec.staff_id));
        if (paidByOther) { warnings.push(staffName(paidByOther.staff_id) + ' ลงค่าแท็กซี่คืนนี้ไว้แล้ว ($' + paidByOther.taxi_amount + ' ทั้งคัน) — ตอกออกแล้ว ค่าแท็กซี่ของเธอไม่ได้บันทึก'); taxiAmt = 0; }
        else {
          const riderPaid = tonight.find(r => r.staff_id !== rec.staff_id && riderIds.includes(r.staff_id));
          if (riderPaid) { warnings.push(staffName(riderPaid.staff_id) + ' ลงค่าแท็กซี่คืนนี้ไว้แล้ว ($' + riderPaid.taxi_amount + ') — ค่ารถคันเดียวกันลงได้แค่คนจ่ายคนเดียว ตอกออกแล้ว ค่าแท็กซี่ของเธอไม่ได้บันทึก'); taxiAmt = 0; }
        }
      }
      if (!simple && transportMode === 'taxi' && taxiAmt > 0) {
        const rule = baesRule();
        const cap = rule ? rule.taxi_cap_per_head : 20;
        const { heads, per_head } = taxiPerHead(taxiAmt, riders);
        if (per_head > cap) warnings.push(`แท็กซี่ $${per_head}/คน เกินเพดาน $${cap}/คน (${heads} คน) — เบิกได้สูงสุด $${cap * heads}`);
        const hasReceipt = !!b.receipt_photo || (Array.isArray(b.receipt_photos) && b.receipt_photos.some(p => typeof p === 'string' && p));
        if (!b.taxi_receipt_no && !hasReceipt) warnings.push('ต้องมีใบเสร็จถึงจะเบิกค่าแท็กซี่ได้');
      }
      db.prepare('UPDATE clock_records SET clock_out=?, hours=?, taxi_amount=?, taxi_payer=?, taxi_receipt_no=?, taxi_remark=?, riders=?, photo_out=?, receipt_photo=COALESCE(?, receipt_photo), transport_mode=?, company_transport_at=?, taxi_warning=?, loc_out_lat=?, loc_out_lng=?, loc_out_acc=?, loc_out_status=? WHERE id=?')
        .run(now.toISOString(), hrs, taxiAmt, b.taxi_payer || '', b.taxi_receipt_no || '', b.taxi_remark || '', JSON.stringify(riders), (b.photo || '').slice(0, 500000), (typeof b.receipt_photo === 'string' ? b.receipt_photo.slice(0, 500000) : null), transportMode, b.company_transport_at || '', warnings.join('; '), locOut.lat, locOut.lng, locOut.acc, locOut.status, b.record_id);
      appendReceiptPhotos(b.record_id, b.receipt_photos);
      log(st.name, 'clock_out', shopName(rec.shop_id) + ' ' + rec.date + ' ' + hrs + 'h taxi $' + taxiAmt + (transportMode === 'company' ? ' (company transport)' : '') + (warnings.length ? ' WARNING: ' + warnings.join('; ') : ''));
      send(res, 200, { ok: true, hours: hrs, warnings }); return;
    }
    if (p === '/api/clock-record/taxi' && req.method === 'POST') {
      // Save / correct the ride-home taxi for a shift, separately from
      // clocking out. Clock-out itself never depends on this, so a taxi
      // problem can never block anyone from clocking out.
      const me = requireStaff(req, res); if (!me) return;
      const b = await bodyJson(req);
      const rec = db.prepare('SELECT * FROM clock_records WHERE id=?').get(b.record_id);
      if (!rec) return send(res, 400, { error: 'ไม่พบกะนี้' });
      if (rec.staff_id !== me.id) return send(res, 403, { error: 'แก้ค่าแท็กซี่ได้เฉพาะกะของตัวเอง' });
      const riders = b.riders || [];
      const transportMode = b.transport_mode || 'taxi';
      let taxiAmt = Number(b.taxi_amount || 0);
      if (transportMode === 'company') taxiAmt = 0;
      const warnings = [];
      if (transportMode === 'taxi' && taxiAmt > 0) {
        const tonight = db.prepare("SELECT * FROM clock_records WHERE shop_id=? AND date=? AND clock_out IS NOT NULL AND taxi_amount>0").all(rec.shop_id, rec.date);
        const riderIds = riders.map(Number);
        const paidByOther = tonight.find(r => r.staff_id !== rec.staff_id && JSON.parse(r.riders || '[]').map(Number).includes(rec.staff_id));
        if (paidByOther) return send(res, 400, { error: staffName(paidByOther.staff_id) + ' ลงค่าแท็กซี่วันที่ ' + thDateShort(rec.date) + ' ไว้แล้ว ($' + paidByOther.taxi_amount + ' ทั้งคัน) — เธอนั่งมาด้วยกันแล้ว' });
        const riderPaid = tonight.find(r => r.staff_id !== rec.staff_id && riderIds.includes(r.staff_id));
        if (riderPaid) return send(res, 400, { error: staffName(riderPaid.staff_id) + ' ลงค่าแท็กซี่วันที่ ' + thDateShort(rec.date) + ' ไว้แล้ว ($' + riderPaid.taxi_amount + ') — ค่ารถคันเดียวกันลงได้แค่คนจ่ายคนเดียว' });
        const rule = baesRule();
        const cap = rule ? rule.taxi_cap_per_head : 20;
        const { heads, per_head } = taxiPerHead(taxiAmt, riders);
        if (per_head > cap) warnings.push(`แท็กซี่ $${per_head}/คน เกินเพดาน $${cap}/คน (${heads} คน) — เบิกได้สูงสุด $${cap * heads}`);
        const hasReceipt = !!b.receipt_photo || (Array.isArray(b.receipt_photos) && b.receipt_photos.some(p => typeof p === 'string' && p));
        if (!b.taxi_receipt_no && !hasReceipt) warnings.push('ต้องมีใบเสร็จถึงจะเบิกค่าแท็กซี่ได้');
      }
      db.prepare('UPDATE clock_records SET taxi_amount=?, taxi_payer=?, taxi_receipt_no=?, riders=?, receipt_photo=COALESCE(?, receipt_photo), transport_mode=?, company_transport_at=?, taxi_warning=? WHERE id=?')
        .run(taxiAmt, b.taxi_payer || '', b.taxi_receipt_no || '', JSON.stringify(riders), (typeof b.receipt_photo === 'string' ? b.receipt_photo.slice(0, 500000) : null), transportMode, b.company_transport_at || '', warnings.join('; '), b.record_id);
      appendReceiptPhotos(b.record_id, b.receipt_photos);
      const capped = cappedTaxi({ shop_id: rec.shop_id, taxi_amount: taxiAmt, riders: JSON.stringify(riders), transport_mode: transportMode });
      log(me.name, 'taxi_save', shopName(rec.shop_id) + ' ' + rec.date + ' taxi $' + taxiAmt + ' payer ' + (b.taxi_payer || '') + (warnings.length ? ' WARNING: ' + warnings.join('; ') : ''));
      send(res, 200, { ok: true, taxi_amount: taxiAmt, capped, warnings }); return;
    }
    if (p === '/api/my-status') {
      const me = requireStaff(req, res); if (!me) return;
      const sid = Number(u.searchParams.get('staff_id'));
      if (sid !== me.id) return send(res, 403, { error: 'you can only view your own status' });
      const open = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND clock_out IS NULL').get(sid);
      const today = new Date().toISOString().slice(0, 10);
      const shifts = db.prepare('SELECT * FROM shifts WHERE staff_id=? AND date=?').all(sid, today);
      const lc = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND clock_out IS NOT NULL ORDER BY clock_out DESC LIMIT 1').get(sid);
      const lastClosed = lc ? { id: lc.id, shop_id: lc.shop_id, shop: shopName(lc.shop_id), date: lc.date, clock_in: lc.clock_in, clock_out: lc.clock_out, hours: lc.hours, taxi_amount: lc.taxi_amount || 0, taxi_payer: lc.taxi_payer || '', taxi_receipt_no: lc.taxi_receipt_no || '', riders: JSON.parse(lc.riders || '[]'), transport_mode: lc.transport_mode || 'taxi', company_transport_at: lc.company_transport_at || '' } : null;
      send(res, 200, { open: open ? { id: open.id, shop_id: open.shop_id, shop: shopName(open.shop_id), clock_in: open.clock_in, date: open.date } : null, shifts: shifts.map(s => ({ ...s, shop: shopName(s.shop_id), covers_for: s.covers_for_id ? staffName(s.covers_for_id) : null })), last_closed: lastClosed }); return;
    }
    if (p === '/api/owner/agent-hours') {
      // Owner viewing her OWN hours: the owner is Nicha, the staff member flagged
      // direct_company. Same shape as /api/my-hours, owner token only.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const agent = db.prepare('SELECT * FROM staff WHERE direct_company=1 AND active=1').get();
      if (!agent) return send(res, 200, { month, staff: null, total_hours: 0, taxi_total: 0, records: [] });
      const { from, to } = monthRange(month);
      const recs = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND date BETWEEN ? AND ? ORDER BY date').all(agent.id, from, to);
      send(res, 200, { month, staff: agent.name, total_hours: +recs.reduce((a, r) => a + (r.hours || 0), 0).toFixed(2), taxi_total: +recs.reduce((a, r) => a + (r.taxi_amount || 0), 0).toFixed(2), records: recs.map(r => ({ id: r.id, date: r.date, shop: shopName(r.shop_id), clock_in: r.clock_in, clock_out: r.clock_out, hours: r.hours, is_15x: !!r.is_15x, covers_for: r.covers_for_id ? staffName(r.covers_for_id) : null, taxi_amount: r.taxi_amount, taxi_payer: r.taxi_payer, transport_mode: r.transport_mode || 'taxi', taxi_warning: r.taxi_warning || '' })) }); return;
    }
    if (p === '/api/my-hours') {
      const me = requireStaff(req, res); if (!me) return;
      const sid = Number(u.searchParams.get('staff_id')); const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      if (sid !== me.id) return send(res, 403, { error: 'you can only view your own hours' });
      const { from, to } = monthRange(month);
      const recs = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND date BETWEEN ? AND ? ORDER BY date').all(sid, from, to);
      // Receipt-photo counts (legacy single photo + multi-photo rows), one query.
      const recCounts = {};
      if (recs.length) for (const row of db.prepare(`SELECT record_id, COUNT(*) c FROM receipt_photos WHERE record_id IN (${recs.map(() => '?').join(',')}) GROUP BY record_id`).all(...recs.map(r => r.id))) recCounts[row.record_id] = row.c;
      // Staff see hours + own taxi only — never pay or rates.
      send(res, 200, { month, total_hours: +recs.reduce((a, r) => a + (r.hours || 0), 0).toFixed(2), taxi_total: +recs.reduce((a, r) => a + (r.taxi_amount || 0), 0).toFixed(2), records: recs.map(r => ({ id: r.id, date: r.date, shop: shopName(r.shop_id), shop_id: r.shop_id, clock_in: r.clock_in, clock_out: r.clock_out, hours: r.hours, is_15x: !!r.is_15x, covers_for: r.covers_for_id ? staffName(r.covers_for_id) : null, taxi_amount: r.taxi_amount, taxi_payer: r.taxi_payer, taxi_receipt_no: r.taxi_receipt_no || '', riders: JSON.parse(r.riders || '[]'), receipt_photo_count: (r.receipt_photo ? 1 : 0) + (recCounts[r.id] || 0), transport_mode: r.transport_mode || 'taxi', taxi_warning: r.taxi_warning || '' })) }); return;
    }
    if (p === '/api/availability' && req.method === 'POST') {
      if (!publicAccessOn()) return send(res, 403, { error: 'access_disabled' });
      const me = requireStaff(req, res); if (!me) return;
      const b = await bodyJson(req);
      if (Number(b.staff_id) !== me.id) return send(res, 403, { error: 'you can only set your own availability' });
      const st = db.prepare('SELECT * FROM staff WHERE id=?').get(b.staff_id);
      if (!st || !st.active) return send(res, 403, { error: 'staff deactivated' });
      for (const d of (b.dates || [])) db.prepare('INSERT INTO availability(staff_id,date,available) VALUES(?,?,?) ON CONFLICT(staff_id,date) DO UPDATE SET available=excluded.available').run(b.staff_id, d, b.available ? 1 : 0);
      log(st.name, 'availability', (b.dates || []).length + ' dates');
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/owner/availability' && req.method === 'POST') {
      // Owner bulk-loads availability on staff's behalf (e.g. days sent in chat).
      // Body: { marks: [{staff_id, date}] } or { staff_id, dates: [...] } — marks available=1.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      const marks = Array.isArray(b.marks) ? b.marks : (b.staff_id && Array.isArray(b.dates) ? b.dates.map(d => ({ staff_id: b.staff_id, date: d })) : []);
      if (!marks.length) return send(res, 400, { error: 'no availability marks' });
      const up = db.prepare('INSERT INTO availability(staff_id,date,available) VALUES(?,?,1) ON CONFLICT(staff_id,date) DO UPDATE SET available=1');
      let n = 0; const skipped = [];
      for (const m of marks) {
        const sid = Number(m.staff_id); const dt = String(m.date || '');
        if (!sid || !/^\d{4}-\d{2}-\d{2}$/.test(dt)) { skipped.push(m); continue; }
        const st = db.prepare('SELECT id FROM staff WHERE id=?').get(sid);
        if (!st) { skipped.push(m); continue; }
        up.run(sid, dt); n++;
      }
      log('owner', 'availability_bulk', n + ' marks loaded, ' + skipped.length + ' skipped');
      send(res, 200, { ok: true, loaded: n, skipped: skipped.length }); return;
    }
    if (p === '/api/availability') {
      const me = auth(req) ? (staffAuth(req) || null) : null;
      if (!me && !auth(req)) return send(res, 401, { error: 'login required' });
      const from = u.searchParams.get('from') || new Date().toISOString().slice(0, 10);
      const to = u.searchParams.get('to') || from;
      const rows = db.prepare('SELECT staff_id,date FROM availability WHERE available=1 AND date BETWEEN ? AND ?').all(from, to);
      send(res, 200, { rows: rows.map(r => ({ staff_id: r.staff_id, name: staffName(r.staff_id), date: r.date })) }); return;
    }
    // ---- staff leave (วันลา): staff request a day off; that day is removed
    // from their availability automatically. Owner sees leaves with a
    // "needs cover" flag when the person is scheduled that day. ----
    const LEAVE_TYPES = ['ลาป่วย', 'ลากิจ', 'ลาพักร้อน'];
    if (p === '/api/leave' && req.method === 'POST') {
      const me = requireStaff(req, res); if (!me) return;
      const b = await bodyJson(req);
      const type = String(b.type || '');
      const reason = String(b.reason || '').trim().slice(0, 120);
      // Date range: {date_from, date_to}. Old single {date} still works (from = to = date).
      const dateFrom = String(b.date_from || b.date || '');
      const dateTo = String(b.date_to || b.date || '');
      const bad = d => !/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(new Date(d + 'T00:00:00Z'));
      if (bad(dateFrom) || bad(dateTo)) return send(res, 400, { error: 'date required (YYYY-MM-DD)' });
      if (!LEAVE_TYPES.includes(type)) return send(res, 400, { error: 'type must be ลาป่วย, ลากิจ or ลาพักร้อน' });
      const today = new Date().toISOString().slice(0, 10);
      if (dateFrom < today) return send(res, 400, { error: 'ลาวันย้อนหลังไม่ได้ — เลือกวันตั้งแต่วันนี้เป็นต้นไป' });
      if (dateTo < dateFrom) return send(res, 400, { error: 'วันสิ้นสุดต้องไม่ก่อนวันเริ่มต้น' });
      const days = [];
      for (let d = new Date(dateFrom + 'T00:00:00Z'); d <= new Date(dateTo + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
      if (days.length > 31) return send(res, 400, { error: 'ขอลาได้ครั้งละไม่เกิน 31 วัน' });
      const ins = db.prepare('INSERT INTO leaves(staff_id,date,type,reason,created_at) VALUES (?,?,?,?,?)');
      const dupQ = db.prepare('SELECT id FROM leaves WHERE staff_id=? AND date=?');
      const delAv = db.prepare('DELETE FROM availability WHERE staff_id=? AND date=?');
      const now = new Date().toISOString();
      let added = 0, skipped = 0; const ids = [];
      for (const d of days) {
        if (dupQ.get(me.id, d)) { skipped++; continue; }
        ids.push(Number(ins.run(me.id, d, type, reason, now).lastInsertRowid));
        delAv.run(me.id, d);
        added++;
      }
      if (!added) return send(res, 400, { error: 'ขอลาวันนี้ไปแล้ว' });
      const rangeTxt = days.length > 1 ? dateFrom + '–' + dateTo + ' (' + added + ' วัน)' : dateFrom;
      log(me.name, 'leave_request', me.name + ' ขอลา ' + rangeTxt + ' (' + type + ')' + (reason ? ' — ' + reason : '') + (skipped ? ' — ข้าม ' + skipped + ' วันที่ขอลาไปแล้ว' : ''));
      send(res, 200, { ok: true, id: ids.length ? ids[0] : null, ids, added, skipped }); return;
    }
    if (p === '/api/leaves/mine') {
      const me = requireStaff(req, res); if (!me) return;
      const rows = db.prepare('SELECT * FROM leaves WHERE staff_id=? ORDER BY date DESC').all(me.id);
      send(res, 200, { leaves: rows.map(l => ({ id: l.id, date: l.date, type: l.type, reason: l.reason || '', created_at: l.created_at })) }); return;
    }
    if (p.startsWith('/api/leave/') && req.method === 'DELETE') {
      const me = requireStaff(req, res); if (!me) return;
      const id = Number(p.split('/')[3]);
      const lv = db.prepare('SELECT * FROM leaves WHERE id=?').get(id);
      if (!lv) return send(res, 404, { error: 'leave not found' });
      if (lv.staff_id !== me.id) return send(res, 403, { error: 'you can only cancel your own leave' });
      const today = new Date().toISOString().slice(0, 10);
      if (lv.date < today) return send(res, 400, { error: 'ยกเลิกวันลาย้อนหลังไม่ได้' });
      db.prepare('DELETE FROM leaves WHERE id=?').run(id);
      log(me.name, 'leave_cancel', me.name + ' ยกเลิกวันลา ' + lv.date);
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/owner/leaves') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const rows = db.prepare('SELECT * FROM leaves ORDER BY date ASC, staff_id').all();
      send(res, 200, { leaves: rows.map(l => ({ id: l.id, staff_id: l.staff_id, name: staffName(l.staff_id), date: l.date, type: l.type, reason: l.reason || '', created_at: l.created_at, scheduled: !!db.prepare('SELECT 1 FROM shifts WHERE staff_id=? AND date=?').get(l.staff_id, l.date) })) }); return;
    }
    if (p.startsWith('/api/owner/leaves/') && req.method === 'DELETE') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const id = Number(p.split('/')[4]);
      const lv = db.prepare('SELECT * FROM leaves WHERE id=?').get(id);
      if (!lv) return send(res, 404, { error: 'leave not found' });
      db.prepare('DELETE FROM leaves WHERE id=?').run(id);
      log(role, 'leave_delete', 'leave ' + id + ' (' + staffName(lv.staff_id) + ' ' + lv.date + ') removed by owner');
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/schedule') {
      if (!auth(req) && !staffAuth(req)) return send(res, 401, { error: 'login required' });
      const from = u.searchParams.get('from') || new Date().toISOString().slice(0, 10);
      const to = u.searchParams.get('to') || from;
      const rows = db.prepare('SELECT * FROM shifts WHERE date BETWEEN ? AND ? ORDER BY date, shop_id').all(from, to);
      send(res, 200, { shifts: rows.map(s => ({ ...s, staff: staffName(s.staff_id), shop: shopName(s.shop_id), covers_for: s.covers_for_id ? staffName(s.covers_for_id) : null })) }); return;
    }
    if (p === '/api/today-status') {
      if (!auth(req) && !staffAuth(req)) return send(res, 401, { error: 'login required' });
      const isOwner = auth(req) === 'owner';
      const today = new Date().toISOString().slice(0, 10);
      const out = [];
      for (const shop of SHOPS().filter(s => s.active)) {
        const shifts = db.prepare('SELECT * FROM shifts WHERE shop_id=? AND date=? ORDER BY staff_id').all(shop.id, today);
        const recs = db.prepare('SELECT * FROM clock_records WHERE shop_id=? AND date=?').all(shop.id, today);
        const recByStaff = {};
        for (const r of recs) recByStaff[r.staff_id] = r;
        const schedIds = new Set(shifts.map(s => s.staff_id));
        // Taxi amounts are money: owner only, never for admin or staff.
        const taxiOf = r => isOwner ? { taxi_amount: r ? (r.taxi_amount || 0) : 0, taxi_payer: r ? (r.taxi_payer || '') : '' } : {};
        const extra = recs.filter(r => !schedIds.has(r.staff_id)).map(r => ({ staff: staffName(r.staff_id), time_start: sgtHHMM(r.clock_in), time_end: sgtHHMM(r.clock_out), clock_in_time: sgtHHMM(r.clock_in), clock_out_time: sgtHHMM(r.clock_out), clocked_in: !!r.clock_in, clocked_out: !!r.clock_out, covers_for: r.covers_for_id ? staffName(r.covers_for_id) : null, unscheduled: true, ...taxiOf(r) }));
        out.push({ shop_id: shop.id, shop: shop.name,
          scheduled: shifts.map(s => { const r = recByStaff[s.staff_id]; return { staff: staffName(s.staff_id), time_start: s.time_start || '', time_end: s.time_end || '', clock_in_time: r && r.clock_in ? sgtHHMM(r.clock_in) : '', clock_out_time: r && r.clock_out ? sgtHHMM(r.clock_out) : '', clocked_in: !!(r && r.clock_in), clocked_out: !!(r && r.clock_out), covers_for: s.covers_for_id ? staffName(s.covers_for_id) : null, ...taxiOf(r) }; }),
          extra,
          clocked_in_count: recs.filter(r => r.clock_in).length, clocked_out_count: recs.filter(r => r.clock_out).length, scheduled_count: shifts.length });
      }
      send(res, 200, { date: today, shops: out }); return;
    }
    if (p === '/api/replacements') {
      if (!auth(req) && !staffAuth(req)) return send(res, 401, { error: 'login required' });
      const date = u.searchParams.get('date'); const shopId = Number(u.searchParams.get('shop_id'));
      const avail = db.prepare('SELECT staff_id FROM availability WHERE date=? AND available=1').all(date).map(r => r.staff_id);
      const sched = db.prepare('SELECT staff_id FROM shifts WHERE date=? AND shop_id=?').all(date, shopId).map(r => r.staff_id);
      const clocked = db.prepare('SELECT staff_id FROM clock_records WHERE date=?').all(date).map(r => r.staff_id);
      const list = STAFF_NAMES().filter(s => s.active).map(s => ({ id: s.id, name: s.name, available: avail.includes(s.id), scheduled_here: sched.includes(s.id), already_working: clocked.includes(s.id) }))
        .sort((a, b) => (b.available - a.available) || (a.already_working - b.already_working));
      send(res, 200, { date, shop: shopName(shopId), candidates: list }); return;
    }
    // ---- cover requests: staff report they can't work; the OWNER decides the replacement ----
    if (p === '/api/cover-request' && req.method === 'POST') {
      const me = requireStaff(req, res); if (!me) return;
      const b = await bodyJson(req);
      if (!b.date || !b.shop_id) return send(res, 400, { error: 'date and shop required' });
      const dup = db.prepare("SELECT id FROM cover_requests WHERE staff_id=? AND shop_id=? AND date=? AND status='open'").get(me.id, b.shop_id, b.date);
      if (dup) return send(res, 400, { error: 'แจ้งไปแล้ว — คำขอนี้ยังรออยู่' });
      const r = db.prepare('INSERT INTO cover_requests(staff_id,shop_id,date,reason,status,created_at) VALUES (?,?,?,?,\'open\',?)').run(me.id, b.shop_id, b.date, String(b.reason || '').trim(), new Date().toISOString());
      log(me.name, 'cover_request', me.name + ' cannot work ' + shopName(b.shop_id) + ' ' + b.date);
      send(res, 200, { ok: true, id: Number(r.lastInsertRowid) }); return;
    }
    if (p === '/api/cover-requests') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const reqs = db.prepare("SELECT * FROM cover_requests WHERE status='open' ORDER BY date").all();
      const out = reqs.map(rq => {
        const avail = db.prepare('SELECT staff_id FROM availability WHERE date=? AND available=1').all(rq.date).map(x => x.staff_id);
        const clocked = db.prepare('SELECT staff_id FROM clock_records WHERE date=?').all(rq.date).map(x => x.staff_id);
        const sched = db.prepare('SELECT staff_id FROM shifts WHERE date=? AND shop_id=?').all(rq.date, rq.shop_id).map(x => x.staff_id);
        const cands = STAFF_NAMES().filter(s => s.active && s.id !== rq.staff_id).map(s => ({
          id: s.id, name: s.name,
          available: avail.includes(s.id),
          shop_shifts: db.prepare('SELECT COUNT(*) c FROM clock_records WHERE staff_id=? AND shop_id=?').get(s.id, rq.shop_id).c,
          already_working: clocked.includes(s.id),
          scheduled_here: sched.includes(s.id)
        })).sort((a, b) => (b.available - a.available) || (a.already_working - b.already_working) || (b.shop_shifts - a.shop_shifts));
        return { id: rq.id, staff_id: rq.staff_id, name: staffName(rq.staff_id), shop: shopName(rq.shop_id), shop_id: rq.shop_id, date: rq.date, reason: rq.reason, candidates: cands };
      });
      send(res, 200, { requests: out }); return;
    }
    if (p.startsWith('/api/cover-requests/') && req.method === 'POST') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const b = await bodyJson(req);
      const id = Number(p.split('/')[3]);
      const rq = db.prepare('SELECT * FROM cover_requests WHERE id=?').get(id);
      if (!rq) return send(res, 404, { error: 'request not found' });
      if (b.action === 'cancel') {
        db.prepare("UPDATE cover_requests SET status='cancelled' WHERE id=?").run(id);
        log(role, 'cover_cancel', 'cover request ' + id + ' cancelled'); send(res, 200, { ok: true }); return;
      }
      const coverId = Number(b.cover_staff_id);
      const cover = db.prepare('SELECT * FROM staff WHERE id=?').get(coverId);
      if (!cover || !cover.active) return send(res, 400, { error: 'invalid replacement' });
      db.prepare('DELETE FROM shifts WHERE staff_id=? AND shop_id=? AND date=?').run(rq.staff_id, rq.shop_id, rq.date);
      db.prepare('INSERT INTO shifts(staff_id,shop_id,date,time_start,time_end,covers_for_id,created_by) VALUES (?,?,?,?,?,?,?)').run(coverId, rq.shop_id, rq.date, '23:00', baesClose(rq.date), rq.staff_id, role);
      db.prepare("UPDATE cover_requests SET status='assigned', cover_staff_id=? WHERE id=?").run(coverId, id);
      log(role, 'cover_assign', staffName(coverId) + ' covers ' + staffName(rq.staff_id) + ' at ' + shopName(rq.shop_id) + ' ' + rq.date);
      send(res, 200, { ok: true }); return;
    }
    // ---- admin / owner (PIN) ----
    if (p === '/api/owner/shifts' && req.method === 'POST') {
      // Bulk seed scheduled shifts (owner only). Body: {shifts:[{staff,shop,date,time_start,time_end,covers_for,force}]}
      // staff/shop may be a name or an id. Duplicates (same staff+shop+date) are skipped.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      const list = Array.isArray(b.shifts) ? b.shifts : [];
      let inserted = 0, skipped = 0; const errors = [];
      for (const s of list) {
        const staffRow = s.staff_id ? db.prepare('SELECT id FROM staff WHERE id=?').get(Number(s.staff_id)) : db.prepare('SELECT id FROM staff WHERE lower(name)=?').get(String(s.staff || '').trim().toLowerCase());
        const shopRow = s.shop_id ? db.prepare('SELECT * FROM shops WHERE id=?').get(Number(s.shop_id)) : db.prepare('SELECT * FROM shops WHERE lower(name)=?').get(String(s.shop || '').trim().toLowerCase());
        if (!staffRow || !shopRow || !s.date) { errors.push((s.staff || s.staff_id || '?') + ' / ' + (s.shop || s.shop_id || '?') + ' / ' + (s.date || '?') + ': unknown staff, shop or date'); continue; }
        if (db.prepare('SELECT 1 FROM shifts WHERE staff_id=? AND shop_id=? AND date=?').get(staffRow.id, shopRow.id, s.date)) { skipped++; continue; }
        if (shopRow.name === "Bae's" && !baesOpen(s.date) && !s.force) { errors.push(staffName(staffRow.id) + ' ' + shopRow.name + ' ' + s.date + ": Bae's is closed that day"); continue; }
        let ts = s.time_start || '23:00', te = s.time_end || '';
        if (!te) te = shopRow.name === "Bae's" ? baesClose(s.date) : '03:00';
        let covers = null;
        if (s.covers_for) { const c = db.prepare('SELECT id FROM staff WHERE lower(name)=?').get(String(s.covers_for).trim().toLowerCase()); covers = c ? c.id : null; }
        db.prepare('INSERT INTO shifts(staff_id,shop_id,date,time_start,time_end,covers_for_id,created_by) VALUES (?,?,?,?,?,?,?)').run(staffRow.id, shopRow.id, s.date, ts, te, covers, role);
        inserted++;
      }
      send(res, 200, { ok: true, inserted, skipped, errors }); return;
    }
    if (p === '/api/shift' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const b = await bodyJson(req);
      // Bae's is open Tue-Sat only, 11pm-3am (Tue-Fri) / 11pm-4am (Sat & PH eve).
      const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(b.shop_id);
      if (shop && shop.name === "Bae's" && b.date) {
        if (!baesOpen(b.date) && !b.force) return send(res, 400, { error: "Bae's is closed Sun-Mon (open Tue-Sat, Tanjong Pagar)", closed: true });
        if (!b.time_start) b.time_start = '23:00';
        if (!b.time_end) b.time_end = baesClose(b.date);
      }
      const r = db.prepare('INSERT INTO shifts(staff_id,shop_id,date,time_start,time_end,covers_for_id,created_by) VALUES (?,?,?,?,?,?,?)').run(b.staff_id, b.shop_id, b.date, b.time_start || '', b.time_end || '', b.covers_for_id || null, role);
      log(role, 'shift_create', staffName(b.staff_id) + ' ' + shopName(b.shop_id) + ' ' + b.date + (b.covers_for_id ? ' covers ' + staffName(b.covers_for_id) : ''));
      send(res, 200, { ok: true, id: Number(r.lastInsertRowid) }); return;
    }
    if (p.startsWith('/api/shift/') && req.method === 'DELETE') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      db.prepare('DELETE FROM shifts WHERE id=?').run(p.split('/')[3]); log(role, 'shift_delete', 'shift ' + p.split('/')[3]); send(res, 200, { ok: true }); return;
    }
    if (p === '/api/transfer' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const b = await bodyJson(req);
      if (b.kind === 'shift') { const s = db.prepare('SELECT * FROM shifts WHERE id=?').get(b.ref_id); if (!s) return send(res, 400, { error: 'shift not found' }); db.prepare('UPDATE shifts SET shop_id=? WHERE id=?').run(b.new_shop_id, b.ref_id); db.prepare('INSERT INTO transfers(kind,ref_id,from_shop_id,to_shop_id,staff_id,date,created_at) VALUES (?,?,?,?,?,?,?)').run('shift', b.ref_id, s.shop_id, b.new_shop_id, s.staff_id, s.date, new Date().toISOString()); }
      else { const r0 = db.prepare('SELECT * FROM clock_records WHERE id=?').get(b.ref_id); if (!r0) return send(res, 400, { error: 'record not found' }); db.prepare('UPDATE clock_records SET shop_id=? WHERE id=?').run(b.new_shop_id, b.ref_id); db.prepare('INSERT INTO transfers(kind,ref_id,from_shop_id,to_shop_id,staff_id,date,created_at) VALUES (?,?,?,?,?,?,?)').run('clock', b.ref_id, r0.shop_id, b.new_shop_id, r0.staff_id, r0.date, new Date().toISOString()); }
      log(role, 'transfer', 'moved to ' + shopName(b.new_shop_id)); send(res, 200, { ok: true }); return;
    }
    if (p === '/api/backfill' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const b = await bodyJson(req);
      const st = db.prepare('SELECT * FROM staff WHERE id=?').get(b.staff_id);
      if (!st || !st.active) return send(res, 403, { error: 'staff deactivated' });
      // datetime-local sends naive "YYYY-MM-DDTHH:MM" (no zone). The server
      // runs on UTC, so plain new Date() would read it as UTC while the
      // shift window is built in SGT (+08:00) — the overlap would be empty
      // and the record would store 0 hours. Treat naive values as SGT.
      const toSGT = v => {
        if (!v || typeof v !== 'string') return v;
        try {
          if (/Z$|[+-]\d{2}:?\d{2}$/.test(v)) return new Date(v).toISOString();
          const s = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? v + ':00' : v;
          return new Date(s + '+08:00').toISOString();
        } catch (e) { return v; }
      };
      const inISO = toSGT(b.clock_in), outISO = toSGT(b.clock_out);
      const hrs = clampedHours(inISO, outISO, b.shop_id, b.date, b.staff_id);
      const r = db.prepare('INSERT INTO clock_records(staff_id,shop_id,date,clock_in,clock_out,hours,is_15x,covers_for_id,taxi_amount,taxi_payer,taxi_receipt_no,taxi_remark,riders,source,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(b.staff_id, b.shop_id, b.date, inISO, outISO, hrs, is15x(b.date) ? 1 : 0, b.covers_for_id || null, Number(b.taxi_amount || 0), b.taxi_payer || '', b.taxi_receipt_no || '', b.taxi_remark || '', JSON.stringify(b.riders || []), 'backfill', new Date().toISOString());
      log(role, 'backfill', st.name + ' ' + shopName(b.shop_id) + ' ' + b.date + ' ' + hrs + 'h');
      send(res, 200, { ok: true, id: Number(r.lastInsertRowid), hours: hrs }); return;
    }
    if (p === '/api/clock-record/edit' && req.method === 'POST') {
      // Owner only: correct a clock record's times (late for a good reason, forgot
      // to clock in on arrival, etc.). Updates the SAME record — never inserts a
      // second one, so hours can't double-count. Reason is required and logged.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      const reason = String(b.reason || '').trim();
      if (!reason) return send(res, 400, { error: 'ใส่เหตุผลที่แก้ไขด้วย' });
      const r0 = db.prepare('SELECT * FROM clock_records WHERE id=?').get(b.record_id);
      if (!r0) return send(res, 400, { error: 'record not found' });
      const hhmm = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || ''));
      // Times are Singapore HH:MM. The shift evening belongs to the record's
      // date, the early morning (00:00-11:59) to the next day — so 23:00 is
      // the evening of r0.date and 03:00 the morning after. Out rolls to
      // next day when needed.
      const toISO = t => { const h = Number(String(t).split(':')[0]); const day = h >= 12 ? r0.date : addDays(r0.date, 1); return new Date(day + 'T' + t + ':00+08:00'); };
      const fmt = iso => { if (!iso) return '-'; const d = new Date(new Date(iso).getTime() + 8 * 3600e3); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
      let inISO = r0.clock_in, outISO = r0.clock_out;
      if (b.clock_in !== undefined && b.clock_in !== null && b.clock_in !== '') { if (!hhmm(b.clock_in)) return send(res, 400, { error: 'เวลาเข้าไม่ถูก (HH:MM)' }); inISO = toISO(b.clock_in).toISOString(); }
      if (b.clock_out !== undefined && b.clock_out !== null && b.clock_out !== '') { if (!hhmm(b.clock_out)) return send(res, 400, { error: 'เวลาออกไม่ถูก (HH:MM)' }); outISO = toISO(b.clock_out).toISOString(); if (inISO && new Date(outISO) <= new Date(inISO)) outISO = new Date(new Date(outISO).getTime() + 24 * 3600e3).toISOString(); }
      if (inISO && outISO && new Date(outISO) <= new Date(inISO)) return send(res, 400, { error: 'เวลาออกต้องหลังเวลาเข้า' });
      if (inISO && outISO && new Date(outISO) - new Date(inISO) > 16 * 3600e3) return send(res, 400, { error: 'กะยาวเกิน 16 ชม. — เช็กเวลาอีกที' });
      const hrs = (inISO && outISO) ? clampedHours(inISO, outISO, r0.shop_id, r0.date, r0.staff_id) : r0.hours;
      db.prepare('UPDATE clock_records SET clock_in=?, clock_out=?, hours=?, edit_note=? WHERE id=?').run(inISO, outISO, hrs, reason, b.record_id);
      log(role, 'edit_clock', staffName(r0.staff_id) + ' ' + shopName(r0.shop_id) + ' ' + r0.date + ' ' + fmt(r0.clock_in) + '-' + fmt(r0.clock_out) + ' → ' + fmt(inISO) + '-' + fmt(outISO) + ' (' + reason + ')');
      send(res, 200, { ok: true, hours: hrs }); return;
    }
    if (p.startsWith('/api/clock-record/') && req.method === 'DELETE') {
      // Owner only: delete one clock record (e.g. a 0-hour duplicate from an
      // accidental clock-in). Logged so the deletion is traceable.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const id = Number(p.split('/')[3]);
      const r0 = db.prepare('SELECT * FROM clock_records WHERE id=?').get(id);
      if (!r0) return send(res, 404, { error: 'record not found' });
      db.prepare('DELETE FROM clock_records WHERE id=?').run(id);
      log(role, 'delete_clock', staffName(r0.staff_id) + ' ' + shopName(r0.shop_id) + ' ' + r0.date + ' ' + (r0.hours || 0) + 'h, taxi $' + (r0.taxi_amount || 0) + ' deleted');
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/requirement' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const b = await bodyJson(req);
      if (b.date) db.prepare('INSERT INTO req_dates(shop_id,date,required_count) VALUES(?,?,?) ON CONFLICT(shop_id,date) DO UPDATE SET required_count=excluded.required_count').run(b.shop_id, b.date, b.count);
      else db.prepare('INSERT INTO requirements(shop_id,weekday,required_count) VALUES(?,?,?) ON CONFLICT(shop_id,weekday) DO UPDATE SET required_count=excluded.required_count').run(b.shop_id, b.weekday, b.count);
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/requirements') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const sid = Number(u.searchParams.get('shop_id') || 0);
      const from = u.searchParams.get('from') || '', to = u.searchParams.get('to') || '';
      const weekly = db.prepare('SELECT weekday, required_count FROM requirements WHERE shop_id=?').all(sid);
      const dates = (from && to) ? db.prepare('SELECT date, required_count FROM req_dates WHERE shop_id=? AND date BETWEEN ? AND ?').all(sid, from, to) : [];
      send(res, 200, { weekly, dates }); return;
    }
    if (p === '/api/staff-names') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      send(res, 200, { staff: db.prepare('SELECT id, name, direct_company FROM staff WHERE active=1 ORDER BY name').all() }); return;
    }
    if (p === '/api/alerts') {
      const role = requireRole(req, res, ['owner', 'admin']); if (!role) return;
      const from = u.searchParams.get('from') || new Date().toISOString().slice(0, 10);
      const to = u.searchParams.get('to') || from;
      const alerts = [];
      for (let d = new Date(from); d <= new Date(to); d.setDate(d.getDate() + 1)) {
        const date = d.toISOString().slice(0, 10); const wd = d.getDay();
        for (const shop of SHOPS().filter(s => s.active)) {
          const ov = db.prepare('SELECT required_count FROM req_dates WHERE shop_id=? AND date=?').get(shop.id, date);
          const rw = db.prepare('SELECT required_count FROM requirements WHERE shop_id=? AND weekday=?').get(shop.id, wd);
          const req = ov ? ov.required_count : (rw ? rw.required_count : null);
          if (req == null) continue;
          const n = db.prepare('SELECT COUNT(*) c FROM shifts WHERE shop_id=? AND date=?').get(shop.id, date).c;
          if (n < req) alerts.push({ date, shop: shop.name, shop_id: shop.id, required: req, scheduled: n, short_by: req - n });
        }
      }
      send(res, 200, { alerts }); return;
    }
    // ---- owner only (money) ----
    // ---- projected monthly budget from the SCHEDULED roster (owner only; money) ----
    if (p === '/api/roster-summary') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const { from, to } = monthRange(month);
      const shifts = db.prepare('SELECT * FROM shifts WHERE date BETWEEN ? AND ? ORDER BY date').all(from, to);
      const perShop = {};
      for (const shop of SHOPS()) perShop[shop.id] = { shop: shop.name, shifts: 0, hours: 0, agent_total: 0, worker_pay: 0, margin: 0 };
      for (const s of shifts) {
        const wd = new Date(s.date + 'T00:00:00').getDay();
        const hrs = shiftHours(s.time_start, s.time_end) ?? (wd === 6 ? 5 : 4);
        const pay = calcPay({ shop_id: s.shop_id, staff_id: s.staff_id, date: s.date, hours: hrs, is_15x: is15x(s.date) ? 1 : 0 });
        const ps = perShop[s.shop_id]; if (!ps) continue;
        ps.shifts++; ps.hours += hrs; ps.agent_total += pay.agentAmount; ps.worker_pay += pay.workerPay;
      }
      const tot = { shifts: 0, hours: 0, agent_total: 0, worker_pay: 0, margin: 0 };
      for (const ps of Object.values(perShop)) { ps.hours = +ps.hours.toFixed(2); ps.agent_total = +ps.agent_total.toFixed(2); ps.worker_pay = +ps.worker_pay.toFixed(2); ps.margin = +(ps.agent_total - ps.worker_pay).toFixed(2); tot.shifts += ps.shifts; tot.hours += ps.hours; tot.agent_total += ps.agent_total; tot.worker_pay += ps.worker_pay; }
      tot.margin = +(tot.agent_total - tot.worker_pay).toFixed(2); tot.hours = +tot.hours.toFixed(2); tot.agent_total = +tot.agent_total.toFixed(2); tot.worker_pay = +tot.worker_pay.toFixed(2);
      send(res, 200, { month, per_shop: Object.values(perShop), total: tot }); return;
    }
    if (p === '/api/staff' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req); if (!b.name) return send(res, 400, { error: 'name required' });
      try {
        const r = db.prepare('INSERT INTO staff(name,direct_company) VALUES (?,?)').run(b.name.trim(), b.direct_company ? 1 : 0);
        if (b.phone) db.prepare('UPDATE staff SET phone=? WHERE id=?').run(String(b.phone).trim(), Number(r.lastInsertRowid));
        log('owner', 'staff_add', b.name); send(res, 200, { ok: true, id: Number(r.lastInsertRowid) }); return;
      } catch (e) { return send(res, 400, { error: 'มีชื่อนี้อยู่แล้ว — ชื่อพนักงานซ้ำกันไม่ได้' }); }
    }
    if (p.startsWith('/api/staff/') && req.method === 'PATCH') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req); const id = Number(p.split('/')[3]);
      if (b.name) {
        // Rename: names must stay unique (case-insensitive) because staff log
        // in by name. Taxi payer is stored as a name, so rename it too —
        // otherwise old taxi reimbursements would stop crediting this person.
        const newName = b.name.trim();
        if (!newName) return send(res, 400, { error: 'name required' });
        const clash = db.prepare('SELECT id FROM staff WHERE lower(name)=? AND id<>?').get(newName.toLowerCase(), id);
        if (clash) return send(res, 400, { error: 'มีชื่อนี้อยู่แล้ว — ชื่อพนักงานซ้ำกันไม่ได้' });
        const cur = db.prepare('SELECT name FROM staff WHERE id=?').get(id);
        if (cur) db.prepare('UPDATE clock_records SET taxi_payer=? WHERE taxi_payer=?').run(newName, cur.name);
        db.prepare('UPDATE staff SET name=? WHERE id=?').run(newName, id);
        if (cur) log('owner', 'staff_rename', cur.name + ' → ' + newName);
      }
      if (b.phone !== undefined) db.prepare('UPDATE staff SET phone=? WHERE id=?').run(String(b.phone || '').trim(), id);
      if (b.paynow !== undefined) db.prepare('UPDATE staff SET paynow=? WHERE id=?').run(String(b.paynow || '').trim(), id);
      if (b.payname !== undefined) db.prepare('UPDATE staff SET payname=? WHERE id=?').run(String(b.payname || '').trim(), id);
      if (b.notes !== undefined) db.prepare('UPDATE staff SET notes=? WHERE id=?').run(String(b.notes || '').trim(), id);
      if (b.active !== undefined) db.prepare('UPDATE staff SET active=? WHERE id=?').run(b.active ? 1 : 0, id);
      if (b.direct_company !== undefined) db.prepare('UPDATE staff SET direct_company=? WHERE id=?').run(b.direct_company ? 1 : 0, id);
      if (b.worker_rate_override !== undefined) db.prepare('UPDATE staff SET worker_rate_override=? WHERE id=?').run(b.worker_rate_override, id);
      if (b.login_code !== undefined) {
        const code = String(b.login_code).trim();
        if (!/^\d{4,8}$/.test(code)) return send(res, 400, { error: 'login code must be 4–8 digits' });
        const salt = crypto.randomBytes(8).toString('hex');
        db.prepare('UPDATE staff SET login_code_hash=?, login_code_salt=? WHERE id=?').run(hashPin(code, salt), salt, id);
      }
      // Never log the code itself — only that it was changed.
      const { login_code: _lc, ...safeBody } = b;
      log('owner', 'staff_update', 'staff ' + id + ' ' + JSON.stringify(safeBody) + (b.login_code !== undefined ? ' login_code_changed' : ''));
      send(res, 200, { ok: true }); return;
    }
    if (p.startsWith('/api/staff/') && req.method === 'DELETE') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const id = Number(p.split('/')[3]);
      const worked = db.prepare('SELECT COUNT(*) c FROM clock_records WHERE staff_id=?').get(id).c;
      if (worked > 0) return send(res, 400, { error: 'คนนี้มีประวัติชั่วโมงทำงานแล้ว ลบไม่ได้ — ให้กด Deactivate แทน ประวัติเงินจะได้ไม่หาย' });
      db.prepare('DELETE FROM availability WHERE staff_id=?').run(id);
      db.prepare('DELETE FROM shifts WHERE staff_id=?').run(id);
      db.prepare('DELETE FROM staff WHERE id=?').run(id);
      log('owner', 'staff_delete', 'staff ' + id + ' deleted');
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/owner/admins' && req.method === 'GET') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      send(res, 200, { admins: db.prepare('SELECT id,name,active,created_at FROM admins ORDER BY id').all(), max: 3 }); return;
    }
    if (p === '/api/owner/admins' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      if (!b.name || !b.pin || String(b.pin).length < 4) return send(res, 400, { error: 'admin name and a PIN of 4+ digits are required' });
      const active = db.prepare('SELECT COUNT(*) c FROM admins WHERE active=1').get().c;
      if (active >= 3) return send(res, 400, { error: 'max 3 admins' });
      const salt = crypto.randomBytes(8).toString('hex');
      try { const r = db.prepare('INSERT INTO admins(name,salt,hash,created_at) VALUES (?,?,?,?)').run(String(b.name).trim(), salt, hashPin(String(b.pin), salt), new Date().toISOString()); log('owner', 'admin_add', 'admin ' + b.name + ' added'); send(res, 200, { ok: true, id: Number(r.lastInsertRowid) }); }
      catch (e) { send(res, 400, { error: 'admin name already exists' }); }
      return;
    }
    if (p.startsWith('/api/owner/admins/') && req.method === 'PATCH') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req); const id = Number(p.split('/')[4]);
      const a = db.prepare('SELECT * FROM admins WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'admin not found' });
      if (b.name) db.prepare('UPDATE admins SET name=? WHERE id=?').run(String(b.name).trim(), id);
      if (b.pin) { if (String(b.pin).length < 4) return send(res, 400, { error: 'pin must be at least 4 digits' }); const salt = crypto.randomBytes(8).toString('hex'); db.prepare('UPDATE admins SET salt=?, hash=? WHERE id=?').run(salt, hashPin(String(b.pin), salt), id); }
      if (b.active !== undefined) db.prepare('UPDATE admins SET active=? WHERE id=?').run(b.active ? 1 : 0, id);
      log('owner', 'admin_update', 'admin ' + a.name + ' updated ' + JSON.stringify({ name: b.name, pin_changed: !!b.pin, active: b.active }));
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/owner/staff') { const role = requireRole(req, res, ['owner']); if (!role) return; const staff = db.prepare("SELECT id,name,active,direct_company,phone,paynow,payname,notes,worker_rate_override, (CASE WHEN login_code_hash IS NOT NULL AND login_code_hash != '' THEN 1 ELSE 0 END) AS has_login_code FROM staff ORDER BY name").all().map(s => ({ ...s, has_login_code: !!s.has_login_code })); send(res, 200, { staff, shops: SHOPS(), rates: db.prepare('SELECT staff_id, shop_id, worker_rate FROM staff_shop_rates').all() }); return; }
    if (p === '/api/owner/staff-shop-rates' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      const sid = Number(b.staff_id); if (!sid || !Array.isArray(b.rates)) return send(res, 400, { error: 'staff_id and rates required' });
      const st = db.prepare('SELECT id FROM staff WHERE id=?').get(sid); if (!st) return send(res, 400, { error: 'staff not found' });
      db.prepare('DELETE FROM staff_shop_rates WHERE staff_id=?').run(sid);
      const ins = db.prepare('INSERT INTO staff_shop_rates(staff_id,shop_id,worker_rate) VALUES (?,?,?)');
      for (const r of b.rates) { const w = Number(r.worker_rate); if (r.shop_id && !isNaN(w) && w > 0) ins.run(sid, Number(r.shop_id), w); }
      log('owner', 'staff_shop_rates', staffName(sid) + ' per-shop rates saved'); send(res, 200, { ok: true }); return;
    }
    if (p === '/api/shop' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const active = db.prepare('SELECT COUNT(*) c FROM shops WHERE active=1').get().c;
      if (active >= 8) return send(res, 400, { error: 'max 8 shops' });
      const b = await bodyJson(req);
      const r = db.prepare('INSERT INTO shops(name,color,agent_rate,worker_rate,company_name,company_address) VALUES (?,?,?,?,?,?)').run(b.name, b.color || '#333', Number(b.agent_rate || 45), Number(b.worker_rate || 35), b.company_name || '', b.company_address || '');
      log('owner', 'shop_add', b.name); send(res, 200, { ok: true, id: Number(r.lastInsertRowid) }); return;
    }
    if (p.startsWith('/api/shop/') && req.method === 'PATCH') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req); const id = Number(p.split('/')[3]);
      const cur = db.prepare('SELECT * FROM shops WHERE id=?').get(id); if (!cur) return send(res, 404, { error: 'not found' });
      db.prepare('UPDATE shops SET name=?,color=?,agent_rate=?,worker_rate=?,company_name=?,company_address=?,active=? WHERE id=?').run(b.name ?? cur.name, b.color ?? cur.color, b.agent_rate ?? cur.agent_rate, b.worker_rate ?? cur.worker_rate, b.company_name ?? cur.company_name, b.company_address ?? cur.company_address, b.active !== undefined ? (b.active ? 1 : 0) : cur.active, id);
      log('owner', 'shop_update', 'shop ' + id); send(res, 200, { ok: true }); return;
    }
    if (p === '/api/rate' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      if (b.agent_rate != null && (b.agent_rate < 35 || b.agent_rate > 45)) return send(res, 400, { error: 'agent rate must be 35-45' });
      if (b.worker_rate != null && (b.worker_rate < 25 || b.worker_rate > 45)) return send(res, 400, { error: 'worker rate must be 25-45' });
      db.prepare('INSERT INTO rate_history(scope,scope_id,agent_rate,worker_rate,effective_from,created_at) VALUES (?,?,?,?,?,?)').run(b.scope, b.scope_id, b.agent_rate ?? null, b.worker_rate ?? null, b.effective_from, new Date().toISOString());
      log('owner', 'rate_change', b.scope + ' ' + b.scope_id + ' from ' + b.effective_from + ' agent ' + b.agent_rate + ' worker ' + b.worker_rate);
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/rates') { const role = requireRole(req, res, ['owner']); if (!role) return; send(res, 200, { shops: SHOPS(), history: db.prepare('SELECT * FROM rate_history ORDER BY effective_from DESC LIMIT 100').all() }); return; }
    if (p === '/api/special-day' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      db.prepare('INSERT OR REPLACE INTO special_days(date,label) VALUES (?,?)').run(b.date, b.label || '1.5x');
      log('owner', 'special_day', b.date); send(res, 200, { ok: true }); return;
    }
    if (p === '/api/shop-rules') {
      if (!auth(req) && !staffAuth(req)) return send(res, 401, { error: 'login required' });
      const rules = db.prepare('SELECT * FROM shop_rules').all().map(r => ({ shop_id: r.shop_id, shop: shopName(r.shop_id), open_weekdays: JSON.parse(r.open_weekdays || '[]'), close_weekday: r.close_weekday, close_sat_phe: r.close_sat_phe, location: r.location, taxi_cap_per_head: r.taxi_cap_per_head }));
      send(res, 200, { rules, ph_eves: db.prepare('SELECT * FROM ph_eves ORDER BY date').all(), baes_hours: "Bae's: Tue-Sat, 11pm-3am Tue-Fri, 11pm-4am Sat & public-holiday eve, Tanjong Pagar. Taxi home max $20/head with receipt, otherwise company transport 0.5-1h after close." }); return;
    }
    if (p === '/api/ph-eve' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      db.prepare('INSERT OR REPLACE INTO ph_eves(date,label) VALUES (?,?)').run(b.date, b.label || 'public holiday eve');
      log('owner', 'ph_eve', b.date + ' set as public-holiday eve (Bae\'s closes 4am)');
      send(res, 200, { ok: true }); return;
    }
    // ---- pay status: owner marks each staff member paid per month ----
    if (p === '/api/owner/pay-status' && req.method === 'POST') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      if (!b.month || !b.staff_id) return send(res, 400, { error: 'month and staff_id required' });
      db.prepare('INSERT INTO pay_status(month,staff_id,paid,paid_at) VALUES (?,?,?,?) ON CONFLICT(month,staff_id) DO UPDATE SET paid=excluded.paid, paid_at=excluded.paid_at').run(b.month, b.staff_id, b.paid ? 1 : 0, b.paid ? new Date().toISOString() : null);
      log('owner', 'pay_status', staffName(b.staff_id) + ' ' + b.month + ' paid=' + (b.paid ? 1 : 0));
      send(res, 200, { ok: true }); return;
    }
    if (p === '/api/owner/records') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const staffId = Number(u.searchParams.get('staff_id'));
      if (!staffId) return send(res, 400, { error: 'staff_id required' });
      const { from, to } = monthRange(month);
      const recs = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND date BETWEEN ? AND ? ORDER BY date').all(staffId, from, to);
      const recCounts = {};
      if (recs.length) for (const row of db.prepare(`SELECT record_id, COUNT(*) c FROM receipt_photos WHERE record_id IN (${recs.map(() => '?').join(',')}) GROUP BY record_id`).all(...recs.map(r => r.id))) recCounts[row.record_id] = row.c;
      send(res, 200, { month, staff: staffName(staffId), records: recs.map(r => ({ id: r.id, date: r.date, shop: shopName(r.shop_id), clock_in: r.clock_in, clock_out: r.clock_out, hours: r.hours, source: r.source, edit_note: r.edit_note || '', has_photo_in: !!r.photo_in, has_photo_out: !!r.photo_out, has_receipt_photo: !!r.receipt_photo || (recCounts[r.id] || 0) > 0, receipt_photo_count: (r.receipt_photo ? 1 : 0) + (recCounts[r.id] || 0), loc_in: locInfo(r, 'in'), loc_out: locInfo(r, 'out') })) }); return;
    }
    if (p === '/api/owner/record-photo') {
      // Owner only: fetch stored photos for a record — clock-in, clock-out
      // or taxi receipt. Clock-in/out return one photo each; receipt
      // returns ALL receipt photos (legacy single photo first, then the
      // multi-photo rows in id order), with `photo` kept as the first one
      // for backward compatibility.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const id = Number(u.searchParams.get('id'));
      const which = u.searchParams.get('which') || 'in';
      const r = db.prepare('SELECT photo_in, photo_out, receipt_photo FROM clock_records WHERE id=?').get(id);
      if (!r) return send(res, 404, { error: 'record not found' });
      if (which === 'receipt') {
        const photos = [];
        if (r.receipt_photo) photos.push(r.receipt_photo);
        for (const row of db.prepare('SELECT photo FROM receipt_photos WHERE record_id=? ORDER BY id').all(id)) if (row.photo) photos.push(row.photo);
        send(res, 200, { photo: photos[0] || '', photos }); return;
      }
      const photo = which === 'out' ? r.photo_out : r.photo_in;
      send(res, 200, { photo: photo || '' }); return;
    }
    if (p === '/api/owner/summary') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const { from, to } = monthRange(month);
      const recs = db.prepare('SELECT * FROM clock_records WHERE date BETWEEN ? AND ? AND clock_out IS NOT NULL ORDER BY date').all(from, to);
      const staffInfo = {}; for (const st of db.prepare('SELECT id,paynow,payname FROM staff').all()) staffInfo[st.id] = { paynow: st.paynow || '', payname: st.payname || '' };
      const perStaff = {}, perShop = {};
      const nameToId = {}; for (const st of db.prepare('SELECT id, name FROM staff').all()) nameToId[st.name] = st.id;
      const ensureStaff = id => perStaff[id] = perStaff[id] || { staff_id: id, name: staffName(id), paynow: (staffInfo[id] || {}).paynow || '', payname: (staffInfo[id] || {}).payname || '', hours: 0, worker_pay: 0, agent_total: 0, taxi: 0, taxi_reimburse: 0, by_shop: {} };
      for (const shop of SHOPS()) perShop[shop.id] = { shop: shop.name, hours: 0, worker_pay: 0, agent_total: 0, taxi_claimable: 0, taxi_reimburse: 0 };
      for (const r of recs) {
        const pay = calcPay(r);
        const s = ensureStaff(r.staff_id); s.hours += r.hours || 0; s.worker_pay += pay.workerPay; s.agent_total += pay.agentAmount; s.taxi += r.taxi_amount || 0;
        // Taxi payer is a person's name now (or 'owner'/'shop'); the capped amount is
        // reimbursed to whoever actually paid. Legacy 'staff'/empty credits the record owner.
        const payTo = (r.taxi_payer === 'owner' || r.taxi_payer === 'shop') ? null : (nameToId[r.taxi_payer] || r.staff_id);
        if (payTo != null) ensureStaff(payTo).taxi_reimburse += cappedTaxi(r);
        s.by_shop[r.shop_id] = s.by_shop[r.shop_id] || { shop: shopName(r.shop_id), hours: 0, pay: 0 };
        s.by_shop[r.shop_id].hours += r.hours || 0; s.by_shop[r.shop_id].pay += pay.workerPay;
        const ps = perShop[r.shop_id]; if (ps) { ps.hours += r.hours || 0; ps.worker_pay += pay.workerPay; ps.agent_total += pay.agentAmount; ps.taxi_claimable += r.taxi_amount || 0; if (r.taxi_payer !== 'owner' && r.taxi_payer !== 'shop') ps.taxi_reimburse += cappedTaxi(r); }
      }
      const paidRows = db.prepare('SELECT staff_id, paid FROM pay_status WHERE month=?').all(month);
      const paidMap = {}; for (const pr of paidRows) paidMap[pr.staff_id] = pr.paid;
      // Scheduled hours for the month (from shifts) vs actual worked hours — so the
      // owner can see at a glance whether hours match, per person.
      for (const sh of db.prepare('SELECT staff_id, time_start, time_end FROM shifts WHERE date BETWEEN ? AND ?').all(from, to)) {
        const s = perStaff[sh.staff_id] = perStaff[sh.staff_id] || { staff_id: sh.staff_id, name: staffName(sh.staff_id), paynow: (staffInfo[sh.staff_id] || {}).paynow || '', payname: (staffInfo[sh.staff_id] || {}).payname || '', hours: 0, worker_pay: 0, agent_total: 0, taxi: 0, taxi_reimburse: 0, by_shop: {} };
        s.sched_hours = (s.sched_hours || 0) + shiftHours(sh.time_start, sh.time_end);
      }
      send(res, 200, { month, per_staff: Object.values(perStaff).map(s => ({ ...s, paid: paidMap[s.staff_id] || 0, hours: +s.hours.toFixed(2), sched_hours: +(s.sched_hours || 0).toFixed(2), worker_pay: +s.worker_pay.toFixed(2), agent_total: +s.agent_total.toFixed(2), taxi: +s.taxi.toFixed(2), taxi_reimburse: +s.taxi_reimburse.toFixed(2) })), per_shop: Object.values(perShop), total_agent: +Object.values(perShop).reduce((a, x) => a + x.agent_total, 0).toFixed(2), total_worker_pay: +Object.values(perShop).reduce((a, x) => a + x.worker_pay, 0).toFixed(2), taxi_warnings: recs.filter(r => r.taxi_warning).map(r => ({ date: r.date, staff: staffName(r.staff_id), shop: shopName(r.shop_id), warning: r.taxi_warning })) }); return;
    }
    if (p === '/api/owner/activity') { const role = requireRole(req, res, ['owner']); if (!role) return; send(res, 200, { log: db.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT 200').all() }); return; }
    if (p === '/api/owner/access' && req.method === 'POST') {
      // Revoke / restore public access — kills the public link for everyone until owner re-enables it.
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const b = await bodyJson(req);
      db.prepare("INSERT INTO settings(key,value) VALUES('public_access',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(b.enabled ? '1' : '0');
      log('owner', 'access_' + (b.enabled ? 'enabled' : 'disabled'), 'public access ' + (b.enabled ? 'ON' : 'OFF — public link revoked'));
      send(res, 200, { ok: true, public_access: b.enabled }); return;
    }
    if (p === '/api/bill/direct') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const sid = Number(u.searchParams.get('staff_id'));
      const { from, to } = monthRange(month);
      const recs = db.prepare('SELECT * FROM clock_records WHERE staff_id=? AND date BETWEEN ? AND ? AND clock_out IS NOT NULL ORDER BY shop_id, date').all(sid, from, to);
      const rows = [['Date', 'Timing', 'Hr', '1.5', 'Total']];
      let total = 0;
      for (const r of recs) { const pay = calcPay(r); total += pay.agentAmount; rows.push([r.date, sgtHHMM(r.clock_in) + '-' + sgtHHMM(r.clock_out), pay.normalHrs, pay.hrs15, pay.agentAmount.toFixed(2)]); }
      rows.push(['', '', '', 'TOTAL', total.toFixed(2)]);
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="direct-bill-${staffName(sid)}-${month}.csv"` }); res.end(csv(rows)); return;
    }
    if (p === '/api/bill/bng') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const shopId = Number(u.searchParams.get('shop_id'));
      const { from, to } = monthRange(month);
      const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(shopId);
      const recs = db.prepare('SELECT * FROM clock_records WHERE shop_id=? AND date BETWEEN ? AND ? AND clock_out IS NOT NULL ORDER BY date').all(shopId, from, to);
      const rows = [[`Company: ${shop ? shop.company_name : ''}`], [`Month: ${month}`], ['Date', 'Time', 'Talent', 'Rate', 'Hr', 'BA', 'Remark', 'Amount', 'Transport', 'Claims', 'Talent Riding']];
      let amt = 0, tr = 0, trc = 0;
      for (const r of recs) { const pay = calcPay(r); amt += pay.agentAmount; tr += r.taxi_amount || 0; trc += cappedTaxi(r); rows.push([r.date, sgtHHMM(r.clock_in) + '-' + sgtHHMM(r.clock_out), staffName(r.staff_id), pay.agentRate, r.hours, 1, r.covers_for_id ? 'covers ' + staffName(r.covers_for_id) : '', pay.agentAmount.toFixed(2), (r.taxi_amount || 0).toFixed(2), cappedTaxi(r).toFixed(2), JSON.parse(r.riders || '[]').map(staffName).join(',')]); }
      rows.push(['', '', '', '', '', '', 'TOTAL', amt.toFixed(2), tr.toFixed(2), trc.toFixed(2), '']);
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="bng-bill-${shop ? shop.name : shopId}-${month}.csv"` }); res.end(csv(rows)); return;
    }
    if (p === '/api/export/xlsx') {
      const role = requireRole(req, res, ['owner']); if (!role) return;
      const month = u.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      const out = path.join(DIR, `crewup-backup-${month}.xlsx`);
      const py = spawn('python3', [path.join(DIR, 'export_xlsx.py'), DB_PATH, month, out], { cwd: DIR });
      let err = '';
      py.stderr.on('data', d => err += d);
      py.on('close', code => {
        if (code !== 0 || !fs.existsSync(out)) return send(res, 500, { error: 'xlsx export failed', detail: err.slice(0, 500) });
        res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="crewup-backup-${month}.xlsx"` });
        fs.createReadStream(out).pipe(res);
      });
      return;
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { console.error(e); send(res, 500, { error: String(e.message || e) }); }
}

http.createServer((req, res) => { handle(req, res); }).listen(PORT, '0.0.0.0', () => console.log(`CrewUp listening on http://0.0.0.0:${PORT}`));
