-- Pemeriksaan klinik driver (Pevo Clinic) dalam rentang waktu.
-- Sumber: DB7 / puninar_clinic / public.checkup_results (PostgreSQL). Satu baris = satu pemeriksaan.
-- status: fit / fom (Fit On Medication) / unfit; created_at = jam pemeriksaan (dipakai untuk masa berlaku 24 jam).
-- Kolom note (nama obat FOM) dan data pribadi lain sengaja tidak diambil.
SELECT driver_id,
       UPPER(TRIM(status)) AS status,
       created_at
FROM public.checkup_results
WHERE created_at >= CAST(:sejak AS timestamp)
  AND created_at <= CAST(:sampai AS timestamp)
  AND COALESCE(TRIM(status), '') <> ''
ORDER BY driver_id, created_at;
