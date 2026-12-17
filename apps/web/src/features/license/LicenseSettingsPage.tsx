import type { AdminLicenseInfo, LicenseSecurityFeature } from '@gt/shared';
import { CheckCircle2, KeyRound, XCircle } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useLocation } from 'react-router';
import { Alert } from '../../components/ui/Alert';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/TextField';
import { dataError } from '../../lib/catalog-data';
import { SettingsTabs } from '../workspace/SettingsTabs';
import { useWorkspace } from '../workspace/workspace-context';
import { licenseService } from './license.service';

function formatYmd(ymd: string | null): string {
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

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (!Number.isFinite(parsed.getTime())) return '—';
  return new Intl.DateTimeFormat('tr-TR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

function formatRemaining(info: AdminLicenseInfo): string {
  if (info.unlimited) return 'Süresiz';
  if (!info.expiresAt) return '—';
  const todayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Istanbul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const startMs = Date.parse(`${todayStr}T00:00:00Z`);
  const endMs = Date.parse(`${info.expiresAt}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return formatYmd(info.expiresAt);
  const diffDays = Math.round((endMs - startMs) / 86_400_000);
  const dateLabel = formatYmd(info.expiresAt);
  if (diffDays < 0) return `Süresi doldu (${dateLabel})`;
  return `${diffDays} gün (${dateLabel})`;
}

function statusBadge(info: AdminLicenseInfo): { label: string; className: string } {
  if (!info.enabled) {
    return { label: 'Kapalı', className: 'bg-surface-muted text-ink-muted' };
  }
  if (info.valid) {
    return { label: 'Çalışıyor', className: 'bg-success-soft text-success' };
  }
  if (info.reason === 'PAUSED') {
    return { label: 'Durduruldu', className: 'bg-warning-soft text-warning' };
  }
  if (info.reason === 'SUSPENDED') {
    return { label: 'Askıya Alındı', className: 'bg-brand-50 text-brand-ink' };
  }
  if (info.reason === 'NOT_STARTED') {
    return { label: 'Henüz Başlamadı', className: 'bg-info-soft text-info' };
  }
  if (info.reason === 'CANCELLED') {
    return { label: 'İptal Edildi', className: 'bg-danger-soft text-danger' };
  }
  if (info.reason === 'EXPIRED') {
    return { label: 'Süresi Doldu', className: 'bg-danger-soft text-danger' };
  }
  if (info.reason === 'IP_NOT_ALLOWED') {
    return { label: 'IP Kısıtlı', className: 'bg-danger-soft text-danger' };
  }
  return { label: 'Geçersiz', className: 'bg-danger-soft text-danger' };
}

function securitySummary(sec: LicenseSecurityFeature): string {
  const parts: string[] = [];
  if (sec.ipRestriction) {
    parts.push(
      sec.allowedIps.length > 0 ? `IP Kısıtlama (${sec.allowedIps.length} IP)` : 'IP Kısıtlama',
    );
  }
  if (sec.onlineVerification) {
    parts.push(
      sec.verificationPeriodDays !== null
        ? `Çevrimiçi Doğrulama (${sec.verificationPeriodDays} gün)`
        : 'Çevrimiçi Doğrulama',
    );
  }
  if (sec.macCheck) parts.push('MAC Kontrolü');
  if (sec.maxDevices !== null) parts.push(`Maks. ${sec.maxDevices} Cihaz`);
  return parts.length > 0 ? parts.join(' · ') : 'Aktif';
}

export function LicenseSettingsPage() {
  const { pathname } = useLocation();
  const { data, loading: wsLoading, demo } = useWorkspace();
  const isOwner = Boolean(data?.owner);

  const [info, setInfo] = useState<AdminLicenseInfo | null>(null);
  const [expectedKey, setExpectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);

  const load = useCallback(async () => {
    if (demo || !isOwner) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const result = await licenseService.getAdminLicenseInfo();
      setInfo(result);
      setExpectedKey(result.expectedKey);
    } catch (err) {
      setLoadError(dataError(err));
    } finally {
      setLoading(false);
    }
  }, [demo, isOwner]);

  useEffect(() => {
    if (wsLoading) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (active) return load();
    });
    return () => {
      active = false;
    };
  }, [wsLoading, load]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setToast(null);
    try {
      const updated = await licenseService.updateAdminLicenseKey(expectedKey);
      setInfo(updated);
      setExpectedKey(updated.expectedKey);
      setToast({ tone: 'success', message: 'Lisans anahtarı doğrulandı ve kaydedildi.' });
    } catch (err) {
      setToast({ tone: 'error', message: dataError(err) });
    } finally {
      setBusy(false);
    }
  };

  const badge = info ? statusBadge(info) : null;

  return (
    <div className="flex w-full min-w-0 flex-col gap-4">
      <SettingsTabs pathname={pathname} />

      {demo ? (
        <Alert tone="info">Lisans yönetimi için kendi hesabınızla giriş yapın.</Alert>
      ) : !wsLoading && data && !data.owner ? (
        <Alert tone="error">Bu bölüm yalnızca işletme sahibi (Admin) içindir.</Alert>
      ) : loadError ? (
        <div className="space-y-3">
          <Alert tone="error">{loadError}</Alert>
          <Button flow={false} variant="outline" fullWidth={false} onClick={() => void load()}>
            Tekrar Dene
          </Button>
        </div>
      ) : loading || wsLoading ? (
        <p role="status" className="py-8 text-center text-ink-muted">
          Yükleniyor…
        </p>
      ) : info ? (
        <div className="flex min-w-0 flex-col gap-4">
          <section className="space-y-5 rounded-3xl border border-line bg-surface-raised p-4 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="flex size-11 items-center justify-center rounded-2xl bg-brand-50 text-brand-ink">
                  <KeyRound className="size-5" aria-hidden="true" />
                </div>
                <div>
                  <h2 className="text-xl font-extrabold text-ink">Lisans Durumu</h2>
                  <p className="text-sm text-ink-muted">{info.message}</p>
                </div>
              </div>
              {badge && (
                <span className={`rounded-full px-3.5 py-1 text-xs font-bold ${badge.className}`}>
                  {badge.label}
                </span>
              )}
            </div>

            {info.graceMode && (
              <Alert tone="info">
                Lisans sunucusuna geçici olarak ulaşılamadığı için tolerans süresi içinde son geçerli
                lisans kullanılıyor.
              </Alert>
            )}

            <dl className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {[
                ['Firma', info.companyName || '—'],
                [
                  'Ürün / Paket',
                  [info.productName, info.packageName].filter(Boolean).join(' · ') || '—',
                ],
                ['Lisanslı Alan Adı', info.domain || '—'],
                ['Başlangıç', formatYmd(info.startsAt)],
                ['Kalan Süre / Bitiş', formatRemaining(info)],
                ['Son Kontrol', formatDateTime(info.checkedAt)],
                ...(info.features?.maxUsers !== null && info.features?.maxUsers !== undefined
                  ? [
                      [
                        'Kullanıcı Limiti',
                        `${info.usage?.activeStaffCount ?? 0} / ${info.features.maxUsers}`,
                      ] as const,
                    ]
                  : []),
                ...(info.features?.demo?.active
                  ? [
                      [
                        'Lisans Türü',
                        info.features.demo.remainingDays !== null
                          ? `Demo · ${info.features.demo.remainingDays} gün kaldı`
                          : 'Demo',
                      ] as const,
                    ]
                  : []),
                ...(info.features?.security?.enabled
                  ? [['Güvenlik Politikası', securitySummary(info.features.security)] as const]
                  : []),
              ].map(([label, value]) => (
                <div
                  key={label}
                  className="rounded-2xl border border-line bg-surface px-4 py-3"
                >
                  <dt className="text-xs font-semibold text-ink-muted">{label}</dt>
                  <dd className="mt-1 truncate text-sm font-bold text-ink">{value}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="rounded-3xl border border-line bg-surface-raised p-4 sm:p-6">
            <form
              className="flex flex-col gap-4 sm:flex-row sm:items-end"
              onSubmit={(e) => void handleSave(e)}
            >
              <div className="min-w-0 flex-1">
                <TextField
                  label="Lisans Anahtarı"
                  type="text"
                  autoComplete="off"
                  required
                  disabled={busy}
                  value={expectedKey}
                  onChange={(e) => setExpectedKey(e.target.value)}
                />
              </div>
              <Button
                flow={false}
                type="submit"
                fullWidth={false}
                loading={busy}
                loadingLabel="Doğrulanıyor…"
                className="shrink-0"
              >
                Kaydet ve Doğrula
              </Button>
            </form>
          </section>
        </div>
      ) : null}

      {toast && (
        <div className="pointer-events-none fixed inset-x-0 bottom-[calc(6.75rem+env(safe-area-inset-bottom))] z-50 flex justify-center px-4 md:bottom-28">
          <div
            role={toast.tone === 'error' ? 'alert' : 'status'}
            aria-live="polite"
            className={`pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-2xl border px-4 py-3 text-sm font-semibold shadow-card ${
              toast.tone === 'error'
                ? 'border-danger/30 bg-danger-soft text-danger'
                : 'border-success/30 bg-success-soft text-success'
            }`}
          >
            {toast.tone === 'error' ? (
              <XCircle className="size-5 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="size-5 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1">{toast.message}</span>
          </div>
        </div>
      )}
    </div>
  );
}
