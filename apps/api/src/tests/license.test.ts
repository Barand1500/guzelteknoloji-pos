import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { normalizeLicenseDomain, parseEnv } from '../config/env';
import { createLogger } from '../lib/logger';
import { LicenseService } from '../modules/license/license.service';
import { InMemoryLicenseKeyStore } from '../modules/license/license.store';
import { APP_URL, buildTestApp, cookiesFrom, seedPasswordUser, testEnv } from './helpers';

const jsonHeaders = { Origin: APP_URL, 'Content-Type': 'application/json' };

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Lisans ortam değişkenleri ve domain normalizasyonu', () => {
  it('NODE_ENV varsayılanlarını uygular ve açık LICENSE_ENABLED değerine uyar', () => {
    const dev = testEnv({ NODE_ENV: 'development' });
    expect(dev.license.enabled).toBe(false);

    const devForced = testEnv({ NODE_ENV: 'development', LICENSE_ENABLED: 'true' });
    expect(devForced.license.enabled).toBe(true);

    const prod = parseEnv({
      NODE_ENV: 'production',
      APP_URL: 'https://pos.guzelteknoloji.com',
      DATABASE_URL: 'mysql://u:p@localhost:3306/db',
      UPLOADS_DIR: '/var/uploads',
      COOKIE_SECRET: 'test-cookie-secret-that-is-long-enough-123',
      LOG_LEVEL: 'silent',
    });
    expect(prod.license.enabled).toBe(true);
    expect(prod.license.apiUrl).toBe('https://lic.guzelteknoloji.com/api/erisim/paket-kontrol');
    expect(prod.license.cacheTtlMs).toBe(15_000);
    expect(prod.license.graceMs).toBe(24 * 60 * 60 * 1000);

    const prodDisabled = parseEnv({
      NODE_ENV: 'production',
      APP_URL: 'https://pos.guzelteknoloji.com',
      DATABASE_URL: 'mysql://u:p@localhost:3306/db',
      UPLOADS_DIR: '/var/uploads',
      COOKIE_SECRET: 'test-cookie-secret-that-is-long-enough-123',
      LICENSE_ENABLED: 'false',
      LOG_LEVEL: 'silent',
    });
    expect(prodDisabled.license.enabled).toBe(false);
  });

  it('LICENSE_DOMAIN yoksa FRONTEND_URL hostunu normalize eder', () => {
    expect(normalizeLicenseDomain('https://www.Pos.GuzelTeknoloji.com:8443/giris?a=1')).toBe(
      'pos.guzelteknoloji.com',
    );
    const fromFrontend = testEnv({
      FRONTEND_URL: 'https://www.Magaza.Example.com:3000/app',
    });
    expect(fromFrontend.license.domain).toBe('magaza.example.com');

    const fromDomain = testEnv({
      FRONTEND_URL: 'https://www.diger.com',
      LICENSE_DOMAIN: 'http://www.ozel.example.com:8080/',
    });
    expect(fromDomain.license.domain).toBe('ozel.example.com');
  });
});

