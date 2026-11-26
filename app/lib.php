<?php
/* Backend QUEDRIVE (PHP): koneksi database sumber, cache, dan aturan List Driver.

   Dipakai oleh public/api/index.php (API), database/buat_db.php, dan scripts/cek_koneksi.php (tes koneksi).
   Hanya membaca database sumber (sesi read-only). Query ada di folder queries/.
   Hanya folder public/ yang jadi web root: app/ dan .env (berisi password) tidak bisa dibuka dari browser. */

const SHIP_LOOKBACK_DAYS = 7;   // Last Shipment dicari dari shipment dengan tender_date 7 hari terakhir
const CACHE_SECONDS = 120;      // data sumber diambil ulang paling cepat tiap 2 menit (integrasi sumber sendiri ±10 menit)

// view PostgreSQL di DB2 (puninar_dms): endpoint /api/dms/<nama> -> file queries/<sql>.sql
const DMS_DB = 'DB2';
const DMS_VIEWS = ['driver-career' => 'dms_driver_career'];   // public.v_driver_career_utilisasi
const DMS_LIMIT_DEFAULT = 100;
const DMS_LIMIT_MAX = 1000;

// DB3 (puninar_p2h): Status P2H unit = pemeriksaan terbaru dalam P2H_LOOKBACK_DAYS hari terakhir
const P2H_DB = 'DB3';
const P2H_LOOKBACK_DAYS = 30;

// DB4 (odongnew_db): Surat Jalan untuk SJ Outstanding & Aging SJ
const SJ_DB = 'DB4';
// FMS (PostgreSQL): Master Unit (fl.fl_mst_fleet_otm) & Status FMS BD (service order bengkel)
const FMS_DB = 'DB5';
const FMS_BD_LOOKBACK_DAYS = 30;
// shipment untuk dashboard: tender 15 hari terakhir (popup order 7 hari, ADJ H-3, shipment terakhir driver OR)
const SHIPMENT_LOOKBACK_DAYS = 15;   // query breakdown: SO yang punya aktivitas 30 hari terakhir sampai hari ini
// SJ ditampilkan mulai tender November 2026 (keputusan 06-Nov-2026); SJ dengan tender sebelum ini tidak dihitung
const SJ_MULAI = '2026-11-01';

// DB6 (cmt_db, PostgreSQL): absensi driver real time (attd.attd_trx_driver). Kode dari type_attendance;
// Jadwal (jadwal yang dibuat sampai 2 hari sebelumnya) & Keluar bukan absen kehadiran.
// Off di CMT dicatat sebagai Izin (reason "off"), jadi masuk kelompok AIS. Tidak ada kode A / ADJ di CMT.
const CMT_DB = 'DB6';
// DB8 (staging, PostgreSQL): operation.trx_driver_availability = Status Lock / Unlock driver (final_status), keputusan user 24-Nov-2026
const LOCK_DB = 'DB8';
const CMT_KODE = ['Masuk' => 'X', 'Dalam Perjalanan' => 'OR', 'Izin' => 'I', 'Sakit' => 'S'];

// DB7 (puninar_clinic, PostgreSQL): Pevo Clinic public.checkup_results = sumber Status Klinik (keputusan user 23-Nov-2026,
// menggantikan trx_dms_absent.status_klinik). Status FIT / FOM / UNFIT ditulis apa adanya; berlaku 24 jam sejak jam pemeriksaan,
// lewat dari itu = N/A (tidak memengaruhi status AVA). Bila sesudah pemeriksaan (dalam 24 jam itu) driver dipairing ke shipment,
// status tetap berlaku sampai shipment itu closed atau ada pemeriksaan baru.
const KLINIK_DB = 'DB7';
const KLINIK_BERLAKU_JAM = 24;
const KLINIK_LOOKBACK_DAYS = 8;

// Tipe Absensi dari trx_dms_absent.initial (huruf besar/kecil diabaikan); selain ini = Belum Absen (termasuk O, ADJ)
const TIPE_ABSEN = ['X' => 'Pool', 'OR' => 'On Road', 'A' => 'Tidak Hadir', 'I' => 'Izin', 'S' => 'Sakit'];
// shipment_status di trx_gps_tracking -> label Last Shipment (cancel diabaikan)
const SHIP_LABEL = ['onprogress' => 'On Progress', 'ready' => 'Ready', 'closed' => 'Closed', 'forceclosed' => 'Closed'];

// Akses data (hasil meeting 05-Nov-2026): driver project Exim Trailer, LOBP, ESA; SPK/SPO POOL NAGRAK TRAILER.
// Driver Exim Trailer yang membawa shipment POOL CILEGON TRAILER ikut karena project-nya Exim Trailler.
// ESA: shipment selalu dengan pihak ketiga, jadi wajar absensinya selalu OR dan tidak ada di trx_gps_tracking.
// Akses diambil dari role user di database QUEDRIVE (qd_user -> qd_role_akses), lihat akses().
// Konstanta di bawah hanya cadangan bila database QUEDRIVE tidak bisa dibaca.
const AKSES_PROJECT = ['Exim Trailler', 'LOBP', 'ESA'];   // mst_driver.project_name (ejaan sesuai database)
const AKSES_POOL = ['POOL NAGRAK TRAILER'];               // trx_shipment_preparation.ownership_shipment
const LOGIN_DEFAULT = 'admin_exim';   // belum ada halaman login: user = QD_LOGIN_USER di .env, bila kosong ini

date_default_timezone_set('Asia/Jakarta');

// isi .env (KEY=VALUE, baris "#" = komentar); variabel environment server tetap didahulukan
function env_all(): array {
    static $env = null;
    if ($env !== null) return $env;
    $env = [];
    $f = __DIR__ . '/../.env';
    if (is_file($f)) {
        foreach (file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            if (!preg_match('/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/', $line, $m)) continue;
            $v = trim($m[2]);
            if (preg_match('/^(["\'])(.*)\1$/', $v, $q)) $v = $q[2];
            else $v = trim(preg_replace('/\s+#.*$/', '', $v));   // komentar di ujung baris
            $env[$m[1]] = $v;
        }
    }
    foreach (getenv() as $k => $v) if (preg_match('/^(DB\d+|QD)_/', $k)) $env[$k] = $v;
    return $env;
}

