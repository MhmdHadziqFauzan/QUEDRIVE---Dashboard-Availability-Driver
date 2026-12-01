/* =====================================================================
   QUEDRIVE – adapter database untuk tampilan HTML user (Quedrive - Transport Trailer).
   Dimuat SESUDAH script tampilan (lihat scripts/build_dashboard.php). Tampilan & aturan hitung tetap kode dari HTML user;
   file ini hanya:
     1. Penyimpanan: /api/store (database quedrive: qd_antrian, qd_setting, qd_history, qd_catatan) menggantikan
        penyimpanan artifact / browser.
     2. Data sumber dari database lewat API PHP, mengisi struktur yang sama dengan hasil upload file di HTML:
          Attendance + Monitoring  <- CMT attd_trx_driver (real time)                                 /api/drivers
          DOTS Report + GPS        <- Quickapps trx_gps_tracking + trx_shipment_preparation          /api/shipments
          bd_export (FMS BD)       <- FMS service order -> hand over                                  /api/units
          P2H                      <- puninar_p2h check_records                                       /api/units
          Klinik                   <- Pevo Clinic puninar_clinic checkup_results (berlaku 24 jam)     /api/drivers
          Download Detail SJ       <- odongnew_db (SJ mulai 01-Nov-2026)                              /api/sj
          Master Driver / Unit     <- DMS puninar_dms (scope role) / FMS fl_mst_fleet_otm        /api/drivers, /api/units
     3. Aturan yang disepakati: akses data per role (dari API), Master Driver versi PHP (+ Catatan, urut kolom,
        Last Location), Master Unit FMS (+ Pool, Catatan maks 12 karakter, Status FMS BD), Depo dropdown,
        driver nonaktif tidak ditampilkan di antrian, halaman Upload = status sumber data (tanpa upload file).
   Fungsi tampilan yang diganti ditulis ulang di bawah (assignment ke fungsi global), bukan mengubah kode user,
   supaya update HTML berikutnya cukup dibangun ulang dengan scripts/build_dashboard.php.
   ===================================================================== */

/* ---------- utilitas ---------- */
const QD = { ok: false, err: '', at: 0, drivers: [], drvById: new Map(), units: [], ship: null, sj: null, sjErr: '', depo: [], days: new Map(), notes: { driver: {}, unit: {} }, loading: null };
const QD_REFRESH_MS = 60000;   // backend meng-cache 2 menit
const qdIsoSerial = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? ymd(+m[1], +m[2], +m[3]) : null; };
const qdIsoKey = s => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s || ''); return m ? ymd(+m[1], +m[2], +m[3]) * 1440 + (+m[4]) * 60 + (+m[5]) : null; };
const qdKeyIso = s => dateKey(s);   // serial -> YYYY-MM-DD
const qdTipe = id => { const m = /^([A-Za-z]+)-/.exec(id || ''); return m ? m[1].toUpperCase() : ''; };
async function qdGet(path, at) {
  const r = await fetch(path, { cache: 'no-store' });
  if (!r.ok) { let m = r.status + ' ' + r.statusText; try { m = (await r.json()).detail || m; } catch (e) {} throw new Error(m); }
  if (at) { const h = Date.parse(r.headers.get('X-QD-Data-At') || ''); if (!isNaN(h)) at.push(h); }   // jam data dibaca dari database (cache server)
  return r.json();
}

/* =====================================================================
   1. PENYIMPANAN: /api/store (database quedrive)
   ===================================================================== */
const QD_POLL_MS = 3000;
async function qdStorePost(body) {
  const r = await fetch('/api/store', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) {
    let m = r.status + ' ' + r.statusText; try { m = (await r.json()).detail || m; } catch (e) {}
    const e = new Error(m); e.status = r.status; e.code = r.status === 409 ? 'invalid_argument' : 'server'; throw e;   // 409 = dokumen belum ada (upsert lalu set)
  }
  return r.json();
}
// antarmuka sama dengan db artifact (doc / collection, get / set / update / delete / onSnapshot); perubahan browser lain diambil tiap 3 detik
async function qdServerDb() {
  if (location.protocol === 'file:') return null;
  let first = null;
  for (let i = 0; i < 3 && !first; i++) {   // kegagalan sesaat (mis. server baru dinyalakan) dicoba ulang
    if (i) await new Promise(res => setTimeout(res, 2000 * i));
    try { first = await qdGet('/api/store?since=0'); } catch (e) {}
  }
  if (!first) return null;
  const store = {}, ver = {}, subs = new Set();
  let since = Math.max(0, (first.ver || 0) - 5e6);
  const clone = o => JSON.parse(JSON.stringify(o));
  const notify = () => setTimeout(() => subs.forEach(f => f()), 0);
  const apply = docs => { for (const d of docs) { if ((ver[d.path] || 0) >= d.ver) continue; if (d.deleted) delete store[d.path]; else store[d.path] = d.data; ver[d.path] = d.ver; } if (docs.length) notify(); };
  apply(first.docs);
  const poll = async () => {
    try { const r = await qdGet('/api/store?since=' + since); apply(r.docs); since = Math.max(since, (r.ver || 0) - 5e6); } catch (e) {}
    setTimeout(poll, QD_POLL_MS);
  };
  setTimeout(poll, QD_POLL_MS);
  const has = p => Object.prototype.hasOwnProperty.call(store, p);
  const mkSnap = p => { const ex = has(p); return { id: p.split('/').pop(), exists: ex, data: () => ex ? clone(store[p]) : undefined, metadata: {} }; };
  const colPaths = c => Object.keys(store).filter(p => p.startsWith(c + '/') && p.indexOf('/', c.length + 1) < 0).sort();
  const qSnap = c => { const docs = colPaths(c).map(mkSnap); return { docs, size: docs.length, empty: !docs.length }; };
  const sub = (sigFn, snapFn, next) => { let last = null; const f = () => { const g = sigFn(); if (g === last) return; last = g; next(snapFn()); }; subs.add(f); setTimeout(f, 0); return () => subs.delete(f); };
  const write = async (op, path, data) => { const r = await qdStorePost({ op, path, data }); apply([r.doc]); };
  const docRef = p => ({ id: p.split('/').pop(), path: p,
    get: async () => mkSnap(p),
    set: d => write('set', p, d),
    update: d => write('update', p, d),
    delete: () => write('delete', p),
    acquire: async o => qdStorePost({ op: 'acquire', path: p, holder: o && o.holder, ttlMs: o && o.ttlMs }),
    onSnapshot: next => sub(() => p + ':' + (ver[p] || 0) + has(p), () => mkSnap(p), next) });
  const colRef = c => ({ path: c, doc: id => docRef(c + '/' + id), get: async () => qSnap(c),
    onSnapshot: next => sub(() => colPaths(c).map(p => p + ':' + (ver[p] || 0)).join('|'), () => qSnap(c), next) });
  return { doc: docRef, collection: colRef };
}
// database quedrive tidak bisa dihubungi: data hanya di memori halaman, mode baca saja
function qdMemoryDb() {
  const store = {}, ver = {}, subs = new Set(), clone = o => JSON.parse(JSON.stringify(o));
  const has = p => Object.prototype.hasOwnProperty.call(store, p);
  const mkSnap = p => { const ex = has(p); return { id: p.split('/').pop(), exists: ex, data: () => ex ? clone(store[p]) : undefined, metadata: {} }; };
  const colPaths = c => Object.keys(store).filter(p => p.startsWith(c + '/') && p.indexOf('/', c.length + 1) < 0).sort();
  const sub = (sigFn, snapFn, next) => { let last = null; const f = () => { const g = sigFn(); if (g === last) return; last = g; next(snapFn()); }; subs.add(f); setTimeout(f, 0); return () => subs.delete(f); };
  const ro = async () => { const e = new Error('database QUEDRIVE tidak terhubung'); e.code = 'server'; throw e; };
  const docRef = p => ({ id: p.split('/').pop(), path: p, get: async () => mkSnap(p), set: ro, update: ro, delete: ro, acquire: async () => ({ acquired: false }),
    onSnapshot: next => sub(() => p + ':' + (ver[p] || 0) + has(p), () => mkSnap(p), next) });
  const colRef = c => ({ path: c, doc: id => docRef(c + '/' + id), get: async () => ({ docs: colPaths(c).map(mkSnap), size: 0, empty: true }),
    onSnapshot: next => sub(() => colPaths(c).join('|'), () => ({ docs: colPaths(c).map(mkSnap), size: 0, empty: true }), next) });
  return { doc: docRef, collection: colRef };
}
initDb = async function () {
  const srv = await qdServerDb();
  if (srv) { DB = srv; MODE = 'server'; CAN_WRITE = true; }
  else { DB = qdMemoryDb(); MODE = 'local'; CAN_WRITE = false; }
};
dbWrite = async function (fn) {
  if (!CAN_WRITE) { toast(MODE === 'local' ? 'Database QUEDRIVE tidak terhubung: perubahan tidak bisa disimpan. Muat ulang halaman setelah server berjalan.' : 'Mode baca saja: akun ini tidak bisa mengubah data.'); return false; }
  try { await fn(); return true; } catch (e) { handleWriteError(e); return false; }
};
handleWriteError = function (e) {
  if (e && e.status === 422) toast('Tidak bisa disimpan: ' + e.message);
  else toast('Gagal menyimpan ke database QUEDRIVE' + (e && e.message ? ' (' + e.message + ')' : '') + '. Coba lagi.');
};

/* ---------- catatan driver / unit: tabel qd_catatan (dokumen catatan/driver & catatan/unit) ---------- */
// format tampilan user: S.notes = { drivers: {ID: [[serial, teks], ...]}, units: {NOPOL: [...]} }
function qdApplyNotes() {
  const conv = items => { const o = {}; for (const [k, arr] of Object.entries(items || {})) o[k] = (arr || []).map(([iso, t]) => [qdIsoSerial(iso), t]).filter(e => e[0] != null).sort((a, b) => a[0] - b[0]); return o; };
  S.notes = { drivers: conv(QD.notes.driver), units: conv(QD.notes.unit) };
}
const QD_NOTE_MAX = { drivers: 255, units: 12 };   // catatan unit maks 12 karakter (keputusan meeting)
saveNote = async function (kind, key, text) {
  text = String(text || '').replace(/\s+/g, ' ').trim();
  const max = QD_NOTE_MAX[kind] || 255;
  if (text.length > max) { toast(`Catatan ${kind === 'units' ? 'unit' : 'driver'} maksimal ${max} karakter.`); text = text.slice(0, max); }
  if (!text && !noteOf(kind, key, todaySerial())) return;   // teks sama tetap disimpan: memperpanjang 24 jam (keputusan user 30-Nov)
  const ok = await dbWrite(() => DB.doc('catatan/' + (kind === 'units' ? 'unit' : 'driver')).update({ [key]: text }));
  if (ok) toast(text ? 'Catatan disimpan, berlaku 24 jam (hilang otomatis bila tidak diisi ulang).' : 'Catatan dihapus mulai hari ini.');
  else { renderMasterDriver(); renderMasterUnit(); }
};
// saran isian catatan = catatan yang sedang berlaku di master; catatan yang tidak dipakai lagi hilang dari saran
function qdNoteSuggest(kind, keys) {
  const el = document.getElementById('qd-cat-' + kind); if (!el) return;
  const seen = new Map(), t = todaySerial();
  for (const k of keys) { const v = noteOf(kind, k, t); if (v && !seen.has(v.toUpperCase())) seen.set(v.toUpperCase(), v); }
  QD_SUG[kind] = [...seen.values()].sort((a, b) => a.localeCompare(b));
  el.innerHTML = QD_SUG[kind].map(v => `<option value="${esc(v)}"></option>`).join('');
}
// dropdown saran saat mengetik catatan (permintaan user 26-Nov): ketik "Toy" -> muncul "Toyota".
// Cocok tanpa beda huruf besar/kecil; yang diawali teks ketikan tampil lebih dulu, lalu yang mengandungnya.
const QD_SUG = { drivers: [], units: [] };
const qdSug = { box: null, inp: null, items: [], i: -1 };
function qdSugClose() { if (qdSug.box) qdSug.box.style.display = 'none'; qdSug.inp = null; qdSug.items = []; qdSug.i = -1; }
function qdSugPick(v) {
  const inp = qdSug.inp; if (!inp) return;
  inp.value = v; inp.title = v; qdSugClose();
  inp.dispatchEvent(new Event('change', { bubbles: true }));   // langsung simpan, sama seperti Enter
}
function qdSugShow(inp) {
  const q = inp.value.trim().toUpperCase(), all = QD_SUG[inp.dataset.note] || [];
  const items = !q ? all.slice() : [...all.filter(v => v.toUpperCase().startsWith(q)), ...all.filter(v => !v.toUpperCase().startsWith(q) && v.toUpperCase().includes(q))];
  const list = items.filter(v => v.toUpperCase() !== q).slice(0, 8);
  if (!list.length) { qdSugClose(); return; }
  if (!qdSug.box) { qdSug.box = document.createElement('div'); qdSug.box.id = 'qd-sug'; document.body.appendChild(qdSug.box);
    qdSug.box.addEventListener('mousedown', e => { const o = e.target.closest('[data-i]'); e.preventDefault(); if (o) qdSugPick(qdSug.items[+o.dataset.i]); }); }
  qdSug.inp = inp; qdSug.items = list; qdSug.i = -1;
  const hl = v => { const k = v.toUpperCase().indexOf(q); return q && k >= 0 ? esc(v.slice(0, k)) + '<b>' + esc(v.slice(k, k + q.length)) + '</b>' + esc(v.slice(k + q.length)) : esc(v); };
  qdSug.box.innerHTML = list.map((v, i) => `<div class="qd-sug-o" data-i="${i}" title="${esc(v)}">${hl(v)}</div>`).join('');
  const r = inp.getBoundingClientRect();
  Object.assign(qdSug.box.style, { display: 'block', left: r.left + 'px', top: (r.bottom + 2) + 'px', minWidth: Math.max(r.width, 160) + 'px' });
  const b = qdSug.box.getBoundingClientRect(); if (b.bottom > innerHeight - 4) qdSug.box.style.top = (r.top - b.height - 2) + 'px';
}
function qdSugMove(d) {
  if (!qdSug.items.length) return; qdSug.i = (qdSug.i + d + qdSug.items.length) % qdSug.items.length;
  qdSug.box.querySelectorAll('.qd-sug-o').forEach((o, i) => o.classList.toggle('on', i === qdSug.i));
  const o = qdSug.box.querySelector('.qd-sug-o.on'); if (o) o.scrollIntoView({ block: 'nearest' });
}
document.addEventListener('input', e => { const t = e.target; if (t.classList && t.classList.contains('note-in')) qdSugShow(t); });
document.addEventListener('focusin', e => { const t = e.target; if (t.classList && t.classList.contains('note-in') && !t.disabled) qdSugShow(t); });
document.addEventListener('focusout', e => { if (e.target === qdSug.inp) qdSugClose(); });
document.addEventListener('keydown', e => {
  if (!qdSug.inp || e.target !== qdSug.inp || !qdSug.box || qdSug.box.style.display === 'none') return;
  if (e.key === 'ArrowDown') { e.preventDefault(); qdSugMove(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); qdSugMove(-1); }
  else if (e.key === 'Enter' && qdSug.i >= 0) { e.preventDefault(); qdSugPick(qdSug.items[qdSug.i]); }
  else if (e.key === 'Escape') qdSugClose();
}, true);
addEventListener('scroll', e => { if (qdSug.inp && e.target !== qdSug.box) qdSugShow(qdSug.inp); }, true);
addEventListener('resize', qdSugClose);

/* =====================================================================
   2. DATA SUMBER DARI DATABASE -> struktur data tampilan user
   ===================================================================== */
