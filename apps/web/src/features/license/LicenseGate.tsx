import type { LicenseDemoFeature, LicenseStatusReason, PublicLicenseStatus } from '@gt/shared';
import {
  Ban,
  CalendarClock,
  CalendarX2,
  Clock,
  KeyRound,
  PauseCircle,
  RefreshCw,
  ShieldAlert,
  WifiOff,
  X,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Alert } from '../../components/ui/Alert';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/TextField';
import { dataError } from '../../lib/catalog-data';
import { subscribeLicenseDemo, subscribeLicenseInvalid } from '../../lib/http';
import { licenseService } from './license.service';

interface ReasonVisual {
  title: string;
  badge: string;
  icon: LucideIcon;
  iconClass: string;
  badgeClass: string;
  keyMode: 'direct' | 'optional' | 'none';
}

const REASON_VISUALS: Record<LicenseStatusReason, ReasonVisual> = {
  PAUSED: {
    title: 'Lisans Durduruldu',
    badge: 'Durduruldu',
    icon: PauseCircle,
    iconClass: 'bg-warning-soft text-warning',
    badgeClass: 'border-warning/30 bg-warning-soft text-warning',
    keyMode: 'optional',
  },
  SUSPENDED: {
    title: 'Lisans Askıya Alındı',
    badge: 'Askıya Alındı',
    icon: Clock,
    iconClass: 'bg-brand-50 text-brand-ink',
    badgeClass: 'border-brand-500/30 bg-brand-50 text-brand-ink',
    keyMode: 'optional',
  },
  NOT_STARTED: {
    title: 'Lisans Henüz Başlamadı',
    badge: 'Henüz Başlamadı',
    icon: CalendarClock,
    iconClass: 'bg-info-soft text-info',
    badgeClass: 'border-info/30 bg-info-soft text-info',
    keyMode: 'none',
  },
  SERVER_UNREACHABLE: {
    title: 'Lisans Sunucusuna Ulaşılamıyor',
    badge: 'Bağlantı Hatası',
    icon: WifiOff,
    iconClass: 'bg-warning-soft text-warning',
    badgeClass: 'border-warning/30 bg-warning-soft text-warning',
    keyMode: 'none',
  },
  SERVICE_DISABLED: {
    title: 'Lisans Servisi Kullanılamıyor',
    badge: 'Servis Kapalı',
    icon: ShieldAlert,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'none',
  },
  API_KEY_INVALID: {
    title: 'Lisans Sunucusu Yetki Hatası',
    badge: 'Yetki Hatası',
    icon: ShieldAlert,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'none',
  },
  IP_NOT_ALLOWED: {
    title: 'IP Erişim Kısıtlaması',
    badge: 'IP Kısıtlı',
    icon: ShieldAlert,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'none',
  },
  EXPIRED: {
    title: 'Lisans Süresi Doldu',
    badge: 'Süresi Doldu',
    icon: CalendarX2,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'direct',
  },
  CANCELLED: {
    title: 'Lisans İptal Edildi',
    badge: 'İptal Edildi',
    icon: Ban,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'direct',
  },
  KEY_MISMATCH: {
    title: 'Lisans Anahtarı Uyuşmuyor',
    badge: 'Anahtar Uyuşmuyor',
    icon: KeyRound,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'direct',
  },
  NOT_CONFIGURED: {
    title: 'Lisans Aktivasyonu Gerekli',
    badge: 'Yapılandırılmamış',
    icon: KeyRound,
    iconClass: 'bg-brand-50 text-brand-ink',
    badgeClass: 'border-brand-500/30 bg-brand-50 text-brand-ink',
    keyMode: 'direct',
  },
  NO_ACTIVE_LICENSE: {
    title: 'Aktif Lisans Bulunamadı',
    badge: 'Aktif Lisans Yok',
    icon: KeyRound,
    iconClass: 'bg-danger-soft text-danger',
    badgeClass: 'border-danger/30 bg-danger-soft text-danger',
    keyMode: 'direct',
  },
  OK: {
    title: 'Lisans Doğrulandı',
    badge: 'Çalışıyor',
    icon: KeyRound,
    iconClass: 'bg-success-soft text-success',
    badgeClass: 'border-success/30 bg-success-soft text-success',
    keyMode: 'none',
  },
  LICENSE_DISABLED: {
    title: 'Lisans Kapalı',
    badge: 'Kapalı',
    icon: KeyRound,
    iconClass: 'bg-surface-muted text-ink-muted',
    badgeClass: 'border-line bg-surface-muted text-ink-muted',
    keyMode: 'none',
  },
  GRACE_MODE: {
    title: 'Tolerans Modu',
    badge: 'Tolerans',
    icon: KeyRound,
    iconClass: 'bg-warning-soft text-warning',
    badgeClass: 'border-warning/30 bg-warning-soft text-warning',
    keyMode: 'none',
  },
};