describe('LicenseService Mod A ve Mod B', () => {
  it('Mod A: önceliklidir, JWT tokenı 20 saat önbellekler ve 401de 1 kez yeniler', async () => {
    let nowMs = Date.parse('2026-12-15T10:00:00Z');
    let loginCount = 0;
    let listCount = 0;
    let return401OnSecondList = true;

    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/yetki/giris')) {
        loginCount++;
        return jsonRes(200, { basarili: true, token: `jwt-${loginCount}` });
      }
      if (url.endsWith('/api/lisanslar')) {
        listCount++;
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (listCount === 2 && return401OnSecondList) {
          return401OnSecondList = false;
          return jsonRes(401, { basarili: false });
        }
        expect(auth).toBe(`Bearer jwt-${loginCount}`);
        return jsonRes(200, {
          basarili: true,
          veri: [
            {
              domain: 'https://www.pos.guzelteknoloji.com',
              urun_id: 7,
              paket_id: 3,
              lisans_anahtari: 'KEY-1234',
              durum: 'aktif',
              baslangic_tarihi: '2026-01-01',
              bitis_tarihi: '2027-01-01',
              suresiz: 0,
              firma_adi: 'Güzel A.Ş.',
              paket_adi: 'Pro Paket',
              urun_adi: 'Güzel POS',
            },
          ],
        });
      }
      throw new Error(`Beklenmeyen URL: ${url}`);
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.guzelteknoloji.com',
      LICENSE_AUTH_EMAIL: 'bot@guzelteknoloji.com',
      LICENSE_AUTH_PASSWORD: 'secret',
      LICENSE_API_KEY: 'api-key-should-not-run',
      LICENSE_PRODUCT_ID: '7',
      LICENSE_PACKAGE_ID: '3',
      LICENSE_EXPECTED_KEY: 'ENV-KEY',
      LICENSE_CACHE_TTL_SECONDS: '15',
    });

    // DB anahtarı env anahtarına göre önceliklidir.
    const store = new InMemoryLicenseKeyStore('KEY-1234');
    const svc = new LicenseService(env.license, store, createLogger('silent'), fakeFetch, () => nowMs);

    const first = await svc.getStatus();
    expect(first.valid).toBe(true);
    expect(first.reason).toBe('OK');
    expect(first.companyName).toBe('Güzel A.Ş.');
    expect(first.packageName).toBe('Pro Paket');
    expect(first.productName).toBe('Güzel POS');
    expect(loginCount).toBe(1);
    expect(listCount).toBe(1);

    // 10 saniye sonra önbellekten döner (ek istek atılmaz).
    nowMs += 10_000;
    const cached = await svc.getStatus();
    expect(cached.valid).toBe(true);
    expect(listCount).toBe(1);

    // 20 saniye sonra cache dolar, mevcut JWT kullanılır, 401 gelince 1 kez login yenilenir.
    nowMs += 20_000;
    const refreshed = await svc.getStatus();
    expect(refreshed.valid).toBe(true);
    expect(loginCount).toBe(2);
    expect(listCount).toBe(3);
  });

  it('Mod A: pasif, başlamamış, süresi dolmuş ve anahtar uyumsuz kayıtları reddeder', async () => {
    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    const records: Record<string, unknown>[] = [
      {
        domain: 'localhost',
        lisans_anahtari: 'KEY-OK',
        durum: 'pasif',
        baslangic_tarihi: '2026-01-01',
        bitis_tarihi: '2027-01-01',
        suresiz: 0,
      },
    ];

    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith('/api/yetki/giris')) return jsonRes(200, { basarili: true, token: 't' });
      return jsonRes(200, { basarili: true, veri: records });
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_AUTH_EMAIL: 'bot@example.com',
      LICENSE_AUTH_PASSWORD: 'pw',
      LICENSE_EXPECTED_KEY: 'KEY-OK',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('LICENSE_INACTIVE');

    records[0] = {
      domain: 'localhost',
      lisans_anahtari: 'KEY-OK',
      durum: 'aktif',
      baslangic_tarihi: '2027-01-01',
      bitis_tarihi: '2028-01-01',
      suresiz: 0,
    };
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('LICENSE_NOT_STARTED');

    records[0] = {
      domain: 'localhost',
      lisans_anahtari: 'KEY-OK',
      durum: 'aktif',
      baslangic_tarihi: '2025-01-01',
      bitis_tarihi: '2026-12-01',
      suresiz: 0,
    };
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('LICENSE_EXPIRED');

    records[0] = {
      domain: 'localhost',
      lisans_anahtari: 'KEY-OTHER',
      durum: 'aktif',
      baslangic_tarihi: '2025-01-01',
      suresiz: 1,
    };
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('LICENSE_KEY_MISMATCH');

    records[0] = {
      domain: 'localhost',
      lisans_anahtari: 'KEY-OK',
      durum: 'aktif',
      baslangic_tarihi: '2025-01-01',
      suresiz: 1,
    };
    const ok = await svc.getStatus({ forceRefresh: true });
    expect(ok.valid).toBe(true);
    expect(ok.unlimited).toBe(true);
  });

  it('Mod B: x-api-key ile paket-kontrol çağırır ve lisans_anahtari karşılaştırır', async () => {
    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    let remoteKey = 'MODB-KEY';
    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(String(input)).toBe('https://lic.guzelteknoloji.com/api/erisim/paket-kontrol');
      expect((init?.headers as Record<string, string>)['x-api-key']).toBe('secret-api-key');
      expect(JSON.parse(String(init?.body))).toEqual({
        domain: 'pos.example.com',
        urun_id: 5,
        paket_id: 9,
      });
      return jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          musteri: { firma_adi: 'Mod B Firma' },
          lisans: {
            lisans_anahtari: remoteKey,
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            bitis_tarihi: '2027-01-01',
            suresiz: 0,
            paket_adi: 'Kurumsal',
            urun_adi: 'POS',
          },
        },
      });
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_API_KEY: 'secret-api-key',
      LICENSE_PRODUCT_ID: '5',
      LICENSE_PACKAGE_ID: '9',
      LICENSE_EXPECTED_KEY: 'MODB-KEY',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    const valid = await svc.getStatus();
    expect(valid.valid).toBe(true);
    expect(valid.companyName).toBe('Mod B Firma');

    remoteKey = 'WRONG-KEY';
    const mismatch = await svc.getStatus({ forceRefresh: true });
    expect(mismatch.valid).toBe(false);
    expect(mismatch.reason).toBe('LICENSE_KEY_MISMATCH');
  });

  it('Grace Period: lic sunucusu çökerse 24 saat tolerans tanır, sonrası ve kesin rette açmaz', async () => {
    let nowMs = Date.parse('2026-12-15T10:00:00Z');
    let mode: 'ok' | 'down' | 'expired' = 'ok';

    const fakeFetch = vi.fn(async () => {
      if (mode === 'down') throw new Error('ECONNREFUSED');
      if (mode === 'expired') {
        return jsonRes(200, {
          basarili: true,
          erisim_var: true,
          veri: {
            musteri: { firma_adi: 'Firma' },
            lisans: {
              lisans_anahtari: 'KEY-1',
              durum: 'aktif',
              baslangic_tarihi: '2025-01-01',
              bitis_tarihi: '2026-01-01',
              suresiz: 0,
            },
          },
        });
      }
      return jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          musteri: { firma_adi: 'Firma' },
          lisans: {
            lisans_anahtari: 'KEY-1',
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            bitis_tarihi: '2027-01-01',
            suresiz: 0,
          },
        },
      });
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_API_KEY: 'k',
      LICENSE_EXPECTED_KEY: 'KEY-1',
      LICENSE_CACHE_TTL_SECONDS: '15',
      LICENSE_GRACE_HOURS: '24',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    expect((await svc.getStatus()).valid).toBe(true);

    // 1 saat sonra lic çöksün -> grace mode devrede
    mode = 'down';
    nowMs += 60 * 60 * 1000;
    const grace = await svc.getStatus();
    expect(grace.valid).toBe(true);
    expect(grace.graceMode).toBe(true);
    expect(grace.reason).toBe('GRACE_MODE');

    // 25 saat sonra grace süresi biter -> geçersiz
    nowMs += 24 * 60 * 60 * 1000;
    const expiredGrace = await svc.getStatus();
    expect(expiredGrace.valid).toBe(false);
    expect(expiredGrace.reason).toBe('LICENSE_SERVER_UNREACHABLE');

    // Yeniden geçerli oldu
    mode = 'ok';
    nowMs += 60_000;
    expect((await svc.getStatus()).valid).toBe(true);

    // Kesin ret (süresi dolmuş) -> grace mode açılmaz
    mode = 'expired';
    nowMs += 60_000;
    const hardDenied = await svc.getStatus();
    expect(hardDenied.valid).toBe(false);
    expect(hardDenied.graceMode).toBe(false);
    expect(hardDenied.reason).toBe('LICENSE_EXPIRED');
  });
});