// absensi per tanggal (CMT attd_trx_driver real time): "file" Attendance (kode) dan Monitoring (jam) buatan
function qdBuildAtt() {
  const days = [...QD.days.keys()].sort((a, b) => a - b), ids = new Map();
  const byDay = new Map(days.map(d => [d, new Map(QD.days.get(d).map(y => [y.id, y]))]));   // cari per tanggal lewat Map (banyak tanggal dimuat untuk Resume)
  for (const d of days) for (const x of QD.days.get(d)) if (!ids.has(normId(x.id))) ids.set(normId(x.id), x);
  const grid = [], mon = [];
  for (const [k, x] of ids) {
    grid.push([x.id, x.nama, days.map(d => { const r = byDay.get(d).get(x.id); return r && r.initial ? r.initial : ''; })]);
    mon.push([x.id, x.nama, days.map(d => { const r = byDay.get(d).get(x.id); return r && r.initial && r.jam ? `X@${r.jam};OR@${r.jam}` : ''; })]);
  }
  const mk = (kind, name, rows) => ({ id: kind, meta: { kind, name, at: 1, d0: days[0], d1: days[days.length - 1] }, days, rows, map: new Map(rows.map(r => [normId(r[0]), r])), idx: new Map(days.map((v, i) => [v, i])) });
  S.att = days.length ? [mk('grid', 'CMT attd_trx_driver (kode absen)', grid), mk('mon', 'CMT attd_trx_driver (jam absen asli)', mon)] : [];
  // Status Klinik (Pevo Clinic): pemeriksaan terakhir per driver, RESET SAAT GANTI HARI (keputusan user 30-Nov; dulu 24 jam +
  // diperpanjang selama Last Shipment belum closed). key = jam 00:00 tanggal pemeriksaan, sehingga isExpired HTML (key + 24 jam)
  // menjadikannya N/A tepat saat ganti hari. Jam pemeriksaan asli di 'orig' (tooltip). FIT / FOM / UNFIT apa adanya, tidak memengaruhi AVA.
  S.klinikBy = new Map();
  for (const x of QD.drivers) {
    const st = x.klinik || x.klinik_terakhir, k = qdIsoKey(x.klinik_at);
    if (!st || k == null) continue;
    S.klinikBy.set(normId(x.id), [{ st, key: Math.floor(k / 1440) * 1440, note: 'Pevo Clinic', orig: x.klinik_at }]);
  }
  S.loaded.att = true; S.loaded.klinik = true;
}
// shipment (Quickapps): baris DOTS [ship, d1, d2, tgl tender, menit tender, tgl execution, customer, order, rute, tipe truk, tipe shipment, FPT, nopol, proses]
// dan baris GPS [ship, nopol, driver, tgl shipment, status, mulai, jam status] per driver
function qdBuildShip() {
  const rows = (QD.ship && QD.ship.rows) || [];
  const dots = [], gps = [];
  for (const r of rows) {
    const [ship, d1, d2, tIso, exIso, cust, ord, route, truck, tipe, st, endIso, nopol, proses, , cancel, fpt] = r;
    const tk = qdIsoKey(tIso); if (tk == null) continue;
    const td = Math.floor(tk / 1440), tm = tk % 1440, end = qdIsoKey(endIso);
    if (!cancel) dots.push([ship, d1, d2, td, tm, qdIsoSerial(exIso), cust, ord, route, truck, tipe, fpt == null ? null : fpt, nopol, proses]);   // FPT dari CMT; null = CMT tidak terbaca
    for (const d of [d1, d2]) if (d) gps.push([ship, nopol, d, td, cancel ? 'CANCEL' : st, tk, end]);
  }
  S.dotsRows = dots; S.dotsIds = ['db'];
  S.gpsRows = gps; S.gpsIds = ['db']; S.gpsBy = new Map();
  for (const r of gps) { const k = normId(r[2]); if (!S.gpsBy.has(k)) S.gpsBy.set(k, []); S.gpsBy.get(k).push({ ship: r[0], nopol: r[1], drv: r[2], day: r[3], status: String(r[4] || '').toUpperCase(), start: r[5], end: r[6] || null }); }
  // urut tender; tender sama (combo) -> yang closed di depan, jadi lastGps memilih yang masih terbuka (sama dengan last_shipments() server)
  const qdClosedRank = s => (s === 'CLOSED' || s === 'FORCECLOSED' ? 0 : 1);
  for (const a of S.gpsBy.values()) a.sort((x, y) => x.day - y.day || x.start - y.start || qdClosedRank(x.status) - qdClosedRank(y.status) || (x.ship < y.ship ? -1 : 1));
  rebuildShip();
  S.loaded.dots = true; S.loaded.gps = true;
}
// master driver (aktif, scope role) & unit (FMS), P2H, Status FMS BD, SJ
function qdBuildMasters() {
  // HTML 13Nov menyaring master menurut pool (inPool = POOL NAGRAK TRAILER). Driver sudah disaring server menurut project
  // (driver DMS Exim Trailler / LOBP / ESA = akses role Pool Nagrak), jadi semua driver diberi pool tersebut.
  S.masterDB = QD.drivers.filter(x => x.aktif === true).map(x => ({ id: x.id, nama: nmUp(x.nama), status: qdTipe(x.id), pool: OWN_POOL, aktif: null, nonaktif: null }));
  QD.drvById = new Map(QD.drivers.map(x => [x.id, x]));
  S.unitDB = QD.units.map(u => ({ nopol: u.nopol, type: u.tipe_unit || '', sub: u.sub_status || '', pool: normPool(u.pool) || OWN_POOL, aktif: null, nonaktif: null, sumber: u.sumber }));
  // Status P2H = status TERAKHIR. READY hanya berlaku 24 jam sejak inspeksi, lewat itu = BELUM (belum P2H ulang; user 30-Nov, dulu N/A).
  // READY < 24 jam: kunci waktu = jam inspeksi. READY >= 24 jam: status diganti BELUM, kunci -1 (tidak kedaluwarsa) sehingga BELUM ikut
  // di p2hOf (List Antrian, Master Unit, filter, History, RAW). Dihitung ulang tiap muat data (1 menit). BREAKDOWN / PREVENTIVE tanpa batas umur.
  // N/A hanya bila unit tidak punya riwayat P2H sama sekali. Jam inspeksi di kolom "asli" (tooltip).
  S.p2hBy = buildBy(QD.units.filter(u => u.p2h).map(u => {
    const ready = String(u.p2h).toUpperCase() === 'READY', k = ready ? qdIsoKey(u.p2h_at) : null, lewat = k != null && keyAt() - k >= 1440;
    return [normPlat(u.nopol), lewat ? 'BELUM' : u.p2h, k == null || lewat ? -1 : k, '', u.p2h_at || '']; }));
  const bdOk = QD.units.some(u => u.fms_bd);
  S.bdRows = bdOk ? QD.units : []; S.bdBy = new Map();
  for (const u of QD.units) {
    const so = u.fms_bd_so; if (!so) continue;
    S.bdBy.set(normPlat(u.nopol), [{ nopol: u.nopol, so: qdIsoKey(so.so_date), ho: qdIsoKey(so.handover), del: false, status: u.fms_bd, pool: u.pool,
      prob: [so.tipe, so.repair ? 'Perbaikan: ' + so.repair : '', so.rootcause ? 'Root cause: ' + so.rootcause : '', so.received ? 'Diterima bengkel ' + so.received : 'Belum diterima bengkel'].filter(Boolean).join(' · '), id: so.wo || 'SO' }]);
  }
  S.sjRows = (QD.sj || []).map(x => [x.shipment_number, x.pool || '', x.customer || '', qdIsoSerial(x.tender_date), null, x.driver_id || '', '', x.nopol || '']);
  S.loaded.md = S.loaded.mu = S.loaded.p2h = S.loaded.bd = S.loaded.sj = true;
}
// muat data sumber untuk tanggal aplikasi (Tanggal tertentu di chip kanan atas ikut dipakai)
async function qdLoad(segar) {
  if (QD.loading) return QD.loading;
  QD.loading = (async () => {
    const t = todaySerial(), tk = qdKeyIso(t), sg = segar === true ? '&segar=1' : '', at = [];
    try {
      if (location.protocol === 'file:') throw new Error('halaman dibuka sebagai file, bukan lewat server');
      const [d, u, sh] = await Promise.all([qdGet('/api/drivers?tanggal=' + tk + sg, at), qdGet('/api/units' + (sg ? '?segar=1' : ''), at), qdGet('/api/shipments?tanggal=' + tk + sg, at)]);
      QD.drivers = d.drivers || []; QD.klinikOk = d.klinik_ok; QD.units = u || []; QD.ship = sh;
      QD.days.set(t, QD.drivers.map(x => ({ id: x.id, nama: x.nama, initial: x.initial, jam: x.jam, klinik: x.klinik, sumber_absen: x.sumber_absen })));
      QD.ok = true; QD.err = ''; QD.at = Date.now(); QD.dataAt = at.length ? Math.min(...at) : QD.at;
    } catch (e) { QD.ok = false; QD.err = e.message || String(e); }
    try { QD.depo = await qdGet('/api/depo'); } catch (e) {}
    try { QD.sj = await qdGet('/api/sj' + (sg ? '?segar=1' : '')); QD.sjErr = ''; } catch (e) { QD.sjErr = e.message || String(e); }
    if (QD.ok || QD.drivers.length) { qdBuildMasters(); qdBuildAtt(); qdBuildShip(); }
    S.loaded.api = true;
    renderAllData(); renderShareBar();
    if (typeof qdPaintUpd === 'function') qdPaintUpd();
  })();
  try { await QD.loading; } finally { QD.loading = null; }
}
// absensi tanggal lain (RAW Data, Resume & History, snapshot ganti hari) dimuat bila diperlukan lewat /api/absen (absensi saja, cepat).
// Permintaan yang sama tidak dikirim dua kali; beberapa tanggal dimuat berurutan lalu S.att dibangun sekali.
const QD_DAYQ = new Map(), QD_DAYFAIL = new Map();
function qdFetchDay(day) {
  if (day == null || QD.days.has(day)) return Promise.resolve(false);
  if (QD_DAYQ.has(day)) return QD_DAYQ.get(day);
  if (Date.now() - (QD_DAYFAIL.get(day) || 0) < 60000) return Promise.resolve(false);   // baru gagal: jangan diminta ulang selama 1 menit
  const p = qdGet('/api/absen?tanggal=' + qdKeyIso(day))
    .then(d => { QD.days.set(day, (d.drivers || []).map(x => ({ id: x.id, nama: x.nama, initial: x.initial, jam: x.jam, klinik: x.klinik, sumber_absen: x.sumber_absen }))); return true; })
    .catch(() => { QD_DAYFAIL.set(day, Date.now()); return false; }).finally(() => QD_DAYQ.delete(day));
  QD_DAYQ.set(day, p); return p;
}
async function qdEnsureDays(days) {
  let any = false;
  for (const d of [...new Set(days)].filter(d => d != null && !QD.days.has(d))) if (await qdFetchDay(d)) any = true;   // berurutan: server php -S satu antrean
  if (any) qdBuildAtt();
  return any;
}
async function qdEnsureDay(day) { return qdEnsureDays([day]); }

/* ---------- langganan data (pengganti subscribeAll tampilan user: tidak ada koleksi upload) ---------- */
subscribeAll = function () {
  const onErr = e => { if (e && (e.code === 'revoked')) { CAN_WRITE = false; renderShareBar(); } };
  DB.doc('app/queue').onSnapshot(s => { S.queueItems = (s.exists && s.data().items) || {}; for (const k of Object.keys(S.pending)) if (S.queueItems[k]) delete S.pending[k]; S.loaded.queue = true; renderQueueSafe(); renderListDriver(); updateDashboard(); refreshOpenViews(); }, onErr);
  DB.doc('app/config').onSnapshot(s => { S.config = s.exists ? s.data() : {}; applySettings(); rebuildShip(); S.loaded.config = true; renderAllData(); afterLoad(); }, onErr);
  for (const j of ['driver', 'unit']) DB.doc('catatan/' + j).onSnapshot(s => { QD.notes[j] = (s.exists && s.data().items) || {}; qdApplyNotes(); renderMasterDriver(); renderMasterUnit(); renderQueueSafe(); renderListDriver(); refreshOpenViews(); }, onErr);
  qdLoad();
  setInterval(qdLoad, QD_REFRESH_MS);
};
// rollover / history hanya berjalan setelah data sumber pertama termuat (Status Order butuh shipment)
const _qdAfterLoad = afterLoad;
afterLoad = function () { if (!S.loaded.api) { setTimeout(afterLoad, 1000); return; } _qdAfterLoad(); };

/* ---------- ganti hari & snapshot History (HTML 13Nov menyimpan ringkasan angka kartu di snapshot) ----------
   Snapshot penutup hari sebelumnya dibuat di hari berikutnya: absensi hari itu dimuat dulu (kalau tidak, semua driver N/A dan
   ringkasan salah tersimpan permanen). Status Klinik / P2H / FMS BD antrian hari itu diambil dari snapshot yang sudah tersimpan
   pada hari itu (data sumber hanya punya status saat ini). Snapshot tidak dibuat sebelum data sumber termuat. */
const _qdMaybeRollover = maybeRollover;
maybeRollover = async function () {
  if (ASOF != null || !DBREADY || !S.loaded.config || !CAN_WRITE) return _qdMaybeRollover();
  if (!S.loaded.api || !QD.ok || !S.masterDB.length) return;   // dicoba lagi oleh jam (tiap 15 detik) setelah data termuat
  const t = todaySerial(), l = S.config && S.config.lastDay;
  if (l != null && l !== t && !QD.days.has(l)) { await qdEnsureDay(l); if (!QD.days.has(l)) return; }
  await _qdMaybeRollover();
  return qdReturnPaired();
};

/* ---------- driver yang sudah dapat order kembali ke List Driver (keputusan user 05/06-Nov, dipasang lagi 23-Nov) ----------
   Driver di antrian dikeluarkan (semua putarannya) bila: antri SEBELUM hari ini, sudah dapat order sejak antri (ada shipment
   di-tender sesudah jam antri pada hari mana pun, atau SUDAH manual), DAN sudah absen hari ini (kode apa pun selain N/A).
   Yang belum dapat order atau belum absen hari ini tetap di antrian (kode N/A, NOT AVA). Dijalankan sesudah ganti hari
   (snapshot History hari sebelumnya sudah tersimpan), dicek tiap 15 detik oleh jam. */
