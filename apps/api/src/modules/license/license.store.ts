import type { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../lib/prisma';

export interface LicenseKeyStore {
  getExpectedKey(): Promise<string | null>;
  setExpectedKey(key: string, businessId?: number): Promise<void>;
}

function readKeyFromJson(value: Prisma.JsonValue | null | undefined): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>).expectedKey;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Yeni tablo/migration açmadan mevcut `isletme_ayarlari` tablosunda
 * `section = 'license'` satırında beklenen lisans anahtarını saklar.
 */
export class PrismaLicenseKeyStore implements LicenseKeyStore {
  private fallbackKey: string | null = null;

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

  async setExpectedKey(key: string, businessId?: number): Promise<void> {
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
      return;
    }

    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM isletmeler WHERE id = ${targetBusinessId} FOR UPDATE`;
      const where = { businessId_section: { businessId: targetBusinessId, section: 'license' } };
      const existing = await tx.isletmeAyari.findUnique({ where });
      const current =
        existing?.values && typeof existing.values === 'object' && !Array.isArray(existing.values)
          ? { ...(existing.values as Record<string, Prisma.InputJsonValue>) }
          : {};
      const next: Prisma.InputJsonObject = {
        ...current,
        expectedKey: trimmed,
        updatedAt: new Date().toISOString(),
      };
      await tx.isletmeAyari.upsert({
        where,
        create: { businessId: targetBusinessId, section: 'license', values: next },
        update: { values: next },
      });
    });
    this.fallbackKey = null;
  }
}

export class InMemoryLicenseKeyStore implements LicenseKeyStore {
  private expectedKey: string | null;

  constructor(initialKey: string | null = null) {
    this.expectedKey = initialKey?.trim() || null;
  }

  async getExpectedKey(): Promise<string | null> {
    return this.expectedKey;
  }

  async setExpectedKey(key: string): Promise<void> {
    const trimmed = key.trim();
    this.expectedKey = trimmed.length > 0 ? trimmed : null;
  }
}
