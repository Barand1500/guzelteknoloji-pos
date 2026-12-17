import type {
  AdminLicenseInfo,
  LicenseActivateInput,
  PublicLicenseStatus,
} from '@gt/shared';
import { apiRequest, publishLicenseStatus } from '../../lib/http';

export const licenseService = {
  async getPublicLicense(refresh = false): Promise<PublicLicenseStatus> {
    const res = await apiRequest<PublicLicenseStatus>(
      refresh ? '/api/public/license?refresh=1' : '/api/public/license',
    );
    publishLicenseStatus(res);
    return res;
  },

  async activateLicense(input: LicenseActivateInput): Promise<PublicLicenseStatus> {
    const res = await apiRequest<PublicLicenseStatus>('/api/public/license/activate', {
      method: 'POST',
      body: input,
    });
    publishLicenseStatus(res);
    return res;
  },

  async getAdminLicenseInfo(): Promise<AdminLicenseInfo> {
    const res = await apiRequest<AdminLicenseInfo>('/api/license/info');
    publishLicenseStatus(res);
    return res;
  },

  async updateAdminLicenseKey(expectedKey: string): Promise<AdminLicenseInfo> {
    const res = await apiRequest<AdminLicenseInfo>('/api/license/info', {
      method: 'PUT',
      body: { expectedKey },
    });
    publishLicenseStatus(res);
    return res;
  },
};
