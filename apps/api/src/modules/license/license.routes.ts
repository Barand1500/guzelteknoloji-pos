import { Router, type Request } from 'express';
import { licenseActivateSchema, licenseUpdateSchema } from '@gt/shared';
import { HttpError } from '../../lib/http-error';
import type { PrismaClient } from '../../lib/prisma';
import { createRateLimiter } from '../../middleware/rate-limit';
import type { Env } from '../../config/env';
import { readSessionToken } from '../auth/auth.cookies';
import type { AuthService } from '../auth/auth.service';
import type { UserRecord } from '../auth/auth.types';
import { WorkspaceAccess } from '../workspace/workspace.access';
import type { LicenseService } from './license.service';

export interface VerifiedAdmin {
  userId: number;
  businessId?: number;
  userName: string;
}

export interface LicenseAdminVerifier {
  verifySession(req: Request): Promise<VerifiedAdmin>;
}

export function createDefaultAdminVerifier(deps: {
  authService: AuthService;
  env: Env;
  catalogDb?: PrismaClient;
  adminCheck?: (user: UserRecord) => boolean | Promise<boolean>;
}): LicenseAdminVerifier {
  return {
    async verifySession(req: Request): Promise<VerifiedAdmin> {
      const token = readSessionToken(req, deps.env);
      const session = token ? await deps.authService.getSession(token) : null;
      if (!session) {
        throw new HttpError(401, 'UNAUTHENTICATED', 'Hesabınıza giriş yapın.');
      }

      if (deps.catalogDb) {
        const ctx = await new WorkspaceAccess(deps.catalogDb).resolve(session.user);
        if (!ctx.owner) {
          throw new HttpError(403, 'FORBIDDEN', 'Bu işlem için yetkiniz yok.');
        }
        return {
          userId: ctx.user.id,
          businessId: ctx.business.id,
          userName: ctx.user.name ?? ctx.user.email ?? 'Admin',
        };
      }

      if (deps.adminCheck && !(await deps.adminCheck(session.user))) {
        throw new HttpError(403, 'FORBIDDEN', 'Bu işlem için yetkiniz yok.');
      }
      return {
        userId: Number(session.user.id),
        userName: session.user.displayName ?? session.user.email ?? 'Admin',
      };
    },
  };
}

export function createPublicLicenseRouter(service: LicenseService, env: Env): Router {
  const router = Router();
  const statusLimiter = createRateLimiter({
    enabled: env.rateLimitEnabled,
    windowMs: 60_000,
    limit: 60,
  });
  const activateLimiter = createRateLimiter({
    enabled: env.rateLimitEnabled,
    windowMs: 15 * 60_000,
    limit: 10,
  });

  router.get('/', statusLimiter, async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    res.set('Cache-Control', 'no-store');
    res.json(await service.getStatus({ forceRefresh, clientIp: req.ip }));
  });

  router.post('/activate', activateLimiter, async (req, res) => {
    // Açık aktivasyon yalnızca lisans kilitliyken çalışır; aktif lisansı yalnızca Admin değiştirebilir.
    const current = await service.getStatus();
    if (!current.enabled || current.valid) {
      throw new HttpError(
        409,
        'LICENSE_ALREADY_ACTIVE',
        'Lisans zaten aktif. Anahtarı değiştirmek için Ayarlar > Lisans ekranını kullanın.',
      );
    }

    const input = licenseActivateSchema.parse(req.body);
    const saved = await service.verifyAndSaveKey(input.expectedKey);
    const publicStatus = {
      enabled: saved.enabled,
      valid: saved.valid,
      reason: saved.reason,
      message: saved.message,
      companyName: saved.companyName,
      packageName: saved.packageName,
      productName: saved.productName,
      domain: saved.domain,
      startsAt: saved.startsAt,
      expiresAt: saved.expiresAt,
      unlimited: saved.unlimited,
      checkedAt: saved.checkedAt,
      graceMode: saved.graceMode,
      features: saved.features,
    };
    res.set('Cache-Control', 'no-store');
    res.json(publicStatus);
  });

  return router;
}

export function createLicenseAdminRouter(
  service: LicenseService,
  verifier: LicenseAdminVerifier,
  env: Env,
  catalogDb?: PrismaClient,
  getActiveStaffCount?: () => number | Promise<number>,
): Router {
  const router = Router();
  const infoLimiter = createRateLimiter({
    enabled: env.rateLimitEnabled,
    windowMs: 60_000,
    limit: 60,
  });
  const updateLimiter = createRateLimiter({
    enabled: env.rateLimitEnabled,
    windowMs: 60_000,
    limit: 20,
  });

  async function resolveActiveStaffCount(businessId?: number): Promise<number> {
    if (catalogDb) {
      return catalogDb.isletmeUyesi.count({
        where: {
          ...(businessId !== undefined ? { businessId } : {}),
          durum: true,
        },
      });
    }
    if (getActiveStaffCount) return getActiveStaffCount();
    return 0;
  }

  router.get('/info', infoLimiter, async (req, res) => {
    const admin = await verifier.verifySession(req);
    const activeStaffCount = await resolveActiveStaffCount(admin.businessId);
    res.set('Cache-Control', 'no-store');
    res.json(await service.getAdminInfo(activeStaffCount));
  });

  router.put('/info', updateLimiter, async (req, res) => {
    const admin = await verifier.verifySession(req);
    const input = licenseUpdateSchema.parse(req.body);
    const activeStaffCount = await resolveActiveStaffCount(admin.businessId);
    const updated = await service.verifyAndSaveKey(
      input.expectedKey,
      admin.businessId,
      activeStaffCount,
    );

    if (catalogDb && admin.businessId) {
      await catalogDb.islemLogu
        .create({
          data: {
            businessId: admin.businessId,
            userId: admin.userId,
            userName: admin.userName.slice(0, 254),
            section: 'settings',
            action: 'Lisans Güncelle',
            target: null,
            status: 'Başarılı',
          },
        })
        .catch(() => undefined);
    }

    res.set('Cache-Control', 'no-store');
    res.json(updated);
  });

  return router;
}
