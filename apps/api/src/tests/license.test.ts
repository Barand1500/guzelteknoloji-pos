import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { normalizeLicenseDomain, parseEnv } from '../config/env';
import { createLogger } from '../lib/logger';
import type { PrismaClient } from '../lib/prisma';
import { errorHandler } from '../middleware/error-handler';
import { LicenseService } from '../modules/license/license.service';
import { InMemoryLicenseKeyStore } from '../modules/license/license.store';
import { createWorkspaceRouter } from '../modules/workspace/workspace.routes';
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
    expect(prod.license.cacheTtlMs).toBe(60_000);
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
              sirket_adi: 'Güzel A.Ş.',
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

  it('Mod A: durduruldu, askida, iptal, silindi, suresi-dolmus, başlamamış ve anahtar uyumsuz kayıtları spesifik nedenlerle reddeder ve meta bilgisini korur', async () => {
    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    const records: Record<string, unknown>[] = [
      {
        domain: 'localhost',
        lisans_anahtari: 'KEY-OK',
        durum: 'durduruldu',
        baslangic_tarihi: '2026-01-01',
        bitis_tarihi: '2027-01-01',
        suresiz: 0,
        sirket_adi: 'Güzel A.Ş.',
        urun_adi: 'Güzel POS',
        paket_adi: 'Kurumsal',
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

    const paused = await svc.getStatus({ forceRefresh: true });
    expect(paused.valid).toBe(false);
    expect(paused.reason).toBe('PAUSED');
    expect(paused.message).toBe('Lisansınız geçici olarak durdurulmuştur.');
    expect(paused.companyName).toBe('Güzel A.Ş.');
    expect(paused.productName).toBe('Güzel POS');
    expect(paused.packageName).toBe('Kurumsal');
    expect(paused.startsAt).toBe('2026-01-01');
    expect(paused.expiresAt).toBe('2027-01-01');

    records[0] = { ...records[0], durum: 'askida' };
    const suspended = await svc.getStatus({ forceRefresh: true });
    expect(suspended.reason).toBe('SUSPENDED');
    expect(suspended.message).toBe('Lisansınız geçici olarak askıya alınmıştır.');
    expect(suspended.companyName).toBe('Güzel A.Ş.');

    records[0] = { ...records[0], durum: 'iptal' };
    const cancelled = await svc.getStatus({ forceRefresh: true });
    expect(cancelled.reason).toBe('CANCELLED');
    expect(cancelled.message).toBe('Lisansınız iptal edilmiştir.');

    records[0] = { ...records[0], durum: 'silindi' };
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('CANCELLED');

    records[0] = { ...records[0], durum: 'suresi-dolmus' };
    const statusExpired = await svc.getStatus({ forceRefresh: true });
    expect(statusExpired.reason).toBe('EXPIRED');
    expect(statusExpired.expiresAt).toBe('2027-01-01');

    records[0] = {
      ...records[0],
      durum: 'aktif',
      baslangic_tarihi: '2027-01-01',
      bitis_tarihi: '2028-01-01',
    };
    const notStarted = await svc.getStatus({ forceRefresh: true });
    expect(notStarted.reason).toBe('NOT_STARTED');
    expect(notStarted.startsAt).toBe('2027-01-01');

    records[0] = {
      ...records[0],
      durum: 'aktif',
      baslangic_tarihi: '2025-01-01',
      bitis_tarihi: '2026-12-01',
    };
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('EXPIRED');

    records[0] = {
      ...records[0],
      lisans_anahtari: 'KEY-OTHER',
      durum: 'aktif',
      baslangic_tarihi: '2025-01-01',
      suresiz: 1,
    };
    const mismatch = await svc.getStatus({ forceRefresh: true });
    expect(mismatch.reason).toBe('KEY_MISMATCH');
    expect(mismatch.companyName).toBe('Güzel A.Ş.');

    records[0] = {
      ...records[0],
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
    expect(mismatch.reason).toBe('KEY_MISMATCH');
    expect(mismatch.companyName).toBe('Mod B Firma');
  });

  it('Mod B: 401/403 yanıtında API_KEY_INVALID ve durdurulmuş/askıdaki kayıtta spesifik reason döner', async () => {
    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    let remoteStatus = 200;
    let durum = 'askida';
    const fakeFetch = vi.fn(async () => {
      if (remoteStatus === 401) return jsonRes(401, { basarili: false });
      return jsonRes(200, {
        basarili: false,
        erisim_var: false,
        veri: {
          musteri: { sirket_adi: 'Mod B Firma' },
          lisans: {
            lisans_anahtari: 'MODB-KEY',
            durum,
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
      LICENSE_API_KEY: 'bad-key',
      LICENSE_EXPECTED_KEY: 'MODB-KEY',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    const suspended = await svc.getStatus({ forceRefresh: true });
    expect(suspended.reason).toBe('SUSPENDED');
    expect(suspended.companyName).toBe('Mod B Firma');

    durum = 'durduruldu';
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('PAUSED');

    remoteStatus = 401;
    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('API_KEY_INVALID');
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
    expect(expiredGrace.reason).toBe('SERVER_UNREACHABLE');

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
    expect(hardDenied.reason).toBe('EXPIRED');
  });

  it('Europe/Istanbul saat dilimine göre tarih sınırlarını değerlendirir', async () => {
    // UTC: 2026-12-15 21:30 -> Europe/Istanbul (UTC+3): 2026-12-16 00:30
    const nowMs = Date.parse('2026-12-15T21:30:00Z');
    const records: Record<string, unknown>[] = [
      {
        domain: 'pos.example.com',
        lisans_anahtari: 'KEY-IST',
        durum: 'aktif',
        baslangic_tarihi: '2026-12-01',
        bitis_tarihi: '2026-12-15',
        suresiz: 0,
      },
    ];
    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).endsWith('/api/yetki/giris')) {
        return jsonRes(200, { basarili: true, token: 't' });
      }
      return jsonRes(200, { basarili: true, veri: records });
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_AUTH_EMAIL: 'bot@example.com',
      LICENSE_AUTH_PASSWORD: 'pw',
      LICENSE_EXPECTED_KEY: 'KEY-IST',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    expect((await svc.getStatus({ forceRefresh: true })).reason).toBe('EXPIRED');

    records[0] = {
      domain: 'pos.example.com',
      lisans_anahtari: 'KEY-IST',
      durum: 'aktif',
      baslangic_tarihi: '2026-12-16',
      bitis_tarihi: '2026-12-20',
      suresiz: 0,
    };
    const started = await svc.getStatus({ forceRefresh: true });
    expect(started.valid).toBe(true);
    expect(started.reason).toBe('OK');
  });

  it('Grace Period kaydını en fazla 15 dakikada bir DB storea yazar ve sunucu yeniden başlasa da korur', async () => {
    let nowMs = Date.parse('2026-12-15T10:00:00Z');
    let mode: 'ok' | 'down' | 'expired' = 'ok';

    const fakeFetch = vi.fn(async () => {
      if (mode === 'down') throw new Error('ECONNREFUSED');
      if (mode === 'expired') {
        return jsonRes(200, {
          basarili: true,
          erisim_var: true,
          veri: {
            musteri: { sirket_adi: 'Güzel Teknoloji' },
            lisans: {
              lisans_anahtari: 'KEY-PERSIST',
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
          musteri: { sirket_adi: 'Güzel Teknoloji' },
          lisans: {
            lisans_anahtari: 'KEY-PERSIST',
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
      LICENSE_DOMAIN: 'pos.guzelteknoloji.com',
      LICENSE_API_KEY: 'k',
      LICENSE_EXPECTED_KEY: 'KEY-PERSIST',
      LICENSE_CACHE_TTL_SECONDS: '60',
      LICENSE_GRACE_HOURS: '24',
    });

    const store = new InMemoryLicenseKeyStore();
    const setLastValidSpy = vi.spyOn(store, 'setLastValid');

    const svc1 = new LicenseService(
      env.license,
      store,
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    // İlk başarılı kontrolde store'a yazar
    expect((await svc1.getStatus()).valid).toBe(true);
    expect(setLastValidSpy).toHaveBeenCalledTimes(1);

    // 5 dakika sonra tekrar kontrol: cache dolmuş olsa da 15 dakika geçmediği için DB'ye tekrar yazmaz
    nowMs += 5 * 60 * 1000;
    expect((await svc1.getStatus()).valid).toBe(true);
    expect(setLastValidSpy).toHaveBeenCalledTimes(1);

    // 16 dakika sonra tekrar kontrol: 15 dakika dolduğu için DB'ye yazar
    nowMs += 11 * 60 * 1000;
    expect((await svc1.getStatus()).valid).toBe(true);
    expect(setLastValidSpy).toHaveBeenCalledTimes(2);

    // Sunucu yeniden başlatılır (yeni LicenseService örneği, RAM boş) ve lic erişilemez
    mode = 'down';
    nowMs += 2 * 60 * 60 * 1000;
    const svc2 = new LicenseService(
      env.license,
      store,
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );
    const restartedGrace = await svc2.getStatus();
    expect(restartedGrace.valid).toBe(true);
    expect(restartedGrace.graceMode).toBe(true);
    expect(restartedGrace.reason).toBe('GRACE_MODE');
    expect(restartedGrace.companyName).toBe('Güzel Teknoloji');

    // 24 saat tolerans dolunca geçersiz olur
    nowMs += 23 * 60 * 60 * 1000;
    const afterGrace = await svc2.getStatus();
    expect(afterGrace.valid).toBe(false);
    expect(afterGrace.reason).toBe('SERVER_UNREACHABLE');

    // Tekrar geçerli olup sonra kesin ret gelirse DB kaydı temizlenir
    mode = 'ok';
    nowMs += 60_000;
    expect((await svc2.getStatus()).valid).toBe(true);

    mode = 'expired';
    nowMs += 60_000;
    const denied = await svc2.getStatus();
    expect(denied.valid).toBe(false);
    expect(await store.getLastValid()).toBeNull();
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

    const { app } = buildTestApp({
      env: {
        LICENSE_ENABLED: 'true',
        LICENSE_API_KEY: 'api-secret',
        LICENSE_DOMAIN: 'pos.guzelteknoloji.com',
      },
      licenseStore: store,
      licenseFetch: fakeFetch,
    });

    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);

    const pub = await request(app).get('/api/public/license');
    expect(pub.status).toBe(200);
    expect(pub.body.valid).toBe(false);
    expect(pub.body.reason).toBe('NOT_CONFIGURED');
    expect(pub.body).not.toHaveProperty('apiKey');
    expect(pub.body).not.toHaveProperty('expectedKey');

    const blocked = await request(app).get('/api/auth/me');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('LICENSE_INVALID');
    expect(blocked.body.details.reason).toBe('NOT_CONFIGURED');

    // Geçersiz anahtar DB'ye yazılmaz
    const wrongKey = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({ expectedKey: 'BAD-KEY' });
    expect(wrongKey.status).toBe(400);
    expect(await store.getExpectedKey()).toBeNull();

    // Geçerli anahtarla aktivasyon DB'ye yazar ve API açılır
    const activated = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({ expectedKey: 'VALID-KEY-999' });
    expect(activated.status).toBe(200);
    expect(activated.body.valid).toBe(true);
    expect(activated.body.companyName).toBe('Güzel Teknoloji');
    expect(activated.body).not.toHaveProperty('expectedKey');
    expect(await store.getExpectedKey()).toBe('VALID-KEY-999');

    // Lisans zaten aktifken açık aktivasyon ucu 409 LICENSE_ALREADY_ACTIVE döner
    const alreadyActive = await request(app)
      .post('/api/public/license/activate')
      .set(jsonHeaders)
      .send({ expectedKey: 'VALID-KEY-999' });
    expect(alreadyActive.status).toBe(409);
    expect(alreadyActive.body.error.code).toBe('LICENSE_ALREADY_ACTIVE');

    const unblocked = await request(app).get('/api/auth/providers');
    expect(unblocked.status).toBe(200);

    const refreshedPub = await request(app).get('/api/public/license?refresh=1');
    expect(refreshedPub.status).toBe(200);
    expect(refreshedPub.body.valid).toBe(true);
    expect(refreshedPub.body.reason).toBe('OK');
  });

  it('POST /api/public/license/activate hız sınırına uyar', async () => {
    const store = new InMemoryLicenseKeyStore();
    const { app } = buildTestApp({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        LICENSE_ENABLED: 'true',
        LICENSE_API_KEY: 'k',
      },
      licenseStore: store,
    });

    let last = 0;
    for (let i = 0; i < 11; i++) {
      const res = await request(app)
        .post('/api/public/license/activate')
        .set(jsonHeaders)
        .send({ expectedKey: 'KEY' });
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
      licenseActiveStaffCount: () => 4,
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
    expect(info.body.usage).toEqual({ activeStaffCount: 4 });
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
    expect(goodUpdate.body.usage).toEqual({ activeStaffCount: 4 });
    expect(await store.getExpectedKey()).toBe('KEY-NEW');
  });
});

describe('Şablon bazlı özellikler (Kullanıcı Limiti, Demo, IP ve Dinamik Doğrulama)', () => {
  it('şablonda özellik tanımlı değilken (lic kullanici_sayisi=1 dönse bile) limit/demo/güvenlik uygulamaz', async () => {
    const nowMs = Date.parse('2026-12-17T10:00:00Z');
    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith('/api/yetki/giris')) return jsonRes(200, { basarili: true, token: 't' });
      if (url.endsWith('/api/sablonlar')) {
        return jsonRes(200, {
          basarili: true,
          veri: [{ id: 10, ozellikler: [] }],
        });
      }
      return jsonRes(200, {
        basarili: true,
        veri: [
          {
            domain: 'pos.example.com',
            sablon_id: 10,
            lisans_anahtari: 'KEY-PLAIN',
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            suresiz: 1,
            kullanici_sayisi: 1,
            ek_kullanici: 0,
            ip_adresi: '1.2.3.4',
          },
        ],
      });
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_AUTH_EMAIL: 'bot@example.com',
      LICENSE_AUTH_PASSWORD: 'pw',
      LICENSE_EXPECTED_KEY: 'KEY-PLAIN',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    const status = await svc.getStatus({ clientIp: '9.9.9.9' });
    expect(status.valid).toBe(true);
    expect(status.features.maxUsers).toBeNull();
    expect(status.features.minUsers).toBeNull();
    expect(status.features.demo.active).toBe(false);
    expect(status.features.security.enabled).toBe(false);
  });

  it('Mod A /api/sablonlar 5 dk önbellekler ve şablon ucu çökerse akışı bozmaz', async () => {
    let nowMs = Date.parse('2026-12-17T10:00:00Z');
    let templateCalls = 0;
    let templateFail = false;

    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith('/api/yetki/giris')) return jsonRes(200, { basarili: true, token: 't' });
      if (url.endsWith('/api/sablonlar')) {
        templateCalls++;
        if (templateFail) return jsonRes(500, { basarili: false });
        return jsonRes(200, {
          basarili: true,
          veri: [
            {
              id: 22,
              ozellikler: [{ kod: 'kullanici_sayisi', deger: { min: 1, max: 10 } }],
            },
          ],
        });
      }
      return jsonRes(200, {
        basarili: true,
        veri: [
          {
            domain: 'pos.example.com',
            sablon_id: 22,
            lisans_anahtari: 'KEY-TPL',
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            suresiz: 1,
            kullanici_sayisi: 3,
            ek_kullanici: 2,
          },
        ],
      });
    }) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_AUTH_EMAIL: 'bot@example.com',
      LICENSE_AUTH_PASSWORD: 'pw',
      LICENSE_EXPECTED_KEY: 'KEY-TPL',
      LICENSE_CACHE_TTL_SECONDS: '60',
    });

    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );

    const first = await svc.getStatus();
    expect(first.valid).toBe(true);
    expect(first.features.maxUsers).toBe(5);
    expect(first.features.minUsers).toBe(1);
    expect(templateCalls).toBe(1);

    // 2 dakika sonra lisans cache dolar ama şablon 5 dk önbellekten okunur
    nowMs += 2 * 60_000;
    expect((await svc.getStatus()).features.maxUsers).toBe(5);
    expect(templateCalls).toBe(1);

    // 6 dakika sonra şablon önbelleği biter, /api/sablonlar 500 döner -> lisans yine geçerli kalır
    nowMs += 4 * 60_000;
    templateFail = true;
    const fallback = await svc.getStatus();
    expect(fallback.valid).toBe(true);
    expect(fallback.features.maxUsers).toBeNull();
    expect(templateCalls).toBe(2);
  });

  it('demo_suresi ve lisans_tipi_adi ile demo bilgisi + X-License-Demo headerları döner', async () => {
    const nowMs = Date.parse('2026-12-17T10:00:00Z');
    const fakeFetch = vi.fn(async () =>
      jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          musteri: { sirket_adi: 'Demo Firma' },
          lisans: {
            lisans_anahtari: 'DEMO-KEY',
            durum: 'aktif',
            baslangic_tarihi: '2026-12-10',
            bitis_tarihi: '2026-12-24',
            suresiz: 0,
            kullanim_gunu: 14,
            ozellikler: [{ kod: 'demo_suresi', deger: { gun: 14 } }],
          },
        },
      }),
    ) as unknown as typeof fetch;

    const { app } = buildTestApp({
      env: {
        LICENSE_ENABLED: 'true',
        LICENSE_DOMAIN: 'pos.example.com',
        LICENSE_API_KEY: 'api-key',
        LICENSE_EXPECTED_KEY: 'DEMO-KEY',
      },
      licenseFetch: fakeFetch,
    });

    const pub = await request(app).get('/api/public/license');
    expect(pub.status).toBe(200);
    expect(pub.body.features.demo.active).toBe(true);
    expect(pub.body.features.demo.days).toBe(14);
    expect(typeof pub.body.features.demo.remainingDays).toBe('number');

    const providers = await request(app).get('/api/auth/providers');
    expect(providers.status).toBe(200);
    expect(providers.headers['x-license-demo']).toBe('1');
    expect(providers.headers['x-license-demo-days']).toBe('14');
    expect(providers.headers['x-license-demo-remaining']).toBeDefined();

    // Doğrudan LicenseService birim testi (sabit saatle remainingDays doğrulaması)
    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_API_KEY: 'api-key',
      LICENSE_EXPECTED_KEY: 'DEMO-KEY',
    });
    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );
    const fixedStatus = await svc.getStatus();
    expect(fixedStatus.features.demo).toEqual({ active: true, days: 14, remainingDays: 7 });
  });

  it('guvenlik: ip_kisitlama dış IPyi engeller, localhost ve boş ip_adresi durumunda izin verir, dinamik grace uygular', async () => {
    let nowMs = Date.parse('2026-12-17T10:00:00Z');
    let allowedIpStr = '203.0.113.10, 198.51.100.5';
    let periodDays = 3;
    let down = false;

    const fakeFetch = vi.fn(async () => {
      if (down) throw new Error('ECONNREFUSED');
      return jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          musteri: { sirket_adi: 'Güvenli Firma' },
          lisans: {
            lisans_anahtari: 'SEC-KEY',
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            suresiz: 1,
            ip_adresi: allowedIpStr,
            moduller: {
              sablon_verileri: {
                guvenlik: {
                  ip_kisitlama: true,
                  online_dogrulama: true,
                  dogrulama_periyot_gun: periodDays,
                  mac_kontrolu: true,
                  max_cihaz: 4,
                },
              },
            },
          },
        },
      });
    }) as unknown as typeof fetch;

    const { app } = buildTestApp({
      env: {
        LICENSE_ENABLED: 'true',
        LICENSE_DOMAIN: 'pos.example.com',
        LICENSE_API_KEY: 'k',
        LICENSE_EXPECTED_KEY: 'SEC-KEY',
        TRUST_PROXY: '1',
      },
      licenseFetch: fakeFetch,
    });

    // İzinli IP -> geçer
    const allowedRes = await request(app)
      .get('/api/auth/providers')
      .set('X-Forwarded-For', '203.0.113.10');
    expect(allowedRes.status).toBe(200);

    // Dış IP -> 403 LICENSE_INVALID + IP_NOT_ALLOWED
    const blockedRes = await request(app)
      .get('/api/auth/providers')
      .set('X-Forwarded-For', '192.0.2.99');
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.code).toBe('LICENSE_INVALID');
    expect(blockedRes.body.details.reason).toBe('IP_NOT_ALLOWED');

    const blockedPub = await request(app)
      .get('/api/public/license')
      .set('X-Forwarded-For', '192.0.2.99');
    expect(blockedPub.status).toBe(200);
    expect(blockedPub.body.valid).toBe(false);
    expect(blockedPub.body.reason).toBe('IP_NOT_ALLOWED');

    // Localhost (127.0.0.1) her zaman izinli
    const localRes = await request(app)
      .get('/api/auth/providers')
      .set('X-Forwarded-For', '::ffff:127.0.0.1');
    expect(localRes.status).toBe(200);

    // ip_adresi boşsa fail-safe engellemez
    allowedIpStr = '';
    const failSafePub = await request(app)
      .get('/api/public/license?refresh=1')
      .set('X-Forwarded-For', '192.0.2.99');
    expect(failSafePub.body.valid).toBe(true);

    // Dinamik doğrulama periyodu (3 gün = 72 saat tolerans)
    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_API_KEY: 'k',
      LICENSE_EXPECTED_KEY: 'SEC-KEY',
      LICENSE_GRACE_HOURS: '24',
    });
    const svc = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
      () => nowMs,
    );
    expect((await svc.getStatus()).features.security).toMatchObject({
      enabled: true,
      onlineVerification: true,
      verificationPeriodDays: 3,
      macCheck: true,
      maxDevices: 4,
    });

    // 48 saat sonra lic çökse bile 72 saatlik tolerans içinde kalır
    down = true;
    nowMs += 48 * 60 * 60 * 1000;
    const grace72 = await svc.getStatus();
    expect(grace72.valid).toBe(true);
    expect(grace72.reason).toBe('GRACE_MODE');

    // dogrulama_periyot_gun = 0 iken tolerans 0 saattir -> anında red
    down = false;
    periodDays = 0;
    nowMs += 60_000;
    expect((await svc.getStatus({ forceRefresh: true })).valid).toBe(true);
    down = true;
    nowMs += 120_000;
    const zeroGrace = await svc.getStatus();
    expect(zeroGrace.valid).toBe(false);
    expect(zeroGrace.reason).toBe('SERVER_UNREACHABLE');
  });

  it('panel kullanıcı oluşturma ve pasiften aktife almada maxUsers sınırını uygular (403 LICENSE_USER_LIMIT_REACHED)', async () => {
    const fakeFetch = vi.fn(async () =>
      jsonRes(200, {
        basarili: true,
        erisim_var: true,
        veri: {
          lisans: {
            lisans_anahtari: 'USER-LIMIT-KEY',
            durum: 'aktif',
            baslangic_tarihi: '2026-01-01',
            suresiz: 1,
            kullanici_sayisi: 2,
            ozellikler: [{ kod: 'kullanici_sayisi', deger: { min: 1, max: 5 } }],
          },
        },
      }),
    ) as unknown as typeof fetch;

    const env = testEnv({
      LICENSE_ENABLED: 'true',
      LICENSE_DOMAIN: 'pos.example.com',
      LICENSE_API_KEY: 'k',
      LICENSE_EXPECTED_KEY: 'USER-LIMIT-KEY',
    });
    const licenseService = new LicenseService(
      env.license,
      new InMemoryLicenseKeyStore(),
      createLogger('silent'),
      fakeFetch,
    );

    let activeCount = 2;
    let memberActive = false;
    const tx = {
      $queryRaw: vi.fn(),
      isletmeRolu: {
        findFirst: vi.fn().mockResolvedValue({
          id: 10,
          name: 'Kasiyer',
          permissions: [{ resource: 'products', read: true, save: false, delete: false }],
        }),
      },
      isletmeUyesi: {
        count: vi.fn(async () => activeCount),
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn(async () => ({
          id: 55,
          userId: 99,
          durum: memberActive,
          name: 'Eski Personel',
          role: { name: 'Kasiyer', permissions: [] },
        })),
        create: vi.fn(async () => ({ id: 77 })),
        update: vi.fn(async () => ({ id: 55 })),
      },
      kullanici: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    const db = {
      ...tx,
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    } as unknown as PrismaClient;

    const server = express();
    server.use(express.json());
    server.use((_req, res, next) => {
      res.locals.workspace = {
        business: { id: 1, name: 'İşletme' },
        user: { id: 7, name: 'Sahip', email: 'owner@example.com' },
        owner: true,
        ownerId: 7,
        permissions: [],
      };
      res.locals.auditChanges = [];
      next();
    });
    server.use(
      createWorkspaceRouter(
        db,
        env,
        { hash: async () => '', verify: async () => true },
        licenseService,
      ),
    );
    server.use(errorHandler(createLogger('silent')));

    // Sınır (2) doluyken aktif kullanıcı ekleme -> 403 LICENSE_USER_LIMIT_REACHED
    const blockedCreate = await request(server)
      .post('/kullanicilar')
      .send({ name: 'Yeni', email: 'yeni@example.com', roleId: 10, active: true });
    expect(blockedCreate.status).toBe(403);
    expect(blockedCreate.body.error.code).toBe('LICENSE_USER_LIMIT_REACHED');
    expect(blockedCreate.body.error.message).toContain('(2)');

    // Pasif kullanıcı ekleme limite takılmaz
    const passiveCreate = await request(server)
      .post('/kullanicilar')
      .send({ name: 'Pasif', email: 'pasif@example.com', roleId: 10, active: false });
    expect(passiveCreate.status).toBe(201);

    // Pasif kullanıcıyı tekrar aktif etme -> 403 LICENSE_USER_LIMIT_REACHED
    memberActive = false;
    const blockedReactivate = await request(server)
      .post('/kullanicilar/55')
      .send({ name: 'Eski Personel', roleId: 10, active: true });
    expect(blockedReactivate.status).toBe(403);
    expect(blockedReactivate.body.error.code).toBe('LICENSE_USER_LIMIT_REACHED');

    // Zaten aktif kullanıcıyı düzenleme engellenmez
    memberActive = true;
    const editActive = await request(server)
      .post('/kullanicilar/55')
      .send({ name: 'Aktif Personel', roleId: 10, active: true });
    expect(editActive.status).toBe(204);

    // 1 kişi düşünce yeni aktif kullanıcı eklenebilir
    activeCount = 1;
    const allowedCreate = await request(server)
      .post('/kullanicilar')
      .send({ name: 'Yeni', email: 'yeni2@example.com', roleId: 10, active: true });
    expect(allowedCreate.status).toBe(201);
  });
});
