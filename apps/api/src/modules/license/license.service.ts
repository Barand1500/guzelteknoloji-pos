import type { AdminLicenseInfo, PublicLicenseStatus } from '@gt/shared';
import { createHash, timingSafeEqual } from 'node:crypto';
import { normalizeLicenseDomain, type Env } from '../../config/env';
import { HttpError } from '../../lib/http-error';
import type { Logger } from '../../lib/logger';
import type { LicenseKeyStore, PersistedLicenseGrace } from './license.store';

const JWT_CACHE_TTL_MS = 20 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const GRACE_PERSIST_INTERVAL_MS = 15 * 60 * 1000;

class LicenseServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LicenseServerError';
  }
}

interface RemoteRecord {
  domain?: unknown;
  alan_adi?: unknown;
  urun_id?: unknown;
  paket_id?: unknown;
  lisans_anahtari?: unknown;
  durum?: unknown;
  baslangic_tarihi?: unknown;
  bitis_tarihi?: unknown;
  suresiz?: unknown;
  sirket_adi?: unknown;
  firma_adi?: unknown;
  musteri_adi?: unknown;
  paket_adi?: unknown;
  urun_adi?: unknown;
  musteri?: {
    domain?: unknown;
    sirket_adi?: unknown;
    firma_adi?: unknown;
    ad?: unknown;
    paket_adi?: unknown;
  } | null;
  paket?: { ad?: unknown } | null;
  urun?: { ad?: unknown } | null;
}

function keysEqual(a: string, b: string): boolean {
  const left = a.trim();
  const right = b.trim();
  if (!left || !right) return false;
  const hashA = createHash('sha256').update(left, 'utf8').digest();
  const hashB = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asPositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function isUnlimitedFlag(value: unknown): boolean {
  return value === 1 || value === true || value === '1' || value === 'true';
}

function todayYmd(nowMs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Istanbul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
}

function toYmd(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? todayYmd(parsed) : null;
  }
  const direct = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (direct?.[1]) return direct[1];
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return todayYmd(parsed);
}

function normalizeStatusText(raw: unknown): string | undefined {
  const text = asNonEmptyString(raw);
  if (!text) return undefined;
  return text
    .toLocaleLowerCase('tr')
    .replaceAll('ı', 'i')
    .replaceAll('ş', 's')
    .replaceAll('ğ', 'g')
    .replaceAll('ü', 'u')
    .replaceAll('ö', 'o')
    .replaceAll('ç', 'c')
    .replace(/[\s_]+/g, '-');
}

function extractMetadata(
  rec: RemoteRecord,
  musteri?: RemoteRecord['musteri'],
): Pick<PublicLicenseStatus, 'companyName' | 'packageName' | 'productName' | 'startsAt' | 'expiresAt' | 'unlimited'> {
  const unlimited = isUnlimitedFlag(rec.suresiz);
  return {
    companyName:
      asNonEmptyString(musteri?.sirket_adi) ??
      asNonEmptyString(musteri?.firma_adi) ??
      asNonEmptyString(rec.sirket_adi) ??
      asNonEmptyString(rec.firma_adi) ??
      asNonEmptyString(rec.musteri_adi) ??
      asNonEmptyString(musteri?.ad) ??
      asNonEmptyString(rec.musteri?.sirket_adi) ??
      asNonEmptyString(rec.musteri?.firma_adi) ??
      asNonEmptyString(rec.musteri?.ad),
    packageName:
      asNonEmptyString(rec.paket_adi) ??
      asNonEmptyString(rec.paket?.ad) ??
      asNonEmptyString(musteri?.paket_adi),
    productName: asNonEmptyString(rec.urun_adi) ?? asNonEmptyString(rec.urun?.ad),
    startsAt: toYmd(rec.baslangic_tarihi),
    expiresAt: unlimited ? null : toYmd(rec.bitis_tarihi),
    unlimited,
  };
}

export class LicenseService {
  private cachedJwt: { token: string; expiresAtMs: number } | null = null;
  private cache: { status: PublicLicenseStatus; expiresAtMs: number } | null = null;
  private lastValid: PersistedLicenseGrace | null = null;
  private lastPersistedValidAtMs: number | null = null;
  private inFlight: Promise<PublicLicenseStatus> | null = null;

