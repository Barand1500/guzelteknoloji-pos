import { emptyLicenseFeatures, type LicenseFeatures, type PublicLicenseStatus } from '@gt/shared';
import type { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../lib/prisma';

export interface PersistedLicenseGrace {
  validAtMs: number;
  status: PublicLicenseStatus;
}

export interface LicenseKeyStore {
  getExpectedKey(): Promise<string | null>;
  setExpectedKey(key: string, businessId?: number, grace?: PersistedLicenseGrace): Promise<void>;
  getLastValid(): Promise<PersistedLicenseGrace | null>;
  setLastValid(grace: PersistedLicenseGrace | null, businessId?: number): Promise<void>;
}

function readKeyFromJson(value: Prisma.JsonValue | null | undefined): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>).expectedKey;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseLicenseFeatures(raw: unknown): LicenseFeatures {
  const defaults = emptyLicenseFeatures();
  if (!isRecord(raw)) return defaults;
  const demo = isRecord(raw.demo) ? raw.demo : null;
  const security = isRecord(raw.security) ? raw.security : null;
  const allowedIps = Array.isArray(security?.allowedIps)
    ? security.allowedIps.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];

  return {
    maxUsers: nullableNumber(raw.maxUsers),
    minUsers: nullableNumber(raw.minUsers),
    demo: {
      active: typeof demo?.active === 'boolean' ? demo.active : false,
      days: nullableNumber(demo?.days),
      remainingDays: nullableNumber(demo?.remainingDays),
    },
    security: {
      enabled: typeof security?.enabled === 'boolean' ? security.enabled : false,
      ipRestriction: typeof security?.ipRestriction === 'boolean' ? security.ipRestriction : false,
      allowedIps,
      onlineVerification:
        typeof security?.onlineVerification === 'boolean' ? security.onlineVerification : false,
      verificationPeriodDays: nullableNumber(security?.verificationPeriodDays),
      macCheck: typeof security?.macCheck === 'boolean' ? security.macCheck : false,
      maxDevices: nullableNumber(security?.maxDevices),
    },
  };
}

function readGraceFromJson(
  value: Prisma.JsonValue | null | undefined,
): PersistedLicenseGrace | null {
  if (!isRecord(value)) return null;
  const rawDate = value.lastValidAt;
  const rawStatus = value.lastValidStatus;
  if (typeof rawDate !== 'string' || !isRecord(rawStatus)) return null;

  const validAtMs = Date.parse(rawDate);
  if (!Number.isFinite(validAtMs)) return null;
  if (
    typeof rawStatus.domain !== 'string' ||
    typeof rawStatus.reason !== 'string' ||
    typeof rawStatus.message !== 'string' ||
    typeof rawStatus.unlimited !== 'boolean'
  ) {
    return null;
  }

  return {
    validAtMs,
    status: {
      enabled: typeof rawStatus.enabled === 'boolean' ? rawStatus.enabled : true,
      valid: typeof rawStatus.valid === 'boolean' ? rawStatus.valid : true,
      reason: rawStatus.reason as PublicLicenseStatus['reason'],
      message: rawStatus.message,
      companyName: nullableString(rawStatus.companyName),
      packageName: nullableString(rawStatus.packageName),
      productName: nullableString(rawStatus.productName),
      domain: rawStatus.domain,
      startsAt: nullableString(rawStatus.startsAt),
      expiresAt: nullableString(rawStatus.expiresAt),
      unlimited: rawStatus.unlimited,
      checkedAt: nullableString(rawStatus.checkedAt),
      graceMode: typeof rawStatus.graceMode === 'boolean' ? rawStatus.graceMode : false,
      features: parseLicenseFeatures(rawStatus.features),
    },
  };
}

/**
 * Yeni tablo/migration açmadan mevcut `isletme_ayarlari` tablosunda
 * `section = 'license'` satırında beklenen lisans anahtarını ve son geçerli durumu saklar.
 */
export class PrismaLicenseKeyStore implements LicenseKeyStore {
  private fallbackKey: string | null = null;
  private fallbackGrace: PersistedLicenseGrace | null = null;

  constructor(private readonly db: PrismaClient) {}

  async getExpectedKey(): Promise<string | null> {
    const row = await this.db.isletmeAyari.findFirst({
      where: { section: 'license' },
      orderBy: { businessId: 'asc' },
    });
    const dbKey = readKeyFromJson(row?.values);
    if (dbKey) {
      this.fallbackKey = null;
      return dbKey;
    }
    return this.fallbackKey;
  }

