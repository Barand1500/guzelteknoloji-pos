import type {
  AdminLicenseInfo,
  LicenseActivateInput,
  PublicLicenseStatus,
} from '@gt/shared';
import { apiRequest } from '../../lib/http';

export const licenseService = {
  getPublicLicense(): Promise<PublicLicenseStatus> {
    return apiRequest<PublicLicenseStatus>('/api/public/license');
  },

  activateLicense(input: LicenseActivateInput): Promise<PublicLicenseStatus> {
    return apiRequest<PublicLicenseStatus>('/api/public/license/activate', {
      method: 'POST',
      body: input,
    });
  },

  getAdminLicenseInfo(): Promise<AdminLicenseInfo> {
    return apiRequest<AdminLicenseInfo>('/api/license/info');
  },

  updateAdminLicenseKey(expectedKey: string): Promise<AdminLicenseInfo> {
    return apiRequest<AdminLicenseInfo>('/api/license/info', {
      method: 'PUT',
      body: { expectedKey },
    });
  },
};
