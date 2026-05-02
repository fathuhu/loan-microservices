# LAPORAN PRAKTIKUM
## Arsitektur Enterprise — Implementasi API Gateway pada Microservices

---

| | |
|---|---|
| **Mata Kuliah** | Arsitektur Enterprise |
| **Topik** | API Gateway pada Arsitektur Microservices |
| **Repository** | https://gitlab.com/enterprise-architecture4/loan-microservices |

---

## DAFTAR ISI

1. [Analisis API-Gateway yang Tersedia dan Belum Tersedia](#3-analisis-api-gateway)
2. [Test Data API yang Tersedia](#4-test-data-api)
3. [Penambahan Fungsi API-Gateway Baru](#6-penambahan-fungsi-baru)
4. [Lampiran Source Code Git](#8-lampiran-git)

---

## 3. Analisis API-Gateway

### 3.1 Deskripsi Umum API-Gateway

API-Gateway pada project ini bertugas sebagai **single entry point** untuk seluruh request dari klien eksternal menuju layanan-layanan internal (microservices). File utama implementasi berada di:

```
services/api-gateway/src/main.ts
```

API-Gateway dibangun menggunakan **Express.js** dengan fitur:
- **CORS** untuk mengizinkan akses lintas-origin
- **Body-Parser** untuk mem-parsing JSON request body
- **Load Balancer Round-Robin** untuk mendistribusikan request ke beberapa instance `loan-core`
- **Axios** sebagai HTTP client untuk forwarding request ke upstream services
- **Structured logging** ke stdout dalam format JSON
- **Graceful shutdown** pada sinyal SIGINT/SIGTERM

### 3.2 Fungsi API-Gateway yang SUDAH Tersedia

#### ✅ 1. `GET /health` — Internal Health Check

**Lokasi:** `services/api-gateway/src/main.ts`, baris 49–72

**Deskripsi:** Mengecek status kesehatan semua instance `loan-core` dan service `audit` secara paralel.

```typescript
// ==============================
// HEALTH CHECK (MULTI INSTANCE)
// ==============================
app.get('/health', async (_req, res) => {
  try {
    const loanChecks = await Promise.all(
      LOAN_CORE_SERVERS.map(url =>
        axios.get(url + '/loans/health', { timeout: 2000 })
          .then(r => ({ url, status: r.data }))
          .catch(() => ({ url, status: 'down' }))
      )
    );

    const audit = await axios
      .get(AUDIT_URL + '/health', { timeout: 2000 })
      .catch(() => null);

    res.json({
      status: 'ok',
      loanInstances: loanChecks,
      audit: audit?.data || 'unavailable'
    });

  } catch (err) {
    res.status(500).json({ status: 'error', error: String(err) });
  }
});
```

---

#### ✅ 2. `POST /api/loans/apply` — Pengajuan Pinjaman dengan Load Balancing

**Lokasi:** `services/api-gateway/src/main.ts`, baris 75–101

**Deskripsi:** Menerima request pengajuan pinjaman dari klien, kemudian mem-forward ke salah satu instance `loan-core` menggunakan algoritma **Round-Robin Load Balancing**. Jika service gagal, mengembalikan pesan error lengkap.

```typescript
// ==============================
// LOAD BALANCER (ROUND ROBIN)
// ==============================
let loanIndex = 0;

function getLoanService() {
  const url = LOAN_CORE_SERVERS[loanIndex];
  loanIndex = (loanIndex + 1) % LOAN_CORE_SERVERS.length;
  return url;
}

// ==============================
// LOAN APPLY (WITH LOAD BALANCING)
// ==============================
app.post('/api/loans/apply', async (req: Request, res: Response) => {
  const payload = req.body;
  const target = getLoanService();

  try {
    log('Forwarding loan request', { target });

    const r = await axios.post(
      target + '/loans/apply',
      payload,
      { timeout: 60000 }
    );

    res.json(r.data);

  } catch (err: any) {
    log('Loan service error', { target, error: err?.toString() });

    res.status(500).json({
      error: err?.toString(),
      target,
      details: err?.response?.data || null
    });
  }
});
```

---

#### ✅ 3. `GET /api/audit/:id` — Pengambilan Log Audit

**Lokasi:** `services/api-gateway/src/main.ts`, baris 135–155

**Deskripsi:** Meneruskan request untuk mengambil log audit berdasarkan `applicationId` ke service `audit`. Tidak menggunakan load balancing karena audit hanya memiliki satu instance.

```typescript
// ==============================
// AUDIT SERVICE (NO LB)
// ==============================
app.get('/api/audit/:id', async (req, res) => {
  const id = req.params.id;

  try {
    const r = await axios.get(
      `${AUDIT_URL}/audit/${encodeURIComponent(id)}`,
      { timeout: 5000 }
    );

    res.json(r.data);

  } catch (err: any) {
    if (err.response?.status === 404) {
      return res.status(404).json({ error: 'not found' });
    }

    res.status(500).json({ error: String(err) });
  }
});
```

---

### 3.3 Fungsi API-Gateway yang BELUM Tersedia (sebelum penambahan)

Berdasarkan analisis kode, beberapa fungsi umum API-Gateway yang **belum diimplementasikan** antara lain:

| No | Fungsi | Keterangan |
|----|--------|------------|
| 1 | **GET /api/status** | Endpoint publik yang menampilkan status seluruh downstream service secara terstruktur (dashboard kesehatan gateway) |
| 2 | **Rate Limiting** | Pembatasan jumlah request per IP/waktu untuk mencegah abuse |
| 3 | **Autentikasi / JWT Middleware** | Validasi token sebelum request diteruskan ke upstream |
| 4 | **Request ID Tracing** | Penandaan setiap request dengan ID unik untuk tracing lintas-service |
| 5 | **GET /api/loans/:id** | Endpoint untuk mengambil status pengajuan pinjaman berdasarkan ID |

> **Catatan:** Pada laporan ini, fungsi **GET /api/status** dipilih sebagai penambahan implementasi (lihat Bab 6).

---

## 4. Test Data API yang Tersedia

### 4.1 Persiapan

Pastikan seluruh container Docker berjalan:

```bash
docker-compose up -d
```

Kemudian buka **Postman** dan lakukan pengujian terhadap dua endpoint berikut.

---

### 4.2 Test 1 — `POST http://localhost:3000/api/loans/apply`

**Method:** POST  
**URL:** `http://localhost:3000/api/loans/apply`  
**Headers:** `Content-Type: application/json`  
**Request Body:**

```json
{
  "userId": "user-001",
  "amount": 5000000,
  "product": "STD",
  "type": "UNSECURED"
}
```

**Contoh Response Sukses (APPROVED):**
```json
{
  "applicationId": "a1b2c3d4-...",
  "status": "APPROVED"
}
```

**Contoh Response Ditolak (REJECTED):**
```json
{
  "applicationId": "a1b2c3d4-...",
  "status": "REJECTED",
  "reason": "BLACKLISTED"
}
```

#### Screenshot Hasil Test Postman — POST /api/loans/apply

> **[PLACEHOLDER — Sisipkan screenshot Postman di sini]**
>
> _Keterangan: Screenshot menampilkan request POST ke `http://localhost:3000/api/loans/apply` dengan body JSON dan response yang diterima._

---

### 4.3 Test 2 — `GET http://localhost:3000/api/audit/APP001`

**Method:** GET  
**URL:** `http://localhost:3000/api/audit/APP001`

> **Catatan:** Untuk mendapatkan data audit, gunakan `applicationId` yang dikembalikan dari Test 1 di atas. Contoh URL: `http://localhost:3000/api/audit/{applicationId}`. Nilai `APP001` adalah contoh jika file `audit_logs/APP001.log` sudah ada.

**Contoh Response:**
```json
[
  {
    "applicationId": "APP001",
    "eventName": "loan.approved",
    "payload": {},
    "recordedAt": "2026-05-02T03:00:00.000Z"
  }
]
```

**Response jika tidak ditemukan:**
```json
{
  "error": "not found"
}
```

#### Screenshot Hasil Test Postman — GET /api/audit/APP001

> **[PLACEHOLDER — Sisipkan screenshot Postman di sini]**
>
> _Keterangan: Screenshot menampilkan request GET ke `http://localhost:3000/api/audit/{applicationId}` dan response log audit yang dikembalikan._

---

## 6. Penambahan Fungsi API-Gateway Baru

### 6.1 Fungsi yang Ditambahkan: `GET /api/status`

**Deskripsi:**

Endpoint `GET /api/status` adalah **Gateway Status Dashboard** yang memberikan informasi kondisi kesehatan seluruh downstream service yang terhubung ke API-Gateway secara real-time. Endpoint ini berbeda dengan `/health` karena:

- Dapat diakses secara publik melalui prefix `/api/`
- Menampilkan detail status per service (bukan hanya `ok`/`error`)
- Menyertakan `timestamp` respon untuk keperluan monitoring
- Response terstruktur lebih detail dengan informasi setiap instance loan-core dan service audit

**Lokasi implementasi:** `services/api-gateway/src/main.ts`

### 6.2 Source Code Implementasi

```typescript
// ==============================
// GATEWAY STATUS (ALL INSTANCES)
// ==============================
app.get('/api/status', async (_req, res) => {
  const checks = await Promise.all(
    LOAN_CORE_SERVERS.map(async (url) => {
      try {
        const r = await axios.get(url + '/loans/health', { timeout: 2000 });
        return { url, status: 'up', detail: r.data };
      } catch {
        return { url, status: 'down', detail: null };
      }
    })
  );

  let auditStatus: any = 'down';
  try {
    const r = await axios.get(AUDIT_URL + '/health', { timeout: 2000 });
    auditStatus = { status: 'up', detail: r.data };
  } catch {
    auditStatus = { status: 'down', detail: null };
  }

  res.json({
    gateway: 'up',
    timestamp: new Date().toISOString(),
    services: {
      loanCore: checks,
      audit: auditStatus,
    },
  });
});
```

### 6.3 Contoh Response

**Method:** GET  
**URL:** `http://localhost:3000/api/status`

```json
{
  "gateway": "up",
  "timestamp": "2026-05-02T06:02:02.824Z",
  "services": {
    "loanCore": [
      {
        "url": "http://loan-core:3000",
        "status": "up",
        "detail": {
          "status": "ok",
          "service": "loan-core"
        }
      }
    ],
    "audit": {
      "status": "up",
      "detail": {
        "status": "ok",
        "service": "audit"
      }
    }
  }
}
```

### 6.4 Screenshot Hasil Test Postman — GET /api/status

> **[PLACEHOLDER — Sisipkan screenshot Postman di sini]**
>
> _Keterangan: Screenshot menampilkan request GET ke `http://localhost:3000/api/status` dan response JSON yang menampilkan status seluruh downstream service._

### 6.5 Alasan Pemilihan Fungsi

Fungsi `GET /api/status` dipilih karena:
1. **Operasional penting** — Pada sistem microservices, kemampuan untuk mengetahui status semua service dari satu endpoint sangat dibutuhkan untuk monitoring dan debugging.
2. **Mudah ditest** — Tidak memerlukan payload dan dapat langsung diakses via browser maupun Postman.
3. **Nilai tambah nyata** — Melengkapi gap yang ada: sebelumnya `/health` hanya untuk penggunaan internal, sedangkan `/api/status` dapat diekspos ke monitoring tools eksternal.

---

## Ringkasan Endpoint API-Gateway

| No | Method | Endpoint | Fungsi | Status |
|----|--------|----------|--------|--------|
| 1 | GET | `/health` | Internal health check semua instance | ✅ Sudah ada |
| 2 | POST | `/api/loans/apply` | Pengajuan pinjaman (Round-Robin LB) | ✅ Sudah ada |
| 3 | GET | `/api/audit/:id` | Ambil log audit berdasarkan applicationId | ✅ Sudah ada |
| 4 | GET | `/api/status` | Status dashboard semua downstream service | 🆕 Ditambahkan |

---

## 8. Lampiran Git

### 8.1 Repository

- **URL:** https://gitlab.com/enterprise-architecture4/loan-microservices  
- **Branch aktif:** `main`

### 8.2 Git Log (5 commit terakhir sebelum perubahan)

```
c22ad91 (HEAD -> main, origin/main) add info data audit
f235de5 update readme
6ae2e73 update readme
35873fe update readme
d82f5d4 add package
```

### 8.3 Daftar File yang Dimodifikasi

| File | Perubahan |
|------|-----------|
| `docker-compose.yml` | Perbaikan network, build context, restart policy, Kafka config |
| `services/api-gateway/src/main.ts` | Penambahan endpoint `GET /api/status` |
| `services/audit/Dockerfile` | Tambah `npm install` root level untuk resolve `libs/kafka` |
| `services/credit/Dockerfile` | Ubah ke multi-step build dengan root context |
| `services/credit/src/main.ts` | Fix import path dan implicit `any` type |
| `services/kyc/Dockerfile` | Ubah ke multi-step build dengan root context |
| `services/kyc/src/main.ts` | Fix import path dan implicit `any` type |
| `services/risk/Dockerfile` | Ubah ke multi-step build dengan root context |
| `services/risk/src/main.ts` | Fix import path dan implicit `any` type |
| `services/blacklist/Dockerfile` | Ubah ke multi-step build dengan root context |
| `services/blacklist/src/main.ts` | Fix import path dan implicit `any` type |
| `services/loan-core/package.json` | Tambah dependency `@nestjs/platform-express` |

### 8.4 Struktur Repository

```
loan-microservices/
├── docker-compose.yml
├── Makefile
├── package.json
├── libs/
│   ├── events/src/index.ts
│   └── kafka/src/kafka.provider.ts        ← Shared Kafka client
├── services/
│   ├── api-gateway/
│   │   ├── Dockerfile
│   │   ├── package.json
│   │   └── src/main.ts                   ← 🔑 API Gateway utama
│   ├── loan-core/
│   │   └── src/
│   │       ├── app.module.ts
│   │       ├── main.ts
│   │       ├── common/kafka.provider.ts
│   │       └── loan/
│   │           ├── loan.controller.ts    ← REST endpoint /loans/apply
│   │           ├── loan.module.ts
│   │           └── loan.saga.ts          ← Saga orchestrator
│   ├── kyc/src/main.ts                   ← Kafka consumer: loan.requested
│   ├── credit/src/main.ts                ← Kafka consumer: kyc.completed
│   ├── risk/src/main.ts                  ← Kafka consumer: credit.checked
│   ├── blacklist/src/main.ts             ← Kafka consumer: risk.checked
│   └── audit/src/main.ts                 ← Kafka consumer + HTTP /audit/:id
└── LAPORAN_PRAKTIKUM.md
```

---

*Laporan ini dibuat berdasarkan analisis dan pengembangan repository loan-microservices.*