  async setExpectedKey(
    key: string,
    businessId?: number,
    grace?: PersistedLicenseGrace,
  ): Promise<void> {
    const trimmed = key.trim();
    const targetBusinessId =
      businessId ??
      (
        await this.db.isletme.findFirst({
          orderBy: { id: 'asc' },
          select: { id: true },
        })
      )?.id;

    // İlk kurulumda henüz işletme kaydı yoksa geçici olarak bellekte tut.
    if (!targetBusinessId) {
      this.fallbackKey = trimmed.length > 0 ? trimmed : null;
      if (grace !== undefined) this.fallbackGrace = grace;
      return;
    }

    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM isletmeler WHERE id = ${targetBusinessId} FOR UPDATE`;
      const where = { businessId_section: { businessId: targetBusinessId, section: 'license' } };
      const existing = await tx.isletmeAyari.findUnique({ where });
      const current = isRecord(existing?.values)
        ? { ...(existing.values as Record<string, Prisma.InputJsonValue>) }
        : {};
      const next: Prisma.InputJsonObject = {
        ...current,
        expectedKey: trimmed,
        updatedAt: new Date().toISOString(),
        ...(grace
          ? {
              lastValidAt: new Date(grace.validAtMs).toISOString(),
              lastValidStatus: grace.status as unknown as Prisma.InputJsonValue,
            }
          : {}),
      };
      await tx.isletmeAyari.upsert({
        where,
        create: { businessId: targetBusinessId, section: 'license', values: next },
        update: { values: next },
      });
    });
    this.fallbackKey = null;
    if (grace !== undefined) this.fallbackGrace = null;
  }

  async getLastValid(): Promise<PersistedLicenseGrace | null> {
    const row = await this.db.isletmeAyari.findFirst({
      where: { section: 'license' },
      orderBy: { businessId: 'asc' },
    });
    const dbGrace = readGraceFromJson(row?.values);
    if (dbGrace) {
      this.fallbackGrace = null;
      return dbGrace;
    }
    return this.fallbackGrace;
  }

  async setLastValid(grace: PersistedLicenseGrace | null, businessId?: number): Promise<void> {
    if (grace === null) {
      this.fallbackGrace = null;
      const targetRow = businessId
        ? await this.db.isletmeAyari.findUnique({
            where: { businessId_section: { businessId, section: 'license' } },
            select: { businessId: true },
          })
        : await this.db.isletmeAyari.findFirst({
            where: { section: 'license' },
            orderBy: { businessId: 'asc' },
            select: { businessId: true },
          });
      if (!targetRow) return;

      await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM isletmeler WHERE id = ${targetRow.businessId} FOR UPDATE`;
        const where = {
          businessId_section: { businessId: targetRow.businessId, section: 'license' },
        };
        const existing = await tx.isletmeAyari.findUnique({ where });
        if (!isRecord(existing?.values)) return;
        const current = { ...(existing.values as Record<string, Prisma.InputJsonValue>) };
        delete current.lastValidAt;
        delete current.lastValidStatus;
        await tx.isletmeAyari.update({
          where,
          data: { values: current as Prisma.InputJsonObject },
        });
      });
      return;
    }

    const targetBusinessId =
      businessId ??
      (
        await this.db.isletme.findFirst({
          orderBy: { id: 'asc' },
          select: { id: true },
        })
      )?.id;

    if (!targetBusinessId) {
      this.fallbackGrace = grace;
      return;
    }

    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM isletmeler WHERE id = ${targetBusinessId} FOR UPDATE`;
      const where = { businessId_section: { businessId: targetBusinessId, section: 'license' } };
      const existing = await tx.isletmeAyari.findUnique({ where });
      const current = isRecord(existing?.values)
        ? { ...(existing.values as Record<string, Prisma.InputJsonValue>) }
        : {};
      const next: Prisma.InputJsonObject = {
        ...current,
        lastValidAt: new Date(grace.validAtMs).toISOString(),
        lastValidStatus: grace.status as unknown as Prisma.InputJsonValue,
      };
      await tx.isletmeAyari.upsert({
        where,
        create: { businessId: targetBusinessId, section: 'license', values: next },
        update: { values: next },
      });
    });
    this.fallbackGrace = null;
  }
}

export class InMemoryLicenseKeyStore implements LicenseKeyStore {
  private expectedKey: string | null;
  private lastValid: PersistedLicenseGrace | null;

  constructor(initialKey: string | null = null, initialGrace: PersistedLicenseGrace | null = null) {
    this.expectedKey = initialKey?.trim() || null;
    this.lastValid = initialGrace;
  }

  async getExpectedKey(): Promise<string | null> {
    return this.expectedKey;
  }

  async setExpectedKey(
    key: string,
    _businessId?: number,
    grace?: PersistedLicenseGrace,
  ): Promise<void> {
    const trimmed = key.trim();
    this.expectedKey = trimmed.length > 0 ? trimmed : null;
    if (grace !== undefined) this.lastValid = grace;
  }

  async getLastValid(): Promise<PersistedLicenseGrace | null> {
    return this.lastValid;
  }

  async setLastValid(grace: PersistedLicenseGrace | null): Promise<void> {
    this.lastValid = grace;
  }
}
