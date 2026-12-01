-- Master Driver (patokan List Driver & Master Driver): hanya project yang boleh diakses, awalan DM- dan DOS-.
-- Sumber: DB2 / puninar_dms / public.v_driver_career_utilisasi (keputusan meeting 06-Nov-2026: driver dari DMS;
-- dipakai mulai 01-Des-2026 karena mst_driver Quickapps berhenti diperbarui sejak Juli 2026).
-- Kolom disamakan dengan mst_driver.sql (dm_number, name, project_name, status active / inactive).
-- Satu baris per nik; bila nik muncul lebih dari sekali, baris aktif diutamakan.
SELECT DISTINCT ON (nik)
       nik          AS dm_number,
       name,
       project_name,
       CASE WHEN is_active THEN 'active' ELSE 'inactive' END AS status
FROM public.v_driver_career_utilisasi
WHERE project_name = ANY (string_to_array(:projects, ','))   -- daftar project dipisah koma, mis. 'Exim Trailler,LOBP,ESA'
  AND (nik LIKE 'DM-%' OR nik LIKE 'DOS-%')
ORDER BY nik, is_active DESC
