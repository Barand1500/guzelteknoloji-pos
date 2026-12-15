import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WORKSPACE_RESOURCES, type AdminLicenseInfo, type WorkspaceContext } from '@gt/shared';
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

describe('LicenseGate ve Ayarlar > Lisans ekranı', () => {
  it('API 403 LICENSE_INVALID döndüğünde anında kilit ekranını açar ve aktivasyon sonrası uygulamayı geri yükler', async () => {
    const user = userEvent.setup();
    let unlocked = false;

    const fetchMock = mockFetch({
      ...anonymousRoutes,
      'GET /api/auth/me': () => {
        if (!unlocked) {
          return jsonResponse(403, {
            code: 'LICENSE_INVALID',
            message: 'Lisans anahtarı geçersiz.',
            details: {
              enabled: true,
              valid: false,
              reason: 'LICENSE_KEY_MISMATCH',
              message: 'Lisans anahtarı geçersiz.',
              companyName: null,
              packageName: null,
              productName: null,
              domain: 'pos.guzelteknoloji.com',
              startsAt: null,
              expiresAt: null,
              unlimited: false,
              checkedAt: '2026-12-15T10:00:00.000Z',
              graceMode: false,
            },
          });
        }
        return jsonResponse(401, {
          error: { code: 'UNAUTHENTICATED', message: 'Oturum bulunamadı.' },
        });
      },
      'POST /api/public/license/activate': () => {
        unlocked = true;
        return jsonResponse(200, {
          ...baseLicenseInfo,
        });
      },
    });

    renderApp('/login');

    expect(await screen.findByRole('heading', { name: 'Lisans Doğrulama Gerekli' })).toBeVisible();
    expect(screen.getByText('Lisans anahtarı geçersiz.')).toBeVisible();

    const lockSection = screen.getByRole('region', { name: 'Lisans Aktivasyonu' });
    // Kilit ekranında yalnızca 3 input (Admin E-Posta, Admin Şifre, Lisans Anahtarı) ve tek buton bulunur.
    expect(within(lockSection).getByLabelText('Admin E-Posta')).toBeInTheDocument();
    expect(within(lockSection).getByLabelText('Admin Şifre')).toBeInTheDocument();
    expect(within(lockSection).getByLabelText('Lisans Anahtarı')).toBeInTheDocument();
    expect(within(lockSection).queryByLabelText(/alan adı|domain/i)).not.toBeInTheDocument();
    expect(within(lockSection).getAllByRole('button')).toHaveLength(1);

    await user.type(within(lockSection).getByLabelText('Admin E-Posta'), 'admin@example.com');
    await user.type(within(lockSection).getByLabelText('Admin Şifre'), 'Gizli-Sifre-123');
    await user.type(within(lockSection).getByLabelText('Lisans Anahtarı'), 'GT-KEY-2026');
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
