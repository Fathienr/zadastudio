# Implementation Plan: Dashboard Owner ZADA Studio

## 1. Tujuan
Satu halaman dengan login supaya owner langsung tahu kondisi usaha: apa yang bermasalah, proyek sampai di mana, dan uangnya bagaimana.

**Stack:** HTML/CSS/JS vanilla, Firebase Auth, Firestore, Vercel (sama dengan web sekarang).

**Asumsi yang wajib dicek ke kode sebelum mulai:**
- Data sekolah tersimpan sebagai sekolah → edisi, dengan 6 tahap produksi dan flag `completed`.
- Nama field dan koleksi di dokumen ini adalah usulan. Sesuaikan dengan struktur yang sudah ada.

## 2. Urutan pengerjaan

| Fase | Isi | Bergantung pada |
|---|---|---|
| 0 | Login dan hak akses | - |
| 1 | Perlu perhatian + Progres proyek | Fase 0 |
| 2 | Jadwal + Calon klien | Fase 0 |
| 3 | Ringkasan bulan ini + Per layanan | Data order dan pembayaran rutin diinput |

## 3. File baru

```
owner-login.html
owner.html
css/owner.css
js/owner/auth.js        cek login dan role
js/owner/data.js        query Firestore
js/owner/metrics.js     hitungan (fungsi murni, mudah dites)
js/owner/render.js      tampilan
firestore.rules
```

## 4. Model data

Data uang **tidak boleh** ditaruh di dokumen sekolah/edisi yang bisa dibaca portal sekolah, karena Firestore tidak bisa menyembunyikan field tertentu saja.

| Koleksi | Field |
|---|---|
| `roles/{uid}` | `role`: `owner` atau `admin` |
| `projects/{id}` | `service` (`studio`/`photobooth`/`yearbook`), `clientName`, `schoolId`, `editionId`, `stage` (1-6, khusus yearbook), `targetDate`, `completed`, `completedAt` |
| `orders/{id}` | `projectId`, `service`, `orderDate`, `total`, `status` (`aktif`/`batal`) |
| `invoices/{id}` | `orderId`, `amount`, `dueDate`, `paidAmount` |
| `payments/{id}` | `invoiceId`, `amount`, `paidAt` |
| `events/{id}` | `projectId`, `service`, `type` (`pemotretan`/`acara`), `startAt`, `location`, `team` |
| `leads/{id}` | `name`, `service`, `contact`, `status` (`tanya`/`ditawari`/`deal`/`batal`), `updatedAt` |

Untuk yearbook, `stage` dan `completed` sebaiknya punya **satu sumber saja**. Kalau sudah ada di data edisi, dashboard membaca dari sana dan `projects` hanya menyimpan `targetDate`.

## 5. Aturan tiap bagian

| Bagian | Isi | Aturan hitung |
|---|---|---|
| Perlu perhatian | Proyek telat | `targetDate` < hari ini dan belum `completed` |
| | Deadline minggu ini | `targetDate` dalam 7 hari ke depan |
| | Tagihan jatuh tempo (fase 3) | `dueDate` <= hari ini dan `paidAmount` < `amount` |
| Progres proyek | Daftar per sekolah + tahap 1-6 | Telat di urutan atas, ada filter tahap |
| Jadwal | 14 hari ke depan | Urut `startAt`, tandai jadwal tim yang bentrok |
| Calon klien | Jumlah per status | Tandai yang tidak di-update lebih dari 7 hari |
| Ringkasan bulan ini | Order masuk | Jumlah order aktif dengan `orderDate` bulan ini |
| | Omzet | Total `total` dari order tersebut |
| | Kas diterima | Total `payments` dengan `paidAt` bulan ini |
| | Belum lunas | Total `amount - paidAmount` semua invoice dari order aktif |
| | Proyek selesai | `completedAt` bulan ini |
| Per layanan | Order dan omzet Studio, Photo Booth, Yearbook | Dibandingkan dengan bulan lalu |

Semua tanggal memakai zona waktu Asia/Jakarta.

## 6. Keamanan

- Login memakai Firebase Auth (email + password), pendaftaran mandiri tidak dipakai.
- Dokumen `roles` dibuat manual lewat Firebase Console.
- Pengecekan di JavaScript hanya untuk tampilan. Pengaman sebenarnya ada di rules.

Tambahkan ke rules yang sudah ada (jangan ditimpa):

```
function hasRole(roles) {
  return request.auth != null
    && exists(/databases/$(database)/documents/roles/$(request.auth.uid))
    && get(/databases/$(database)/documents/roles/$(request.auth.uid)).data.role in roles;
}

match /roles/{uid} {
  allow read: if request.auth != null && request.auth.uid == uid;
  allow write: if false;
}

match /{col}/{id} {
  allow read, write: if col in ['projects','orders','invoices','payments','events','leads']
    && hasRole(['owner','admin']);
}
```

Cek juga: kalau rules lama punya `allow read, write: if true` atau wildcard `{document=**}` yang longgar, aturan di atas **tidak berpengaruh**. Hapus dulu, lalu pastikan portal sekolah dan admin lama tetap jalan.

## 7. Checklist pengerjaan

**Fase 0**
- [ ] Backup data Firestore dan rules yang sekarang
- [ ] Aktifkan Firebase Auth, buat akun owner dan admin
- [ ] Pasang rules, tes di Rules Playground
- [ ] `owner-login.html` + redirect kalau belum login atau bukan owner

**Fase 1**
- [ ] Tambah `targetDate` di form admin dan isi untuk proyek berjalan
- [ ] Kartu "Perlu perhatian"
- [ ] Tabel progres per sekolah

**Fase 2**
- [ ] Form admin untuk jadwal dan calon klien
- [ ] Tampilan jadwal dan status calon klien

**Fase 3**
- [ ] Form admin untuk order, tagihan, pembayaran
- [ ] `paidAmount` di-update bersamaan dengan input pembayaran (transaction)
- [ ] Kartu ringkasan dan perbandingan per layanan

## 8. Tes sebelum dipakai

- [ ] Tanpa login, data dashboard tidak bisa dibaca sama sekali
- [ ] Akun tanpa role ditolak
- [ ] Portal sekolah lama tetap berfungsi
- [ ] Angka dashboard cocok dengan hitungan manual satu bulan
- [ ] Tampilan rapi di HP, termasuk Safari
- [ ] Data kosong menampilkan "Belum ada data", bukan error

## 9. Perlu dikonfirmasi ke owner

1. Omzet dihitung dari nilai order (asumsi sekarang) atau uang yang sudah masuk?
2. Siapa yang input order dan pembayaran, dan seberapa sering?
3. Admin boleh melihat data keuangan? (Asumsi sekarang: boleh.)
4. Target selesai tiap proyek ditentukan siapa?
