-- Status Lock / Unlock driver (keputusan user 24-Nov-2026: pakai final_status; LOCKED = tidak bisa masuk antrian).
-- Sumber: DB8 / staging / operation.trx_driver_availability (1 baris per driver, diperbarui harian).
-- Kolom lock_* hanya untuk keterangan (tooltip) penyebab lock.
SELECT dm_number, final_status, lock_abnormality, lock_spk, lock_attendance, lock_odong, lock_clinic, update_date
FROM operation.trx_driver_availability
WHERE is_active = true
