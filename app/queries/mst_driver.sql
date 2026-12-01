-- CADANGAN Master Driver bila DMS (dms_driver.sql) tidak bisa dibaca: project yang boleh diakses, awalan DM- dan DOS-.
-- Sumber: DB1 / db_utilisasi / mst_driver (Quickapps; berhenti diperbarui sejak Juli 2026, driver baru tidak ada).
-- status ditulis tidak seragam (active / Inactive / inactive), jadi dikecilkan.
SELECT dm_number,
       name,
       project_name,
       LOWER(status) AS status
FROM mst_driver
WHERE FIND_IN_SET(project_name, :projects)   -- daftar project dipisah koma, mis. 'Exim Trailler,LOBP,ESA'
  AND (dm_number LIKE 'DM-%' OR dm_number LIKE 'DOS-%')
ORDER BY dm_number