let qdReturnBusy = false;
function qdPairedSince(a, t) {
  if (a.manual_ok) return true;
  const ak = antriKeyOf(a), ig = new Set(a.ignore || []);
  for (let d = Math.floor(ak / 1440); d <= t; d++)
    if (shipCount(a.id, d) > 0 && shipRowsOn(a.id, d).some(s => !ig.has(s.ship) && s.td * 1440 + s.tm >= ak)) return true;
  return false;
}
async function qdReturnPaired() {
  if (qdReturnBusy || ASOF != null || !DBREADY || MODE !== 'server' || !CAN_WRITE || !S.loaded.queue || !S.loaded.api || !QD.ok || !S.masterDB.length) return;
  const t = todaySerial(); if (!S.config || S.config.lastDay !== t || !QD.days.has(t)) return;
  const all = antrian(), keluar = new Set();
  all.forEach(a => { if (!a.retired && rowDay(a) < t && absensiOf(a.id, t).kode !== 'N/A' && qdPairedSince(a, t)) keluar.add(a.id); });
  if (!keluar.size) return;
  const upd = {}; all.forEach(a => { if (keluar.has(a.id)) upd[qkey(a)] = null; });
  qdReturnBusy = true;
  try {
    const ok = await dbWrite(() => upsert('app/queue', { items: upd }));
    if (ok) { scheduleHistorySave(); toast(`${keluar.size} driver yang sudah dapat order dan sudah absen hari ini kembali ke List Driver.`); }
  } finally { qdReturnBusy = false; }
};
let QD_SNAP_KEEP = null;   // baris antrian snapshot tersimpan untuk tanggal yang sedang disimpan ulang (bukan hari ini)
const _qdBuildSnapshot = buildSnapshot;
buildSnapshot = function (day) {
  const snap = _qdBuildSnapshot(day);
  if (day !== todaySerial()) {
    const m = new Map((QD_SNAP_KEEP || []).map(r => [r[0] + '|' + (r[15] || 1), r]));
    snap.antrian = snap.antrian.map(r => { const o = m.get(r[0] + '|' + (r[15] || 1)), x = [...r]; if (o) { x[11] = o[11]; x[12] = o[12]; x[13] = o[13]; } else { const a = (QD.days.get(day) || []).find(y => y.id === r[0]); x[12] = (a && a.klinik) || ''; } return x; });
  }
  return snap;
};
const _qdSaveHistory = saveHistory;
saveHistory = async function (day) {
  if (!S.loaded.api || !S.masterDB.length) return;   // data sumber belum termuat: jangan menimpa riwayat dengan snapshot kosong
  if (day !== todaySerial()) {
    if (!QD.days.has(day)) { await qdEnsureDay(day); if (!QD.days.has(day)) return; }
    try { const s = await DB.doc('history/' + dateKey(day)).get(); QD_SNAP_KEEP = s.exists ? ((s.data() || {}).antrian || []) : null; } catch (e) { QD_SNAP_KEEP = null; }
  }
  try { return await _qdSaveHistory(day); } finally { QD_SNAP_KEEP = null; }
};

/* ---------- Resume (Resume & History, HTML 13Nov) ----------
   Snapshot lama (sebelum 13-Nov) belum punya ringkasan: absensi tanggal itu dimuat dari database, ringkasan dihitung dari driver aktif
   scope + antrian snapshot + shipment, lalu disimpan ke snapshot (approx: status GPS memakai status terbaru) supaya sekali saja.
   Shipment hanya dimuat 15 hari ke belakang (SHIPMENT_LOOKBACK_DAYS di app/lib.php): tanggal lebih lama tanpa ringkasan ditulis "-". */
const QD_SHIP_DAYS = 15;
const qdSumOk = s => !!(s && s.v === 1 && ['a', 'b', 'c', 'x', 'd'].every(k => Array.isArray(s[k]) && s[k].every(Number.isFinite)));
const qdHistNeeds = (d, s, t) => !!(d && !d.missing && ((d.drivers || []).length || (d.antrian || []).length) && !qdSumOk(d.summary) && s >= t - QD_SHIP_DAYS && s < t);
histSummaryOf = async function (k) {
  const t = todaySerial(); if (k === dateKey(t)) return daySummary(t);
  if (!QD.ok || !S.masterDB.length) return null;   // data sumber belum / gagal termuat: jangan hitung (bisa tersimpan nol)
  const d = await loadHistory(k);
  if (!d || d.missing || !((d.drivers || []).length || (d.antrian || []).length)) return null;
  if (qdSumOk(d.summary)) return d.summary;
  const s = serialOfKey(k);
  if (!qdHistNeeds(d, s, t)) return null;
  if (!QD.days.has(s)) return null;   // absensi dimuat sekali di histSumCompute; gagal = "-" (tidak diminta ulang di sini)
  // populasi = driver aktif scope saat ini (master database tidak menyimpan riwayat aktif) + antrian tanggal itu dari snapshot.
  // Daftar driver di snapshot lama tidak dipakai: formatnya berbeda-beda dan sebagian rusak (snapshot ganti hari sebelum data termuat).
  const scope = new Set(QD.drivers.map(x => x.id));
  const sum = daySummary(s, { drivers: activeDriversAt(s).map(x => [x.id]), antrian: (d.antrian || []).filter(r => scope.has(r[0])) }); if (!qdSumOk(sum)) return null;
  sum.approx = 1;
  if (CAN_WRITE && MODE === 'server' && ASOF == null) { d.summary = sum; DB.doc('history/' + k).update({ summary: sum }).catch(() => {}); }   // tanggal pengembangan (ASOF): tidak disimpan / di-cache
  return sum;
};
// absensi semua tanggal yang perlu dihitung dimuat berurutan dulu (S.att dibangun sekali), baru tabel Resume dihitung
const _qdHistSumCompute = histSumCompute;
histSumCompute = async function () {
  const t = todaySerial(), avail = histAvail(), R = histRange(avail), need = [];
  if (!QD.ok || !S.masterDB.length) return _qdHistSumCompute();
  for (let s = Math.max(R.a, t - QD_SHIP_DAYS); s <= Math.min(R.b, t - 1); s++) {
    const k = dateKey(s); if (!avail.includes(k) || QD.days.has(s)) continue;
    if (qdHistNeeds(await loadHistory(k), s, t)) need.push(s);
  }
  if (need.length) await qdEnsureDays(need);
  return _qdHistSumCompute();
};

/* =====================================================================
   3. ATURAN YANG DISEPAKATI
   ===================================================================== */
// driver nonaktif / di luar akses role tidak ditampilkan di antrian (dipakai patch antrian() di build)
function qdShowQueue(id) { return !S.masterDB.length || S.masterDB.some(d => d.id === id); }

// STATUS AVA OTOMATIS (aturan QUEDRIVE, keputusan user): AVA hanya bila Kode Absensi X (Pool) DAN shipment terakhir
// sudah closed / forceclosed (atau tidak punya shipment 15 hari terakhir). Selain itu NOT AVA. Driver NOT AVA berkode X / OR / N/A
// tetap bisa ditambahkan MANUAL ke antrian lewat konfirmasi, tanpa mengubah status AVA otomatis.
statusAntrianOf = function (id, day) {
  const ab = absensiOf(id, day), g = lastGps(id, day), res = { status: 'NOT AVA', ab, why: '', gps: g };
  if (ab.kode !== 'X') { res.why = ab.kode === 'N/A' ? 'Belum absen hari ini (Kode Absensi N/A)' : `Kode Absensi ${ab.kode === 'OR' ? 'OR (On Road)' : ab.kode}, bukan X (Pool)`; return res; }
  if (!g) { res.status = 'AVA'; res.why = 'Absen X (Pool) dan tidak ada shipment 15 hari terakhir'; return res; }
  if (closeSet().has(g.status)) { res.status = 'AVA'; res.closed = g.end || null; res.why = `Absen X (Pool) dan shipment terakhir ${g.ship} sudah ${g.status.toLowerCase()}` + (g.end ? ` (${soTxt(g.end)})` : ''); return res; }
  res.why = `Absen X (Pool), tetapi shipment terakhir ${g.ship} masih ${g.status.toLowerCase()}`; return res;
};
// Fitur Lock / Unlock driver DIHAPUS (keputusan user 30-Nov): status List Driver hanya AVA / NOT AVA.
const qdStLD = d => d.status_lokasi;   // status yang tampil di List Driver
const QD_MANUAL_KODE = ['X', 'OR', 'N/A'];   // NOT AVA yang boleh ditambah manual (dengan konfirmasi); AIS & O tidak
addToAntrian = async function (id, force) {
  const d = driverListToday().find(x => x.id_driver === id);
  if (!d || (d.status_lokasi !== 'AVA' && !(force && QD_MANUAL_KODE.includes(d.kode))) || antriAktif().some(a => a.id === id)) return;
  const k = keyOf(id);
  const item = { id, nama: d.nama, jam_absen: d.jam_absen || '', absen_day: todaySerial(), antri_at: nowDate().getTime(), depo: '', nopol_unit: '', type_unit: '', keterangan: '', waktu_masuk: getCurrentDateTimeStr(), seq: Date.now() };
  if (d.status_lokasi !== 'AVA') item.manual_add = { at: Date.now(), kode: d.kode, why: qdWhyTxt(d.why) };   // jejak: masuk antrian manual (bukan AVA)
  S.pending[k] = { ...item, isNew: true };
  renderListDriver(); renderListAntrian();
  const ok = await dbWrite(() => upsert('app/queue', { items: { [k]: item } }));
  if (ok) { scheduleHistorySave(); setTimeout(() => { if (S.pending[k]) { delete S.pending[k]; renderQueueSafe(); renderListDriver(); } }, 5000); }
  else { delete S.pending[k]; renderListDriver(); renderListAntrian(); }
};
addAskNotAva = function (id) {
  const d = driverListToday().find(x => x.id_driver === id); if (!d || antriAktif().some(a => a.id === id)) return;
  if (d.kode === 'N/A') { askConfirm('Driver belum absen', `Driver <b>${esc(d.nama)}</b> (${esc(id)}) <b>belum absen</b> hari ini. Apakah yakin tetap masuk antrian (manual)? Tim Driver Management bisa mengingatkan driver untuk absen terlebih dahulu.`, 'Ya, masuk antrian', () => addToAntrian(id, true)); return; }
  const os = openShipsOf(id, todaySerial());
  askConfirm('Masuk antrian (manual)?', `Driver <b>${esc(d.nama)}</b> (${esc(id)}) <b>belum AVA</b>: ${esc(qdWhyTxt(d.why))}.` + (os.length ? ` Shipment yang belum selesai:${shipLines(os)}` : '') + '<br><br>Apakah yakin tetap masuk antrian? Status AVA otomatis tidak berubah.', 'Ya, masuk antrian', () => addToAntrian(id, true));
};

// cakupan absensi: dari database, bukan file
attCoverage = function () {
  const t = todaySerial(), d = QD.days.get(t);
  if (!S.loaded.api) return { ok: true, msg: '' };
  if (!QD.ok && !d) return { ok: false, msg: 'Data absensi belum bisa dibaca dari database: ' + esc(QD.err) + '. Semua driver N/A dan NOT AVA sampai database terbaca lagi.' };
  if (!d || !d.some(x => x.initial)) return { ok: false, msg: `Belum ada kode absensi tanggal ${fmtSerial(t)} di database (CMT attd_trx_driver). Semua driver N/A dan NOT AVA.` };
  return { ok: true, msg: '' };
};

// Status FPT (aturan HTML user, dipasang 24-Nov): kartu & popup SPK hanya menghitung FPT NEW / CARRY OVER (REPLAN, CANCEL, dan shipment
// yang tidak ada di CMT tidak dihitung). FPT null = CMT tidak terbaca -> tidak difilter supaya kartu tidak jadi 0.
const qdFptOk = f => f == null || f === 'NEW' || f === 'CARRY OVER';
// Kartu SPK tender (by Unit) & Total driver OR (aturan QUEDRIVE, keputusan user 11-Nov): shipment SPK onroad hari itu yang tidak cancel
// DAN dibawa driver aktif dalam scope (Exim Trailler / LOBP / ESA, driver utama atau kedua) DAN Status FPT NEW / CARRY OVER.
// Bentuk hasil mengikuti HTML 13Nov: Tipe Unit aktual = Tipe Trailer Master Unit menurut nopol shipment (unitTypeOf), N/A = nopol tidak ada
// di Master Unit (np), actSet = populasi driver snapshot History (Resume tanggal lama), best berisi rincian shipment untuk popup.
dayTotals = function (day, actSet) {
  const act = actSet || new Set(activeDriversAt(day).map(d => d.id)), seen = new Set(), best = new Map();
  const mk = () => ({ n: 0, t20: 0, t40: 0, oth: 0, np: 0, types: {} }), sp = { SPK: mk(), SPO: mk() };
  const addType = (o, k) => { k = String(k || '').trim() || '(kosong)'; o.types[k] = (o.types[k] || 0) + 1; };
  for (const r of S.dotsRows) {
    const [ship, d1, d2, td, tm, ex, , , , tp, ts, fpt, nopolD] = r;
    if (onDay(td, tm, ex) !== day) continue;
    const np = shipNopol(ship, nopolD), ut = unitTypeOf(np), g = unitGroup(ut);
    if (!seen.has(ship) && qdFptOk(fpt) && (act.has(d1) || act.has(d2))) { seen.add(ship); const o = sp[ts]; if (o) { o.n++; if (g === 'n') o.np++; else o[grpKey(g)]++; if (g === 'o') addType(o, ut); } }
    const key = td * 1440 + tm;
    for (const d of [d1, d2]) if (d && act.has(d)) { const c = best.get(d); if (!c || key >= c.key) best.set(d, { key, g, tp, ut, np, ship, td, tm, cust: r[6] || '', order: r[7] || '', route: r[8] || '', ts: ts || '', fpt: fpt || '' }); }
  }
  const or = mk(); or.n = best.size; best.forEach(v => { if (v.g === 'n') or.np++; else or[grpKey(v.g)]++; if (v.g === 'o') addType(or, v.ut); });
  return { sp, or, best, hasType: true, hasTS: true, hasFPT: true };
};
// popup SPK (klik angka / chip kartu): aturan yang sama dengan kartu supaya jumlah baris = angka kartu
spkShips = function (day, grp) {
  const act = new Set(activeDriversAt(day).map(d => d.id)), seen = new Set(), nm = driverNameMap(), out = [];
  for (const r of S.dotsRows) {
    const [ship, d1, d2, td, tm, ex, cu, no, rt, , ts, fpt, nopolD] = r;
    if (onDay(td, tm, ex) !== day || ts !== 'SPK' || seen.has(ship) || !qdFptOk(fpt) || !(act.has(d1) || act.has(d2))) continue;
    seen.add(ship); const np = shipNopol(ship, nopolD), ut = unitTypeOf(np), g = unitGroup(ut); if (grp !== 'all' && g !== grp) continue;
    out.push({ drv: [d1, d2].filter(x => x && x !== '-'), ship, cust: cu || '', order: no || '', route: rt || '', np, ut, ts, fpt: fpt || '', td, tm, g });
  }
  out.forEach(x => { x.names = x.drv.map(id => nm.get(id) || ''); });
  return out.sort((a, b) => String(a.ut).localeCompare(String(b.ut)) || (a.td * 1440 + a.tm) - (b.td * 1440 + b.tm) || String(a.ship).localeCompare(String(b.ship)));
};
// sama dengan showSpk HTML 13Nov (termasuk kolom Status FPT dari CMT) dengan penjelasan aturan QUEDRIVE
showSpk = function (grp) {
  const t = todaySerial(), list = spkShips(t, grp), hhm = m => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
  const lab = grp === 'all' ? '' : ' · ' + unitLabel(grp), types = {}, cnt = { '20 FT': 0, '40 FT': 0, Lainnya: 0, 'N/A': 0 };
  list.forEach(x => { cnt[unitLabel(x.g)]++; if (x.g === 'o') { const k = String(x.ut).trim(); types[k] = (types[k] || 0) + 1; } });
  const heads = [{ t: 'Customer', l: 1 }, { t: 'No. Order', l: 1 }, { t: 'No. Shipment', l: 1 }, { t: 'Rute', l: 1 }, { t: 'Nopol' }, { t: 'Tipe Unit' }, { t: 'Tipe Shipment' }, { t: 'Tender' }, { t: 'Status FPT' }, { t: 'ID Driver', l: 1 }, { t: 'Nama', l: 1 }];
  const idC = x => x.drv.map(id => `<div>${esc(id)}</div>`).join(''), nmC = x => x.drv.map((id, i) => `<div>${esc(x.names[i]) || '-'}</div>`).join('');
  const rows = list.map(x => [esc(x.cust) || '-', esc(x.order) || '-', esc(x.ship), esc(x.route) || '-', esc(x.np) || '-', esc(x.ut) || 'N/A', esc(x.ts) || '-', `<span class="mono dt">${dtHtml(fmtDTL(x.td, hhm(x.tm)))}</span>`, esc(x.fpt) || '-', idC(x), nmC(x)]);
  popOpen('SPK tender (by Unit)' + lab, `${list.length} shipment`, `Shipment SPK onroad pada ${esc(fmtSerial(t))} (tanggal = terbesar antara tanggal eksekusi dan tanggal tender), tidak cancel, dan <b>dibawa driver aktif Exim Trailer / LOBP / ESA</b> (driver 1 atau 2), dengan <b>Status FPT NEW atau CARRY OVER</b> (CMT dots_trx_dashboard; REPLAN dan CANCEL tidak dihitung), per shipment unik. <b>Tipe Unit</b> = Tipe Trailer di Master Unit (FMS) menurut nopol shipment (unit aktual), bukan tipe truk di shipment; N/A = nopol tidak ada di Master Unit.${(grp === 'all' || grp === 'o') && Object.keys(types).length ? ' Rincian tipe unit Lainnya: ' + typesText(types) + '.' : ''}`, heads, rows,
    grp === 'all' ? resumeHtml('Resume tipe unit', Object.entries(cnt)) : '', 'xwide');
};
{ const k = $('#count-spk'); if (k) k.closest('.kpi').title = 'SPK tender (by Unit): jumlah shipment SPK yang onroad hari ini (tanggal terbesar antara tanggal eksekusi dan tanggal tender), tidak cancel, dan dibawa driver aktif Exim Trailer / LOBP / ESA (driver utama atau kedua), Status FPT NEW atau CARRY OVER (REPLAN dan CANCEL tidak dihitung; sumber CMT), dihitung per shipment unik. Rincian 20 FT / 40 FT / Lainnya / N/A dari Tipe Trailer di Master Unit (FMS) menurut nopol shipment; N/A = nopol tidak ada di Master Unit. Klik angka atau rincian untuk daftar shipment. Sumber: shipment Quickapps.'; }

