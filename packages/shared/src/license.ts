import { z } from 'zod';

export type LicenseStatusReason =
  | 'OK'
  | 'LICENSE_DISABLED'
  | 'GRACE_MODE'
  | 'CONFIG_MISSING'
  | 'LICENSE_KEY_MISSING'
  | 'LICENSE_NOT_FOUND'
  | 'LICENSE_INACTIVE'
  | 'LICENSE_NOT_STARTED'
  | 'LICENSE_EXPIRED'
  | 'LICENSE_KEY_MISMATCH'
  | 'LICENSE_SERVER_UNREACHABLE';

export interface PublicLicenseStatus {
  enabled: boolean;
  valid: boolean;
  reason: LicenseStatusReason;
  message: string;
  companyName: string | null;
  packageName: string | null;
  productName: string | null;
  domain: string;
  startsAt: string | null;
  expiresAt: string | null;
  unlimited: boolean;
  checkedAt: string | null;
  graceMode: boolean;
}

export interface AdminLicenseInfo extends PublicLicenseStatus {
  expectedKey: string;
  keySource: 'database' | 'environment' | 'none';
}

const licenseKeyField = z
  .string({ error: 'Lisans anahtarını girin.' })
  .trim()
  .min(1, 'Lisans anahtarını girin.')
  .max(255, 'Lisans anahtarı en fazla 255 karakter olmalıdır.');

export const licenseActivateSchema = z.strictObject({
  expectedKey: licenseKeyField,
});

export type LicenseActivateInput = z.infer<typeof licenseActivateSchema>;

export const licenseUpdateSchema = z.strictObject({
  expectedKey: licenseKeyField,
});

export type LicenseUpdateInput = z.infer<typeof licenseUpdateSchema>;
