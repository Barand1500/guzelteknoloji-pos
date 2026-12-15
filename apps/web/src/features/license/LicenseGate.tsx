import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound } from 'lucide-react';
import { Alert } from '../../components/ui/Alert';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/TextField';
import { dataError } from '../../lib/catalog-data';
import { subscribeLicenseInvalid } from '../../lib/http';
import { licenseService } from './license.service';

/**
 * Tüm uygulamayı sarar: herhangi bir API isteği 403 `LICENSE_INVALID` döndüğünde
 * anında lisans aktivasyon kilit ekranını gösterir.
 */
export function LicenseGate({ children }: { children: ReactNode }) {
  const [locked, setLocked] = useState(false);
  const [lockMessage, setLockMessage] = useState(
    'Uygulamayı kullanmaya devam etmek için lisansınızı doğrulayın.',
  );
  const [unlockNonce, setUnlockNonce] = useState(0);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [expectedKey, setExpectedKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return subscribeLicenseInvalid((event) => {
      setLocked(true);
      setLockMessage(
        event.message || 'Uygulamayı kullanmaya devam etmek için lisansınızı doğrulayın.',
      );
      setError(null);
    });
  }, []);

  if (!locked) {
    return <Fragment key={unlockNonce}>{children}</Fragment>;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await licenseService.activateLicense({ email, password, expectedKey });
      setPassword('');
      setLocked(false);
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
        className="w-full max-w-md rounded-3xl border border-line bg-surface-raised p-6 shadow-card sm:p-8"
      >
        <div className="mb-6 flex items-start gap-3">
          <div className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-brand-50 text-brand-ink">
            <KeyRound className="size-6" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold text-ink">Lisans Doğrulama Gerekli</h1>
            <p className="mt-1 text-sm text-ink-muted">{lockMessage}</p>
          </div>
        </div>

        <form className="flex flex-col gap-4" onSubmit={(e) => void handleSubmit(e)}>
          {error && <Alert tone="error">{error}</Alert>}
          <TextField
            label="Admin E-Posta"
            type="email"
            autoComplete="email"
            required
            disabled={busy}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <TextField
            label="Admin Şifre"
            type="password"
            autoComplete="current-password"
            required
            disabled={busy}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <TextField
            label="Lisans Anahtarı"
            type="text"
            autoComplete="off"
            required
            disabled={busy}
            value={expectedKey}
            onChange={(e) => setExpectedKey(e.target.value)}
          />
          <Button flow={false} type="submit" loading={busy} loadingLabel="Doğrulanıyor…">
            Doğrula ve Aktif Et
          </Button>
        </form>
      </section>
    </main>
  );
}