// Depo: dropdown dari Quickapps mst_depo (dipakai patch renderListAntrian di build)
function qdDepoCell(d) {
  const list = QD.depo || [], cur = d.depo || '', opts = (cur && !list.includes(cur) ? [cur] : []).concat(list);
  return `<select class="cell-in" data-id="${esc(d.id)}" data-key="${esc(qkey(d))}" data-f="depo" title="${esc(cur)}"${d.retired ? ' disabled' : ''}><option value="">Pilih depo...</option>${opts.map(v => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select>`;
}
// List Antrian tidak digambar ulang selama dropdown / isian di dalamnya sedang dipakai
const _qdRenderQueueSafe = renderQueueSafe;
renderQueueSafe = function () {
  const ae = document.activeElement;
  if (ae && ae.tagName === 'SELECT' && $('#tbAntrian').contains(ae)) { queuePending = true; return; }
  _qdRenderQueueSafe();
};

// sel Status P2H (Master Unit & List Antrian): status terakhir apa adanya + jam inspeksi terakhir di tooltip
p2hCell = function (nopol, day) {
  if (!String(nopol || '').trim()) return '';
  const x = p2hRec(nopol, day);
  if (!x) return naPill('Tidak ada riwayat P2H untuk unit ini di puninar_p2h.');
  const k = qdIsoKey(x.r.orig), ago = k == null ? null : Math.floor((keyAt() - k) / 1440);
  if (x.expired || x.r.st === 'BELUM') { const j = Math.floor((keyAt(day) - k) / 60);   // READY lewat 24 jam = BELUM
    return `<span class="pill c-O" title="${esc(`P2H terakhir READY ${soTxt(k)} (${j < 48 ? j + ' jam' : Math.floor(j / 24) + ' hari'} lalu): READY hanya berlaku 24 jam, unit belum P2H ulang.`)}">BELUM</span>`; }
  const tip = k == null ? 'Status P2H terakhir' : `P2H terakhir ${soTxt(k)}` + (ago > 0 ? ` (${ago} hari lalu)` : ' (hari ini)');
  return `<span class="pill ${p2hClass(x.r.st)}" title="${esc(tip)}">${esc(x.r.st)}</span>`;
};
// ikon kuning 24h DIHAPUS (user 30-Nov): READY lewat 24 jam sudah tampil BELUM, jadi Master Unit cukup pil status
function qdP2hMaster(nopol) { return p2hCell(nopol); }
document.head.insertAdjacentHTML('beforeend', `<style>
</style>`);

/* ---------- judul kolom: teks + filter saat hover (12-Nov) ----------
   Klik judul: A-Z -> Z-A -> kembali ke urutan bawaan. Kolom yang diurut diberi warna + ▲/▼; kolom yang difilter diberi ikon corong.
   Tombol filter per kolom (corong) muncul di kanan atas judul saat kursor diarahkan; layar sentuh: selalu tampil.
   noFilter = tanpa filter kolom (List Driver). Menggantikan sfTh HTML user (List Antrian, Master, History). */
const QD_IC_FLT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18l-7 8v6l-4 2v-8z"/></svg>';
sfTh = function (id, i, label, cls, noFilter) {
  const st = sfState(id), s = st.sort && st.sort.c === i, f = !!(st.ex[i] && st.ex[i].size);
  const ind = (s ? `<span class="qd-ind">${st.sort.dir > 0 ? '▲' : '▼'}</span>` : '') + (f ? `<span class="qd-ind qd-indf" title="Kolom ini sedang difilter">${QD_IC_FLT}</span>` : '');
  const colF = !noFilter
    ? `<span class="qd-thc"><button type="button" class="sh-f${f ? ' on' : ''}" data-sff="${id}:${i}" title="Filter kolom ${esc(label)}" aria-label="Filter kolom ${esc(label)}">${QD_IC_FLT}</button></span>` : '';
  const tip = s ? (st.sort.dir > 0 ? 'Urut A-Z. Klik untuk Z-A' : 'Urut Z-A. Klik untuk kembali ke urutan bawaan') : 'Klik untuk mengurutkan';
  return `<th class="rawh qd-th${cls ? ' ' + cls : ''}${s ? ' sorted' : ''}${f ? ' filtered' : ''}"><span class="sh-lbl" data-sfs="${id}:${i}" title="${tip}">${typeof sfLbl === 'function' ? sfLbl(label).replace('Nopol <br>Unit', 'Nopol&nbsp;Unit') : esc(label)}${ind}</span>${colF}</th>`;   // sfLbl (HTML 13Nov): pemenggalan judul "SJ Outs. (hari)" dan "Nopol / Unit"
};
// klik judul: siklus A-Z -> Z-A -> tanpa urut (ditangkap sebelum handler HTML yang hanya membolak-balik arah)
document.addEventListener('click', e => {
  const el = e.target.closest('[data-sfs]'); if (!el) return;
  e.stopPropagation(); e.preventDefault();
  const [id, c] = el.dataset.sfs.split(':'), i = +c, st = sfState(id);
  st.sort = !st.sort || st.sort.c !== i ? { c: i, dir: 1 } : st.sort.dir > 0 ? { c: i, dir: -1 } : null;
  closeRawPop(); if (SFREG[id]) SFREG[id].render();
}, true);
document.head.insertAdjacentHTML('beforeend', `<style>
  table.t thead th,table.t.auto thead th{vertical-align:bottom!important}
  #v-history table.hs-t thead th{vertical-align:middle!important}   /* tabel Resume (HTML 13Nov): judul 2 baris tetap di tengah */
  th.qd-th .sh-lbl{cursor:pointer;line-height:1.25;text-wrap:balance}
  th.qd-th .sh-lbl:hover{color:var(--accent)}
  th.qd-th:not(.sorted) .sh-lbl:hover::after{content:'\\2195';margin-left:3px;font-size:10px;opacity:.7}
  .qd-ind{display:inline-block;margin-left:3px;color:var(--accent);font-size:9px;vertical-align:1px}
  .qd-ind svg,.qd-thc .sh-f svg{width:9px;height:9px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linejoin:round;vertical-align:-1px}
  .qd-indf svg{fill:var(--accent);stroke:var(--accent)}
  th.qd-th.sorted .sh-lbl,th.qd-th.filtered .sh-lbl{color:var(--accent)}
  .qd-thc{position:absolute;right:2px;top:3px;display:inline-flex;padding:1px 1px 1px 10px;opacity:0;pointer-events:none;transition:opacity .12s;background:linear-gradient(90deg,transparent,var(--surface2) 9px)}
  th.qd-th:hover .qd-thc,th.qd-th:focus-within .qd-thc{opacity:1;pointer-events:auto}
  .qd-thc .sh-f{margin:0;min-width:17px;height:17px;line-height:15px;padding:0 3px;border:1px solid var(--border);border-radius:4px;background:var(--surface);color:var(--muted)}
  .qd-thc .sh-f.on{background:var(--accent);border-color:var(--accent);color:#fff}
  @media (hover:none){.qd-thc{position:static;opacity:1;pointer-events:auto;background:none;padding:0;margin-left:3px}}
</style>`);

/* ---------- tombol Filter (pop up) di Master Driver & Master Unit, seperti versi PHP ----------
   Pilihan diambil dari nilai yang ada di data; tidak dicentang dalam satu kelompok = semua. */
function qdPopFilter(id, title, inputSel, fields, getList, rerender) {
  const sel = Object.fromEntries(fields.map(f => [f[0], new Set()]));
  const lab = v => (v === '' || v === '-' ? 'Tidak ada data' : v);
  $(inputSel).insertAdjacentHTML('afterend', `<div class="df-wrap" id="${id}Wrap"><button class="btn qd-fbtn" id="${id}Btn" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="${id}Panel"><svg class="ic" viewBox="0 0 24 24"><path d="M3 5h18l-7 8v6l-4 2v-8z"/></svg>Filter<span class="df-n" id="${id}Count" hidden>0</span></button>` +
    `<div class="df-panel" id="${id}Panel" role="dialog" aria-label="${title}" hidden><div class="df-h"><b>${title}</b><button class="modal-x" data-x type="button" aria-label="Tutup">&times;</button></div><div id="${id}Body"></div>` +
    `<div class="df-act"><button class="btn" data-reset type="button">Reset</button><button class="btn primary" data-x type="button">Terapkan</button></div></div></div>`);
  const wrap = $('#' + id + 'Wrap'), panel = $('#' + id + 'Panel'), btn = $('#' + id + 'Btn');
  const active = () => fields.reduce((n, [k]) => n + sel[k].size, 0);
  const badge = () => { const n = active(), c = $('#' + id + 'Count'); c.textContent = n; c.hidden = !n; btn.classList.toggle('on', n > 0); };
  const body = () => {
    const list = getList();
    $('#' + id + 'Body').innerHTML = fields.map(([k, l, get, order]) => {
      const vals = [...new Set(list.map(get).concat([...sel[k]]))];
      const rank = v => { const i = (order || []).indexOf(v); return i < 0 ? 99 : i; };
      vals.sort((a, b) => rank(a) - rank(b) || (a === '-' || a === '') - (b === '-' || b === '') || String(a).localeCompare(String(b)));
      return `<div class="df-g" role="group" aria-label="${l}"><div class="df-l">${l}</div><div class="df-opts">` +
        vals.map(v => `<label class="df-o"><input type="checkbox" data-k="${k}" value="${esc(v)}"${sel[k].has(v) ? ' checked' : ''}>${esc(lab(v))}</label>`).join('') + '</div></div>';
    }).join('');
  };
  const toggle = open => { if (open == null) open = panel.hidden; if (open) body(); panel.hidden = !open; btn.setAttribute('aria-expanded', open); };
  btn.addEventListener('click', () => toggle());
  panel.addEventListener('click', e => { if (e.target.closest('[data-x]')) toggle(false); if (e.target.closest('[data-reset]')) { fields.forEach(([k]) => sel[k].clear()); body(); badge(); rerender(); } });
  panel.addEventListener('change', e => { const c = e.target; if (!c.dataset.k) return; sel[c.dataset.k][c.checked ? 'add' : 'delete'](c.value); badge(); rerender(); });
  document.addEventListener('click', e => { if (!panel.hidden && !wrap.contains(e.target)) toggle(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) { toggle(false); btn.focus(); } });
  return { ok: x => fields.every(([k, , get]) => !sel[k].size || sel[k].has(get(x))), active };
}
const QD_MDF = qdPopFilter('mdf', 'Filter Master Driver', '#searchMD', [
  ['proj', 'Project', d => qdProject((QD.drvById.get(d.id) || {}).project), ['Exim Trailer', 'LOBP', 'ESA']],
  ['tipe', 'Tipe Driver', d => qdTipe(d.id), ['DM', 'DOS']],
  ['klinik', 'Status Klinik', d => klinikOf(d.id) || '-', ['FIT', 'FOM', 'UNFIT']],
  ['ship', 'Last Shipment Status', d => (QD.drvById.get(d.id) || {}).last_shipment || '-', ['On Progress', 'Ready', 'Closed']]
], () => activeDrivers(), () => renderMasterDriver());
const QD_MUF = qdPopFilter('muf', 'Filter Master Unit', '#searchMU', [
  ['tipe', 'Tipe Unit', u => u.type || '-'],
  ['sub', 'Sub Status', u => u.sub || '-'],
  ['p2h', 'Status P2H', u => p2hOf(u.nopol) || 'N/A', ['READY', 'BELUM', 'BREAKDOWN', 'PREVENTIVE', 'N/A']]
], () => activeUnits(), () => renderMasterUnit());

