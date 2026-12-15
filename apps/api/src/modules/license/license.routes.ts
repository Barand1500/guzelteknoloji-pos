import { Router, type Request } from 'express';
import { licenseActivateSchema, licenseUpdateSchema } from '@gt/shared';
import { generateSessionToken } from '../../lib/crypto';
import { HttpError } from '../../lib/http-error';
import type { PasswordHasher } from '../../lib/password';
import type { PrismaClient } from '../../lib/prisma';
import { createRateLimiter } from '../../middleware/rate-limit';
import type { Env } from '../../config/env';
import { readSessionToken } from '../auth/auth.cookies';
import type { AuthRepository } from '../auth/auth.repository';
import { invalidCredentialsError, type AuthService } from '../auth/auth.service';
import type { UserRecord } from '../auth/auth.types';
import { WorkspaceAccess } from '../workspace/workspace.access';
import type { LicenseService } from './license.service';

export interface VerifiedAdmin {
  userId: number;
  businessId?: number;
  userName: string;
}

export interface LicenseAdminVerifier {
  verifyCredentials(email: string, password: string): Promise<VerifiedAdmin>;
  verifySession(req: Request): Promise<VerifiedAdmin>;
}

export function createDefaultAdminVerifier(deps: {
  repo: AuthRepository;
  hasher: PasswordHasher;
  authService: AuthService;
  env: Env;
  catalogDb?: PrismaClient;
  adminCheck?: (user: UserRecord) => boolean | Promise<boolean>;
}): LicenseAdminVerifier {
  let dummyHash: Promise<string> | null = null;
  const getDummyHash = () => {
    dummyHash ??= deps.hasher.hash(generateSessionToken());
    return dummyHash;
  };

  async function resolveOwnerBusinessId(user: UserRecord): Promise<number | undefined> {
    if (deps.catalogDb) {
      const userId = Number(user.id);
      const owned = await deps.catalogDb.isletme.findUnique({
        where: { ownerId: userId },
        select: { id: true },
      });
      if (owned) return owned.id;

      // İlk kurulumda henüz işletme yoksa sahip kaydını oluştur; varsa sahip olmayanı reddet.
      const businessCount = await deps.catalogDb.isletme.count();
      if (businessCount === 0) {
        const ctx = await new WorkspaceAccess(deps.catalogDb).resolve(user);
        if (ctx.owner) return ctx.business.id;
      }
      throw new HttpError(403, 'FORBIDDEN', 'Bu işlem için yalnızca işletme sahibi yetkilidir.');
    }

    if (deps.adminCheck && !(await deps.adminCheck(user))) {
      throw new HttpError(403, 'FORBIDDEN', 'Bu işlem için yalnızca işletme sahibi yetkilidir.');
    }
    return undefined;
  }

  return {
    async verifyCredentials(email: string, password: string): Promise<VerifiedAdmin> {
      const record = await deps.repo.findPasswordLogin(email);
      if (!record) {
        await deps.hasher.verify(await getDummyHash(), password);
        throw invalidCredentialsError();
      }
      const valid = await deps.hasher.verify(record.passwordHash, password);
      if (!valid || record.user.status !== 'ACTIVE') {
        throw invalidCredentialsError();
      }

      const businessId = await resolveOwnerBusinessId(record.user);
      return {
        userId: Number(record.user.id),
        ...(businessId !== undefined ? { businessId } : {}),
        userName: record.user.displayName ?? record.user.email ?? 'Admin',
      };
    },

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

export function createPublicLicenseRouter(
  service: LicenseService,
  verifier: LicenseAdminVerifier,
  env: Env,
): Router {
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
    perEmail: true,
  });

  router.get('/', statusLimiter, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.getStatus());
  });

  router.post('/activate', activateLimiter, async (req, res) => {
    const input = licenseActivateSchema.parse(req.body);
    const admin = await verifier.verifyCredentials(input.email, input.password);
    const saved = await service.verifyAndSaveKey(input.expectedKey, admin.businessId);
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

  router.get('/info', infoLimiter, async (req, res) => {
    await verifier.verifySession(req);
    res.set('Cache-Control', 'no-store');
    res.json(await service.getAdminInfo());
  });

  router.put('/info', updateLimiter, async (req, res) => {
    const admin = await verifier.verifySession(req);
    const input = licenseUpdateSchema.parse(req.body);
    const updated = await service.verifyAndSaveKey(input.expectedKey, admin.businessId);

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
