import type {
  ApiErrorBody,
  ApiErrorCode,
  ChallengeConfig,
  LicenseDemoFeature,
  PublicLicenseStatus,
} from '@gt/shared';

/** Ayrı domain dağıtımında API adresi; tek origin'de boş bırakılır. */
export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');

const REQUEST_TIMEOUT_MS = 15_000;

export interface LicenseInvalidEvent {
  message: string;
  details?: PublicLicenseStatus;
}

type LicenseInvalidListener = (event: LicenseInvalidEvent) => void;
const licenseListeners = new Set<LicenseInvalidListener>();

type LicenseDemoListener = (demo: LicenseDemoFeature) => void;
const demoListeners = new Set<LicenseDemoListener>();

/** API'den 403 LICENSE_INVALID yanıtı döndüğünde kilit ekranının anında tetiklenmesi için abonelik. */
export function subscribeLicenseInvalid(listener: LicenseInvalidListener): () => void {
  licenseListeners.add(listener);
  return () => {
    licenseListeners.delete(listener);
  };
}

/** API yanıtlarındaki demo lisans bilgisini dinlemek için abonelik. */
export function subscribeLicenseDemo(listener: LicenseDemoListener): () => void {
  demoListeners.add(listener);
  return () => {
    demoListeners.delete(listener);
  };
}

function notifyLicenseInvalid(message: string, details?: PublicLicenseStatus) {
  const event: LicenseInvalidEvent = details ? { message, details } : { message };
  for (const listener of licenseListeners) {
    listener(event);
  }
}

function notifyLicenseDemo(demo: LicenseDemoFeature) {
  for (const listener of demoListeners) {
    listener(demo);
  }
}

export function publishLicenseStatus(status: PublicLicenseStatus) {
  if (status.valid && status.features?.demo) {
    notifyLicenseDemo(status.features.demo);
  } else if (!status.valid || !status.enabled) {
    notifyLicenseDemo({ active: false, days: null, remainingDays: null });
  }
}

function parseOptionalIntHeader(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  return Number(value.trim());
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ApiErrorCode,
    message: string,
    public readonly challenge?: ChallengeConfig,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Sunucuya hiç ulaşılamadı (çevrimdışı, zaman aşımı, DNS vb.). */
export class NetworkError extends Error {
  constructor() {
    super('network');
    this.name = 'NetworkError';
  }
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as ApiErrorBody).error?.code === 'string'
  );
}

function isDirectLicenseInvalidBody(
  value: unknown,
): { code: 'LICENSE_INVALID'; message: string; details?: PublicLicenseStatus } | null {
  if (typeof value !== 'object' || value === null || !('code' in value)) return null;
  const record = value as { code?: unknown; message?: unknown; details?: unknown };
  if (record.code !== 'LICENSE_INVALID') return null;
  const message =
    typeof record.message === 'string' && record.message.trim()
      ? record.message
      : 'Lisans doğrulaması başarısız.';
  const details =
    record.details && typeof record.details === 'object'
      ? (record.details as PublicLicenseStatus)
      : undefined;
  return { code: 'LICENSE_INVALID', message, ...(details ? { details } : {}) };
}

export async function apiRequest<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: init.method ?? 'GET',
      credentials: API_BASE_URL ? 'include' : 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : null,
      signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new NetworkError();
  }

  const demoHeader = response.headers?.get?.('X-License-Demo');
  if (demoHeader === '1') {
    notifyLicenseDemo({
      active: true,
      days: parseOptionalIntHeader(response.headers.get('X-License-Demo-Days')),
      remainingDays: parseOptionalIntHeader(response.headers.get('X-License-Demo-Remaining')),
    });
  } else if (demoHeader === '0') {
    notifyLicenseDemo({ active: false, days: null, remainingDays: null });
  }

  if (response.status === 204) return undefined as T;

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    // JSON olmayan yanıt (ör. proxy hata sayfası) aşağıda genel hataya dönüşür.
  }

  if (!response.ok) {
    const directLicense = isDirectLicenseInvalidBody(data);
    if (response.status === 403 && directLicense) {
      notifyLicenseInvalid(directLicense.message, directLicense.details);
      throw new ApiError(response.status, 'LICENSE_INVALID', directLicense.message);
    }
    if (isApiErrorBody(data)) {
      if (response.status === 403 && data.error.code === 'LICENSE_INVALID') {
        notifyLicenseInvalid(data.error.message);
      }
      throw new ApiError(
        response.status,
        data.error.code,
        data.error.message,
        data.error.challenge,
      );
    }
    throw new ApiError(response.status, 'INTERNAL_ERROR', 'Beklenmeyen bir hata oluştu.');
  }
  return data as T;
}