  constructor(
    private readonly config: Env['license'],
    private readonly store: LicenseKeyStore,
    private readonly logger: Logger,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
  ) {}

  isEnabled(): boolean {
    return this.config.enabled;
  }

  private hasModeA(): boolean {
    return Boolean(this.config.authEmail && this.config.authPassword);
  }

  private hasModeB(): boolean {
    return Boolean(this.config.apiKey);
  }

  private emptyStatus(
    overrides: Partial<PublicLicenseStatus> &
      Pick<PublicLicenseStatus, 'enabled' | 'valid' | 'reason' | 'message'>,
  ): PublicLicenseStatus {
    return {
      companyName: null,
      packageName: null,
      productName: null,
      domain: this.config.domain,
      startsAt: null,
      expiresAt: null,
      unlimited: false,
      checkedAt: new Date(this.now()).toISOString(),
      graceMode: false,
      ...overrides,
    };
  }

  private async resolveKey(): Promise<{
    expectedKey: string;
    keySource: 'database' | 'environment' | 'none';
  }> {
    const dbKey = await this.store.getExpectedKey();
    if (dbKey) return { expectedKey: dbKey, keySource: 'database' };
    const envKey = this.config.expectedKey?.trim() || null;
    if (envKey) return { expectedKey: envKey, keySource: 'environment' };
    return { expectedKey: '', keySource: 'none' };
  }

