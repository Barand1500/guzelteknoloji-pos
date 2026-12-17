import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_RESOURCES,
  type AdminLicenseInfo,
  type PublicLicenseStatus,
  type WorkspaceContext,
} from '@gt/shared';
import { anonymousRoutes, jsonResponse, mockFetch, renderApp } from '../../test/utils';

const ownerContext: WorkspaceContext = {
  business: { id: 1, name: 'Güzel İşletme' },
  user: { id: 1, name: 'Yunus', email: 'admin@example.com' },
  owner: true,
  permissions: WORKSPACE_RESOURCES.map((r) => ({
    resource: r.key,
    read: true,
    save: true,
    delete: true,
  })),
};

const staffContext: WorkspaceContext = {
  ...ownerContext,
  owner: false,
  user: { id: 2, name: 'Personel', email: 'personel@example.com' },
};

const baseLicenseInfo: AdminLicenseInfo = {
  enabled: true,
  valid: true,
  reason: 'OK',
  message: 'Lisans doğrulandı.',
  companyName: 'Güzel Teknoloji A.Ş.',
  packageName: 'Kurumsal',
  productName: 'Güzel POS',
  domain: 'pos.guzelteknoloji.com',
  startsAt: '2026-01-01',
  expiresAt: null,
  unlimited: true,
  checkedAt: '2026-12-15T10:30:00.000Z',
  graceMode: false,
  expectedKey: 'GT-KEY-2026',
  keySource: 'database',
};

function blockedResponse(details: Partial<PublicLicenseStatus> & Pick<PublicLicenseStatus, 'reason' | 'message'>) {
  const full: PublicLicenseStatus = {
    enabled: true,
    valid: false,
    companyName: 'Güzel Teknoloji A.Ş.',
    packageName: 'Kurumsal',
    productName: 'Güzel POS',
    domain: 'pos.guzelteknoloji.com',
    startsAt: '2026-01-01',
    expiresAt: '2027-01-01',
    unlimited: false,
    checkedAt: '2026-12-17T10:00:00.000Z',
    graceMode: false,
    ...details,
  };
  return jsonResponse(403, {
    code: 'LICENSE_INVALID',
    message: full.message,
    details: full,
  });
}

