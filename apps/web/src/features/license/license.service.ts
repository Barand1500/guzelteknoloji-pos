import type {
  AdminLicenseInfo,
  LicenseActivateInput,
  PublicLicenseStatus,
} from '@gt/shared';
import { apiRequest } from '../../lib/http';

export const licenseService = {
  getPublicLicense(refresh = false): Promise<PublicLicenseStatus> {
    return apiRequest<PublicLicenseStatus>(
      refresh ? '/api/public/license?refresh=1' : '/api/public/license',
    );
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