function formatYmd(ymd: string | null | undefined): string {
  if (!ymd) return '—';
  const parsed = new Date(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return ymd;
  return new Intl.DateTimeFormat('tr-TR', {
    timeZone: 'UTC',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(parsed);
}

/**
 * Tüm uygulamayı sarar: herhangi bir API isteği 403 `LICENSE_INVALID` döndüğünde
 * anında duruma duyarlı lisans kilit ekranını gösterir.
 */
export function LicenseGate({ children }: { children: ReactNode }) {
  const [locked, setLocked] = useState(false);
  const [status, setStatus] = useState<PublicLicenseStatus | null>(null);
  const [lockMessage, setLockMessage] = useState(
    'Uygulamayı kullanmaya devam etmek için lisansınızı doğrulayın.',
  );
  const [unlockNonce, setUnlockNonce] = useState(0);

  const [showKeyForm, setShowKeyForm] = useState(false);
  const [expectedKey, setExpectedKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [demoInfo, setDemoInfo] = useState<LicenseDemoFeature | null>(null);
  const [demoDismissed, setDemoDismissed] = useState(false);

  useEffect(() => {
    const unsubInvalid = subscribeLicenseInvalid((event) => {
      setLocked(true);
      setStatus(event.details ?? null);
      setLockMessage(
        event.message || 'Uygulamayı kullanmaya devam etmek için lisansınızı doğrulayın.',
      );
      setShowKeyForm(false);
      setError(null);
    });
    const unsubDemo = subscribeLicenseDemo((demo) => {
      setDemoInfo(demo.active ? demo : null);
      if (!demo.active) setDemoDismissed(false);
    });
    return () => {
      unsubInvalid();
      unsubDemo();
    };
  }, []);

  if (!locked) {
    if (demoInfo?.active && !demoDismissed) {
      const demoLabel =
        demoInfo.remainingDays !== null
          ? `Demo Lisans — ${demoInfo.remainingDays} gün kaldı`
          : 'Demo Lisans';
      return (
        <Fragment key={unlockNonce}>
          <div
            role="status"
            className="flex items-center justify-between gap-3 border-b border-warning/30 bg-warning-soft px-4 py-2 text-xs font-semibold text-warning sm:text-sm"
          >
            <span className="flex items-center gap-2">
              <Clock className="size-4 shrink-0" aria-hidden="true" />
              <span>{demoLabel}</span>
            </span>
            <button
              type="button"
              aria-label="Demo bildirimini kapat"
              onClick={() => setDemoDismissed(true)}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-surface-muted"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
          {children}
        </Fragment>
      );
    }
    return <Fragment key={unlockNonce}>{children}</Fragment>;
  }

  const reason: LicenseStatusReason = status?.reason ?? 'NO_ACTIVE_LICENSE';
  const visual = REASON_VISUALS[reason] ?? REASON_VISUALS.NO_ACTIVE_LICENSE;
  const Icon = visual.icon;
  const keyFormVisible = visual.keyMode === 'direct' || (visual.keyMode === 'optional' && showKeyForm);

  const infoItems = status
    ? [
        status.companyName ? ['Firma', status.companyName] : null,
        [status.productName, status.packageName].filter(Boolean).length
          ? ['Ürün / Paket', [status.productName, status.packageName].filter(Boolean).join(' · ')]
          : null,
        status.domain ? ['Alan Adı', status.domain] : null,
        status.startsAt ? ['Başlangıç', formatYmd(status.startsAt)] : null,
        status.unlimited
          ? ['Bitiş', 'Süresiz']
          : status.expiresAt
            ? ['Bitiş', formatYmd(status.expiresAt)]
            : null,
      ].filter((item): item is [string, string] => item !== null)
    : [];

  const handleCheckStatus = async () => {
    if (checking || busy) return;
    setChecking(true);
    setError(null);
    try {
      const next = await licenseService.getPublicLicense(true);
      if (next.valid) {
        setLocked(false);
        setStatus(null);
        setShowKeyForm(false);
        setUnlockNonce((n) => n + 1);
        return;
      }
      setStatus(next);
      setLockMessage(next.message);
      setShowKeyForm(false);
    } catch (err) {
      setError(dataError(err));
    } finally {
      setChecking(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || checking) return;
    setBusy(true);
    setError(null);
    try {
      await licenseService.activateLicense({ expectedKey });
      setLocked(false);
      setStatus(null);
      setShowKeyForm(false);
      setUnlockNonce((n) => n + 1);
    } catch (err) {
      setError(dataError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface px-4 py-8 text-ink">
      <section
        aria-label="Lisans Aktivasyonu"
        className="w-full max-w-lg rounded-3xl border border-line bg-surface-raised p-6 shadow-card sm:p-8"
      >
        <div className="mb-5 flex items-start gap-3">
          <div
            className={`flex size-12 shrink-0 items-center justify-center rounded-2xl ${visual.iconClass}`}
          >
            <Icon className="size-6" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-extrabold text-ink">{visual.title}</h1>
              <span
                className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${visual.badgeClass}`}
              >
                {visual.badge}
              </span>
            </div>
            <p className="mt-1.5 text-sm leading-relaxed text-ink-muted">{lockMessage}</p>
          </div>
        </div>

        {reason === 'NOT_STARTED' && status?.startsAt && (
          <div className="mb-5 rounded-2xl border border-info/30 bg-info-soft px-4 py-3 text-sm font-semibold text-info">
            Lisans başlangıç tarihi: {formatYmd(status.startsAt)}
          </div>
        )}

        {infoItems.length > 0 && (
          <dl className="mb-5 grid gap-2.5 rounded-2xl border border-line bg-surface p-4 sm:grid-cols-2">
            {infoItems.map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-xs font-semibold text-ink-muted">{label}</dt>
                <dd className="mt-0.5 truncate text-sm font-bold text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        )}

        {error && (
          <div className="mb-4">
            <Alert tone="error">{error}</Alert>
          </div>
        )}

        {keyFormVisible ? (
          <form className="flex flex-col gap-4" onSubmit={(e) => void handleSubmit(e)}>
            <TextField
              label="Lisans Anahtarı *"
              type="text"
              autoComplete="off"
              required
              disabled={busy || checking}
              value={expectedKey}
              onChange={(e) => setExpectedKey(e.target.value)}
            />
            <Button
              flow={false}
              type="submit"
              loading={busy}
              loadingLabel="Doğrulanıyor…"
              disabled={checking}
            >
              Doğrula ve Aktif Et
            </Button>
            {visual.keyMode === 'optional' && (
              <button
                type="button"
                disabled={busy || checking}
                onClick={() => {
                  setShowKeyForm(false);
                  setError(null);
                }}
                className="self-center text-xs font-semibold text-ink-muted underline-offset-4 hover:text-ink hover:underline"
              >
                Vazgeç
              </button>
            )}
          </form>
        ) : (
          <div className="flex flex-col gap-3">
            <Button
              flow={false}
              type="button"
              loading={checking}
              loadingLabel="Kontrol Ediliyor…"
              leadingIcon={<RefreshCw className="size-4" aria-hidden="true" />}
              onClick={() => void handleCheckStatus()}
            >
              Durumu Kontrol Et
            </Button>
            {visual.keyMode === 'optional' && (
              <button
                type="button"
                disabled={checking || busy}
                onClick={() => {
                  setShowKeyForm(true);
                  setError(null);
                }}
                className="self-center pt-1 text-xs font-semibold text-ink-muted underline-offset-4 hover:text-ink hover:underline"
              >
                Farklı bir lisans anahtarı gir
              </button>
            )}
          </div>
        )}
      </section>
    </main>
  );
}