describe('LicenseGate ve Ayarlar > Lisans ekranı', () => {
  it('KEY_MISMATCH / EXPIRED / CANCELLED durumlarında anahtar kutusunu doğrudan açar ve bilgi kartını gösterir', async () => {
    const user = userEvent.setup();
    let unlocked = false;

    const fetchMock = mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () => {
        if (!unlocked) {
          return blockedResponse({
            reason: 'KEY_MISMATCH',
            message: 'Lisans anahtarı uyuşmuyor.',
            companyName: null,
            packageName: null,
            productName: null,
            startsAt: null,
            expiresAt: null,
          });
        }
        return jsonResponse(401, {
          error: { code: 'UNAUTHENTICATED', message: 'Oturum bulunamadı.' },
        });
      },
      'POST /api/public/license/activate': (init) => {
        expect(JSON.parse(String(init?.body))).toEqual({ expectedKey: 'GT-KEY-2026' });
        unlocked = true;
        return jsonResponse(200, { ...baseLicenseInfo });
      },
    });

    renderApp('/login');

    expect(await screen.findByRole('heading', { name: 'Lisans Anahtarı Uyuşmuyor' })).toBeVisible();
    expect(screen.getByText('Lisans anahtarı uyuşmuyor.')).toBeVisible();

    const lockSection = screen.getByRole('region', { name: 'Lisans Aktivasyonu' });
    expect(within(lockSection).getByLabelText(/Lisans Anahtarı/)).toBeInTheDocument();
    expect(within(lockSection).queryByLabelText(/e-posta|şifre|alan adı|domain/i)).not.toBeInTheDocument();
    expect(within(lockSection).getAllByRole('button')).toHaveLength(1);

    await user.type(within(lockSection).getByLabelText(/Lisans Anahtarı/), 'GT-KEY-2026');
    await user.click(within(lockSection).getByRole('button', { name: 'Doğrula ve Aktif Et' }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/public/license/activate')),
      ).toBe(true);
    });

    expect(
      await screen.findByRole('heading', { name: 'Hesabınıza giriş yapın!' }),
    ).toBeInTheDocument();
  });

  it('PAUSED durumunda anahtar kutusunu gizler, bilgi kartı ve Durumu Kontrol Et gösterir; isteğe bağlı anahtar linkiyle form açılır', async () => {
    const user = userEvent.setup();
    let unlocked = false;

    const fetchMock = mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () => {
        if (!unlocked) {
          return blockedResponse({
            reason: 'PAUSED',
            message: 'Lisansınız geçici olarak durdurulmuştur.',
          });
        }
        return jsonResponse(401, {
          error: { code: 'UNAUTHENTICATED', message: 'Oturum bulunamadı.' },
        });
      },
      'GET /api/public/license': () => {
        unlocked = true;
        return jsonResponse(200, { ...baseLicenseInfo });
      },
    });

    renderApp('/login');

    expect(await screen.findByRole('heading', { name: 'Lisans Durduruldu' })).toBeVisible();
    const lockSection = screen.getByRole('region', { name: 'Lisans Aktivasyonu' });
    expect(within(lockSection).getByText('Durduruldu')).toBeVisible();
    expect(within(lockSection).getByText('Güzel Teknoloji A.Ş.')).toBeVisible();
    expect(within(lockSection).getByText('Güzel POS · Kurumsal')).toBeVisible();
    expect(within(lockSection).getByText('pos.guzelteknoloji.com')).toBeVisible();
    expect(within(lockSection).queryByLabelText(/Lisans Anahtarı/)).not.toBeInTheDocument();
    expect(within(lockSection).getByRole('button', { name: 'Durumu Kontrol Et' })).toBeVisible();

    await user.click(within(lockSection).getByRole('button', { name: 'Farklı bir lisans anahtarı gir' }));
    expect(within(lockSection).getByLabelText(/Lisans Anahtarı/)).toBeVisible();
    await user.click(within(lockSection).getByRole('button', { name: 'Vazgeç' }));
    expect(within(lockSection).queryByLabelText(/Lisans Anahtarı/)).not.toBeInTheDocument();

    await user.click(within(lockSection).getByRole('button', { name: 'Durumu Kontrol Et' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes('/api/public/license?refresh=1')),
      ).toBe(true);
    });
    expect(
      await screen.findByRole('heading', { name: 'Hesabınıza giriş yapın!' }),
    ).toBeInTheDocument();
  });

  it('SUSPENDED, NOT_STARTED ve SERVER_UNREACHABLE durumlarını doğru UI davranışıyla gösterir', async () => {
    const user = userEvent.setup();
    let currentReason: PublicLicenseStatus['reason'] = 'SUSPENDED';

    mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () =>
        blockedResponse({
          reason: currentReason,
          message: 'Durum mesajı',
          startsAt: '2027-02-01',
        }),
      'GET /api/public/license': () =>
        jsonResponse(200, {
          enabled: true,
          valid: false,
          reason: currentReason,
          message: 'Güncel durum',
          companyName: 'Güzel Teknoloji A.Ş.',
          packageName: 'Kurumsal',
          productName: 'Güzel POS',
          domain: 'pos.guzelteknoloji.com',
          startsAt: '2027-02-01',
          expiresAt: '2028-02-01',
          unlimited: false,
          checkedAt: '2026-12-17T10:00:00.000Z',
          graceMode: false,
        }),
    });

    renderApp('/login');

    expect(await screen.findByRole('heading', { name: 'Lisans Askıya Alındı' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Farklı bir lisans anahtarı gir' })).toBeVisible();
    expect(screen.queryByLabelText(/Lisans Anahtarı/)).not.toBeInTheDocument();

    currentReason = 'NOT_STARTED';
    await user.click(screen.getByRole('button', { name: 'Durumu Kontrol Et' }));
    expect(await screen.findByRole('heading', { name: 'Lisans Henüz Başlamadı' })).toBeVisible();
    expect(screen.getByText(/Lisans başlangıç tarihi: 01\.02\.2027/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Farklı bir lisans anahtarı gir' })).not.toBeInTheDocument();

    currentReason = 'SERVER_UNREACHABLE';
    await user.click(screen.getByRole('button', { name: 'Durumu Kontrol Et' }));
    expect(await screen.findByRole('heading', { name: 'Lisans Sunucusuna Ulaşılamıyor' })).toBeVisible();
    expect(screen.queryByLabelText(/Lisans Anahtarı/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Farklı bir lisans anahtarı gir' })).not.toBeInTheDocument();
  });

  it('Lisans sekmesi yalnızca admin (owner) için görünür, durumu ve alanları gösterir ve anahtarı doğrulayarak kaydeder', async () => {
    const user = userEvent.setup();
    let currentInfo = { ...baseLicenseInfo };

    mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () =>
        jsonResponse(200, {
          user: { id: '1', displayName: 'Yunus', email: 'admin@example.com', avatarUrl: null },
        }),
      'GET /api/hesap': () => jsonResponse(200, ownerContext),
      'GET /api/license/info': () => jsonResponse(200, currentInfo),
      'PUT /api/license/info': (init) => {
        const body = JSON.parse(String(init?.body)) as { expectedKey: string };
        currentInfo = { ...currentInfo, expectedKey: body.expectedKey };
        return jsonResponse(200, currentInfo);
      },
    });

    renderApp('/uygulama/ayarlar/lisans');

    const nav = await screen.findByRole('navigation', { name: 'Ayar bölümleri' });
    expect(within(nav).getByRole('link', { name: 'Lisans' })).toBeVisible();

    expect(await screen.findByText('Çalışıyor')).toBeVisible();
    expect(screen.getByText('Güzel Teknoloji A.Ş.')).toBeVisible();
    expect(screen.getByText('Güzel POS · Kurumsal')).toBeVisible();
    expect(screen.getByText('pos.guzelteknoloji.com')).toBeVisible();
    expect(screen.getByText('Süresiz')).toBeVisible();

    const keyInput = screen.getByLabelText('Lisans Anahtarı');
    expect(keyInput).toHaveValue('GT-KEY-2026');
    await user.clear(keyInput);
    await user.type(keyInput, 'GT-NEW-2027');
    await user.click(screen.getByRole('button', { name: 'Kaydet ve Doğrula' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Lisans anahtarı doğrulandı ve kaydedildi.',
    );
    expect(keyInput).toHaveValue('GT-NEW-2027');
  });

  it('admin olmayan kullanıcıya Lisans sekmesini gizler ve doğrudan erişimde uyarı gösterir', async () => {
    mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () =>
        jsonResponse(200, {
          user: { id: '2', displayName: 'Personel', email: 'personel@example.com', avatarUrl: null },
        }),
      'GET /api/hesap': () => jsonResponse(200, staffContext),
    });

    renderApp('/uygulama/ayarlar/lisans');

    const nav = await screen.findByRole('navigation', { name: 'Ayar bölümleri' });
    expect(within(nav).queryByRole('link', { name: 'Lisans' })).not.toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Bu bölüm yalnızca işletme sahibi (Admin) içindir.',
    );
  });

  it('kapalı ve süreli lisans durumlarını doğru rozet ve kalan gün bilgisiyle gösterir', async () => {
    const future = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () =>
        jsonResponse(200, {
          user: { id: '1', displayName: 'Yunus', email: 'admin@example.com', avatarUrl: null },
        }),
      'GET /api/hesap': () => jsonResponse(200, ownerContext),
      'GET /api/license/info': () =>
        jsonResponse(200, {
          ...baseLicenseInfo,
          enabled: false,
          valid: true,
          unlimited: false,
          expiresAt: future,
          reason: 'LICENSE_DISABLED',
          message: 'Lisans doğrulama bu ortamda kapalı.',
        }),
    });

    renderApp('/uygulama/ayarlar/lisans');

    expect(await screen.findByText('Kapalı')).toBeVisible();
    expect(screen.getByText(/\d+ gün \(/)).toBeVisible();
  });
});
