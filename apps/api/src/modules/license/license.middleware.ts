import type { RequestHandler } from 'express';
import type { LicenseService } from './license.service';

const EXEMPT_PREFIXES = ['/health', '/public/license'];

function isExemptPath(path: string): boolean {
  return EXEMPT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * `/api/health` ve `/api/public/license*` dışındaki tüm API rotalarını aktif lisans
 * doğrulamasıyla korur.
 */
export function createLicenseGuard(service: LicenseService): RequestHandler {
  return async (req, res, next) => {
    if (!service.isEnabled() || isExemptPath(req.path)) return next();

    const status = await service.getStatus({ clientIp: req.ip });
    if (status.valid) {
      const demo = status.features.demo;
      if (demo.active) {
        res.setHeader('X-License-Demo', '1');
        if (demo.days !== null) res.setHeader('X-License-Demo-Days', String(demo.days));
        if (demo.remainingDays !== null) {
          res.setHeader('X-License-Demo-Remaining', String(demo.remainingDays));
        }
      } else {
        res.setHeader('X-License-Demo', '0');
      }
      return next();
    }

    res.status(403).set('Cache-Control', 'no-store').json({
      code: 'LICENSE_INVALID',
      message: status.message,
      details: status,
    });
  };
}
