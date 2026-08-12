import { expect, test, type Page } from '@playwright/test';

const personas = [
  {
    id: 'user-1', slug: 'user1', role: 'user', name: '김민수', businessCode: null,
    personal: '0x0000000000000000000000000000000000000001',
    gov: '0x0000000000000000000000000000000000000011',
  },
  {
    id: 'merchant-1', slug: 'merchant1', role: 'merchant', name: '동네슈퍼', businessCode: 5100,
    personal: '0x0000000000000000000000000000000000000002',
    gov: '0x0000000000000000000000000000000000000012',
  },
  {
    id: 'admin-1', slug: 'admin', role: 'admin', name: '운영자', businessCode: null,
    personal: '0x0000000000000000000000000000000000000003',
    gov: '0x0000000000000000000000000000000000000013',
  },
];

async function mockPublicApi(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/health')) {
      await route.fulfill({ json: { ok: true, chainId: 420120181, block: '42', privacyAdapter: 'mock' } });
      return;
    }
    if (path.endsWith('/personas')) {
      await route.fulfill({ json: personas });
      return;
    }
    if (path.endsWith('/auth/login')) {
      await route.fulfill({
        json: { token: 'test-admin-token', actor: { actorId: 'admin-1', role: 'admin', displayName: '운영자' } },
      });
      return;
    }
    if (path.endsWith('/me')) {
      await route.fulfill({
        json: {
          ...personas[2], displayName: personas[2]!.name,
          regionCode: null, status: 'active', explorer: { personal: null, gov: null },
        },
      });
      return;
    }
    if (path.endsWith('/admin/metrics')) {
      await route.fulfill({
        json: {
          collateral: { exchangeMkrw: '0', lctTotalSupply: '0', delta: '0', ok: true },
          pool: { holdings: '0', totalShielded: '0', delta: '0', ok: true },
          subsidy: { available: '0', pulledTotal: '0' }, volume: {}, latency: {}, gas: [],
        },
      });
      return;
    }
    if (path.endsWith('/admin/snapshot')) {
      await route.fulfill({ json: [] });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'not found' } } });
  });
}

test.beforeEach(async ({ page }) => {
  await mockPublicApi(page);
});

test('landing exposes all three application roles and chain readiness', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /장부 하나/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /사용자 앱/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /가맹점 앱/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /운영자 콘솔/ })).toBeVisible();
  await expect(page.getByText(/420120181 · block 42/)).toBeVisible();
});

test('user, merchant, and admin routes render their correct persona boundary', async ({ page }) => {
  await page.goto('/user');
  await expect(page.getByRole('heading', { name: '로그인' })).toBeVisible();
  await expect(page.getByText('김민수')).toBeVisible();
  await expect(page.getByText('동네슈퍼')).toHaveCount(0);
  await expect(page.locator('.phone-viewport')).toBeVisible();
  await expect(page.locator('.phone, .phone__notch, .statusbar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);

  await page.goto('/merchant');
  await expect(page.getByRole('heading', { name: '가맹점 로그인' })).toBeVisible();
  await expect(page.getByText('동네슈퍼')).toBeVisible();
  await expect(page.getByText('김민수')).toHaveCount(0);
  await expect(page.locator('.phone-viewport')).toBeVisible();
  await expect(page.locator('.phone, .phone__notch, .statusbar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);

  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '운영자 콘솔' })).toBeVisible();
  await expect(page.getByText('운영자', { exact: true })).toBeVisible();
  await expect(page.locator('.console-viewport')).toBeVisible();
  await expect(page.locator('.browser, .browser__bar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);
});

test('product viewports keep their device bounds without rendering device chrome', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.goto('/user');
  const phone = await page.locator('.phone-viewport').boundingBox();
  expect(phone).not.toBeNull();
  expect(phone!.width).toBeLessThanOrEqual(390);
  expect(phone!.height).toBeLessThanOrEqual(780);

  await page.goto('/admin');
  const consoleViewport = await page.locator('.console-viewport').boundingBox();
  expect(consoleViewport).not.toBeNull();
  expect(consoleViewport!.width).toBeLessThanOrEqual(1200);
});

test('admin exposes a dedicated readable Korean live backend log page', async ({ page }) => {
  await page.route('**/api/admin/activity-feed', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `event: activity\ndata: ${JSON.stringify({
        id: '1',
        at: '2026-08-12T14:30:00.000Z',
        level: 'info',
        source: 'privacy-boost',
        message: '은닉 예치 완료 · 풀 잔액 대사 일치',
        details: { operation: 'charge:test:shield', amount: '100000' },
      })}\n\n`,
    });
  });

  await page.goto('/admin');
  await page.getByRole('button', { name: /운영자/ }).click();
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
  await page.getByRole('button', { name: '실시간 로그' }).first().click();

  await expect(page.getByRole('heading', { name: '실시간 로그' })).toBeVisible();
  await expect(page.getByText('은닉 예치 완료 · 풀 잔액 대사 일치')).toBeVisible();
  await expect(page.getByRole('log').getByText('프라이버시 부스트', { exact: true })).toBeVisible();
  await expect(page.getByText(/키, 인증 헤더, 복구 문구/)).toBeVisible();
  await expect(page.getByText('정보', { exact: true })).toBeVisible();
  await expect(page.getByText(/작업=charge:test:shield/)).toBeVisible();
});