function env(string $key, string $default = ''): string {
    return trim(env_all()[$key] ?? $default);
}

// prefix database yang terdaftar di .env: DB1, DB2, ...
function db_prefixes(): array {
    $p = [];
    foreach (array_keys(env_all()) as $k) if (preg_match('/^(DB\d+)_HOST$/', $k, $m)) $p[] = $m[1];
    sort($p);
    return $p;
}

function connect(string $prefix = 'DB1', bool $withDb = true): PDO {
    $type = strtolower(env("{$prefix}_TYPE", 'mysql'));
    $host = env("{$prefix}_HOST");
    $name = $withDb ? env("{$prefix}_NAME") : '';
    $opt = [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC, PDO::ATTR_TIMEOUT => 10];
    if ($type === 'mysql') {
        $port = env("{$prefix}_PORT") ?: '3306';
        $pdo = new PDO("mysql:host=$host;port=$port" . ($name !== '' ? ";dbname=$name" : '') . ';charset=utf8mb4',
                       env("{$prefix}_USER"), env("{$prefix}_PASSWORD"), $opt);
        $pdo->exec('SET SESSION TRANSACTION READ ONLY');
        try { $pdo->exec('SET SESSION max_statement_time = 90'); } catch (PDOException $e) {}   // batas 90 detik (MariaDB)
    } elseif ($type === 'postgres') {
        $port = env("{$prefix}_PORT") ?: '5432';
        $pdo = new PDO("pgsql:host=$host;port=$port;dbname=" . ($name !== '' ? $name : 'postgres') . ';connect_timeout=10',
                       env("{$prefix}_USER"), env("{$prefix}_PASSWORD"), $opt);
        $pdo->exec('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
        $pdo->exec("SET statement_timeout = '90s'");
    } else {
        throw new RuntimeException("{$prefix}_TYPE tidak dikenal: $type (pakai mysql atau postgres)");
    }
    return $pdo;
}

// user yang sedang "login" (sementara dari .env sampai menu login dibuat)
function login_user(): string {
    return env('QD_LOGIN_USER') ?: LOGIN_DEFAULT;
}

// Hak akses data user login: ['user', 'role', 'project' => [...], 'pool' => [...]] dari qd_user + qd_role_akses.
// Bila database QUEDRIVE tidak bisa dibaca / user tidak ada: cadangan AKSES_PROJECT & AKSES_POOL.
function akses(): array {
    static $a = null;
    if ($a) return $a;
    $a = ['user' => login_user(), 'role' => null, 'project' => AKSES_PROJECT, 'pool' => AKSES_POOL, 'sumber' => 'cadangan'];
    try {
        if (!function_exists('store_db')) require_once __DIR__ . '/store.php';
        $st = store_db()->prepare('SELECT u.role_kode, ra.jenis, ra.nilai FROM qd_user u JOIN qd_role r ON r.kode = u.role_kode AND r.aktif = 1
                                   LEFT JOIN qd_role_akses ra ON ra.role_kode = u.role_kode
                                   WHERE u.username = ? AND u.aktif = 1 ORDER BY ra.jenis, ra.nilai');
        $st->execute([$a['user']]);
        $rows = $st->fetchAll();
        if ($rows) {
            $p = []; $pool = [];
            foreach ($rows as $r) {
                if ($r['jenis'] === 'PROJECT') $p[] = $r['nilai'];
                if ($r['jenis'] === 'POOL') $pool[] = $r['nilai'];
            }
            // urutan project mengikuti AKSES_PROJECT bila ada (Exim, LOBP, ESA), sisanya di belakang
            usort($p, fn($x, $y) => (array_search($x, AKSES_PROJECT) === false ? 99 : array_search($x, AKSES_PROJECT)) <=> (array_search($y, AKSES_PROJECT) === false ? 99 : array_search($y, AKSES_PROJECT)));
            $a = ['user' => $a['user'], 'role' => $rows[0]['role_kode'], 'project' => $p, 'pool' => $pool, 'sumber' => 'database'];
        }
    } catch (Throwable $e) {
        error_log('QUEDRIVE akses: ' . $e->getMessage());
    }
    return $a;
}

// komentar "--" dibuang dulu agar teks seperti "00:04" tidak dibaca PDO sebagai parameter
function sql(string $name): string {
    return preg_replace('/--[^\n]*/', '', file_get_contents(__DIR__ . "/queries/$name.sql"));
}

function fetch_rows(string $name, array $params = [], string $prefix = 'DB1'): array {
    $st = connect($prefix)->prepare(sql($name));
    $st->execute($params);
    return $st->fetchAll();
}

// cache file di storage/cache (PHP-FPM tidak menyimpan memori antar request)
function cached(string $key, callable $fn, int $ttl = CACHE_SECONDS) {
    $dir = __DIR__ . '/../storage/cache';
    if (!is_dir($dir)) @mkdir($dir, 0775, true);
    $f = $dir . '/' . preg_replace('/[^A-Za-z0-9_-]/', '_', $key) . '.json';
    if (is_file($f) && time() - filemtime($f) < $ttl) {
        $hit = json_decode((string) @file_get_contents($f), true);
        if ($hit !== null) return $hit;
    }
    $val = $fn();
    @file_put_contents($f, json_encode($val, JSON_UNESCAPED_UNICODE), LOCK_EX);
    return $val;
}

function norm_tipe(?string $v): string {
    return preg_replace('/(\d+)\s*FT/', '$1FT', strtoupper(trim($v ?? '')));   // "40 FT" -> "40FT"
}

// "2026-10-30 01:16:05" -> "2026-10-30 01:16"
function iso_min(?string $v): ?string {
    return $v ? substr($v, 0, 16) : null;
}

// Per driver (driver 1 dan 2): shipment dengan tender terbaru; tender sama (combo) -> yang belum closed.
// (update_at di tabel ini selalu kosong)
// baris stop trx_gps_tracking dengan tender_date SHIP_LOOKBACK_DAYS hari terakhir (dipakai Last Shipment & Last Unloading)
function ship_rows(string $tanggal): array {
    $sejak = date('Y-m-d 00:00:00', strtotime("$tanggal -" . SHIP_LOOKBACK_DAYS . ' days'));
    return fetch_rows('last_shipment', ['sejak' => $sejak]);
}

// driver yang ikut di satu baris shipment: primary dan secondary ("-" / kosong = tidak ada).
// Driver yang ada di dalam truk ikut memiliki shipment tersebut.
function ship_drivers(array $r): array {
    return array_values(array_unique(array_filter([$r['primary_driver_num'] ?? '', $r['secondary_driver_num'] ?? ''], fn($d) => $d !== '' && $d !== '-')));
}

function last_shipments(array $rows): array {
    $ships = [];
    foreach ($rows as $r) {   // 1 baris per stop -> 1 entri per shipment
        $no = (string) $r['shipment_number'];
        if (!isset($ships[$no]) || ($r['tender_date'] ?? '') > ($ships[$no]['tender_date'] ?? '')) $ships[$no] = $r;
    }
    $best = [];
    foreach ($ships as $s) {
        $label = SHIP_LABEL[strtolower($s['shipment_status'] ?? '')] ?? null;
        if (!$label) continue;
        // Shipment terakhir = tender terbaru (sama dengan adapter lastGps). Tender sama (combo) -> yang masih terbuka menang,
        // jadi driver dengan 1 shipment combo closed dan 1 masih jalan tetap NOT AVA. (24-Nov: dulu closed_date vs tender_date,
        // detail ▾ tampil Closed padahal ada shipment baru yang masih On Progress.)
        $waktu = substr((string) ($s['tender_date'] ?? ''), 0, 16) . ($label === 'Closed' ? '0' : '1') . $s['shipment_number'];
        foreach (ship_drivers($s) as $d) {
            if (isset($best[$d]) && $waktu <= $best[$d]['waktu']) continue;
            $best[$d] = ['waktu' => $waktu, 'item' => [
                'status' => $label, 'shipment_number' => $s['shipment_number'], 'tender_date' => $s['tender_date'], 'closed_date' => $s['closed_date'],
                'nopol' => $s['license_number'], 'tipe_unit' => norm_tipe($s['equipment_group']), 'customer' => $s['customer_name']]];
        }
    }
    return array_map(fn($v) => $v['item'], $best);
}


// Per driver (primary_driver_num): stop bongkar (stop_type = 'D') terbaru menurut final_ata_pta -> location_name.
// final_ata_pta berisi waktu rencana bila belum tiba, jadi stop yang waktunya belum lewat diabaikan.
function last_unloadings(array $rows, string $tanggal): array {
    $batas = $tanggal === date('Y-m-d') ? date('Y-m-d H:i:s') : "$tanggal 23:59:59";
    $best = [];
    foreach ($rows as $r) {
        $t = $r['final_ata_pta'] ?? '';
        if (strtoupper($r['stop_type'] ?? '') !== 'D' || $t === '' || $t > $batas) continue;
        foreach (ship_drivers($r) as $d) {
            if (isset($best[$d]) && $t <= $best[$d]['waktu']) continue;
            $best[$d] = ['lokasi' => $r['location_name'], 'waktu' => $t];
        }
    }
    return $best;
}

// nopol -> driver (primary & secondary) pada shipment terbaru (tender_date) yang memakai nopol itu
function nopol_owner(array $rows): array {
    $best = [];
    foreach ($rows as $r) {
        $n = $r['license_number'];
        if (!$n || (isset($best[$n]) && ($r['tender_date'] ?? '') <= $best[$n]['t'])) continue;
        $best[$n] = ['t' => $r['tender_date'] ?? '', 'd' => ship_drivers($r)];
    }
    return array_map(fn($v) => $v['d'], $best);
}

// Absensi CMT real time (cmt_db attd.attd_trx_driver) per driver pada satu tanggal:
// driver_id -> ['initial', 'jam' (HH:MM), 'onroad']. Kode = absen TERAKHIR hari itu (Masuk/Dalam Perjalanan/Izin/Sakit);
// jam = jam absen pertama dari rangkaian terakhir kode itu (Masuk 06:10, Masuk 08:00 -> 06:10).
// null bila cmt_db tidak bisa dibaca (absensi tetap jalan dari trx_dms_absent saja).
function cmt_absen(string $tanggal): ?array {
    try {
        $out = [];
        foreach (fetch_rows('cmt_absen', ['tanggal' => $tanggal], CMT_DB) as $r) {
            $ini = CMT_KODE[$r['type_attendance']] ?? null;
            if (!$ini) continue;
            $id = $r['driver_id'];
            $jam = substr((string) $r['jam'], 0, 5);
            if (isset($out[$id]) && $out[$id]['initial'] === $ini) { $out[$id]['onroad'] = $r['onroad_status'] ?: $out[$id]['onroad']; continue; }
            $out[$id] = ['initial' => $ini, 'jam' => $jam ?: null, 'onroad' => $r['onroad_status'] ?: null];
        }
        return $out;
    } catch (Throwable $e) {
        error_log('QUEDRIVE ' . CMT_DB . ': ' . $e->getMessage());
        return null;
    }
}

// Absensi per driver (keputusan user 20-Nov-2026): kode & jam absen HANYA dari CMT (real time); driver tanpa absen CMT = N/A.
// trx_dms_absent hanya untuk Status Klinik, dan untuk kode/jam HANYA bila cmt_db tidak bisa dibaca (cadangan darurat).
// driver_id -> ['initial', 'jam', 'klinik', 'sumber' (cmt / dms), 'onroad']
function absen_hari(string $tanggal): array {
    $cmt = cmt_absen($tanggal);
    $dms = fetch_rows('driver_absen', ['tanggal' => $tanggal]);
    // +-00:00-00:04 baris absen hari baru belum dibuat: pakai daftar driver kemarin, semua Belum Absen
    if (!$dms && $tanggal === date('Y-m-d')) {
        $dms = array_map(fn($a) => ['initial' => null, 'updated_at' => null, 'status_klinik' => null] + $a,
                         fetch_rows('driver_absen', ['tanggal' => date('Y-m-d', strtotime('-1 day'))]));
    }
    $out = [];
    foreach ($dms as $a) {
        $ini = $cmt === null ? strtoupper(trim($a['initial'] ?? '')) : '';   // CMT terbaca: kode trx_dms_absent tidak dipakai
        $out[$a['driver_id']] = [
            'initial' => $ini !== '' ? $ini : null,
            'jam' => $ini !== '' && !empty($a['updated_at']) ? substr($a['updated_at'], 11, 5) : null,
            'klinik' => null,   // Status Klinik sekarang dari Pevo Clinic (klinik_cek), bukan trx_dms_absent.status_klinik
            'sumber' => $ini !== '' ? 'dms' : null, 'onroad' => null];
    }
    foreach ($cmt ?? [] as $id => $c) {
        $out[$id] = ['initial' => $c['initial'], 'jam' => $c['jam'], 'klinik' => $out[$id]['klinik'] ?? null,
                     'sumber' => 'cmt', 'onroad' => $c['onroad']];
    }
    return $out;
}

// Pemeriksaan klinik Pevo Clinic sampai akhir $tanggal (KLINIK_LOOKBACK_DAYS ke belakang): driver_id -> [[status, 'Y-m-d H:i:s'], ...] urut waktu.
// null bila puninar_clinic tidak bisa dibaca (Status Klinik semua N/A, pesan di menu Upload).
function klinik_cek(string $tanggal): ?array {
    try {
        $out = [];
        $rows = fetch_rows('klinik_pevo', ['sejak' => date('Y-m-d 00:00:00', strtotime("$tanggal -" . KLINIK_LOOKBACK_DAYS . ' days')),
                                           'sampai' => "$tanggal 23:59:59"], KLINIK_DB);
        foreach ($rows as $r) $out[strtoupper(trim($r['driver_id']))][] = [$r['status'], substr((string) $r['created_at'], 0, 19)];
        return $out;
    } catch (Throwable $e) {
        error_log('QUEDRIVE ' . KLINIK_DB . ': ' . $e->getMessage());
        return null;
    }
}

// Status Klinik satu driver pada waktu $batas dari pemeriksaan terakhir <= $batas:
// - <= 24 jam sejak pemeriksaan: berlaku ('sampai' = jam pemeriksaan + 24 jam);
// - lewat 24 jam, tetapi Last Shipment driver di-tender (dipairing) dalam 24 jam sesudah pemeriksaan dan belum closed:
//   tetap berlaku sampai Last Shipment itu closed ('shipment'); pemeriksaan baru menggantikannya;
// - selain itu kedaluwarsa (status = null = N/A; pemeriksaan terakhir tetap dikirim untuk keterangan).
// $last = item last_shipments() driver (status, shipment_number, tender_date) atau null.
function klinik_status(?array $cek, string $batas, ?array $last = null): array {
    $c = null;
    foreach ($cek ?? [] as $x) if ($x[1] <= $batas) $c = $x;
    if (!$c) return ['status' => null, 'at' => null, 'sampai' => null, 'shipment' => null, 'terakhir' => null];
    $sampai = date('Y-m-d H:i:s', strtotime($c[1]) + KLINIK_BERLAKU_JAM * 3600);
    $res = ['status' => null, 'at' => iso_min($c[1]), 'sampai' => iso_min($sampai), 'shipment' => null, 'terakhir' => $c[0]];
    if ($batas < $sampai) { $res['status'] = $c[0]; return $res; }
    $tender = (string) ($last['tender_date'] ?? '');
    if ($last && in_array($last['status'], ['On Progress', 'Ready'], true) && $tender >= $c[1] && $tender < $sampai) {
        $res['status'] = $c[0]; $res['shipment'] = $last['shipment_number'];
    }
    return $res;
}

function build_drivers(string $tanggal): array {
    $absen = absen_hari($tanggal);
    $rows = ship_rows($tanggal);
    $klinik = klinik_cek($tanggal);
    $batas = $tanggal === date('Y-m-d') ? date('Y-m-d H:i:s') : "$tanggal 23:59:59";
    // Lock hanya status saat ini (tabel tidak menyimpan riwayat): tanggal lain tidak diberi lock
    // (cache 10 menit: query staging ±4 detik; gagal = null, tidak di-cache)
    $lock = $tanggal === date('Y-m-d') ? cached('driver_lock', fn() => driver_lock(), 600) : null;
    $ship = last_shipments($rows);
    $unload = last_unloadings($rows, $tanggal);
    $owner = nopol_owner($rows);
    $out = [];
    // patokan daftar driver = mst_driver (project yang boleh diakses, DM/DOS), aktif MAUPUN nonaktif (Master Driver menampilkan semua);
    // List Driver / antrian di dashboard hanya memakai yang 'aktif' = true. Absen hari ini ditempelkan,
    // driver yang belum punya baris absen tampil Belum Absen. Nama dari mst_driver.
    foreach (fetch_rows('mst_driver', ['projects' => implode(',', akses()['project'])]) as $m) {
        $a = ['driver_id' => $m['dm_number'], 'driver_name' => $m['name']]
           + ($absen[$m['dm_number']] ?? ['initial' => null, 'jam' => null, 'klinik' => null, 'sumber' => null, 'onroad' => null]);
        $ini = (string) $a['initial'];
        $s = $ship[$a['driver_id']] ?? null;
        $last = $s['status'] ?? null;
        $jalan = in_array($last, ['On Progress', 'Ready'], true) && ($s['nopol'] ?? '') !== '';
        $pemegang = $jalan ? ($owner[$s['nopol']] ?? []) : [];
        $k = klinik_status($klinik[strtoupper($a['driver_id'])] ?? null, $batas, $s);
        $out[] = [
            'id' => $a['driver_id'], 'nama' => $a['driver_name'], 'project' => $m['project_name'], 'initial' => $ini !== '' ? $ini : null,
            'jam' => $a['jam'],
            'sumber_absen' => $a['sumber'], 'onroad' => $a['onroad'],
            'tipe_absen' => TIPE_ABSEN[$ini] ?? 'Belum Absen',
            'last_shipment' => $last, 'shipment_number' => $s['shipment_number'] ?? null, 'tender_date' => iso_min($s['tender_date'] ?? null),
            'closed_date' => iso_min($s['closed_date'] ?? null),
            'nopol' => $s['nopol'] ?? null, 'tipe_unit' => $s['tipe_unit'] ?? null,
            'last_unloading' => $unload[$a['driver_id']]['lokasi'] ?? null,
            'last_unloading_at' => iso_min($unload[$a['driver_id']]['waktu'] ?? null),
            // Last Location (live tracking): hanya bila shipment terakhir On Progress / Ready dan nopolnya
            // masih dipegang driver ini (shipment terbaru dengan nopol tsb milik driver ini); selain itu null
            'tracking_nopol' => $jalan && in_array($a['driver_id'], $pemegang, true) ? $s['nopol'] : null,
            'nopol_driver_lain' => $jalan && $pemegang && !in_array($a['driver_id'], $pemegang, true) ? implode(' / ', $pemegang) : null,
            // aktif dari mst_driver.status (active / inactive); driver nonaktif tidak bisa / tidak tetap di antrian
            'aktif' => $m['status'] === 'active',
            // Status Klinik dari Pevo Clinic (FIT / FOM / UNFIT); null = tidak ada pemeriksaan atau sudah kedaluwarsa (N/A).
            // klinik_at = jam pemeriksaan terakhir, klinik_sampai = +24 jam, klinik_shipment = berlaku sampai shipment ini closed,
            // klinik_terakhir = status pemeriksaan terakhir (juga bila kedaluwarsa, untuk keterangan)
            // Lock (staging trx_driver_availability.final_status): LOCKED / UNLOCKED / null (kosong / tidak ada / bukan hari ini)
            'lock' => $lock[$a['driver_id']]['status'] ?? null, 'lock_sebab' => $lock[$a['driver_id']]['sebab'] ?? null,
            'klinik' => $k['status'], 'klinik_at' => $k['at'], 'klinik_sampai' => $k['sampai'],
            'klinik_shipment' => $k['shipment'], 'klinik_terakhir' => $k['terakhir'],
            // AVA: hadir (X) dan Last Shipment Closed, atau hadir (X) tanpa shipment 7 hari terakhir
            'status' => $ini === 'X' && ($last === 'Closed' || $last === null) ? 'AVA' : 'NOT AVA',
        ];
    }
    return ['tanggal' => $tanggal, 'diambil' => date('Y-m-d\TH:i:s'), 'jumlah' => count($out), 'akses' => akses(),
            'klinik_ok' => $klinik !== null, 'lock_ok' => $lock !== null, 'drivers' => $out];
}

// Status Lock / Unlock per driver dari staging operation.trx_driver_availability:
// dm_number -> ['status' => LOCKED|UNLOCKED|null, 'sebab' => 'SPK, Absen, ...' | null]. null bila staging tidak bisa dibaca.
const LOCK_LABEL = ['lock_abnormality' => 'Abnormality', 'lock_spk' => 'SPK', 'lock_attendance' => 'Absen', 'lock_odong' => 'SJ (Odong)', 'lock_clinic' => 'Klinik'];
function driver_lock(): ?array {
    try {
        $out = [];
        foreach (fetch_rows('driver_lock', [], LOCK_DB) as $r) {
            $sebab = [];
            foreach (LOCK_LABEL as $c => $l) {
                $v = strtoupper(trim((string) $r[$c]));
                if ($v !== '' && !in_array($v, ['UNLOCKED', 'DRIVER_STATUS_AVAILABLE'], true))
                    $sebab[] = $l . ($v === 'LOCKED' || $v === 'DRIVER_STATUS_NOT_AVAILABLE' ? '' : ' (' . ucwords(strtolower($v)) . ')');
            }
            $st = strtoupper(trim((string) $r['final_status']));
            $out[strtoupper(trim((string) $r['dm_number']))] = ['status' => $st !== '' ? $st : null, 'sebab' => $sebab ? implode(', ', $sebab) : null];
        }
        return $out;
    } catch (Throwable $e) {
        error_log('driver_lock: ' . $e->getMessage());
        return null;
    }
}

// Absensi saja (tanpa shipment) untuk tanggal lain: dipakai Resume & History, RAW Data, dan snapshot ganti hari.
// Sumber sama dengan build_drivers (mst_driver scope akses + trx_dms_absent), tetapi tanpa ship_rows sehingga cepat.
function build_absen(string $tanggal): array {
    $absen = absen_hari($tanggal);
    // Status Klinik tanggal ini: pemeriksaan Pevo Clinic terakhir s/d akhir tanggal itu yang masih dalam 24 jam
    // (tanpa perpanjangan shipment karena shipment tidak dimuat di sini)
    $klinik = klinik_cek($tanggal);
    $batas = $tanggal === date('Y-m-d') ? date('Y-m-d H:i:s') : "$tanggal 23:59:59";
    $out = [];
    foreach (fetch_rows('mst_driver', ['projects' => implode(',', akses()['project'])]) as $m) {
        $a = $absen[$m['dm_number']] ?? [];
        $k = klinik_status($klinik[strtoupper($m['dm_number'])] ?? null, $batas);
        $out[] = [
            'id' => $m['dm_number'], 'nama' => $m['name'], 'initial' => $a['initial'] ?? null,
            'jam' => $a['jam'] ?? null, 'klinik' => $k['status'], 'klinik_at' => $k['at'], 'sumber_absen' => $a['sumber'] ?? null,
        ];
    }
    return ['tanggal' => $tanggal, 'jumlah' => count($out), 'drivers' => $out];
}

// nopol tanpa spasi/strip/titik, huruf besar (B-9028-TEJ = B 9028 TEJ)
function norm_plat(?string $v): string {
    return strtoupper(preg_replace('/[^A-Za-z0-9]/', '', $v ?? ''));
}

// norm_plat(nopol) -> ['status', 'waktu']; null bila DB3 tidak bisa dibaca (Master Unit tetap jalan)
// Status P2H = status TERAKHIR (tanpa batas umur). Langkah 1: P2H 30 hari terakhir (cepat, ber-index created_at).
// Langkah 2: nopol $plates yang tidak punya P2H 30 hari -> status terakhir dari seluruh riwayat (p2h_lama, cache 24 jam).
function p2h_status(array $plates = []): ?array {
    try {
        $sejak = date('Y-m-d 00:00:00', strtotime('-' . P2H_LOOKBACK_DAYS . ' days'));
        $out = [];
        foreach (fetch_rows('p2h_terakhir', ['sejak' => $sejak], P2H_DB) as $r) {
            $k = norm_plat($r['vehicle_license']);
            if (!isset($out[$k]) || $r['created_at'] > $out[$k]['waktu']) $out[$k] = ['status' => $r['status'], 'waktu' => $r['created_at']];
        }
        $sisa = array_values(array_diff(array_unique(array_filter(array_map('norm_plat', $plates))), array_keys($out)));
        sort($sisa);
        if ($sisa) {
            $lama = cached('p2h_lama_' . md5(implode(',', $sisa)), function () use ($sisa) {
                $o = [];
                foreach (fetch_rows('p2h_lama', ['plates' => implode(',', $sisa)], P2H_DB) as $r)
                    $o[norm_plat($r['vehicle_license'])] = ['status' => $r['status'], 'waktu' => $r['created_at']];
                return $o;
            }, 86400);
            $out += $lama;
        }
        return $out;
    } catch (Throwable $e) {
        error_log('QUEDRIVE DB3: ' . $e->getMessage());
        return null;
    }
}

// Shipment untuk dashboard (pengganti DOTS Report + GPS Tracking di tampilan HTML user), tender SHIPMENT_LOOKBACK_DAYS hari terakhir
// sampai akhir $tanggal. Satu baris per shipment (array ringkas):
//  [0 shipment, 1 driver 1, 2 driver 2, 3 tender 'Y-m-d H:i', 4 execution 'Y-m-d', 5 customer, 6 no order, 7 rute, 8 tipe truk,
//   9 tipe shipment (SPK/SPO), 10 status GPS (CLOSED/FORCECLOSED/ONPROGRESS/READY/CANCEL), 11 jam status 'Y-m-d H:i' (ATA/ATD terbaru),
//   12 nopol, 13 status proses (trx_shipment_preparation.status), 14 pool, 15 cancel (1/0)]
function build_shipments(string $tanggal): array {
    $sampai = date('Y-m-d 00:00:00', strtotime("$tanggal +1 day"));
    $sejak = date('Y-m-d 00:00:00', strtotime("$tanggal -" . SHIPMENT_LOOKBACK_DAYS . ' days'));
    $pools = array_flip(array_map('strtoupper', akses()['pool']));
    $drv = array_flip(array_column(fetch_rows('mst_driver', ['projects' => implode(',', akses()['project'])]), 'dm_number'));
    $ship = [];
    foreach (fetch_rows('shipments_gps', ['sejak' => $sejak, 'sampai' => $sampai]) as $r) {
        $id = $r['shipment_number']; if (!$id) continue;
        if (!isset($ship[$id]) && !isset($pools[strtoupper((string) $r['ownership_shipment'])])
            && !isset($drv[(string) $r['primary_driver_num']]) && !isset($drv[(string) $r['secondary_driver_num']])) continue;
        $x = $ship[$id] ?? ['d1' => $r['primary_driver_num'], 'd2' => $r['secondary_driver_num'], 'tender' => $r['tender_date'], 'cust' => $r['customer_name'],
                            'truck' => $r['equipment_group'], 'status' => strtoupper((string) $r['shipment_status']), 'nopol' => $r['license_number'],
                            'pool' => $r['ownership_shipment'], 'end' => null, 'closed' => $r['closed_date']];
        foreach (['d1' => 'primary_driver_num', 'd2' => 'secondary_driver_num', 'nopol' => 'license_number', 'truck' => 'equipment_group'] as $k => $c) if (!$x[$k] && $r[$c]) $x[$k] = $r[$c];
        foreach (['final_ata_pta', 'final_atd_ptd'] as $c) if ($r[$c] && $r[$c] <= date('Y-m-d H:i:s') && (!$x['end'] || $r[$c] > $x['end'])) $x['end'] = $r[$c];
        $ship[$id] = $x;
    }
    $prep = [];
    foreach (array_chunk(array_keys($ship), 500) as $ch) {
        $st = connect()->prepare(sprintf(sql('shipment_prep'), implode(',', array_fill(0, count($ch), '?'))));
        $st->execute($ch);
        foreach ($st->fetchAll() as $r) $prep[$r['shipment_id']] = $r;
    }
    $fpt = cmt_fpt($sejak);
    $out = [];
    foreach ($ship as $id => $x) {
        $p = $prep[$id] ?? [];
        $tender = ($p['tender_date'] ?? null) ?: $x['tender'];
        $route = trim(implode(' - ', array_filter([$p['loading'] ?? '', $p['unloading'] ?? ''])));
        $cancel = !empty($p['cancel_date']) || stripos((string) ($p['status'] ?? ''), 'cancel') !== false || $x['status'] === 'CANCEL';
        $end = $x['end'] ?: (in_array($x['status'], ['CLOSED', 'FORCECLOSED'], true) ? $x['closed'] : null);
        $out[] = [$id, $x['d1'] ?: '', $x['d2'] ?: '', iso_min($tender), isset($p['date_execution']) && $p['date_execution'] ? substr($p['date_execution'], 0, 10) : null,
                  ($p['customer_name'] ?? '') ?: (string) $x['cust'], (string) ($p['order_number'] ?? ''), $route, norm_tipe($x['truck']),
                  strtoupper((string) ($p['shipment_type'] ?? '')), $x['status'], iso_min($end), (string) $x['nopol'], (string) ($p['status'] ?? ''),
                  (string) $x['pool'], $cancel ? 1 : 0,
                  // [16] Status FPT (CMT): '' = shipment tidak ada di CMT; null = CMT tidak terbaca (dashboard tidak memfilter FPT)
                  $fpt === null ? null : (string) ($fpt[$id] ?? '')];
    }
    return ['tanggal' => $tanggal, 'sejak' => substr($sejak, 0, 10), 'fpt_ok' => $fpt !== null, 'rows' => $out];
}

// Status FPT per shipment dari CMT dots.dots_trx_dashboard (NEW / CARRY OVER / REPLAN / CANCEL), shipment yang dibuat
// sejak 30 hari sebelum $sejak (order dibuat sebelum tender). null bila cmt_db tidak bisa dibaca.
function cmt_fpt(string $sejak): ?array {
    try {
        $out = [];
        foreach (fetch_rows('cmt_fpt', ['sejak' => date('Y-m-d 00:00:00', strtotime("$sejak -30 days"))], CMT_DB) as $r)
            $out[$r['shipment_number']] = strtoupper(trim((string) $r['status_fpt']));
        return $out;
    } catch (Throwable $e) {
        error_log('cmt_fpt: ' . $e->getMessage());
        return null;
    }
}

// Status FMS BD per nopol (query breakdown dari user): per nopol diambil SO TERAKHIR (tanggal SO terbaru) yang tidak dihapus;
// BD bila SO itu belum punya handover_time, selain itu Ready. Nopol tanpa SO dalam rentang = Ready (diputuskan di build_units).
// norm_plat(nopol) -> ['status' => BD|Ready, 'so' => info SO]; null bila FMS tidak bisa dibaca.
function fms_bd(): ?array {
    try {
        $rows = fetch_rows('fms_bd', ['mulai' => date('Y-m-d 00:00:00', strtotime('-' . FMS_BD_LOOKBACK_DAYS . ' days')),
                                      'sampai' => date('Y-m-d 00:00:00', strtotime('+1 day'))], FMS_DB);
    } catch (Throwable $e) {
        error_log('QUEDRIVE FMS BD: ' . $e->getMessage());
        return null;
    }
    $so = [];   // id SO -> ringkasan (beberapa baris per SO bila WO lebih dari satu)
    foreach ($rows as $r) {
        if ($r['delete_time'] !== null || !$r['license_number']) continue;   // SO yang dihapus diabaikan
        $id = $r['id'];
        $cur = $so[$id] ?? ['nopol' => norm_plat($r['license_number']), 'so_date' => $r['service_order_date'], 'tipe' => $r['service_type'],
                            'received' => $r['received_date'], 'wo' => [], 'handover' => null, 'repair' => [], 'rootcause' => $r['rootcause_desc']];
        if ($r['wo_number']) $cur['wo'][$r['wo_number']] = true;
        if ($r['handover_time'] && (!$cur['handover'] || $r['handover_time'] > $cur['handover'])) $cur['handover'] = $r['handover_time'];
        foreach (['activity_repair_name', 'repair_group'] as $k) if ($r[$k]) $cur['repair'][$r[$k]] = true;
        $so[$id] = $cur;
    }
    $out = [];
    foreach ($so as $x) {
        $k = $x['nopol'];
        if (isset($out[$k]) && $out[$k]['so']['so_date'] >= iso_min($x['so_date'])) continue;
        $out[$k] = ['status' => $x['handover'] ? 'Ready' : 'BD',
                    'so' => ['so_date' => iso_min($x['so_date']), 'tipe' => $x['tipe'], 'received' => iso_min($x['received']),
                             'wo' => implode(', ', array_keys($x['wo'])), 'handover' => iso_min($x['handover']),
                             'repair' => implode(', ', array_slice(array_keys($x['repair']), 0, 4)), 'rootcause' => $x['rootcause']]];
    }
    return $out;
}

// Master Unit: unit aktif FMS (fl_mst_fleet_otm) pada pool yang diizinkan role login (akses()['pool'], mis. POOL NAGRAK TRAILER).
// Bila FMS tidak bisa dibaca: cadangan dari Quickapps mst_lookup_lines (MST_UNIT_TAHUN), Status FMS BD = null ("?").
// Sub Status dari Quickapps MST_UNIT_TAHUN.attribute_v2 (mis. MONTHLY_RENT), kosong bila tidak diisi.
function build_units(): array {
    $pools = array_map('strtoupper', akses()['pool']);
    $sumber = 'FMS';
    try {
        $rows = fetch_rows('units_fms', ['pools' => implode(',', akses()['pool'])], FMS_DB);
        $bd = fms_bd();
        // Sub Status (mis. MONTHLY_RENT) tetap dari Quickapps MST_UNIT_TAHUN (attribute_v2), dicocokkan per nopol
        $sub = [];
        foreach (fetch_rows('units') as $q) if (($q['customer'] ?? '') !== '') $sub[norm_plat($q['nopol'])] = $q['customer'];
        foreach ($rows as &$r) $r['customer'] = $sub[norm_plat($r['nopol'])] ?? null;
        unset($r);
    } catch (Throwable $e) {
        error_log('QUEDRIVE FMS units: ' . $e->getMessage());
        $sumber = 'Quickapps';
        $bd = null;
        $rows = array_filter(fetch_rows('units'), fn($r) => in_array(strtoupper(str_replace('_', ' ', (string)$r['pool'])), $pools, true));
    }
    $p2h = p2h_status(array_column($rows, 'nopol')) ?? [];
    return array_values(array_map(function ($r) use ($p2h, $bd, $sumber) {
        $k = norm_plat($r['nopol']);
        $p = $p2h[$k] ?? null;
        $b = $bd === null ? null : ($bd[$k] ?? ['status' => 'Ready', 'so' => null]);
        return ['nopol' => $r['nopol'], 'tipe_unit' => norm_tipe($r['tipe_unit']), 'pool' => str_replace('_', ' ', (string) $r['pool']),
                'sub_status' => ($r['customer'] ?? '') !== '' ? $r['customer'] : null, 'status_fms' => $r['status_fms'] ?? null, 'sumber' => $sumber,
                'p2h' => $p['status'] ?? null, 'p2h_at' => iso_min($p['waktu'] ?? null),
                'fms_bd' => $b['status'] ?? null, 'fms_bd_so' => $b['so'] ?? null];
    }, $rows));
}

// Kartu Shipment SPK / SPO: shipment unik dengan tanggal onroad = $tanggal
// (onroad = tanggal terbesar antara tender_date dan date_execution).
// Hanya shipment yang dibawa driver dalam scope (mst_driver project sesuai akses role user, primary atau secondary di
// trx_gps_tracking): SPO vendor dan shipment yang belum ada drivernya tidak dihitung (user: "kami tidak punya SPO").
// Rincian per scope project (Exim Trailer / LOBP / ESA) menurut project driver yang membawa.
function build_spk_spo(string $tanggal): array {
    $sejak = date('Y-m-d 00:00:00', strtotime("$tanggal -" . SHIP_LOOKBACK_DAYS . ' days'));
    $ship = [];
    foreach (fetch_rows('spk_spo', ['pools' => implode(',', akses()['pool']), 'sejak' => $sejak, 'sejak2' => "$tanggal 00:00:00",
                                 'batas' => date('Y-m-d 00:00:00', strtotime("$tanggal -31 days"))]) as $r) {
        $tipe = strtoupper(trim($r['shipment_type'] ?? ''));
        // seperti aturan DOTS: shipment tanpa tanggal tender dan yang dibatalkan tidak dihitung
        if (!in_array($tipe, ['SPK', 'SPO'], true) || !$r['tender_date'] || $r['cancel_date'] || stripos($r['status'] ?? '', 'cancel shipment approved') !== false) continue;
        if (max(substr($r['tender_date'] ?? '', 0, 10), substr($r['date_execution'] ?? '', 0, 10)) !== $tanggal) continue;
        $ship[$r['shipment_id']] = $tipe;
    }
    // dm_number -> project (Exim Trailler / LOBP / ESA); shipment masuk project driver utama, bila di luar scope pakai driver kedua
    $scope = akses()['project'];
    $proj = array_column(fetch_rows('mst_driver', ['projects' => implode(',', $scope)]), 'project_name', 'dm_number');
    $milik = [];
    foreach (array_chunk(array_keys($ship), 500) as $ch) {
        $st = connect()->prepare(sprintf(sql('tipe_truk'), implode(',', array_fill(0, count($ch), '?'))));
        $st->execute($ch);
        foreach ($st->fetchAll() as $r) {
            $p = $proj[$r['primary_driver_num'] ?? ''] ?? $proj[$r['secondary_driver_num'] ?? ''] ?? null;
            if ($p && !isset($milik[$r['shipment_number']])) $milik[$r['shipment_number']] = $p;
        }
    }
    // rincian per scope (urutan project di akses role), menggantikan rincian 20/40 FT
    $out = ['tanggal' => $tanggal, 'scope' => $scope];
    foreach (['SPK', 'SPO'] as $k) $out[$k] = ['n' => 0, 'per' => array_fill_keys($scope, 0)];
    foreach ($ship as $id => $tipe) {
        if (!isset($milik[$id])) continue;
        $out[$tipe]['n']++; $out[$tipe]['per'][$milik[$id]]++;
    }
    return $out;
}

// nama depo untuk dropdown Depo di List Antrian; awalan project tidak ditampilkan (PL/EXIM.DEPO-BCC -> DEPO-BCC)
function depo_name(string $geo): string {
    return preg_replace('#^PL/[^.]*\.#', '', trim($geo));
}
function build_depo(): array {
    return array_values(array_unique(array_map(fn($r) => depo_name($r['geo_code']), fetch_rows('depo'))));
}

// SJ belum kembali; pool diambil dari Master Unit lewat nopol (power_unit), karena tabel SJ tidak punya kolom pool
function build_sj(): array {
    $pool = [];
    foreach (fetch_rows('units') as $u) $pool[norm_plat($u['nopol'])] = $u['pool'];
    $out = [];
    foreach (fetch_rows('sj_outstanding', ['mulai' => SJ_MULAI], SJ_DB) as $r) {
        $p = $pool[norm_plat($r['power_unit'])] ?? null;
        $out[] = ['shipment_number' => $r['shipment_number'], 'driver_id' => $r['driver_id'], 'customer' => $r['customer_name'],
                  'tender_date' => iso_min($r['tender_date']), 'nopol' => $r['power_unit'],
                  'pool' => $p !== null ? str_replace('_', ' ', $p) : null];   // POOL_NAGRAK_TRAILER -> POOL NAGRAK TRAILER
    }
    return $out;
}

// baris view DMS; $aktif null = semua, true/false = filter is_active
function dms_rows(string $query, ?bool $aktif, int $limit, int $offset): array {
    return fetch_rows($query, ['aktif' => $aktif === null ? null : ($aktif ? 'true' : 'false'), 'lim' => $limit, 'off' => $offset], DMS_DB);
}