  async getStatus(options?: { forceRefresh?: boolean }): Promise<PublicLicenseStatus> {
    if (!this.config.enabled) {
      return this.emptyStatus({
        enabled: false,
        valid: true,
        reason: 'LICENSE_DISABLED',
        message: 'Lisans doğrulama bu ortamda kapalı.',
        checkedAt: null,
      });
    }

    const nowMs = this.now();
    if (!options?.forceRefresh && this.cache && nowMs < this.cache.expiresAtMs) {
      return this.cache.status;
    }

    if (!options?.forceRefresh && this.inFlight) {
      return this.inFlight;
    }

    const run = this.computeStatus().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  async getAdminInfo(): Promise<AdminLicenseInfo> {
    const [{ expectedKey, keySource }, status] = await Promise.all([
      this.resolveKey(),
      this.getStatus(),
    ]);
    return {
      ...status,
      expectedKey,
      keySource,
    };
  }

  async verifyAndSaveKey(newKey: string, businessId?: number): Promise<AdminLicenseInfo> {
    const trimmedKey = newKey.trim();
    if (!trimmedKey) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Lisans anahtarını girin.');
    }
    if (!this.config.domain || (!this.hasModeA() && !this.hasModeB())) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Lisans sunucusu bağlantı bilgileri sunucuda tanımlı değil.',
      );
    }

    let result: PublicLicenseStatus;
    try {
      result = await this.checkRemote(trimmedKey);
    } catch (error) {
      this.logger.warn({ err: error }, 'Lisans anahtarı doğrulanırken sunucuya ulaşılamadı');
      throw new HttpError(
        503,
        'LICENSE_INVALID',
        'Lisans sunucusuna ulaşılamadığı için anahtar doğrulanamadı. Lütfen tekrar deneyin.',
      );
    }

    if (!result.valid) {
      throw new HttpError(400, 'VALIDATION_ERROR', result.message);
    }

    const nowMs = this.now();
    const activeStatus: PublicLicenseStatus = {
      ...result,
      enabled: this.config.enabled,
      checkedAt: new Date(nowMs).toISOString(),
      graceMode: false,
    };
    const grace: PersistedLicenseGrace | undefined = this.config.enabled
      ? { status: activeStatus, validAtMs: nowMs }
      : undefined;

    await this.store.setExpectedKey(trimmedKey, businessId, grace);

    if (this.config.enabled && grace) {
      this.lastValid = grace;
      this.lastPersistedValidAtMs = nowMs;
      this.cache = { status: activeStatus, expiresAtMs: nowMs + this.config.cacheTtlMs };
    } else {
      this.cache = null;
    }

    return {
      ...activeStatus,
      expectedKey: trimmedKey,
      keySource: 'database',
    };
  }

  private async persistLastValid(grace: PersistedLicenseGrace | null): Promise<void> {
    try {
      await this.store.setLastValid(grace);
      this.lastPersistedValidAtMs = grace ? grace.validAtMs : null;
    } catch (error) {
      this.logger.warn({ err: error }, 'Lisans tolerans kaydı veritabanına yazılamadı');
    }
  }

  private async computeStatus(): Promise<PublicLicenseStatus> {
    const nowMs = this.now();

    if (!this.config.domain || (!this.hasModeA() && !this.hasModeB())) {
      const status = this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'SERVICE_DISABLED',
        message: 'Lisans servisi yapılandırması eksik.',
      });
      this.cache = { status, expiresAtMs: nowMs + this.config.cacheTtlMs };
      return status;
    }

    const { expectedKey } = await this.resolveKey();
    if (!expectedKey) {
      this.lastValid = null;
      this.lastPersistedValidAtMs = null;
      await this.persistLastValid(null);
      const status = this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'NOT_CONFIGURED',
        message: 'Lisans anahtarı tanımlı değil. Devam etmek için lisansınızı aktif edin.',
      });
      this.cache = { status, expiresAtMs: nowMs + this.config.cacheTtlMs };
      return status;
    }

    try {
      const status = await this.checkRemote(expectedKey);
      if (status.valid) {
        this.lastValid = { status, validAtMs: nowMs };
        if (
          this.lastPersistedValidAtMs === null ||
          nowMs - this.lastPersistedValidAtMs >= GRACE_PERSIST_INTERVAL_MS
        ) {
          await this.persistLastValid({ status, validAtMs: nowMs });
        }
      } else {
        // Lisans sunucusundan gelen kesin redlerde grace mode uygulanmaz.
        this.lastValid = null;
        this.lastPersistedValidAtMs = null;
        await this.persistLastValid(null);
      }
      this.cache = { status, expiresAtMs: nowMs + this.config.cacheTtlMs };
      return status;
    } catch (error) {
      this.logger.warn({ err: error }, 'Lisans sunucusu kontrolü başarısız');
      if (!this.lastValid) {
        try {
          const persisted = await this.store.getLastValid();
          if (persisted && persisted.status.domain === this.config.domain) {
            this.lastValid = persisted;
            this.lastPersistedValidAtMs = persisted.validAtMs;
          }
        } catch (readError) {
          this.logger.warn({ err: readError }, 'Lisans tolerans kaydı veritabanından okunamadı');
        }
      }
      if (this.lastValid && nowMs - this.lastValid.validAtMs < this.config.graceMs) {
        const graceStatus: PublicLicenseStatus = {
          ...this.lastValid.status,
          enabled: true,
          valid: true,
          reason: 'GRACE_MODE',
          graceMode: true,
          checkedAt: new Date(nowMs).toISOString(),
          message:
            'Lisans sunucusuna geçici olarak ulaşılamıyor; son geçerli lisansla devam ediliyor.',
        };
        this.cache = { status: graceStatus, expiresAtMs: nowMs + this.config.cacheTtlMs };
        return graceStatus;
      }

      const unreachable = this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'SERVER_UNREACHABLE',
        message: 'Lisans sunucusuna ulaşılamadı. Lütfen bağlantıyı kontrol edip tekrar deneyin.',
      });
      this.cache = { status: unreachable, expiresAtMs: nowMs + this.config.cacheTtlMs };
      return unreachable;
    }
  }

  private async checkRemote(expectedKey: string): Promise<PublicLicenseStatus> {
    if (this.hasModeA()) {
      return this.verifyModeA(expectedKey);
    }
    return this.verifyModeB(expectedKey);
  }

  private async loginModeA(): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.config.baseUrl}/api/yetki/giris`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          eposta: this.config.authEmail,
          sifre: this.config.authPassword,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LicenseServerError('Lisans sunucusu oturum isteği başarısız.');
    }

    if (!response.ok) {
      throw new LicenseServerError(`Lisans oturum hatası: HTTP ${response.status}`);
    }

    let body: { basarili?: unknown; token?: unknown };
    try {
      body = (await response.json()) as { basarili?: unknown; token?: unknown };
    } catch {
      throw new LicenseServerError('Lisans oturum yanıtı okunamadı.');
    }

    if (body.basarili !== true || typeof body.token !== 'string' || !body.token.trim()) {
      throw new LicenseServerError('Lisans sunucusu geçerli oturum tokenı döndürmedi.');
    }

    const token = body.token.trim();
    this.cachedJwt = { token, expiresAtMs: this.now() + JWT_CACHE_TTL_MS };
    return token;
  }

  private async getModeAToken(): Promise<string> {
    if (this.cachedJwt && this.now() < this.cachedJwt.expiresAtMs) {
      return this.cachedJwt.token;
    }
    return this.loginModeA();
  }

  private async fetchLicensesList(token: string): Promise<Response> {
    try {
      return await this.fetchFn(`${this.config.baseUrl}/api/lisanslar`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LicenseServerError('Lisans listesi isteği başarısız.');
    }
  }

  private evaluateRecord(
    rec: RemoteRecord,
    musteri?: RemoteRecord['musteri'],
    options?: { requireExplicitActive?: boolean },
  ): PublicLicenseStatus {
    const nowMs = this.now();
    const today = todayYmd(nowMs);
    const meta = extractMetadata(rec, musteri);
    const durum = normalizeStatusText(rec.durum);

    if (durum === 'durduruldu') {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'PAUSED',
        message: 'Lisansınız geçici olarak durdurulmuştur.',
      });
    }

    if (durum === 'askida') {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'SUSPENDED',
        message: 'Lisansınız geçici olarak askıya alınmıştır.',
      });
    }

    if (durum === 'iptal' || durum === 'silindi') {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'CANCELLED',
        message: 'Lisansınız iptal edilmiştir.',
      });
    }

    if (durum === 'suresi-dolmus') {
      return this.emptyStatus({
        ...meta,
        expiresAt: toYmd(rec.bitis_tarihi),
        enabled: true,
        valid: false,
        reason: 'EXPIRED',
        message: 'Lisans süreniz dolmuştur. Devam etmek için lisansınızı yenileyin.',
      });
    }

    if (options?.requireExplicitActive ? durum !== 'aktif' : durum !== undefined && durum !== 'aktif') {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'NO_ACTIVE_LICENSE',
        message: 'Bu alan adı için aktif bir lisans kaydı bulunamadı.',
      });
    }

    if (meta.startsAt && meta.startsAt > today) {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'NOT_STARTED',
        message: 'Lisans başlangıç tarihi henüz gelmedi.',
      });
    }

    if (!meta.unlimited) {
      const rawEnd = toYmd(rec.bitis_tarihi);
      if (!rawEnd || rawEnd < today) {
        return this.emptyStatus({
          ...meta,
          expiresAt: rawEnd,
          enabled: true,
          valid: false,
          reason: 'EXPIRED',
          message: 'Lisans süreniz dolmuştur. Devam etmek için lisansınızı yenileyin.',
        });
      }
    }

    return this.emptyStatus({
      ...meta,
      enabled: true,
      valid: true,
      reason: 'OK',
      message: 'Lisans doğrulandı.',
    });
  }

  private async verifyModeA(expectedKey: string): Promise<PublicLicenseStatus> {
    let token = await this.getModeAToken();
    let response = await this.fetchLicensesList(token);

    if (response.status === 401) {
      this.cachedJwt = null;
      token = await this.loginModeA();
      response = await this.fetchLicensesList(token);
    }

    if (!response.ok) {
      throw new LicenseServerError(`Lisans listesi hatası: HTTP ${response.status}`);
    }

    let body: { basarili?: unknown; veri?: unknown };
    try {
      body = (await response.json()) as { basarili?: unknown; veri?: unknown };
    } catch {
      throw new LicenseServerError('Lisans listesi yanıtı okunamadı.');
    }

    if (body.basarili !== true || !Array.isArray(body.veri)) {
      throw new LicenseServerError('Lisans listesi geçersiz biçimde döndü.');
    }

    const records = body.veri.filter(
      (item): item is RemoteRecord => typeof item === 'object' && item !== null,
    );

    const scopeMatches = records.filter((rec) => {
      const domainRaw =
        asNonEmptyString(rec.domain) ??
        asNonEmptyString(rec.alan_adi) ??
        asNonEmptyString(rec.musteri?.domain) ??
        '';
      if (normalizeLicenseDomain(domainRaw) !== this.config.domain) return false;
      if (this.config.productId !== undefined && asPositiveInt(rec.urun_id) !== this.config.productId) {
        return false;
      }
      if (this.config.packageId !== undefined && asPositiveInt(rec.paket_id) !== this.config.packageId) {
        return false;
      }
      return true;
    });

    if (scopeMatches.length === 0) {
      return this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'NO_ACTIVE_LICENSE',
        message: 'Bu alan adı için aktif bir lisans kaydı bulunamadı.',
      });
    }

    const keyMatches = scopeMatches.filter((rec) =>
      keysEqual(asNonEmptyString(rec.lisans_anahtari) ?? '', expectedKey),
    );

    if (keyMatches.length === 0) {
      const fallbackRec =
        scopeMatches.find((rec) => normalizeStatusText(rec.durum) === 'aktif') ?? scopeMatches[0]!;
      return this.emptyStatus({
        ...extractMetadata(fallbackRec),
        enabled: true,
        valid: false,
        reason: 'KEY_MISMATCH',
        message: 'Lisans anahtarı bu alan adı için kayıtlı lisansla eşleşmiyor.',
      });
    }

    let firstFailure: PublicLicenseStatus | null = null;
    for (const rec of keyMatches) {
      const evaluated = this.evaluateRecord(rec, undefined, { requireExplicitActive: true });
      if (evaluated.valid) return evaluated;
      firstFailure ??= evaluated;
    }

    return (
      firstFailure ??
      this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'NO_ACTIVE_LICENSE',
        message: 'Bu alan adı için aktif bir lisans kaydı bulunamadı.',
      })
    );
  }

  private async verifyModeB(expectedKey: string): Promise<PublicLicenseStatus> {
    let response: Response;
    try {
      response = await this.fetchFn(this.config.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-api-key': this.config.apiKey!,
        },
        body: JSON.stringify({
          domain: this.config.domain,
          ...(this.config.productId !== undefined ? { urun_id: this.config.productId } : {}),
          ...(this.config.packageId !== undefined ? { paket_id: this.config.packageId } : {}),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LicenseServerError('Lisans kontrol isteği başarısız.');
    }

    if (response.status === 401 || response.status === 403) {
      return this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'API_KEY_INVALID',
        message: 'Lisans sunucusu API anahtarı geçersiz.',
      });
    }

    if (response.status >= 500) {
      throw new LicenseServerError(`Lisans sunucusu hatası: HTTP ${response.status}`);
    }

    let body: {
      basarili?: unknown;
      erisim_var?: unknown;
      mesaj?: unknown;
      veri?: { musteri?: RemoteRecord['musteri']; lisans?: RemoteRecord | null } | null;
    };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw new LicenseServerError('Lisans kontrol yanıtı okunamadı.');
    }

    const lisans = body.veri?.lisans;
    const musteri = body.veri?.musteri;
    if (!lisans) {
      return this.emptyStatus({
        enabled: true,
        valid: false,
        reason: 'NO_ACTIVE_LICENSE',
        message:
          asNonEmptyString(body.mesaj) ?? 'Bu alan adı için aktif bir lisans kaydı bulunamadı.',
      });
    }

    const meta = extractMetadata(lisans, musteri);
    const remoteKey = asNonEmptyString(lisans.lisans_anahtari) ?? '';
    if (!keysEqual(remoteKey, expectedKey)) {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'KEY_MISMATCH',
        message: 'Lisans anahtarı bu alan adı için kayıtlı lisansla eşleşmiyor.',
      });
    }

    const evaluated = this.evaluateRecord(lisans, musteri);
    if (!evaluated.valid) return evaluated;

    if (body.basarili !== true || body.erisim_var !== true) {
      return this.emptyStatus({
        ...meta,
        enabled: true,
        valid: false,
        reason: 'NO_ACTIVE_LICENSE',
        message:
          asNonEmptyString(body.mesaj) ?? 'Bu alan adı için aktif bir lisans kaydı bulunamadı.',
      });
    }

    return evaluated;
  }
}