describe('API lisans koruması ve /public/license + /license/info uçları', () => {
  it('lisans geçersizken /api/health ve /api/public/license açık kalır, diğer rotalar 403 LICENSE_INVALID döner', async () => {
    const store = new InMemoryLicenseKeyStore();
    const fakeFetch = vi.fn(async () =>
      jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          musteri: { firma_adi: 'Güzel Teknoloji' },
          lisans: {
            lisans_anahtari: 'VALID-KEY-999',
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            suresiz: 1,
            paket_adi: 'Gold',
            urun_adi: 'POS',
          },
        },
      }),
    ) as unknown as typeof fetch;

    const { app, repo } = buildTestApp({
      env: {
        LICENSE_ENABLED: 'true',
        LICENSE_API_KEY: 'api-secret',
        LICENSE_DOMAIN: 'pos.guzelteknoloji.com',
      },
      licenseStore: store,
      licenseFetch: fakeFetch,
    });
    await seedPasswordUser(repo, 'admin@example.com', 'Dogru-Sifre-123');

    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);

    const pub = await request(app).get('/api/public/license');
    expect(pub.status).toBe(200);
    expect(pub.body.valid).toBe(false);
    expect(pub.body.reason).toBe('LICENSE_KEY_MISSING');
    expect(pub.body).not.toHaveProperty('apiKey');
    expect(pub.body).not.toHaveProperty('expectedKey');

    const blocked = await request(app).get('/api/auth/me');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('LICENSE_INVALID');
    expect(blocked.body.details.reason).toBe('LICENSE_KEY_MISSING');

    // Yanlış şifre aktivasyonu reddedilir
    const wrongPass = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({ email: 'admin@example.com', password: 'yanlis', expectedKey: 'VALID-KEY-999' });
    expect(wrongPass.status).toBe(401);
    expect(await store.getExpectedKey()).toBeNull();

    // Geçersiz anahtar DB'ye yazılmaz
    const wrongKey = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({ email: 'admin@example.com', password: 'Dogru-Sifre-123', expectedKey: 'BAD-KEY' });
    expect(wrongKey.status).toBe(400);
    expect(await store.getExpectedKey()).toBeNull();

    // Doğru bilgilerle aktivasyon DB'ye yazar ve API açılır
    const activated = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({
        email: 'admin@example.com',
        password: 'Dogru-Sifre-123',
        expectedKey: 'VALID-KEY-999',
      });
    expect(activated.status).toBe(200);
    expect(activated.body.valid).toBe(true);
    expect(activated.body.companyName).toBe('Güzel Teknoloji');
    expect(activated.body).not.toHaveProperty('expectedKey');
    expect(await store.getExpectedKey()).toBe('VALID-KEY-999');

    const unblocked = await request(app).get('/api/auth/providers');
    expect(unblocked.status).toBe(200);
  });

  it('POST /api/public/license/activate hız sınırına ve admin yetki kontrolüne uyar', async () => {
    const store = new InMemoryLicenseKeyStore();
    const { app, repo } = buildTestApp({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        LICENSE_ENABLED: 'true',
        LICENSE_API_KEY: 'k',
      },
      licenseStore: store,
      licenseAdminCheck: (user) => user.email === 'owner@example.com',
    });
    await seedPasswordUser(repo, 'member@example.com', 'Dogru-Sifre-123');

    const forbidden = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({
        email: 'member@example.com',
        password: 'Dogru-Sifre-123',
        expectedKey: 'ANY-KEY',
      });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    let last = 0;
    for (let i = 0; i < 11; i++) {
      const res = await request(app)
        .post('/api/public/license/activate')
        .set(jsonHeaders)
        .send({ email: 'spam@example.com', password: 'wrong', expectedKey: 'KEY' });
      last = res.status;
    }
    expect(last).toBe(429);
  });

  it('GET/PUT /api/license/info yalnızca admine açıktır, domain değişimini reddeder ve geçersiz anahtarı kaydetmez', async () => {
    const store = new InMemoryLicenseKeyStore('KEY-OLD');
    let remoteValidKey = 'KEY-OLD';
    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith('/api/yetki/giris')) {
        return jsonRes(200, { basarili: true, token: 'hidden-jwt' });
      }
      if (url.endsWith('/api/lisanslar')) {
        return jsonRes(200, {
          basarili: true,
          veri: [
            {
              domain: 'pos.guzelteknoloji.com',
              lisans_anahtari: remoteValidKey,
              durum: 'aktif',
              baslangic_tarihi: '2026-01-01',
              bitis_tarihi: '2027-01-01',
              suresiz: 0,
              firma_adi: 'Güzel Teknoloji',
              paket_adi: 'Pro',
              urun_adi: 'POS',
            },
          ],
        });
      }
      return jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          musteri: { firma_adi: 'Güzel Teknoloji' },
          lisans: {
            lisans_anahtari: remoteValidKey,
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            bitis_tarihi: '2027-01-01',
            suresiz: 0,
            paket_adi: 'Pro',
            urun_adi: 'POS',
          },
        },
      });
    }) as unknown as typeof fetch;

    const { app, repo } = buildTestApp({
      env: {
        LICENSE_ENABLED: 'true',
        LICENSE_API_KEY: 'top-secret-api-key',
        LICENSE_AUTH_EMAIL: 'hidden@guzelteknoloji.com',
        LICENSE_AUTH_PASSWORD: 'top-secret-password',
        LICENSE_DOMAIN: 'pos.guzelteknoloji.com',
      },
      licenseStore: store,
      licenseFetch: fakeFetch,
      licenseAdminCheck: (user) => user.email === 'owner@example.com',
    });

    await seedPasswordUser(repo, 'owner@example.com', 'Dogru-Sifre-123');
    await seedPasswordUser(repo, 'staff@example.com', 'Dogru-Sifre-123');

    // Girişsiz -> 401
    expect((await request(app).get('/api/license/info')).status).toBe(401);

    // Admin olmayan kullanıcı -> 403
    const staffLogin = await request(app)
      .post('/api/auth/login')
      .set(jsonHeaders)
      .send({ email: 'staff@example.com', password: 'Dogru-Sifre-123' });
    const staffCookie = cookiesFrom(staffLogin.headers['set-cookie']);
    expect((await request(app).get('/api/license/info').set('Cookie', staffCookie)).status).toBe(403);

    // Admin girişi
    const ownerLogin = await request(app)
      .post('/api/auth/login')
      .set(jsonHeaders)
      .send({ email: 'owner@example.com', password: 'Dogru-Sifre-123' });
    const ownerCookie = cookiesFrom(ownerLogin.headers['set-cookie']);

    const info = await request(app).get('/api/license/info').set('Cookie', ownerCookie);
    expect(info.status).toBe(200);
    expect(info.body.expectedKey).toBe('KEY-OLD');
    expect(info.body.keySource).toBe('database');
    expect(info.body).not.toHaveProperty('apiKey');
    expect(info.body).not.toHaveProperty('authEmail');
    expect(info.body).not.toHaveProperty('authPassword');

    // Domain gönderilirse strict schema reddeder
    const withDomain = await request(app)
      .put('/api/license/info')
      .set(jsonHeaders)
      .set('Cookie', ownerCookie)
      .send({ expectedKey: 'KEY-OLD', domain: 'evil.com' });
    expect(withDomain.status).toBe(400);

    // Geçersiz anahtar kaydedilmez
    const badUpdate = await request(app)
      .put('/api/license/info')
      .set(jsonHeaders)
      .set('Cookie', ownerCookie)
      .send({ expectedKey: 'KEY-WRONG' });
    expect(badUpdate.status).toBe(400);
    expect(await store.getExpectedKey()).toBe('KEY-OLD');

    // Yeni geçerli anahtar kaydedilir
    remoteValidKey = 'KEY-NEW';
    const goodUpdate = await request(app)
      .put('/api/license/info')
      .set(jsonHeaders)
      .set('Cookie', ownerCookie)
      .send({ expectedKey: 'KEY-NEW' });
    expect(goodUpdate.status).toBe(200);
    expect(goodUpdate.body.expectedKey).toBe('KEY-NEW');
    expect(await store.getExpectedKey()).toBe('KEY-NEW');
  });
});
