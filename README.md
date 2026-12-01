# QUEDRIVE

Dashboard antrian & ketersediaan driver Puninar Transport Trailer. Backend PHP membaca 4 database sumber (read-only) dan menyimpan isian dashboard ke database QUEDRIVE (MySQL).

## Struktur folder

```
.env                     koneksi database (password) - jangan dibagikan
app/
  lib.php                koneksi database sumber, cache, aturan List Driver / Master / SJ / SPK
  store.php              simpan antrian, setting, history, upload ke database QUEDRIVE
  queries/*.sql          query ke database sumber
  views/dashboard.php    tampilan dashboard (HTML + JavaScript)
public/                  web root (hanya folder ini yang bisa dibuka dari browser)
  index.php              halaman dashboard (memuat app/views/dashboard.php)
  assets/js/             library Excel SheetJS (xlsx.full.min.js)
  api/index.php          API /api/*
database/
  schema.sql             tabel QUEDRIVE (qd_*)
  buat_db.php            membuat database + tabel QUEDRIVE
scripts/cek_koneksi.php  tes koneksi & struktur tabel database sumber
server/
  router.php             router untuk server bawaan PHP (di laptop)
  nginx-quedrive.conf    contoh konfigurasi Nginx (di server)
_Storage/                cache API, hasil cek koneksi, export, memori & logbook (tidak diunggah)
```

## Menjalankan di laptop

Dari folder project:

```
php -S 127.0.0.1:8000 -t public server/router.php
```

Lalu buka http://127.0.0.1:8000

Pertama kali (atau setelah schema.sql berubah): `php database/buat_db.php`

## Tampilan dari HTML user

`app/views/dashboard.php` **dibuat otomatis** dari file HTML tampilan user (tidak diedit langsung):

```
php scripts/build_dashboard.php "simulasi/Update/<file HTML user>.html"
```

- Tampilan & aturan hitung = kode HTML user apa adanya; data bawaan HTML (daftar driver, nopol, snapshot) dibuang.
- Sumber data & penyimpanan diganti oleh `public/assets/js/quedrive-adapter.js` (API PHP -> database), termasuk aturan
  yang disepakati (akses role, Master Driver versi PHP, Master Unit FMS, Depo dropdown, catatan unit maks 12 karakter).
- Bila user mengirim HTML baru: jalankan perintah di atas; bila ada patch yang gagal, sesuaikan patch di script build.
- File HTML user berisi data pribadi: simpan di `simulasi/` (tidak ikut git).
