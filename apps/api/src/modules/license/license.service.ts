import {
  emptyLicenseFeatures,
  type AdminLicenseInfo,
  type LicenseFeatures,
  type PublicLicenseStatus,
} from '@gt/shared';
import { createHash, timingSafeEqual } from 'node:crypto';
import { normalizeLicenseDomain, type Env } from '../../config/env';
import { HttpError } from '../../lib/http-error';
import type { Logger } from '../../lib/logger';
import type { LicenseKeyStore, PersistedLicenseGrace } from './license.store';

const JWT_CACHE_TTL_MS = 20 * 60 * 60 * 1000;
const TEMPLATE_CACHE_TTL_MS = 5 * 60 * 1000;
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
  sablon_id?: unknown;
  lisans_anahtari?: unknown;
  durum?: unknown;
  baslangic_tarihi?: unknown;
  bitis_tarihi?: unknown;
  suresiz?: unknown;
  kullanici_sayisi?: unknown;
  ek_kullanici?: unknown;
  kullanim_gunu?: unknown;
  lisans_tipi?: unknown;
  lisans_tipi_adi?: unknown;
  lisans_tipi_gun?: unknown;
  ip_adresi?: unknown;
  moduller?: unknown;
  ozellikler?: unknown;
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

interface RemoteTemplate {
  id?: unknown;
  ozellikler?: unknown;
  sablon_verileri?: unknown;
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
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim());
    return num > 0 ? num : null;
  }
  return null;
}

function asNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function maybeJsonParse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function normalizeIp(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('::ffff:')) {
    value = value.slice(7);
  }
  return value;
}

function parseAllowedIps(raw: unknown): string[] {
  const str = asNonEmptyString(raw);
  if (!str) return [];
  const unique = new Set<string>();
  for (const part of str.split(/[\s,;]+/)) {
    const clean = normalizeIp(part);
    if (clean) unique.add(clean);
  }
  return [...unique];
}

function normalizeFeatureCode(raw: unknown): string | null {
  const text = asNonEmptyString(raw);
  if (!text) return null;
  return text
    .toLocaleLowerCase('tr')
    .replaceAll('ı', 'i')
    .replaceAll('ş', 's')
    .replaceAll('ğ', 'g')
    .replaceAll('ü', 'u')
    .replaceAll('ö', 'o')
    .replaceAll('ç', 'c')
    .replace(/[\s-]+/g, '_');
}

function parseFeatureEntries(source: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  const parsed = maybeJsonParse(source);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      if (
        item.aktif === false ||
        item.aktif === 0 ||
        item.aktif === '0' ||
        normalizeStatusText(item.durum) === 'pasif'
      ) {
        continue;
      }
      const code = normalizeFeatureCode(
        item.kod ?? item.anahtar ?? item.feature_key ?? item.key,
      );
      if (!code) continue;
      map.set(code, maybeJsonParse(item.deger ?? item.value));
    }
    return map;
  }
  if (isRecord(parsed)) {
    for (const [rawKey, rawVal] of Object.entries(parsed)) {
      const code = normalizeFeatureCode(rawKey);
      if (!code) continue;
      const val = maybeJsonParse(rawVal);
      if (
        isRecord(val) &&
        (val.aktif === false ||
          val.aktif === 0 ||
          val.aktif === '0' ||
          normalizeStatusText(val.durum) === 'pasif')
      ) {
        continue;
      }
      const unwrapped = isRecord(val) && 'deger' in val ? maybeJsonParse(val.deger) : val;
      map.set(code, unwrapped);
    }
  }
  return map;
}

function extractRecordFeatureEntries(rec: RemoteRecord): Map<string, unknown> {
  const fromDirect = parseFeatureEntries(rec.ozellikler);
  if (fromDirect.size > 0) return fromDirect;
  const modules = maybeJsonParse(rec.moduller);
  if (isRecord(modules)) {
    const fromTemplateData = parseFeatureEntries(modules.sablon_verileri);
    if (fromTemplateData.size > 0) return fromTemplateData;
    const fromModuleFeatures = parseFeatureEntries(modules.ozellikler);
    if (fromModuleFeatures.size > 0) return fromModuleFeatures;
  }
  return new Map();
}

