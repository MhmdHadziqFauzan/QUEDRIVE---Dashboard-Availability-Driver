-- Status FPT per shipment (kartu & popup SPK tender, aturan HTML user: hanya NEW / CARRY OVER yang dihitung).
-- Sumber: DB6 / cmt_db / dots.dots_trx_dashboard ; shipment_number, status_fpt, active, created_date.
-- 1 shipment bisa punya lebih dari 1 baris (REPLAN lama): baris active = true diutamakan, lalu yang terbaru.
-- Dibatasi created_date (shipment_number tidak ber-index; filter IN (...) ±5 detik, per tanggal ±1 detik); disaring di PHP.
SELECT DISTINCT ON (shipment_number) shipment_number, status_fpt
FROM dots.dots_trx_dashboard
WHERE created_date >= CAST(:sejak AS timestamp)
ORDER BY shipment_number, active DESC NULLS LAST, id DESC