/* ---------- Master Driver (versi PHP: Project, Status Klinik, Last Shipment, Last Unloading, Last Location) ---------- */
const QD_TRACK_URL = 'https://app.puninar.com/3/public/live-tracking?licenseNumber=';
const QD_SHIP_LABEL = { ONPROGRESS: 'On Progress', READY: 'Ready', CLOSED: 'Closed', FORCECLOSED: 'Closed' };
// pil Last Shipment: satu gaya untuk Master Driver dan detail ▾ List Driver (Closed hijau, Ready biru, On Progress oranye)
const QD_SH_CLS = { Closed: 'sh-cl', Ready: 'sh-rd', 'On Progress': 'sh-op' };
const qdShipTag = st => `<span class="pill sh ${QD_SH_CLS[st] || 'sh-op'}">${esc(st)}</span>`;
const qdShipPill = st => st ? qdShipTag(st) : '<span class="note" title="Tidak ada shipment 7 hari terakhir">-</span>';
function qdLastLoc(x) {
  if (x && x.tracking_nopol) {
    const b64 = btoa(x.tracking_nopol).replace(/\+/g, '%2B').replace(/\//g, '%2F');
    return `<a class="btn trk" href="${QD_TRACK_URL}${b64}" target="_blank" rel="noopener" title="Live tracking ${esc(x.tracking_nopol)} (${esc(x.last_shipment || '')})">Lokasi</a>`;
  }
  const why = !x ? 'Data driver belum termuat' : x.nopol_driver_lain ? `Nopol ${x.nopol || ''} sekarang dipakai shipment driver lain (${x.nopol_driver_lain})`
    : x.last_shipment === 'Closed' ? 'Shipment terakhir sudah Closed' : x.last_shipment ? 'Nopol shipment tidak ada' : 'Tidak ada shipment 7 hari terakhir';
  return `<span class="note" title="${esc(why)}">-</span>`;
}
const qdProject = p => (p === 'Exim Trailler' ? 'Exim Trailer' : p || '-');
const qdMdCols = t => [
  { label: 'ID Driver', get: d => d.id }, { label: 'Nama Driver', cls: 'l', get: d => d.nama }, { label: 'Catatan', cls: 'l', get: d => noteDriver(d.id, t) },
  { label: 'Project', get: d => qdProject((QD.drvById.get(d.id) || {}).project) }, { label: 'Pool', get: d => d.pool || OWN_POOL }, { label: 'Status Klinik', get: d => klinikOf(d.id) || 'N/A' },
  { label: 'Last Shipment Status', get: d => (QD.drvById.get(d.id) || {}).last_shipment || '-' },
  { label: 'Last Unloading', cls: 'l', get: d => (QD.drvById.get(d.id) || {}).last_unloading || '-' },
  { label: 'Last Location', get: d => ((QD.drvById.get(d.id) || {}).tracking_nopol ? 'Lokasi' : '-') }
];
renderMasterDriver = function () {
  const t = todaySerial(), cols = qdMdCols(t);
  if (inEditing($('#v-masterDriver'))) { pendingViews.add('masterDriver'); return; }
  const list = msearch(activeDrivers(), cols, MSEARCH.md).filter(QD_MDF.ok);
  SFREG.md = { names: cols.map(c => c.label), matrix: () => sfMatrix(list, cols), render: renderMasterDriver };
  $('#mdHead').innerHTML = '<th>No</th>' + cols.map((c, i) => sfTh('md', i, c.label, c.cls)).join('');
  const view = sfApply('md', list, cols);
  qdNoteSuggest('drivers', activeDrivers().map(d => d.id));
  $('#tbMD').innerHTML = view.length ? view.map((d, i) => {
    const x = QD.drvById.get(d.id) || {}, note = noteDriver(d.id, t);
    return `<tr><td class="num">${i + 1}</td><td>${esc(d.id)}</td><td class="l">${esc(d.nama)}</td>` +
      `<td class="l"><input type="text" class="cell-in note-in" data-note="drivers" data-k="${esc(d.id)}" value="${esc(note)}" title="${esc(note)}" placeholder="Tulis catatan..."${CAN_WRITE ? '' : ' disabled'}></td>` +
      `<td>${esc(qdProject(x.project))}</td><td title="Pool dari akses role: project Exim Trailer / LOBP / ESA = Pool Nagrak Trailer (data driver DMS tidak punya kolom pool)">${esc(d.pool || OWN_POOL)}</td><td>${klinikCell(d.id)}</td><td>${qdShipPill(x.last_shipment)}</td>` +
      (x.last_unloading ? `<td class="l" title="Tiba ${esc(x.last_unloading_at || '')}">${esc(x.last_unloading)}</td>` : '<td class="note" title="Tidak ada stop bongkar dalam 7 hari terakhir">-</td>') +
      `<td>${qdLastLoc(x)}</td></tr>`;
  }).join('') : `<tr><td colspan="10" class="empty-row">${!S.loaded.api ? 'Memuat data driver dari database…' : !QD.ok && !S.masterDB.length ? 'Data driver tidak bisa dimuat: ' + esc(QD.err) : 'Tidak ada driver yang cocok dengan pencarian / filter'}</td></tr>`;
  const per = {}; activeDrivers().forEach(d => { const p = qdProject((QD.drvById.get(d.id) || {}).project); per[p] = (per[p] || 0) + 1; });
  $('#cntMD').textContent = activeDrivers().length + ' driver aktif ' + OWN_POOL + ' (' + Object.entries(per).map(([p, n]) => p + ' ' + n).join(', ') + ') · sumber DMS' + (view.length === activeDrivers().length ? '' : ` · menampilkan ${view.length}`);
  $('#resetMD').hidden = !(sfActive('md') || MSEARCH.md.trim());
};

/* ---------- Master Unit (FMS: Pool, Catatan maks 12 karakter, Status P2H). Status FMS BD dihapus (user 30-Nov) ---------- */
const qdMuCols = t => [
  { label: 'Nopol Unit', cls: 'l', get: u => u.nopol }, { label: 'Tipe Unit', get: u => u.type || '-' }, { label: 'Catatan', cls: 'l', get: u => noteUnit(u.nopol, t) },
  { label: 'Pool', get: u => u.pool || '-' }, { label: 'Sub Status', get: u => u.sub || '-' },
  { label: 'Status P2H', get: u => p2hOf(u.nopol) || 'N/A' }
];
renderMasterUnit = function () {
  const t = todaySerial(), cols = qdMuCols(t);
  if (inEditing($('#v-masterUnit'))) { pendingViews.add('masterUnit'); return; }
  const list = msearch(activeUnits(), cols, MSEARCH.mu).filter(QD_MUF.ok);
  SFREG.mu = { names: cols.map(c => c.label), matrix: () => sfMatrix(list, cols), render: renderMasterUnit };
  $('#muHead').innerHTML = '<th>No</th>' + cols.map((c, i) => sfTh('mu', i, c.label, c.cls)).join('');
  const view = sfApply('mu', list, cols);
  qdNoteSuggest('units', activeUnits().map(u => normPlat(u.nopol)));
  $('#tbMU').innerHTML = view.length ? view.map((u, i) => {
    const note = noteUnit(u.nopol, t);
    return `<tr><td class="num">${i + 1}</td><td class="l">${esc(u.nopol)}</td><td>${esc(u.type || '-')}</td>` +
      `<td class="l"><input type="text" class="cell-in note-in" data-note="units" data-k="${esc(normPlat(u.nopol))}" value="${esc(note)}" title="${esc(note || 'Maksimal 12 karakter')}" maxlength="12" placeholder="Tulis catatan..."${CAN_WRITE ? '' : ' disabled'}></td>` +
      `<td>${esc(u.pool || '-')}</td><td>${esc(u.sub || '-')}</td><td class="wrap">${qdP2hMaster(u.nopol)}</td></tr>`;
  }).join('') : `<tr><td colspan="7" class="empty-row">${!S.loaded.api ? 'Memuat data unit dari database…' : !QD.ok && !S.unitDB.length ? 'Data unit tidak bisa dimuat: ' + esc(QD.err) : 'Tidak ada unit yang cocok dengan pencarian / filter'}</td></tr>`;
  const src = (S.unitDB[0] || {}).sumber === 'Quickapps' ? 'cadangan Quickapps (FMS tidak terbaca)' : 'FMS fl_mst_fleet_otm';
  $('#cntMU').textContent = activeUnits().length + ' unit aktif Pool Nagrak Trailer · sumber ' + src + ' · Status P2H puninar_p2h' +(view.length === activeUnits().length ? '' : ` · menampilkan ${view.length}`);
  $('#resetMU').hidden = !(sfActive('mu') || MSEARCH.mu.trim());
  refreshUnitList();
};
// render Master yang tertunda karena sedang mengetik catatan
const _qdRefreshOpenViews = refreshOpenViews;
refreshOpenViews = function (force) {
  for (const v of ['masterDriver', 'masterUnit']) if (pendingViews.has(v) && !inEditing($('#v-' + v))) { pendingViews.delete(v); v === 'masterDriver' ? renderMasterDriver() : renderMasterUnit(); }
  _qdRefreshOpenViews(force);
};
document.addEventListener('focusout', () => setTimeout(() => refreshOpenViews(), 60));

/* ---------- menu Upload dihapus (user 26-Nov): semua data dibaca langsung dari database ----------
   Tombol menu dan halamannya dibuang. Fungsi upload HTML tetap dinonaktifkan sebagai pengaman. */
renderData = function () {};
{ const b = document.querySelector('.side-btn[data-v="data"]'); if (b) b.remove(); const v = $('#v-data'); if (v) v.remove(); }
const QD_UPLOAD_OFF = 'Upload file belum aktif: data diambil langsung dari database.';
ingestFiles = async function () { toast(QD_UPLOAD_OFF); };
clearSlot = async function () { toast(QD_UPLOAD_OFF); };
pickSlot = function () { toast(QD_UPLOAD_OFF); };
resetMaster = function () { toast(QD_UPLOAD_OFF); };
handleMasterUpload = async function (e) { if (e && e.target) e.target.value = ''; toast(QD_UPLOAD_OFF); };
/* status sumber data versi database (tampilan lama Sumber Data, tidak dipakai sejak menu Upload dihapus) */
const qdRenderSumberData = function () {
  const row = (n, title, ok, info, src) => `<div class="slot"><div class="slot-h"><span class="n">${n}</span>${title}</div><div class="${ok ? 'ok' : 'miss'}">${ok ? '✓ ' + info : info}</div><div class="fn">${src}</div></div>`;
  const nShip = (QD.ship && QD.ship.rows || []).length, t = todaySerial(), abs = QD.days.get(t) || [];
  $('#v-data').innerHTML = `<div class="page-h"><h2>Sumber Data</h2><p>Semua data diambil langsung dari database (tidak perlu upload file). Diperbarui otomatis tiap menit${QD.at ? '; terakhir ' + esc(fmtTs(QD.at)) : ''}.${QD.ok ? '' : ' <b style="color:var(--danger)">Gagal membaca: ' + esc(QD.err) + '</b>'}</p></div>
  <div class="panel"><h3>Data yang dipakai aplikasi</h3><div class="slots">
    ${row(1, 'Master Driver', S.masterDB.length > 0, S.masterDB.length + ' driver aktif', 'DMS puninar_dms (project sesuai akses role) · aktif dari is_active DMS')}
    ${row(2, 'Master Unit', S.unitDB.length > 0, S.unitDB.length + ' unit aktif', 'FMS fl.fl_mst_fleet_otm (aktif, Pool Nagrak Trailer) · Sub Status dari Quickapps MST_UNIT_TAHUN')}
    ${row(3, 'Kode Absensi & jam Absen MTA', abs.some(x => x.initial), abs.filter(x => x.initial).length + ' driver berkode absen hari ini (' + abs.filter(x => x.sumber_absen === 'cmt').length + ' dari CMT)', 'CMT cmt_db attd.attd_trx_driver (real time: Masuk = X, Dalam Perjalanan = OR, Izin = I, Sakit = S; jam absen asli; Off = Izin dengan alasan off) · cadangan Quickapps trx_dms_absent hanya bila CMT tidak terbaca')}
    ${row(4, 'Shipment (pengganti DOTS & GPS Tracking)', nShip > 0, nShip + ' shipment, tender sejak ' + esc(QD.ship ? QD.ship.sejak : '-'), 'Quickapps trx_gps_tracking + trx_shipment_preparation')}
    ${row(5, 'Status P2H', S.p2hBy.size > 0, S.p2hBy.size + ' unit punya P2H', 'puninar_p2h check_records (status P2H terakhir, tanpa batas umur)')}
    ${row(6, 'Status Klinik', QD.klinikOk !== false && S.klinikBy.size > 0, QD.klinikOk === false ? 'Gagal membaca Pevo Clinic: Status Klinik semua N/A' : [...S.klinikBy.keys()].filter(k => klinikOf(k)).length + ' driver berstatus klinik berlaku (' + S.klinikBy.size + ' punya pemeriksaan 8 hari terakhir)', 'Pevo Clinic puninar_clinic checkup_results (FIT / FOM / UNFIT; berlaku 24 jam sejak pemeriksaan, diperpanjang sampai Last Shipment closed bila dipairing dalam 24 jam itu)')}
    ${row(7, 'Status FMS BD', S.bdRows.length > 0, [...S.bdBy.values()].filter(a => a[0].status === 'BD').length + ' unit BD', 'FMS service order → receive → work order / hand over (SO 30 hari terakhir)')}
    ${row(8, 'SJ Outstanding', !QD.sjErr && QD.sj !== null, (QD.sj || []).length + ' SJ belum kembali (semua pool)', 'odongnew_db so.so_trx_document (tender mulai 01-Nov-2026)' + (QD.sjErr ? ' · gagal: ' + esc(QD.sjErr) : ''))}
    ${row(9, 'Penyimpanan aplikasi', MODE === 'server', MODE === 'server' ? 'Database QUEDRIVE' : 'Tidak terhubung (baca saja)', 'qd_antrian, qd_history, qd_setting, qd_catatan')}
  </div></div>`;
};

/* ---------- bar status kiri bawah ---------- */
renderShareBar = function () {
  const b = $('#shareBar');
  if (!DBREADY || !S.loaded.api) { b.className = 'sharebar loc'; b.textContent = 'Memuat data dari database…'; return; }
  if (!QD.ok) { b.className = 'sharebar ro'; b.innerHTML = `Data sumber tidak terbaca: ${esc(QD.err)}.` + (QD.at ? ` Menampilkan data ${esc(fmtTs(QD.at))}.` : ''); return; }
  if (MODE !== 'server') { b.className = 'sharebar ro'; b.innerHTML = '<b>Database QUEDRIVE tidak terhubung</b>: antrian dan catatan tidak bisa diubah. Muat ulang halaman setelah server berjalan.'; return; }
  b.className = 'sharebar srv'; b.textContent = `Data sumber diperbarui ${fmtTs(QD.at)}. Antrian & catatan tersimpan di database QUEDRIVE (dipakai bersama).`;
};

/* ---------- RAW Data & tanggal aplikasi: absensi tanggal lain dimuat dari database ---------- */
const _qdRenderRaw = renderRaw;
renderRaw = function () { _qdRenderRaw(); const d = RAWSEL.day; if (d != null && !QD.days.has(d)) qdEnsureDay(d).then(ok => { if (ok && curView === 'raw') _qdRenderRaw(); }); };
/* ---------- simulasi tanggal dihapus (user 26-Nov): chip jam hanya menampilkan tanggal-jam sekarang, tidak bisa diklik ---------- */
setAsOf = function () {};
toggleAsofPop = function () {};
{ const b = $('#clockBtn'); b.removeAttribute('aria-haspopup'); b.removeAttribute('aria-expanded'); b.removeAttribute('aria-controls'); b.removeAttribute('title'); b.style.cursor = 'default'; }
// paintAsOf HTML menulis ulang tooltip "Klik untuk memilih tanggal..." -> dibuang (user 30-Nov: hover pilih tanggal dihapus)
const _qdPaintAsOf = paintAsOf;
paintAsOf = function () { _qdPaintAsOf(); $('#clockBtn').removeAttribute('title'); };
document.head.insertAdjacentHTML('beforeend', '<style>#asofPop,#clockDev{display:none!important}button.clock:hover{filter:none}' +
  '.qd-rf{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border:1px solid var(--accent);border-radius:7px;background:var(--accent-bg);color:var(--accent);cursor:pointer;padding:0}' +
  '.qd-rf:hover{filter:brightness(.95)}.qd-rf:disabled{cursor:wait;opacity:.7}.qd-rf svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}' +
  '.qd-rf.spin svg{animation:qdspin .8s linear infinite}@keyframes qdspin{to{transform:rotate(360deg)}}' +
  '.qd-upd{font-size:11px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}.qd-upd.err{color:var(--danger)}' +
  '@media (max-width:760px){.qd-upd{display:none}}</style>');

/* ---------- tombol refresh + "Terakhir diperbarui" di sebelah tanggal (user 30-Nov) ----------
   Otomatis tetap tiap 60 detik (server cache 2 menit). Tombol = ambil ulang sekarang tanpa cache server (segar=1).
   Waktu yang ditampilkan = jam data dibaca dari database (header X-QD-Data-At), bukan jam browser menerima. */
function qdFmtUpd(ms) {
  const d = new Date(ms), h = d.getHours(), p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} ${h % 12 || 12}:${p(d.getMinutes())}:${p(d.getSeconds())} ${h < 12 ? 'AM' : 'PM'}`;
}
function qdPaintUpd() {
  const el = $('#qdUpd'); if (!el) return;
  const at = QD.dataAt || QD.at;
  el.classList.toggle('err', !QD.ok && S.loaded.api);
  el.textContent = at ? 'Terakhir diperbarui: ' + qdFmtUpd(at) : 'Memuat data…';
  el.title = (!QD.ok && S.loaded.api ? 'Gagal memuat data terbaru: ' + QD.err + '. ' : '') + 'Data diperbarui otomatis tiap 1 menit (data database paling lama 2 menit). Klik tombol refresh untuk ambil ulang sekarang.';
}
{
  $('#clockBtn').closest('.clock-wrap').insertAdjacentHTML('afterend',
    '<button type="button" class="qd-rf" id="qdRf" title="Refresh data sekarang" aria-label="Refresh data"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/></svg></button>' +
    '<span class="qd-upd" id="qdUpd" aria-live="polite">Memuat data…</span>');
  $('#qdRf').onclick = async () => {
    const b = $('#qdRf'); if (b.disabled) return;
    b.disabled = true; b.classList.add('spin');
    try { await qdLoad(true); } finally { b.disabled = false; b.classList.remove('spin'); qdPaintUpd(); }
  };
}

/* ---------- Excel rapi (user 30-Nov): judul kolom berwarna, lebar kolom otomatis, garis, baris selang-seling ----------
   Semua download Excel HTML lewat saveWb(). SheetJS biasa tidak bisa menulis warna, jadi saat menyimpan dipakai
   xlsx-js-style (SheetJS 0.18.5 + style, file lokal) yang dimuat terpisah tanpa menimpa XLSX halaman.
   Bila gagal dimuat, file tetap dibuat tanpa warna. */
let QD_XS = null;
async function qdXs() {
  if (QD_XS) return QD_XS;
  const r = await fetch('/assets/js/xlsx-style.bundle.js'); if (!r.ok) throw new Error('xlsx-style ' + r.status);
  QD_XS = new Function(await r.text() + '\n;return XLSX;')();   // var XLSX di dalam fungsi = lokal, XLSX halaman tetap
  return QD_XS;
}
const QX = { hd: '1F4E79', hd2: '2E75B6', grp2: '0E6B6B', zebra: 'F3F7FC', line: 'C9D3E0', tot: 'DDEBF7', font: 'Calibri' };
function qdStyleSheet(ws, name) {
  if (!ws || !ws['!ref']) return;
  const U = XLSX.utils, rg = U.decode_range(ws['!ref']), merges = ws['!merges'] || [];
  const nHead = merges.some(m => m.s.r === 0 && m.e.r >= 1) ? 2 : 1;                 // Resume: 2 baris judul (kelompok + kolom)
  const wideMerge = (r, c) => merges.some(m => m.s.r === r && m.s.c === c && m.e.c > m.s.c);
  const side = rgb => ({ style: 'thin', color: { rgb } }), border = rgb => ({ top: side(rgb), bottom: side(rgb), left: side(rgb), right: side(rgb) });
  const isDate = c => c && c.t === 'n' && c.z && /[dy]/i.test(String(c.z));
  const txtLen = c => (isDate(c) ? (/h/.test(c.z) ? 15 : 9) : String(c.w != null ? c.w : c.v).split('\n').reduce((a, s) => Math.max(a, s.length), 0));
  const MAXW = name === 'Petunjuk' ? 80 : 45;
  const cols = [];
  for (let C = rg.s.c; C <= rg.e.c; C++) {
    let w = 4, wBody = 0, allShort = true, anyBody = false;
    for (let R = rg.s.r; R <= rg.e.r; R++) {
      const c = ws[U.encode_cell({ r: R, c: C })]; if (!c || c.v == null || c.v === '') continue;
      if (R < nHead && wideMerge(R, C)) continue;                                 // judul kelompok gabungan tidak menentukan lebar
      const len = txtLen(c);
      if (R < nHead) {                                                           // judul panjang dibungkus 2 baris, bukan melebarkan kolom
        const word = String(c.v).split(/\s+/).reduce((a, s) => Math.max(a, s.length), 0);
        w = Math.max(w, len <= 12 ? len + 3 : Math.max(Math.ceil(len / 2) + 3, word + 3));
      }
      else { anyBody = true; wBody = Math.max(wBody, len); if (c.t !== 'n' && len > 16) allShort = false; }
    }
    cols[C] = { w: Math.min(Math.max(w, wBody + 2), MAXW), center: anyBody && allShort };
  }
  ws['!cols'] = cols.map(c => ({ wch: c.w }));
  const rawG = name === 'Status Driver' && typeof RAW_GIDX !== 'undefined' ? RAW_GIDX : null;   // RAW: warna judul selang-seling per kelompok kolom (sama dengan layar)
  const rows = ws['!rows'] = ws['!rows'] || [];
  for (let R = rg.s.r; R <= rg.e.r; R++) {
    const first = ws[U.encode_cell({ r: R, c: rg.s.c })], isTot = R >= nHead && first && /^(TOTAL|AVG)$/.test(String(first.v));
    let longest = 0;
    for (let C = rg.s.c; C <= rg.e.c; C++) {
      const a = U.encode_cell({ r: R, c: C }); let c = ws[a];
      if (!c) { c = ws[a] = { t: 's', v: '' }; }                                // sel kosong tetap diberi garis
      if (R < nHead) {
        let fill = R === 0 ? QX.hd : QX.hd2;
        if (rawG) { const h = String(c.v); if (rawG.has(h) && rawG.get(h) % 2) fill = QX.grp2; }
        c.s = { font: { name: QX.font, sz: 10, bold: true, color: { rgb: 'FFFFFF' } }, fill: { patternType: 'solid', fgColor: { rgb: fill } },
          alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: border('FFFFFF') };
        if (c.v != null && c.v !== '' && !wideMerge(R, C)) longest = Math.max(longest, Math.ceil((txtLen(c) + 1) / Math.max(1, (ws['!cols'][C] || {}).wch - 2)));
      } else {
        const zebra = !isTot && (R - nHead) % 2 === 1, long = c.v != null && c.t !== 'n' && txtLen(c) > cols[C].w - 2;
        c.s = { font: { name: QX.font, sz: 10, bold: !!isTot }, border: border(QX.line),
          alignment: { horizontal: (cols[C].center || C === rg.s.c && c.t === 'n') ? 'center' : 'left', vertical: 'center', wrapText: long } };
        if (isTot) c.s.fill = { patternType: 'solid', fgColor: { rgb: QX.tot } };
        else if (zebra) c.s.fill = { patternType: 'solid', fgColor: { rgb: QX.zebra } };
      }
    }
    if (R < nHead) rows[R] = { hpt: Math.max(22, 14 * Math.max(1, longest) + 6) };
  }
  if (nHead === 1 && rg.e.r > 0 && name !== 'Petunjuk') ws['!autofilter'] = { ref: U.encode_range({ s: { r: 0, c: rg.s.c }, e: { r: rg.e.r, c: rg.e.c } }) };
}
saveWb = async function (wb, filename) {
  let X = XLSX;
  try { X = await qdXs(); wb.SheetNames.forEach(n => qdStyleSheet(wb.Sheets[n], n)); }
  catch (e) { console.warn('Excel tanpa warna:', e); X = XLSX; }
  X.writeFile(wb, filename);
};

/* ---------- Asumsi: catatan sumber data versi database ---------- */
const _qdRenderAsumsi = renderAsumsi;
renderAsumsi = function () {
  _qdRenderAsumsi();
  const h = $('#v-asumsi .page-h');
  if (h) h.insertAdjacentHTML('beforeend', '<div class="alert-note">Di QUEDRIVE versi server, data tidak lagi diupload: semua sumber dibaca langsung dari database. Baris bertanda <b>versi server</b> sudah disesuaikan dengan aturan yang disepakati; penjelasan format file upload di bawah hanya untuk referensi.</div>');
  // baris yang aturannya berbeda di versi server (keputusan user): isi kolom kedua diganti
  const tag = '<span class="pill c-S" style="margin-right:6px">versi server</span>';
  const row = (label, html, add) => { const td = [...document.querySelectorAll('#v-asumsi tr')].map(tr => tr.cells).find(c => c && c.length > 1 && c[0].textContent.trim() === label); if (td) td[1].innerHTML = tag + (add ? td[1].innerHTML + ' ' + html : html); };
  row('Status Antrian (AVA / NOT AVA)', '<b>AVA</b> hanya bila Kode Absensi <b>X</b> (Pool) <b>dan</b> shipment terakhir sudah <b>closed / forceclosed</b> (atau tidak ada shipment 15 hari terakhir). <b>Shipment terakhir</b> = shipment dengan <b>tender terbaru</b>; bila jam tendernya sama (combo), yang belum closed yang dipakai. Kode OR, N/A, dan X yang shipment terakhirnya belum closed = <b>NOT AVA</b>, tetapi masih bisa dimasukkan ke antrian <b>manual</b> lewat konfirmasi (tercatat sebagai tambah manual; status AVA otomatis tidak berubah). AIS dan Off tidak bisa ditambahkan. Driver yang antri <b>sebelum hari ini</b>, sudah <b>dapat order</b> sejak antri (atau SUDAH manual), dan sudah <b>absen hari ini</b> otomatis <b>dikeluarkan</b> dari antrian (kembali ke List Driver). Yang belum dapat order atau belum absen tetap di antrian; driver belum absen tampil Kode Absensi <b>N/A</b> dan NOT AVA.');
  row('Jam & Absen MTA', 'Kode dan jam absen <b>real time</b> dari aplikasi absen driver (CMT <b>attd_trx_driver</b>): <b>Masuk = X</b>, <b>Dalam Perjalanan = OR</b>, <b>Izin = I</b>, <b>Sakit = S</b>; bila beberapa kali absen sehari dipakai absen <b>terakhir</b>, jam = jam absen pertama dari kode itu. Jadwal & Keluar diabaikan. Off dicatat di CMT sebagai <b>Izin</b> (alasan "off") sehingga masuk AIS. Driver tanpa absen CMT = <b>N/A</b>. Quickapps trx_dms_absent hanya cadangan bila CMT tidak bisa dibaca. X dan OR tampil dd-Mmm | HH:MM, O dan AIS "-", N/A = belum absen. Nilainya ikut tersimpan saat driver dimasukkan ke antrian.');
  row('Status Klinik', 'Status <b>driver</b> dari <b>Pevo Clinic</b> (puninar_clinic checkup_results), pemeriksaan terakhir: <b>FIT</b>, <b>FOM</b> (Fit On Medication, ditulis apa adanya), <b>UNFIT</b>. Berlaku <b>hanya pada tanggal pemeriksaan</b> (reset saat ganti hari, 00:00). Tanggal berikutnya atau tidak ada pemeriksaan = <b>N/A</b>. Status Klinik <b>tidak memengaruhi</b> status AVA.');
  row('Status P2H', 'Status <b>unit</b> = <b>status P2H TERAKHIR</b> dari puninar_p2h (check_records). <b>READY berlaku 24 jam</b> sejak inspeksi, lewat itu <b>BELUM</b> (belum P2H ulang); N/A = tidak ada riwayat P2H; BREAKDOWN / PREVENTIVE tanpa batas umur. Tooltip memuat waktu P2H terakhir dan umurnya. Status: <b>READY</b> hijau, <b>BREAKDOWN</b> merah, <b>PREVENTIVE</b> oranye. Pencocokan nopol tidak membedakan huruf besar / kecil, spasi, strip, atau titik.');
  row('Shipment valid', 'Shipment dari Quickapps (trx_gps_tracking + trx_shipment_preparation), tender 15 hari terakhir, <b>bukan cancel</b>, dengan driver 1 dan / atau 2. Cakupan dari server: shipment <b>POOL NAGRAK TRAILER</b> ditambah shipment yang <b>dibawa driver scope</b> (Exim Trailer / LOBP / ESA) walau pool-nya lain. Status FPT tidak ada di database sehingga tidak dipakai. Shipment yang sama pada driver dan tanggal yang sama dihitung satu kali.');
  row('SPK tender (by Unit)', 'Shipment <b>SPK</b> yang onroad hari ini (tanggal terbesar antara eksekusi dan tender), tidak cancel, dan <b>dibawa driver aktif Exim Trailer / LOBP / ESA</b> (driver 1 atau 2), dengan <b>Status FPT NEW atau CARRY OVER</b> (CMT dots_trx_dashboard; REPLAN, CANCEL, dan shipment yang tidak ada di CMT tidak dihitung; bila CMT tidak terbaca FPT tidak difilter), dihitung per shipment unik; SPO tidak dihitung (armada vendor). Rincian <b>20 FT / 40 FT / Lainnya / N/A</b> = Tipe Trailer di Master Unit (FMS) menurut nopol shipment; N/A = nopol tidak ada di Master Unit. Klik angka atau rincian untuk daftar shipment (Customer, No. Order, No. Shipment, Rute, Nopol, Tipe Unit, Tipe Shipment, Tender, ID Driver, Nama).');
  row('Pool (DOTS, SJ, bd_export, Master)', '<b>POOL NAGRAK TRAILER</b>. <b>Master Driver</b>: driver dari DMS (puninar_dms) dengan project <b>Exim Trailer, LOBP, ESA</b> (akses role QUEDRIVE) semuanya dihitung pool ini (data driver DMS tidak punya kolom pool). <b>Master Unit</b>: FMS fl_mst_fleet_otm ber-pool POOL NAGRAK TRAILER. <b>Shipment</b>: lihat Shipment valid. <b>SJ Outstanding</b>: odongnew so_trx_document; tab SJ Outstanding menyaring Pool.');
  const fixTxt = (label, from, to) => { const td = [...document.querySelectorAll('#v-asumsi tr')].map(tr => tr.cells).find(c => c && c.length > 1 && c[0].textContent.trim() === label); if (td) td[1].innerHTML = td[1].innerHTML.replace(from, to); };
  fixTxt('Tanda N/A', /\s*\(atau sudah lewat 24 jam\)/, ' (versi server: status P2H terakhir tanpa batas umur)');
  fixTxt('Tanggal aplikasi (development)', 'masa berlaku 24 jam P2H dan Klinik', 'status P2H terakhir dan Klinik');
  row('Resume', 'Kolom <b>X (00.00-11.59) / X (12.00-23.59)</b> memakai jam absen asli dari CMT (attd_trx_driver).', true);
  row('Sumber angka Resume', 'Versi server: snapshot sebelum 13-Nov-2026 belum punya ringkasan; ringkasannya dihitung sekali dari driver aktif scope saat ini + antrian di snapshot + absensi tanggal itu (database) + shipment, lalu disimpan ke snapshot (daftar driver snapshot lama tidak dipakai karena formatnya berbeda dan sebagian rusak). Shipment hanya dimuat 15 hari ke belakang, jadi tanggal yang lebih lama tanpa ringkasan ditulis "-".', true);
};

/* ---------- tampilan: sembunyikan kontrol upload master & filter aktif/nonaktif (master hanya data aktif dari database) ---------- */
document.head.insertAdjacentHTML('beforeend', `<style>
  #btnTplDriver,#btnTplUnit,label.btn:has(#fileMD),label.btn:has(#fileMU),#v-masterDriver tr.flt,#v-masterUnit tr.flt{display:none!important}
  /* baris filter disembunyikan -> judul kolom menempel di paling atas (tadinya top:34px sehingga ada celah berisi baris data saat digulir) */
  #v-masterDriver table.t thead tr.flt + tr th,#v-masterUnit table.t thead tr.flt + tr th{top:0}
  .toolbar.mtool{display:flex;gap:8px;align-items:center}
  .toolbar.mtool input[type=search]{flex:1;min-width:0}
  .pill.sh{border:1px solid;font-weight:700}
  .pill.sh-cl{background:rgba(22,163,74,.16);color:#15803D;border-color:#16A34A}
  .pill.sh-rd{background:rgba(47,111,222,.16);color:#2459B8;border-color:#2F6FDE}
  .pill.sh-op{background:rgba(217,130,0,.18);color:#B45309;border-color:#D98200}
  :root[data-theme=dark] .pill.sh-cl{color:#4ADE80}:root[data-theme=dark] .pill.sh-rd{color:#8DB4FF}:root[data-theme=dark] .pill.sh-op{color:#FBBF24}
  @media (prefers-color-scheme: dark){:root:not([data-theme=light]) .pill.sh-cl{color:#4ADE80}:root:not([data-theme=light]) .pill.sh-rd{color:#8DB4FF}:root:not([data-theme=light]) .pill.sh-op{color:#FBBF24}}
  .qd-fbtn.on{border-color:var(--accent);color:var(--accent);background:var(--accent-bg)}
  #v-masterUnit .cell-in.note-in{min-width:110px;max-width:130px}
  #qd-sug{position:fixed;z-index:9999;display:none;max-height:240px;max-width:360px;overflow-y:auto;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:4px;font-size:13px}
  #qd-sug .qd-sug-o{padding:6px 10px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #qd-sug .qd-sug-o:hover,#qd-sug .qd-sug-o.on{background:var(--accent-bg);color:var(--accent)}
  #qd-sug .qd-sug-o b{font-weight:700}
</style>`);
document.body.insertAdjacentHTML('beforeend', '<datalist id="qd-cat-drivers"></datalist><datalist id="qd-cat-units"></datalist>');
$('#searchMU').placeholder = 'Cari nopol, tipe trailer, status P2H, tanggal...';   // Status FMS BD tidak lagi di Master Unit (30-Nov)

/* =====================================================================
   4. LIST DRIVER: desain versi PHP (permintaan user) dengan logika tampilan HTML user
      Kolom: No | ID Driver | Nama | Jam | Status | Aksi (+ tombol detail ▾); toolbar: cari, Semua/AVA/NOT AVA, Filter.
      Logika tetap: urutan X -> OR yang sudah AVA (jam closed) -> OR lain -> AIS/O -> N/A; + hijau untuk AVA,
      + abu-abu (dengan konfirmasi) untuk OR yang belum AVA dan N/A; catatan driver di bawah nama.
   ===================================================================== */
document.head.insertAdjacentHTML('beforeend', `<style>
  .qd-act{display:inline-flex;align-items:center;gap:0}
  .qd-act .ibtn{padding:4px 2px}   /* bukan .act2: nama itu dipakai kolom Aksi List Antrian (HTML 13Nov) */
  .ibtn.dd svg.ic{transition:transform .15s}
  .ibtn.dd.open{color:var(--accent);background:var(--accent-bg)}
  .ibtn.dd.open svg.ic{transform:rotate(180deg)}
  table.t.fit.lt tr.dd-open td{border-bottom-color:transparent;background:var(--accent-bg)}
  table.t.fit.lt tr.dd-row td{white-space:normal;text-align:left;padding:2px 8px 8px 30px;background:var(--accent-bg)}
  .dd-list{display:flex;flex-direction:column;gap:4px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:7px 9px}
  .dd-it{display:grid;grid-template-columns:14px 82px minmax(0,1fr);align-items:start;gap:6px;font-size:10.5px;line-height:18px}
  .dd-it input{margin:3px 0 0;width:12px;height:12px;accent-color:var(--accent2);pointer-events:none}
  .dd-k{font-weight:700;color:var(--muted)}
  .dd-v{display:flex;align-items:center;gap:0 5px;flex-wrap:wrap;min-width:0;min-height:18px}
  .dd-v .pill{line-height:14px}
  .dd-s{white-space:nowrap}
  .c-WR{background:var(--warn,#E0A100);color:#fff}
  .df-wrap{position:relative;flex-shrink:0}
  #btnDF.on{border-color:var(--accent);color:var(--accent);background:var(--accent-bg)}
  #fltStatusLD{padding:6px 8px;font-weight:600}
  .df-n{min-width:16px;padding:0 5px;border-radius:999px;background:var(--accent);color:#fff;font-size:10px;line-height:16px;text-align:center}
  .df-n[hidden],.df-panel[hidden]{display:none}
  .df-panel{position:absolute;z-index:40;top:calc(100% + 6px);right:0;width:min(300px,86vw);background:var(--surface);border:1px solid var(--border);border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,.18);padding:10px 12px}
  .df-h{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;font-size:12.5px}
  .df-h .modal-x{position:static;width:26px;height:26px;font-size:16px}
  .df-g{border-top:1px solid var(--border);padding:7px 0 8px}
  .df-l{font-size:10.5px;font-weight:700;color:var(--muted);letter-spacing:.03em;text-transform:uppercase;margin-bottom:5px}
  .df-opts{display:flex;flex-wrap:wrap;gap:6px}
  .df-o{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border:1px solid var(--border);border-radius:999px;font-size:11.5px;cursor:pointer;background:var(--surface2)}
  .df-o:has(input:checked){border-color:var(--accent);background:var(--accent-bg);color:var(--accent);font-weight:600}
  .df-o input{margin:0;accent-color:var(--accent)}
  .df-act{display:flex;justify-content:flex-end;gap:6px;border-top:1px solid var(--border);padding-top:8px}
</style>`);
(function qdListDriverPanel() {
  const panel = $('#tbDriver').closest('.panel');
  panel.innerHTML = `<h3><svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="7" r="3.4"/><path d="M6.8 21.5v-5.6c0-2.6 2.3-4.6 5.2-4.6s5.2 2 5.2 4.6v5.6"/></svg><span class="tt" title="AVA = Kode Absensi X (Pool) dan shipment terakhir sudah closed / forceclosed (atau tidak ada shipment 15 hari terakhir). Urutan: AVA di atas, lalu X yang shipment terakhirnya belum closed, OR, Off, Belum absen; absen tertua di atas. AVA langsung bisa dimasukkan ke antrian (tombol + hijau); X yang belum closed, OR, dan Belum absen bertanda + abu-abu dan butuh konfirmasi (status AVA otomatis tidak berubah). AIS tidak ditampilkan, cukup dihitung di kartu atas."><span>List Driver</span><i class="tti" aria-hidden="true">i</i></span><span class="hd-info" id="ldInfo"></span><span class="grow"><button class="btn sm" id="qdLdReset" type="button" data-sfreset="ld" hidden title="Kembali ke urutan bawaan (AVA di atas)">Reset urut</button><span class="badge-n" id="badge-total-absen">0 Driver</span></span></h3>
    <p class="desc">Driver yang sudah absen hari ini (AVA) di atas dan bisa dimasukkan ke antrian.</p>
    <div class="alert-note" id="attWarn" hidden></div>
    <div class="toolbar"><input type="search" id="searchDriver" placeholder="Cari ID, Nama, atau Catatan..." aria-label="Cari driver"><select id="fltStatusLD" aria-label="Filter status driver"><option value="all">Semua</option><option value="AVA">AVA</option><option value="NOT AVA">NOT AVA</option></select><div class="df-wrap">
      <button class="btn" id="btnDF" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="dfPanel"><svg class="ic" viewBox="0 0 24 24"><path d="M3 5h18l-7 8v6l-4 2v-8z"/></svg>Filter<span class="df-n" id="dfCount" hidden>0</span></button>
      <div class="df-panel" id="dfPanel" role="dialog" aria-label="Filter List Driver" hidden><div class="df-h"><b>Filter List Driver</b><button class="modal-x" id="dfClose" type="button" aria-label="Tutup">&times;</button></div><div id="dfBody"></div><div class="df-act"><button class="btn" id="dfReset" type="button">Reset</button><button class="btn primary" id="dfDone" type="button">Terapkan</button></div></div>
    </div></div>
    <div class="tbl-wrap nox">
      <table class="t fit lt">
        <colgroup><col style="width:22px"><col style="width:58px"><col><col style="width:38px"><col style="width:54px"><col style="width:50px"></colgroup>
        <thead><tr id="qdLdHead"></tr></thead>
        <tbody id="tbDriver"></tbody>
      </table>
    </div>`;
})();
// filter (pop up): pilihan kosong dalam satu kelompok = semua
const QD_DF_FIELDS = [
  ['proj', 'Project', [['Exim Trailer', 'Exim Trailer'], ['LOBP', 'LOBP'], ['ESA', 'ESA']], d => qdProject((QD.drvById.get(d.id_driver) || {}).project)],
  ['drv', 'Tipe Driver', [['DM', 'DM'], ['DOS', 'DOS']], d => qdTipe(d.id_driver)],
  ['kode', 'Kode Absensi', [['X', 'Pool (X)'], ['OR', 'On Road (OR)'], ['O', 'Off'], ['N/A', 'Belum absen']], d => d.kode],
  ['ship', 'Last Shipment', [['Ready', 'Ready'], ['On Progress', 'On Progress'], ['Closed', 'Closed'], ['-', 'Tidak ada']], d => (QD.drvById.get(d.id_driver) || {}).last_shipment || '-']
];
const QD_DF = Object.fromEntries(QD_DF_FIELDS.map(f => [f[0], new Set()]));
let QD_DF_STATUS = 'all';
const qdDfOk = d => (QD_DF_STATUS === 'all' || qdStLD(d) === QD_DF_STATUS) && QD_DF_FIELDS.every(([k, , , get]) => !QD_DF[k].size || QD_DF[k].has(get(d)));
const qdDfActive = () => QD_DF_FIELDS.reduce((n, [k]) => n + QD_DF[k].size, 0);
function qdRenderDF() {
  $('#dfBody').innerHTML = QD_DF_FIELDS.map(([k, l, opts]) => `<div class="df-g" role="group" aria-label="${l}"><div class="df-l">${l}</div><div class="df-opts">` +
    opts.map(([v, t]) => `<label class="df-o"><input type="checkbox" data-k="${k}" value="${esc(v)}"${QD_DF[k].has(v) ? ' checked' : ''}>${esc(t)}</label>`).join('') + '</div></div>').join('');
  const n = qdDfActive(); $('#dfCount').textContent = n; $('#dfCount').hidden = !n; $('#btnDF').classList.toggle('on', n > 0);
}
function qdToggleDF(open) { const p = $('#dfPanel'); if (open == null) open = p.hidden; p.hidden = !open; $('#btnDF').setAttribute('aria-expanded', open); }
const QD_DD_OPEN = new Set();
const QD_IC_DD = '<svg class="ic" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>';
const qdApiDT = s => { const k = qdIsoKey(s); return k == null ? '-' : fmtDM(Math.floor(k / 1440)) + ' ' + pad(Math.floor((k % 1440) / 60)) + ':' + pad(k % 60); };
const qdShipPill2 = qdShipTag;
// teks alasan dari tampilan user menyebut file upload; di versi database: absensi = CMT (sejak 20-Nov), shipment = Quickapps
const qdWhyTxt = s => String(s || '')
  .replace(/Tanggal ini tidak ada di file Attendance yang diupload/g, 'Absensi CMT tanggal ini belum terbaca')
  .replace(/Driver tidak ada di file Attendance/g, 'Belum ada absen di CMT pada tanggal ini')
  .replace(/Kolom absensi kosong pada tanggal ini \(belum absen\)/g, 'Belum ada absen di CMT pada tanggal ini')
  .replace(/jam belum ada di file Monitoring Attendance/g, 'jam belum ada di absensi CMT')
  .replace(/dari file Attendance/g, 'dari absensi CMT').replace(/dari Monitoring Attendance/g, 'dari absensi CMT')
  .replace(/file GPS Tracking belum diupload/g, 'data shipment Quickapps belum terbaca')
  .replace(/di GPS Tracking/g, 'di data shipment Quickapps');
// RAW Data (user 30-Nov: dicek): kolom alasan dan keterangan sumber ikut versi database
const _qdRawDefs = rawDefs;
rawDefs = function () {
  const defs = _qdRawDefs(), st = defs.find(d => d.key === 'status');
  if (st) {
    const ia = st.cols.indexOf('Alasan Kode Absensi'), is = st.cols.indexOf('Alasan Status Antrian'), rows = st.rows;
    st.rows = () => rows().map(r => { const x = r.slice(); if (ia >= 0) x[ia] = qdWhyTxt(x[ia]); if (is >= 0) x[is] = qdWhyTxt(x[is]); return x; });
    st.src = qdWhyTxt(String(st.src || '').replace(/Master Driver \+ absensi \+ DOTS \+ GPS Tracking \+ bd_export \+ P2H \+ Klinik \+ SJ/,
      'Master Driver (DMS) + absensi CMT + shipment Quickapps + FMS BD + P2H + Klinik Pevo + SJ odongnew'));
  }
  return defs;
};
// label Kode Absensi seperti versi PHP: X = Pool, OR = On Road, O = Off, A = Tidak Hadir, I = Izin, S = Sakit
const QD_TIPE = { X: ['Pool', 'c-OR'], OR: ['On Road', 'c-AIS'], O: ['Off', 'c-O'], A: ['Tidak Hadir', 'c-NG'], I: ['Izin', 'c-WR'], S: ['Sakit', 'c-WR'] };
function qdKodePill(d) {
  const raw = String(d.absensi_raw || (absensiOf(d.id_driver, todaySerial()) || {}).raw || '').toUpperCase(), key = raw === 'ADJ' ? d.kode : (QD_TIPE[raw] ? raw : d.kode);   // HTML 13Nov tidak lagi mengirim absensi_raw
  const t = QD_TIPE[key];
  return t ? `<span class="pill ${t[1]}" title="${esc(qdWhyTxt(d.kode_why))}">${t[0]}${raw === 'ADJ' ? ' (ADJ)' : ''}</span>` : '<span class="note">Belum absen</span>';
}
// detail ▾: hanya Kode Absensi dan Last Shipment (penjelasan hanya untuk Last Shipment)
function qdDriverDetail(d) {
  const x = QD.drvById.get(d.id_driver) || {};
  const it = (ok, k, v) => `<div class="dd-it"><input type="checkbox" tabindex="-1" aria-hidden="true"${ok ? ' checked' : ''}><span class="dd-k">${k}</span><span class="dd-v">${v}</span></div>`;
  const loc = x.last_shipment
    ? `${qdShipPill2(x.last_shipment)}<span class="note"><span class="dd-s">${esc(x.shipment_number || '-')}</span> · <span class="dd-s">${esc(x.nopol || '-')}</span> · <span class="dd-s">tender ${qdApiDT(x.tender_date)}</span>${x.closed_date ? ` · <span class="dd-s">closed ${qdApiDT(x.closed_date)}</span>` : ''}</span>`
    : '<span class="note">Tidak ada shipment 7 hari terakhir</span>';
  return `<div class="dd-list">${it(d.kode === 'X', 'Kode Absensi', qdKodePill(d))}${it(x.last_shipment === 'Closed', 'Last Shipment', loc)}</div>`;
}
const QD_LD_COLS = [
  { label: 'ID Driver', cls: 'l', get: d => d.id_driver }, { label: 'Nama', cls: 'l', get: d => d.nama },
  { label: 'Jam', get: d => d.jam_absen || '' }, { label: 'Status', get: d => qdStLD(d) }
];
renderListDriver = function () {
  const q = $('#searchDriver').value.trim().toLowerCase(), t = todaySerial();
  const inQueue = new Set(antriAktif().map(a => a.id));
  // AIS (alpha / izin / sakit) tidak ditampilkan di List Driver: cukup dihitung di kartu atas (Kode Absensi, AIS + OFF)
  const all = driverListToday().filter(d => d.kode !== 'AIS' && !inQueue.has(d.id_driver)), nAva = all.filter(d => qdStLD(d) === 'AVA').length;
  // hitungan di sebelah judul (seperti HTML user): seluruh List Driver, tidak terpengaruh cari / filter
  $('#ldInfo').innerHTML = `<span class="pill c-OR" title="Driver yang bisa langsung masuk antrian">AVA</span> <b>${nAva}</b> · <span class="pill c-O" title="Belum bisa langsung masuk antrian">NOT AVA</span> <b>${all.length - nAva}</b>`;
  const rows = all.filter(d => (!q || d.id_driver.toLowerCase().includes(q) || d.nama.toLowerCase().includes(q) || noteDriver(d.id_driver, t).toLowerCase().includes(q)) && qdDfOk(d));
  // urutan: AVA (X + shipment terakhir closed) di atas, lalu X belum closed, OR, Off, N/A; dalam kelompok absen tertua di atas
  const grp = d => (d.status_lokasi === 'AVA' ? 0 : ({ X: 1, OR: 2, O: 3 })[d.kode] ?? 4);
  const byTime = (x, y) => (x && y ? (x < y ? -1 : x > y ? 1 : 0) : x ? -1 : y ? 1 : 0);
  rows.sort((a, b) => (grp(a) - grp(b)) || byTime(a.jam_absen, b.jam_absen) || (a.id_driver < b.id_driver ? -1 : 1));
  // judul kolom: tombol urut seperti List Antrian (tanpa filter kolom); tanpa urut = urutan bawaan di atas
  SFREG.ld = { names: QD_LD_COLS.map(c => c.label), matrix: () => sfMatrix(rows, QD_LD_COLS), render: renderListDriver };
  $('#qdLdHead').innerHTML = '<th>No</th>' + QD_LD_COLS.map((c, i) => sfTh('ld', i, c.label, c.cls, true)).join('') + '<th>Aksi</th>';
  $('#qdLdReset').hidden = !sfActive('ld');
  const view = sfApply('ld', rows, QD_LD_COLS);
  $('#badge-total-absen').textContent = rows.length + ' Driver';
  const cov = attCoverage(), w = $('#attWarn'); if (w) { w.hidden = cov.ok; w.innerHTML = cov.ok ? '' : cov.msg; }
  $('#tbDriver').innerHTML = view.length ? view.map((d, i) => {
    const ava = d.status_lokasi === 'AVA', open = QD_DD_OPEN.has(d.id_driver), warn = !ava && QD_MANUAL_KODE.includes(d.kode);
    const act = ava ? `<button class="ibtn add" data-act="add" data-id="${esc(d.id_driver)}" title="Masukan ke antrian" aria-label="Masukan ke antrian">${IC_ADD}</button>`
      : warn ? `<button class="ibtn add muted" data-act="add" data-warn="1" data-id="${esc(d.id_driver)}" title="${esc('Belum AVA: ' + qdWhyTxt(d.why) + '. Masih bisa masuk antrian manual dengan konfirmasi')}" aria-label="Masukan ke antrian (ada konfirmasi)">${IC_ADD}</button>`
      : `<span class="na-ic" title="${esc(qdWhyTxt(d.why))}">${IC_BAN}</span>`;
    const dd = `<button class="ibtn dd${open ? ' open' : ''}" data-act="dd" data-id="${esc(d.id_driver)}" title="Detail absen & shipment" aria-label="Detail absen" aria-expanded="${open}">${QD_IC_DD}</button>`;
    return `<tr${open ? ' class="dd-open"' : ''}><td class="num">${i + 1}</td><td class="l">${esc(d.id_driver)}</td><td class="l nm" title="${esc(d.nama)}">${esc(d.nama)}${noteHtml(noteDriver(d.id_driver, t))}</td>` +
      `<td class="mono" title="${esc(qdWhyTxt(d.kode_why))}">${d.jam_absen ? esc(d.jam_absen) : '-'}</td><td><span class="pill ${ava ? 'c-OR' : 'c-O'}" title="${esc(qdWhyTxt(d.why))}">${esc(d.status_lokasi)}</span></td><td><span class="qd-act">${act}${dd}</span></td></tr>` +
      (open ? `<tr class="dd-row"><td colspan="6">${qdDriverDetail(d)}</td></tr>` : '');
  }).join('') : `<tr><td colspan="6" class="empty-row">${!S.loaded.api ? 'Memuat data driver dari database…' : !QD.ok && !S.masterDB.length ? 'Data driver tidak bisa dimuat: ' + esc(QD.err) : qdDfActive() || QD_DF_STATUS !== 'all' || q ? 'Tidak ada driver yang cocok dengan filter' : 'Tidak ada driver'}</td></tr>`;
};
// event panel List Driver (elemen baru, jadi event dipasang ulang di sini)
$('#searchDriver').addEventListener('input', renderListDriver);
$('#fltStatusLD').addEventListener('change', e => { QD_DF_STATUS = e.target.value; renderListDriver(); });
$('#btnDF').addEventListener('click', () => qdToggleDF());
$('#dfClose').addEventListener('click', () => qdToggleDF(false));
$('#dfDone').addEventListener('click', () => qdToggleDF(false));
$('#dfReset').addEventListener('click', () => { Object.values(QD_DF).forEach(x => x.clear()); qdRenderDF(); renderListDriver(); });
$('#dfBody').addEventListener('change', e => { const c = e.target; if (!c.dataset.k) return; QD_DF[c.dataset.k][c.checked ? 'add' : 'delete'](c.value); qdRenderDF(); renderListDriver(); });
document.addEventListener('click', e => { if (!$('#dfPanel').hidden && !e.target.closest('.df-wrap')) qdToggleDF(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#dfPanel').hidden) { qdToggleDF(false); $('#btnDF').focus(); } });
$('#tbDriver').addEventListener('click', e => {
  const dd = e.target.closest('[data-act="dd"]');
  if (dd) { const id = dd.dataset.id; QD_DD_OPEN.has(id) ? QD_DD_OPEN.delete(id) : QD_DD_OPEN.add(id); renderListDriver(); return; }
  const b = e.target.closest('[data-act="add"]'); if (b) { if (b.dataset.warn) addAskNotAva(b.dataset.id); else addToAntrian(b.dataset.id); }
});
qdRenderDF();

/* =====================================================================
   NOPOL UNIT di List Antrian (user 30-Nov)
   - Dropdown buatan sendiri (bukan datalist browser): selalu tampil tepat di bawah sel yang dipilih, berisi semua unit aktif
     (nopol + tipe), tersaring saat mengetik.
   - Nopol yang sudah dipairing ke driver lain pada tanggal yang sama tetap tampil (abu-abu, "dipakai <nama>"); diklik = popup alert,
     tidak tersimpan. Mengetik nopol itu lalu Enter / pindah sel juga memunculkan popup yang sama (ganti toast HTML).
   - Tombol x di sel untuk mengosongkan nopol.
   ===================================================================== */
document.head.insertAdjacentHTML('beforeend', `<style>
  .qd-np{position:relative;display:inline-flex;align-items:center;width:100%}
  table.t.auto td.np .qd-np .cell-in{padding-right:16px}
  .qd-np-x{position:absolute;right:0;top:50%;transform:translateY(-50%);width:16px;height:16px;border:none;border-radius:50%;background:transparent;color:var(--muted);font-size:13px;line-height:16px;padding:0;cursor:pointer;display:none}
  .qd-np-x:hover{background:var(--danger,#D93025);color:#fff}
  .qd-np.has .qd-np-x{display:block}
  /* warna & ukuran teks seperti dropdown bawaan sebelumnya (hitam, 13px) - permintaan user 30-Nov */
  #qd-np-dd{position:fixed;z-index:9999;display:none;min-width:240px;max-width:320px;overflow-y:auto;background:#1F1F1F;color:#FFFFFF;border:1px solid #3C3C3C;border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.35);padding:3px 0;font-family:inherit;font-size:13px;color-scheme:dark}
  #qd-np-dd .o{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:5px 12px;cursor:pointer;white-space:nowrap;line-height:18px}
  #qd-np-dd .o .t{color:#B0B0B0;font-size:12px}
  #qd-np-dd .o:hover,#qd-np-dd .o.on{background:#3A3A3A}
  #qd-np-dd .o.cur{font-weight:700}
  #qd-np-dd .o.used{color:#7A7A7A;cursor:not-allowed}
  #qd-np-dd .o.used .t{color:#FF6B6B}
  #qd-np-dd .o.used:hover,#qd-np-dd .o.used.on{background:#2A2A2A}
  #qd-np-dd .e{padding:6px 12px;color:#B0B0B0}
  /* judul kolom Nopol Unit satu baris (user 30-Nov) */
  #tblAntrian thead th:nth-child(5),#tblAntrian thead th:nth-child(5) *{white-space:nowrap}
</style>`);
function qdAlert(title, msg) {
  $('.modal-box').classList.remove('wide', 'xwide'); $('.modal-box').classList.add('slim');
  $('#modalBody').innerHTML = `<h3>${esc(title)}</h3><p>${msg}</p><div style="display:flex;justify-content:flex-end;margin-top:14px"><button class="btn primary" id="qdAlOk">OK</button></div>`;
  $('#modal').hidden = false; $('#qdAlOk').onclick = closeModal; $('#qdAlOk').focus();
}
const qdNpRow = inp => antrian().find(a => a.key === inp.dataset.key) || antrian().find(a => a.id === inp.dataset.id) || null;
const qdNpOwner = (inp, nopol) => {   // driver lain yang sudah memakai nopol ini pada tanggal baris tsb (null bila boleh)
  if (S.settings.nopolUnique === false || !nopol) return null;
  const r = qdNpRow(inp); return queueNopolOwner(normPlat(nopol), r ? rowDay(r) : todaySerial(), r ? r.id : inp.dataset.id);
};
const qdNpBusy = (nopol, o) => qdAlert('Nopol sudah dipakai', `Nopol <b>${esc(nopol)}</b> sudah dipairing ke <b>${esc(o.nama)}</b> (${esc(o.id)}) pada tanggal ini. Satu nopol hanya boleh dipakai satu driver per tanggal. Kosongkan dulu nopol di driver tersebut bila ingin dipindah.`);
const qdNp = { box: null, inp: null, items: [], i: -1 };
function qdNpClose() { if (qdNp.box) qdNp.box.style.display = 'none'; qdNp.inp = null; qdNp.items = []; qdNp.i = -1; }
function qdNpShow(inp) {
  if (!qdNp.box) {
    qdNp.box = document.createElement('div'); qdNp.box.id = 'qd-np-dd'; qdNp.box.setAttribute('role', 'listbox'); document.body.appendChild(qdNp.box);
    qdNp.box.addEventListener('mousedown', e => { e.preventDefault(); const o = e.target.closest('[data-i]'); if (o) qdNpPick(+o.dataset.i); });
  }
  const q = normPlat(inp.value), cur = normPlat((qdNpRow(inp) || {}).nopol_unit || '');
  const all = activeUnits().slice().sort((a, b) => a.nopol.localeCompare(b.nopol));
  const list = q && q !== cur ? [...all.filter(u => normPlat(u.nopol).startsWith(q)), ...all.filter(u => !normPlat(u.nopol).startsWith(q) && normPlat(u.nopol).includes(q))] : all;
  qdNp.inp = inp; qdNp.i = -1;
  qdNp.items = list.map(u => ({ nopol: u.nopol, type: u.type || '', owner: qdNpOwner(inp, u.nopol), cur: normPlat(u.nopol) === cur }));
  qdNp.box.innerHTML = qdNp.items.length ? qdNp.items.map((x, i) => `<div class="o${x.owner ? ' used' : ''}${x.cur ? ' cur' : ''}" role="option" data-i="${i}" title="${esc(x.owner ? 'Sudah dipakai ' + x.owner.nama + ' (' + x.owner.id + ')' : x.nopol)}"><span>${esc(x.nopol)}</span><span class="t">${x.owner ? 'dipakai ' + esc(x.owner.nama) : esc(x.type)}</span></div>`).join('')
    : '<div class="e">Nopol tidak ada di Master Unit</div>';
  const r = inp.getBoundingClientRect();
  Object.assign(qdNp.box.style, { display: 'block', left: Math.max(4, Math.min(r.left, innerWidth - 250)) + 'px', top: (r.bottom + 2) + 'px', maxHeight: Math.max(200, Math.min(420, innerHeight - r.bottom - 10)) + 'px' });   // selalu di bawah sel
  const c = qdNp.box.querySelector('.o.cur'); if (c) c.scrollIntoView({ block: 'nearest' });
}
function qdNpPick(i) {
  const inp = qdNp.inp, x = qdNp.items[i]; if (!inp || !x) return;
  if (x.owner) { qdNpClose(); inp.blur(); qdNpBusy(x.nopol, x.owner); return; }
  inp.value = x.nopol; qdNpClose(); qdNpMark(inp);
  inp.dispatchEvent(new Event('change', { bubbles: true })); inp.blur();
}
function qdNpMove(d) {
  if (!qdNp.items.length) return; qdNp.i = (qdNp.i + d + qdNp.items.length) % qdNp.items.length;
  qdNp.box.querySelectorAll('.o').forEach((o, i) => o.classList.toggle('on', i === qdNp.i));
  const o = qdNp.box.querySelector('.o.on'); if (o) o.scrollIntoView({ block: 'nearest' });
}
const qdNpMark = inp => { const w = inp.closest('.qd-np'); if (w) w.classList.toggle('has', !!inp.value.trim() && !inp.disabled); };
const isNpIn = t => !!(t && t.matches && t.matches('#tbAntrian input[data-f="nopol_unit"]'));
document.addEventListener('focusin', e => { if (isNpIn(e.target) && !e.target.disabled) qdNpShow(e.target); });
document.addEventListener('input', e => { if (isNpIn(e.target)) { qdNpShow(e.target); qdNpMark(e.target); } });
document.addEventListener('focusout', e => { if (e.target === qdNp.inp) qdNpClose(); });
document.addEventListener('keydown', e => {
  if (!qdNp.inp || e.target !== qdNp.inp) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); qdNpMove(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); qdNpMove(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); if (qdNp.i >= 0) qdNpPick(qdNp.i); else { qdNpClose(); e.target.blur(); } }
  else if (e.key === 'Escape') { const r = qdNpRow(e.target); e.target.value = r ? (r.nopol_unit || '') : ''; qdNpClose(); e.target.blur(); }
}, true);
addEventListener('scroll', e => { if (qdNp.inp && e.target !== qdNp.box) qdNpClose(); }, true);
addEventListener('resize', qdNpClose);
// ketik manual nopol yang sudah dipakai -> popup (bukan toast), nilai dikembalikan
const _qdHandleUnitChange = handleUnitChange;
handleUnitChange = async function (idOrKey, input) {
  const val = input.value.trim(), o = val ? qdNpOwner(input, val) : null;
  if (o) { const r = qdNpRow(input); input.value = r ? (r.nopol_unit || '') : ''; qdNpMark(input); qdNpBusy(val, o); return; }
  return _qdHandleUnitChange(idOrKey, input);
};
// sel Nopol: tanpa datalist browser, dibungkus + tombol x
const _qdRenderListAntrian = renderListAntrian;
renderListAntrian = function () {
  _qdRenderListAntrian();
  document.querySelectorAll('#tbAntrian input[data-f="nopol_unit"]').forEach(inp => {
    inp.removeAttribute('list'); inp.setAttribute('autocomplete', 'off');
    if (inp.parentElement.classList.contains('qd-np')) return;
    const w = document.createElement('span'); w.className = 'qd-np'; inp.replaceWith(w); w.appendChild(inp);
    if (!inp.disabled) w.insertAdjacentHTML('beforeend', '<button type="button" class="qd-np-x" title="Kosongkan nopol" aria-label="Kosongkan nopol">&times;</button>');
    qdNpMark(inp);
  });
};
$('#tbAntrian').addEventListener('click', e => {
  const x = e.target.closest('.qd-np-x'); if (!x) return;
  const inp = x.parentElement.querySelector('input'); if (!inp || !inp.value) return;
  inp.value = ''; qdNpMark(inp); qdNpClose();
  inp.dispatchEvent(new Event('change', { bubbles: true }));
});

// sel Status Klinik: tooltip memakai jam pemeriksaan asli; berlaku sampai 23:59 tanggal pemeriksaan (reset saat ganti hari, user 30-Nov)
klinikCell = function (id, day) {
  const x = klinikRec(id, day);
  if (!x) return naPill('Tidak ada data klinik untuk driver ini. Hubungi driver bila belum periksa klinik, atau tim IT bila datanya seharusnya sudah masuk.');
  const r = x.r, k = qdIsoKey(r.orig), jam = k == null ? '' : soTxt(k);
  if (x.expired) return naPill(`Pemeriksaan terakhir ${jam} (${r.st}). Status klinik reset saat ganti hari: perlu pemeriksaan klinik ulang hari ini.`);
  const tip = ['Pemeriksaan ' + jam + ', berlaku sampai ' + untilTxt(r.key) + ' (reset saat ganti hari)', r.st === 'FOM' ? 'FOM = Fit On Medication' : ''].filter(Boolean).join(' · ');
  return `<span class="pill ${stClass(r.st)}" title="${esc(tip)}">${esc(r.st)}</span>`;
};