function calcRemainingDays(expiresAtYmd: string, nowMs: number): number | null {
  const todayStr = todayYmd(nowMs);
  const startMs = Date.parse(`${todayStr}T00:00:00Z`);
  const endMs = Date.parse(`${expiresAtYmd}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.round((endMs - startMs) / 86_400_000));
}

function extractFeatures(
  rec: RemoteRecord,
  featureEntries: Map<string, unknown>,
  unlimited: boolean,
  expiresAt: string | null,
  nowMs: number,
): LicenseFeatures {
  const features = emptyLicenseFeatures();

  // a) kullanici_sayisi: yalnızca şablonda açıkça varsa uygulanır.
  if (featureEntries.has('kullanici_sayisi')) {
    const rawUserFeat = featureEntries.get('kullanici_sayisi');
    const cfg = isRecord(rawUserFeat) ? rawUserFeat : {};
    features.minUsers = asPositiveInt(cfg.min);
    const tplMax = asPositiveInt(cfg.max);
    const recUsers = asNonNegativeInt(rec.kullanici_sayisi) ?? 0;
    const recExtra = asNonNegativeInt(rec.ek_kullanici) ?? 0;
    if (recUsers > 1 || recExtra > 0) {
      const total = (recUsers > 0 ? recUsers : 1) + recExtra;
      features.maxUsers = tplMax !== null ? Math.min(total, tplMax) : total;
    } else {
      features.maxUsers = tplMax;
    }
  }

  // b) demo_suresi: şablonda (ve süresiz değilse) ya da lisans tipinde demo geçiyorsa
  const hasDemoFeature = featureEntries.has('demo_suresi');
  const typeText = `${asNonEmptyString(rec.lisans_tipi) ?? ''} ${asNonEmptyString(rec.lisans_tipi_adi) ?? ''}`;
  const isDemoType = /demo/i.test(typeText);
  if ((hasDemoFeature && !unlimited) || isDemoType) {
    const rawDemo = featureEntries.get('demo_suresi');
    const cfg = isRecord(rawDemo) ? rawDemo : {};
    features.demo = {
      active: true,
      days:
        asPositiveInt(cfg.gun) ??
        asPositiveInt(rec.kullanim_gunu) ??
        asPositiveInt(rec.lisans_tipi_gun) ??
        null,
      remainingDays: expiresAt ? calcRemainingDays(expiresAt, nowMs) : null,
    };
  }

  // c) guvenlik: yalnızca şablonda açıkça tanımlıysa devreye girer.
  if (featureEntries.has('guvenlik')) {
    const rawSec = featureEntries.get('guvenlik');
    const cfg = isRecord(rawSec) ? rawSec : {};
    features.security = {
      enabled: true,
      ipRestriction: asBoolean(cfg.ip_kisitlama),
      allowedIps: parseAllowedIps(rec.ip_adresi),
      onlineVerification: asBoolean(cfg.online_dogrulama),
      verificationPeriodDays: asNonNegativeInt(cfg.dogrulama_periyot_gun),
      macCheck: asBoolean(cfg.mac_kontrolu),
      maxDevices: asPositiveInt(cfg.max_cihaz),
    };
  }

  return features;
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
  private cachedTemplates: { items: RemoteTemplate[]; expiresAtMs: number } | null = null;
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
      features: emptyLicenseFeatures(),
      ...overrides,
    };
  }

  private applyIpRestriction(status: PublicLicenseStatus, clientIp?: string): PublicLicenseStatus {
    if (!clientIp || !status.enabled || !status.valid) return status;
    const sec = status.features.security;
    if (!sec.enabled || !sec.ipRestriction || sec.allowedIps.length === 0) return status;
    const normalized = normalizeIp(clientIp);
    if (!normalized || normalized === '127.0.0.1' || normalized === '::1') return status;
    if (sec.allowedIps.includes(normalized)) return status;
    return {
      ...status,
      valid: false,
      reason: 'IP_NOT_ALLOWED',
      message: 'Bu IP adresinden erişime izin verilmiyor.',
    };
  }

  private resolveGraceMs(status: PublicLicenseStatus | undefined): number {
    const sec = status?.features.security;
    if (sec?.enabled && sec.onlineVerification && sec.verificationPeriodDays !== null) {
      return sec.verificationPeriodDays * 24 * 60 * 60 * 1000;
    }
    return this.config.graceMs;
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

  async getStatus(options?: {
    forceRefresh?: boolean;
    clientIp?: string;
  }): Promise<PublicLicenseStatus> {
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
      return this.applyIpRestriction(this.cache.status, options?.clientIp);
    }

    if (!options?.forceRefresh && this.inFlight) {
      return this.applyIpRestriction(await this.inFlight, options?.clientIp);
    }

    const run = this.computeStatus().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return this.applyIpRestriction(await run, options?.clientIp);
  }

  async getAdminInfo(activeStaffCount = 0): Promise<AdminLicenseInfo> {
    const [{ expectedKey, keySource }, status] = await Promise.all([
      this.resolveKey(),
      this.getStatus(),
    ]);
    return {
      ...status,
      expectedKey,
      keySource,
      usage: { activeStaffCount },
    };
  }

  async verifyAndSaveKey(
    newKey: string,
    businessId?: number,
    activeStaffCount = 0,
  ): Promise<AdminLicenseInfo> {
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
      usage: { activeStaffCount },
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
      const effectiveGraceMs = this.resolveGraceMs(this.lastValid?.status);
      if (this.lastValid && nowMs - this.lastValid.validAtMs < effectiveGraceMs) {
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

  private async fetchTemplatesModeA(): Promise<RemoteTemplate[]> {
    const nowMs = this.now();
    if (this.cachedTemplates && nowMs < this.cachedTemplates.expiresAtMs) {
      return this.cachedTemplates.items;
    }

    try {
      let token = await this.getModeAToken();
      let response = await this.fetchFn(`${this.config.baseUrl}/api/sablonlar`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status === 401) {
        this.cachedJwt = null;
        token = await this.loginModeA();
        response = await this.fetchFn(`${this.config.baseUrl}/api/sablonlar`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      }

      if (!response.ok) {
        this.logger.warn({ status: response.status }, 'Lisans şablonları alınamadı');
        return [];
      }

      const body = (await response.json()) as { basarili?: unknown; veri?: unknown } | unknown[];
      const rawList = Array.isArray(body) ? body : Array.isArray(body?.veri) ? body.veri : null;
      if (!rawList) {
        this.logger.warn('Lisans şablon yanıtı beklenen dizi biçiminde değil');
        return [];
      }

      const items = rawList.filter(
        (item): item is RemoteTemplate => typeof item === 'object' && item !== null,
      );
      this.cachedTemplates = { items, expiresAtMs: nowMs + TEMPLATE_CACHE_TTL_MS };
      return items;
    } catch (error) {
      this.logger.warn({ err: error }, 'Lisans şablonları çekilirken hata oluştu');
      return [];
    }
  }

  private async resolveModeAFeatureEntries(rec: RemoteRecord): Promise<Map<string, unknown>> {
    const templateId = asPositiveInt(rec.sablon_id);
    if (templateId !== null) {
      const templates = await this.fetchTemplatesModeA();
      const matched = templates.find((tpl) => asPositiveInt(tpl.id) === templateId);
      if (matched) {
        const fromTemplate = parseFeatureEntries(matched.ozellikler ?? matched.sablon_verileri);
        if (fromTemplate.size > 0) return fromTemplate;
      }
    }
    return extractRecordFeatureEntries(rec);
  }

  private evaluateRecord(
    rec: RemoteRecord,
    musteri?: RemoteRecord['musteri'],
    options?: { requireExplicitActive?: boolean; featureEntries?: Map<string, unknown> },
  ): PublicLicenseStatus {
    const nowMs = this.now();
    const today = todayYmd(nowMs);
    const meta = extractMetadata(rec, musteri);
    const featureEntries = options?.featureEntries ?? extractRecordFeatureEntries(rec);
    const features = extractFeatures(rec, featureEntries, meta.unlimited, meta.expiresAt, nowMs);
    const durum = normalizeStatusText(rec.durum);

    if (durum === 'durduruldu') {
      return this.emptyStatus({
        ...meta,
        features,
        enabled: true,
        valid: false,
        reason: 'PAUSED',
        message: 'Lisansınız geçici olarak durdurulmuştur.',
      });
    }

    if (durum === 'askida') {
      return this.emptyStatus({
        ...meta,
        features,
        enabled: true,
        valid: false,
        reason: 'SUSPENDED',
        message: 'Lisansınız geçici olarak askıya alınmıştır.',
      });
    }

    if (durum === 'iptal' || durum === 'silindi') {
      return this.emptyStatus({
        ...meta,
        features,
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
        features,
        enabled: true,
        valid: false,
        reason: 'EXPIRED',
        message: 'Lisans süreniz dolmuştur. Devam etmek için lisansınızı yenileyin.',
      });
    }

    if (options?.requireExplicitActive ? durum !== 'aktif' : durum !== undefined && durum !== 'aktif') {
      return this.emptyStatus({
        ...meta,
        features,
        enabled: true,
        valid: false,
        reason: 'NO_ACTIVE_LICENSE',
        message: 'Bu alan adı için aktif bir lisans kaydı bulunamadı.',
      });
    }

    if (meta.startsAt && meta.startsAt > today) {
      return this.emptyStatus({
        ...meta,
        features,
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
          features,
          enabled: true,
          valid: false,
          reason: 'EXPIRED',
          message: 'Lisans süreniz dolmuştur. Devam etmek için lisansınızı yenileyin.',
        });
      }
    }

    return this.emptyStatus({
      ...meta,
      features,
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
      const featureEntries = await this.resolveModeAFeatureEntries(rec);
      const evaluated = this.evaluateRecord(rec, undefined, {
        requireExplicitActive: true,
        featureEntries,
      });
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
    const featureEntries = extractRecordFeatureEntries(lisans);
    const features = extractFeatures(
      lisans,
      featureEntries,
      meta.unlimited,
      meta.expiresAt,
      this.now(),
    );
    const remoteKey = asNonEmptyString(lisans.lisans_anahtari) ?? '';
    if (!keysEqual(remoteKey, expectedKey)) {
      return this.emptyStatus({
        ...meta,
        features,
        enabled: true,
        valid: false,
        reason: 'KEY_MISMATCH',
        message: 'Lisans anahtarı bu alan adı için kayıtlı lisansla eşleşmiyor.',
      });
    }

    const evaluated = this.evaluateRecord(lisans, musteri, { featureEntries });
    if (!evaluated.valid) return evaluated;

    if (body.basarili !== true || body.erisim_var !== true) {
      return this.emptyStatus({
        ...meta,
        features,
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
