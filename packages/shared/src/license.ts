import { z } from 'zod';

export type LicenseStatusReason =
  | 'OK'
  | 'LICENSE_DISABLED'
  | 'GRACE_MODE'
  | 'PAUSED'
  | 'SUSPENDED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'NOT_STARTED'
  | 'KEY_MISMATCH'
  | 'NO_ACTIVE_LICENSE'
  | 'NOT_CONFIGURED'
  | 'SERVER_UNREACHABLE'
  | 'SERVICE_DISABLED'
  | 'API_KEY_INVALID';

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
