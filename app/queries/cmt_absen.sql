-- Absensi driver real time (aplikasi absen driver) pada satu tanggal.
-- Sumber: DB6 / cmt_db / attd.attd_trx_driver (PostgreSQL). Satu baris per kejadian absen, bisa beberapa per hari.
-- type_attendance: Masuk (= X), Dalam Perjalanan (= OR), Izin (= I), Sakit (= S).
-- Jadwal (dibuat sampai 2 hari sebelumnya) dan Keluar bukan absen kehadiran, jadi tidak diambil.
-- Off dicatat sebagai Izin dengan reason "off". Izin / Sakit tidak punya time_attendance -> jam = created_date.
-- Sumber satu-satunya untuk kode & jam absen (keputusan 20-Nov-2026); driver tanpa baris di sini = N/A.
SELECT nik AS driver_id,
       type_attendance,
       COALESCE(time_attendance, created_date::time) AS jam,
       onroad_status,          -- Membawa Order / Menunggu Order (hanya Dalam Perjalanan)
       created_date
FROM attd.attd_trx_driver
WHERE date_attendance = CAST(:tanggal AS date)
  AND deleted_date IS NULL
  AND type_attendance IN ('Masuk', 'Dalam Perjalanan', 'Izin', 'Sakit')
ORDER BY nik, created_date, id;
