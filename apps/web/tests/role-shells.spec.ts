import { expect, test, type Page } from '@playwright/test';

const personas = [
  {
    id: 'user-1',
    slug: 'user1',
    role: 'user',
    name: '김민수',
    businessCode: null,
    personal: '0x0000000000000000000000000000000000000001',
    gov: '0x0000000000000000000000000000000000000011',
  },
  {
    id: 'merchant-1',
    slug: 'merchant1',
    role: 'merchant',
    name: '동네슈퍼',
    businessCode: 5100,
    personal: '0x0000000000000000000000000000000000000002',
    gov: '0x0000000000000000000000000000000000000012',
  },
  {
    id: 'admin-1',
    slug: 'admin',
    role: 'admin',
    name: '운영자',
    businessCode: null,
    personal: '0x0000000000000000000000000000000000000003',
    gov: '0x0000000000000000000000000000000000000013',
  },
  // The personas the apps actually open as (DEFAULT_PERSONA in packages/ui/src/hooks.ts).
  // They sit after admin so the /auth/login fallback below still indexes it at [2].
  {
    id: 'user-2',
    slug: 'user2',
    role: 'user',
    name: '이서연',
    businessCode: null,
    personal: '0x0000000000000000000000000000000000000004',
    gov: '0x0000000000000000000000000000000000000014',
  },
  {
    id: 'merchant-2',
    slug: 'merchant2',
    role: 'merchant',
    name: '우리정육점',
    businessCode: 5200,
    personal: '0x0000000000000000000000000000000000000005',
    gov: '0x0000000000000000000000000000000000000015',
  },
];

/**
 * Merchant sales fixture. Showing that refunds come out of sales needs all
 * three cases: no refund, full refund, partial refund. Real sales are
 * 40,000 + 0 + 15,000 = 55,000원; without deducting refunds it reads 90,000원.
 *
 * `qrKind` is the payment medium — a QR the merchant priced (app) versus one
 * the customer priced (stand). The sales summary splits them, so keep at least
 * one of each.
 */
const merchantPayments = [
  {
    id: 'pay-1',
    amount: '40000',
    cancelledAmount: '0',
    pendingCancel: '0',
    qrKind: 'app',
    status: 'completed',
    userName: '김민수',
    merchantName: '동네슈퍼',
  },
  {
    id: 'pay-2',
    amount: '30000',
    cancelledAmount: '30000',
    pendingCancel: '0',
    qrKind: 'app',
    status: 'completed',
    userName: '이서연',
    merchantName: '동네슈퍼',
  },
  {
    id: 'pay-3',
    amount: '20000',
    cancelledAmount: '5000',
    pendingCancel: '0',
    qrKind: 'stand',
    status: 'completed',
    userName: '박지훈',
    merchantName: '동네슈퍼',
  },
];

/** Placed inside today, the same rows show under any period (today/week/month) */
const todayAt = (hour: number) => {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};

/** Records which persona the console signed itself in as */
const loginCalls: string[] = [];

const GATE_TOKEN = 'test-gate-token';

/**
 * One shielded transfer and one deposit — telling "what the auditor sees" from
 * "what is visible outside" needs two entries of differing exposure.
 *
 * The shielded transfer carries the notes that event spent. The pool spends
 * whole notes and returns the remainder, so a single 12,000원 payment is
 * recorded as spending a 50,000 note and taking 38,000 back. Those pieces are
 * not payments but the rest of the same transaction, so the API folds them into
 * parts (this is the exact shape seen in the deployed sandbox).
 */
const auditEntries = [
  {
    ref: '0xsend1',
    kind: 'send',
    from: '0x0000000000000000000000000000000000000011',
    fromName: '김민수',
    fromRole: 'user',
    to: '0x0000000000000000000000000000000000000012',
    toName: '동네슈퍼',
    toRole: 'merchant',
    amount: '12000',
    at: '2026-08-12T05:00:00.000Z',
    memo: null,
    tx: {
      hash: '0xaaaabbbbccccddddeeee1111222233334444555566667777888899990000aaaa',
      explorer: 'https://explorer.example/tx/0xaaaa',
    },
    parts: [
      {
        ref: '0xspent1',
        kind: 'send',
        from: '0x0000000000000000000000000000000000000011',
        fromName: '김민수',
        to: '0x0000000000000000000000000000000000000012',
        toName: '동네슈퍼',
        amount: '50000',
        at: '2026-08-12T05:00:00.000Z',
        memo: null,
      },
      {
        ref: '0xchange1',
        kind: 'send',
        from: '0x0000000000000000000000000000000000000011',
        fromName: '김민수',
        to: '0x0000000000000000000000000000000000000011',
        toName: '김민수',
        amount: '38000',
        at: '2026-08-12T05:00:00.000Z',
        memo: null,
      },
    ],
  },
  {
    // Deposits and withdrawals arrive with one party blank because it is the
    // pool — how the screen fills that slot is the point of these rows
    ref: '0xshield1',
    kind: 'shield',
    from: '0x0000000000000000000000000000000000000011',
    fromName: '김민수',
    fromRole: 'user',
    to: null,
    toName: null,
    toRole: null,
    amount: '50000',
    at: '2026-08-12T04:00:00.000Z',
    memo: null,
    tx: { hash: '0x9999888877776666555544', explorer: 'https://explorer.example/tx/0x9999' },
    parts: [],
  },
  {
    ref: '0xunshield1',
    kind: 'unshield',
    from: null,
    fromName: null,
    fromRole: null,
    to: '0x0000000000000000000000000000000000000012',
    toName: '동네슈퍼',
    toRole: 'merchant',
    amount: '7000',
    at: '2026-08-12T03:00:00.000Z',
    memo: null,
    tx: null,
    parts: [],
  },
];

/** Starts already past the demo gate (the gate itself has its own test) */
async function passGate(page: Page) {
  await page.addInitScript(
    ([token, username]) => {
      localStorage.setItem('chak.gate.token', token!);
      localStorage.setItem('chak.gate.user', username!);
    },
    [GATE_TOKEN, 'demo-tester'],
  );
}

async function mockPublicApi(page: Page) {
  // Track which persona signed in — the merchant screens only open if /me
  // returns someone matching the role
  let signedIn = personas[2]!;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = route.request().headers();

    // Gate: the server turns tokenless requests away with a 401
    if (
      !path.endsWith('/health') &&
      !path.includes('/auth/signin') &&
      headers['x-chak-gate'] !== GATE_TOKEN
    ) {
      await route.fulfill({
        status: 401,
        json: { error: { code: 'AUTH_REQUIRED', message: '데모 계정으로 로그인해 주세요' } },
      });
      return;
    }
    // Only pre-issued accounts get through — the server has no sign-up path
    if (path.endsWith('/auth/signin')) {
      const sent = route.request().postDataJSON();
      if (sent.username !== 'demo-tester' || sent.password !== 'demo-password') {
        await route.fulfill({
          status: 401,
          json: {
            error: { code: 'AUTH_INVALID', message: '아이디 또는 비밀번호가 올바르지 않습니다' },
          },
        });
        return;
      }
      await route.fulfill({ json: { token: GATE_TOKEN, user: { username: sent.username } } });
      return;
    }
    if (path.endsWith('/auth/session')) {
      await route.fulfill({ json: { username: 'demo-tester' } });
      return;
    }
    // Audit log: an admin session is enough (no separate auditor auth)
    if (path.includes('/admin/audit')) {
      await route.fulfill({ json: path.endsWith('/reads') ? [] : auditEntries });
      return;
    }
    if (path.endsWith('/health')) {
      await route.fulfill({
        json: { ok: true, chainId: 420120181, block: '42', privacyAdapter: 'mock' },
      });
      return;
    }
    if (path.endsWith('/personas')) {
      await route.fulfill({ json: personas });
      return;
    }
    if (path.endsWith('/auth/login')) {
      const { personaId } = route.request().postDataJSON();
      loginCalls.push(personaId);
      signedIn = personas.find((p) => p.id === personaId || p.slug === personaId) ?? personas[2]!;
      await route.fulfill({
        json: {
          token: `test-${signedIn.role}-token`,
          actor: { actorId: signedIn.id, role: signedIn.role, displayName: signedIn.name },
        },
      });
      return;
    }
    if (path.endsWith('/me')) {
      await route.fulfill({
        json: {
          ...signedIn,
          displayName: signedIn.name,
          regionCode: null,
          status: 'active',
          explorer: { personal: null, gov: null },
        },
      });
      return;
    }
    if (path.endsWith('/admin/metrics')) {
      await route.fulfill({
        json: {
          collateral: { exchangeMkrw: '0', lctTotalSupply: '0', delta: '0', ok: true },
          pool: { holdings: '0', totalShielded: '0', delta: '0', ok: true },
          subsidy: { available: '0', pulledTotal: '0' },
          volume: {},
          latency: {},
          gas: [],
        },
      });
      return;
    }
    if (path.endsWith('/merchant/summary')) {
      await route.fulfill({
        json: {
          unsettledLct: '55000',
          shieldedLct: '55000',
          settledMkrw: '0',
          payoutMkrw: '0',
          softHold: '0',
          redeemable: '55000',
          withdrawable: '0',
          payoutable: '55000',
          pendingApprovals: 0,
        },
      });
      return;
    }
    // Without an amount it returns a stand QR; with one, an expiring APP QR
    if (path.endsWith('/merchant/qr')) {
      const amount = new URL(route.request().url()).searchParams.get('amount');
      await route.fulfill({
        json: {
          payload: `chak://pay?d=${amount ?? 'static'}`,
          raw: {},
          nonce: amount ? 'nonce-1' : null,
          amount,
          expiresAt: amount ? new Date(Date.now() + 300_000).toISOString() : null,
        },
      });
      return;
    }
    if (path.endsWith('/merchant/refund-approvals')) {
      await route.fulfill({ json: [] });
      return;
    }
    if (path.endsWith('/me/history')) {
      await route.fulfill({
        json: {
          payments: merchantPayments.map((p, i) => ({ ...p, createdAt: todayAt(9 + i) })),
          charges: [],
          cancels: [],
          settlements: [],
        },
      });
      return;
    }
    await route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND', message: 'not found' } },
    });
  });
}

test.beforeEach(async ({ page }) => {
  await mockPublicApi(page);
  await passGate(page);
});

test('every route stays behind the demo gate until a whitelisted account signs in', async ({
  page,
}) => {
  // Clear the token the beforeEach planted — the state of a first-time visitor
  await page.addInitScript(() => localStorage.clear());

  for (const route of ['/', '/user', '/merchant', '/admin']) {
    await page.goto(route);
    await expect(page.getByRole('heading', { name: '로그인', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: /사용자 앱/ })).toHaveCount(0);
    await expect(page.locator('.phone-viewport, .console-viewport')).toHaveCount(0);
  }

  // No way to create an account on screen — only issued accounts get in
  await expect(page.getByRole('button', { name: '회원가입' })).toHaveCount(0);
  await expect(page.getByText('가입')).toHaveCount(0);

  await page.getByLabel('아이디').fill('demo-tester');
  await page.getByLabel('비밀번호').fill('nope-not-the-password');
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(page.getByText('아이디 또는 비밀번호가 올바르지 않습니다')).toBeVisible();
  await expect(page.getByRole('link', { name: /사용자 앱/ })).toHaveCount(0);

  await page.getByLabel('비밀번호').fill('demo-password');
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
});

test('landing offers the three roles without operational chrome', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: /사용자 앱/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /가맹점 앱/ })).toBeVisible();
  // The '나란히 보기' card's caption also contains '운영자 콘솔', so anchor the match
  await expect(page.getByRole('link', { name: /^운영자 콘솔/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /^나란히 보기/ })).toBeVisible();

  // The landing asks only "which app" — no marketing copy, no internal state
  await expect(page.locator('.landing__hero')).toHaveCount(0);
  await expect(page.getByText(/장부 하나/)).toHaveCount(0);
  await expect(page.getByText(/420120181/)).toHaveCount(0);
  await expect(page.getByText('프라이버시 어댑터')).toHaveCount(0);
  await expect(page.getByText('즉시 정산 (D+0)')).toHaveCount(0);
  await expect(page.locator('.role-emoji')).toHaveCount(0);
  // The top bar keeps just the product name (mark and subtitle removed)
  await expect(page.locator('.topbar .brand__name')).toHaveText('지역화폐 디지털화 PoC');
  await expect(page.locator('.topbar .brand__mark')).toHaveCount(0);
  await expect(page.locator('.brand__sub')).toHaveCount(0);
});

test('side-by-side stage embeds user and merchant, and toggles the console', async ({ page }) => {
  await page.goto('/stage');

  // The two apps ride in iframes — sharing one document, activeRole overwrites itself
  const phones = page.locator('iframe.stage-phone');
  await expect(phones).toHaveCount(2);
  await expect(phones.nth(0)).toHaveAttribute('src', '/user?embed=1');
  await expect(phones.nth(1)).toHaveAttribute('src', '/merchant?embed=1');
  await expect(phones.nth(0)).toHaveAttribute('allow', 'camera'); // QR scanning

  // The admin console is wide, so it starts collapsed
  await expect(page.locator('iframe.stage-console')).toHaveCount(0);
  await page.getByRole('button', { name: '운영자 콘솔 보기' }).click();
  await expect(page.locator('iframe.stage-console')).toHaveAttribute('src', '/admin?embed=1');
  await page.getByRole('button', { name: '운영자 콘솔 닫기' }).click();
  await expect(page.locator('iframe.stage-console')).toHaveCount(0);

  // Embedded apps hide buttons that leave themselves (the move stays in the frame)
  const user = page.frameLocator('iframe.stage-phone >> nth=0');
  await expect(user.getByText('보유금액')).toBeVisible();
  await expect(user.getByRole('button', { name: '앱 선택으로' })).toHaveCount(0);
});

test('each role app offers a way back to the role picker', async ({ page }) => {
  // With the login screen gone, the way out lives in 전체메뉴
  for (const route of ['/user', '/merchant']) {
    await page.goto(route);
    await page.getByRole('button', { name: '전체메뉴' }).first().click();
    await page.getByRole('button', { name: '앱 선택으로' }).click();
    await expect(page.getByRole('link', { name: /사용자 앱/ })).toBeVisible();
  }

  await page.goto('/admin');
  await page.getByRole('button', { name: '앱 선택으로' }).first().click();
  await expect(page.getByRole('link', { name: /사용자 앱/ })).toBeVisible();
});

test('user, merchant, and admin routes render their correct persona boundary', async ({ page }) => {
  await page.goto('/user');
  // Opens as the first user, with no picker
  await expect(page.getByText('보유금액')).toBeVisible();
  await expect(page.locator('.login')).toHaveCount(0);
  await expect(page.getByText('동네슈퍼')).toHaveCount(0);
  await expect(page.locator('.phone-viewport')).toBeVisible();
  await expect(page.locator('.phone, .phone__notch, .statusbar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);

  await page.goto('/merchant');
  await expect(page.locator('.chead .store-name')).toHaveText('우리정육점');
  await expect(page.locator('.login')).toHaveCount(0);
  // Customer names are masked
  await expect(page.getByText('김민수')).toHaveCount(0);
  await expect(page.locator('.phone-viewport')).toBeVisible();
  await expect(page.locator('.phone, .phone__notch, .statusbar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);

  await page.goto('/admin');
  // There is one admin persona, so it opens directly with no picker
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
  await expect(page.locator('.login')).toHaveCount(0);
  await expect(page.getByText('동네슈퍼', { exact: true })).toHaveCount(0);
  await expect(page.locator('.console-viewport')).toBeVisible();
  await expect(page.locator('.browser, .browser__bar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);
});

test('product viewports keep their device bounds without rendering device chrome', async ({
  page,
}) => {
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

test('merchant revenue excludes refunds, and refunded rows read as struck through', async ({
  page,
}) => {
  await page.goto('/merchant');

  // Total sales = 40,000 + (30,000 fully refunded → 0) + (20,000 less 5,000 → 15,000)
  await expect(page.locator('.home-top')).toContainText('55,000');
  await expect(page.locator('.home-top')).not.toContainText('90,000');

  // Customer names are masked — a merchant must tell rows apart, not identify people
  await expect(page.getByText('박*훈')).toBeVisible();
  await expect(page.getByText('박지훈')).toHaveCount(0);

  // Received list: a refunded row strikes through the original and loses the green (pos)
  const fullyRefunded = page.locator('.li', { hasText: '이*연' });
  await expect(fullyRefunded.locator('.li__amt .void')).toHaveText('+30,000원');
  await expect(fullyRefunded.locator('.li__amt .net')).toHaveCount(0);
  await expect(fullyRefunded.locator('.li__amt.pos')).toHaveCount(0);
  await expect(fullyRefunded.locator('.li__amt .void')).toHaveCSS(
    'text-decoration-line',
    'line-through',
  );

  // A partial refund strikes the original and stands the remainder beside it
  const partlyRefunded = page.locator('.li', { hasText: '박*훈' });
  await expect(partlyRefunded.locator('.li__amt .void')).toHaveText('+20,000원');
  await expect(partlyRefunded.locator('.li__amt .net')).toHaveText('+15,000원');

  // Rows without a refund are unchanged
  const untouched = page.locator('.li', { hasText: '김*수' });
  await expect(untouched.locator('.li__amt')).toHaveText('+40,000원');
  await expect(untouched.locator('.li__amt .void')).toHaveCount(0);

  // The sales screen's period total says the same number
  await page.getByRole('button', { name: '매출내역보기' }).click();
  await expect(page.locator('.sumrow.head')).toContainText('해당 기간 내 매출');
  await expect(page.locator('.sumrow.head')).toContainText('55,000원');
});

test('sales summary splits by QR medium and drills down to a receipt', async ({ page }) => {
  await page.goto('/merchant');
  await page.getByRole('button', { name: '매출내역보기' }).click();

  // "Which QR brought in how much" comes before dumping 100 rows at once
  const app = page.locator('.sumrow', { hasText: '가맹점 APP QR' });
  const stand = page.locator('.sumrow', { hasText: '가맹점 STAND QR' });
  await expect(app).toContainText('40,000원'); // 40,000 + the fully refunded 30,000 → 0
  await expect(stand).toContainText('15,000원'); // 20,000 less a 5,000 refund

  await stand.click();
  await expect(page.locator('.li', { hasText: '박*훈' })).toBeVisible();
  await expect(page.locator('.li', { hasText: '김*수' })).toHaveCount(0);

  // Detail covers the list as a sheet rather than pushing a new screen
  await page.locator('.li', { hasText: '박*훈' }).click();
  const sheet = page.getByRole('dialog', { name: '결제 상세' });
  await expect(sheet).toContainText('가맹점 STAND QR');
  await expect(sheet).toContainText('18,181원'); // taxable supply value of 20,000
  await expect(sheet).toContainText('1,819원'); // VAT
  await expect(sheet).toContainText('고객 상세정보는 가맹점에 표시되지 않습니다.');

  await sheet.getByRole('button', { name: '닫기' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

/**
 * Back walks the trail; only 홈으로 jumps.
 *
 * Every merchant back button used to name 홈 as its destination, so two screens
 * deep — 매출내역 → 매체별 상세, or anything opened from 전체메뉴 — a single press
 * threw the whole trail away.
 */
test('merchant back returns to the previous screen, not straight home', async ({ page }) => {
  await page.goto('/merchant');

  // Two deep, by way of 전체메뉴 rather than the home tiles
  await page.getByRole('button', { name: '전체메뉴' }).click();
  await page.getByRole('button', { name: '매출내역' }).click();
  await expect(page.getByRole('heading', { name: '매출내역' })).toBeVisible();
  await page.locator('.sumrow', { hasText: '가맹점 STAND QR' }).click();
  await expect(page.locator('.li', { hasText: '박*훈' })).toBeVisible();

  // …and back up it one screen at a time
  await page.getByRole('button', { name: '뒤로' }).click();
  await expect(page.locator('.sumrow', { hasText: '가맹점 APP QR' })).toBeVisible();
  await page.getByRole('button', { name: '뒤로' }).click();
  await expect(page.getByRole('heading', { name: '전체메뉴' })).toBeVisible();
  await page.getByRole('button', { name: '뒤로' }).click();
  await expect(page.getByRole('button', { name: '매출내역보기' })).toBeVisible();

  // 홈으로 still cuts the trail, and home is the root — pressing back from there
  // must not walk into the flow that was just left
  await page.getByRole('button', { name: '결제받기' }).first().click();
  await expect(page.getByRole('heading', { name: '스탠드 QR' })).toBeVisible();
  await page.getByRole('button', { name: '홈으로' }).click();
  await expect(page.getByRole('button', { name: '매출내역보기' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '스탠드 QR' })).toHaveCount(0);
});

test('taking a payment starts at the amount-free stand QR', async ({ page }) => {
  await page.goto('/merchant');
  await page.getByRole('button', { name: '결제받기' }).first().click();

  // The commonest thing at a counter — show the QR, the customer enters the amount
  await expect(page.getByRole('heading', { name: '스탠드 QR' })).toBeVisible();
  await expect(page.getByText('고객이 결제금액 입력')).toBeVisible();
  await expect(page.locator('.standqr').getByAltText('QR')).toBeVisible();
  // The manual's pager is gone: it could never act (there is only one stand QR),
  // and its left arrow drew the nav bar's back icon, so the screen the merchant
  // uses most carried two identical ‹ — one live, one dead
  await expect(page.locator('.sq-page')).toHaveCount(0);
  await expect(page.locator('.sq-arrow')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '이전 QR' })).toHaveCount(0);
  // The real back button is still there and still the only one
  await expect(page.getByRole('button', { name: '뒤로' })).toHaveCount(1);

  // The merchant-priced path takes one more step
  await page.getByRole('button', { name: 'APP 결제' }).click();
  await expect(page.getByRole('heading', { name: '결제하기' })).toBeVisible();
  await page.getByLabel('결제할 금액').fill('20000');

  // The VAT split must match the manual — 20,000 gives 18,181 + 1,819
  await expect(page.locator('.taxbox')).toContainText('18,181원');
  await expect(page.locator('.taxbox')).toContainText('1,819원');

  await page.getByRole('button', { name: '면세상품' }).click();
  await expect(page.locator('.taxbox')).toContainText('면세 공급가액');
  await expect(page.locator('.taxbox')).not.toContainText('부가세');

  await page.getByRole('button', { name: '결제 QR코드 생성' }).click();
  await expect(page.getByText('결제금액 20,000원')).toBeVisible();
});

/**
 * The camera must open exactly once per scan.
 *
 * The user app re-reads balance and history every 4s and re-renders each time.
 * Tying camera lifetime to the identity of the callback passed down from the
 * parent tore the stream down and reopened it on every poll, flickering the
 * screen and refocusing from scratch while the customer lined up the QR.
 */
test('the camera opens once and survives the app polling behind it', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__gumCalls = 0;
    const devices: any = navigator.mediaDevices ?? {};
    devices.getUserMedia = async () => {
      (window as any).__gumCalls++;
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 240;
      c.getContext('2d')!.fillRect(0, 0, c.width, c.height);
      return (c as any).captureStream(10);
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
  });

  await page.goto('/user');
  await page.getByRole('button', { name: 'QR 결제' }).click();
  await expect(page.locator('.scanner video')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__gumCalls)).toBe(1);

  // Scanning only — camera or a photo. Typing the payload by hand is gone: nobody
  // reads a chak://pay?d=… string off a counter, and it was the one way a payload
  // could reach the app without ever having been a QR code.
  await expect(page.getByRole('button', { name: /카메라/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /사진/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /직접 입력/ })).toHaveCount(0);
  await expect(page.getByPlaceholder('chak://pay?d=...')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '이 페이로드로 결제' })).toHaveCount(0);

  // Hold past two turns of the 4s poll — the time a customer takes to line up a QR
  await page.waitForTimeout(9000);
  expect(await page.evaluate(() => (window as any).__gumCalls)).toBe(1);
});

/**
 * 앱 안쪽은 시스템 테마와 무관하게 늘 라이트다. 그런데 문서 배경과 theme-color가
 * 다크를 따라가면 아이폰에서 흰 앱 아래로 까만 띠가 깔린다 — 사파리가 하단 툴바를
 * theme-color로 칠하고, 튕기는 여백에는 body 배경이 비치기 때문이다.
 * 반대로 역할 선택 화면(랜딩)은 원래대로 시스템 테마를 따라야 한다.
 */
test.describe('다크 모드 기기', () => {
  test.use({ colorScheme: 'dark' });

  const chrome = (page: Page) =>
    page.evaluate(() => ({
      body: getComputedStyle(document.body).backgroundColor,
      themeColors: [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(
        (m) => m.content,
      ),
    }));

  test('the app paints the document chrome in its own light color', async ({ page }) => {
    await page.goto('/user');
    await expect(page.locator('.tabbar')).toBeVisible();
    expect(await chrome(page)).toEqual({
      body: 'rgb(242, 244, 246)',
      themeColors: ['#F2F4F6', '#F2F4F6'],
    });

    await page.goto('/');
    await expect(page.getByRole('link', { name: /사용자 앱/ })).toBeVisible();
    expect(await chrome(page)).toEqual({
      body: 'rgb(11, 17, 27)',
      themeColors: ['#E7ECF2', '#0B111B'],
    });
  });
});

test('user and merchant apps open without choosing a persona', async ({ page }) => {
  loginCalls.length = 0;
  await page.goto('/user');
  await expect(page.getByText('보유금액')).toBeVisible();
  await expect(page.locator('.login')).toHaveCount(0);
  // '새 계정 만들기' belonged to that screen and went with it
  await expect(page.getByRole('button', { name: '새 계정 만들기' })).toHaveCount(0);
  expect(loginCalls).toEqual(['user2']);

  loginCalls.length = 0;
  await page.goto('/merchant');
  await expect(page.locator('.chead .store-name')).toHaveText('우리정육점');
  await expect(page.locator('.login')).toHaveCount(0);
  expect(loginCalls).toEqual(['merchant2']);
});

test('refund approval counts the settlement wallet, not just the voucher balance', async ({
  page,
}) => {
  // A payout has converted the vouchers to won and parked them in the settlement
  // wallet. Counting vouchers only dropped this line to 0, so the balance read as
  // empty although approval would have paid.
  await page.route('**/api/merchant/summary', async (route) => {
    await route.fulfill({
      json: {
        unsettledLct: '0',
        shieldedLct: '0',
        settledMkrw: '20000',
        payoutMkrw: '35000',
        softHold: '12000',
        redeemable: '0',
        withdrawable: '20000',
        payoutable: '8000',
        pendingApprovals: 1,
      },
    });
  });
  await page.route('**/api/merchant/refund-approvals', async (route) => {
    await route.fulfill({
      json: [
        {
          id: '11111111-2222-3333-4444-555555555555',
          amount: '12000',
          paymentAmount: '20000',
          userName: '김민수',
          reason: '단순 변심',
          requestedAt: todayAt(9),
          expiresAt: todayAt(10),
          status: 'pending_approval',
        },
      ],
    });
  });

  await page.goto('/merchant');
  await page.getByRole('button', { name: '환불승인' }).first().click();
  await page.getByText('김민수').first().click();

  const card = page.locator('.fieldcard', { hasText: '환불 가능 잔액' });
  await expect(card).toContainText('20,000원');
  await expect(card).toContainText('8,000원');
  // The old voucher-only label is gone — on home, '지갑 잔액' means vouchers alone
  await expect(page.getByText('현재 지갑 잔액')).toHaveCount(0);
  await expect(page.getByText(/지갑에서 즉시 차감/)).toBeVisible();

  // When it really is short, say so before the tap — approval succeeds but
  // queues for funds instead of finishing (the poll updates the screen itself)
  await page.route('**/api/merchant/summary', async (route) => {
    await route.fulfill({
      json: {
        unsettledLct: '0',
        shieldedLct: '0',
        settledMkrw: '0',
        payoutMkrw: '55000',
        softHold: '12000',
        redeemable: '0',
        withdrawable: '0',
        payoutable: '0',
        pendingApprovals: 1,
      },
    });
  });
  await expect(page.getByText(/매출이 들어오는 즉시/)).toBeVisible({ timeout: 8000 });
  await expect(page.getByText(/지갑에서 즉시 차감/)).toHaveCount(0);
});

test('admin console drops the budget page — the console only reads, it does not fund', async ({
  page,
}) => {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();

  // The budget-planning screen is gone entirely — the dashboard shows what is left
  await expect(page.getByRole('button', { name: '예산', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '할인 예산' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '예산 편성' })).toHaveCount(0);
  await expect(page.getByText('할인 예산 잔액')).toBeVisible();

  // Nor is there anywhere to edit the registry by hand — the controller governs,
  // the dashboard reports
  for (const gone of ['사용자 명부 — 실명확인(KYC)', '가맹점 명부', '계정 상태']) {
    await expect(page.getByText(gone)).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: '회원 · 가맹점' })).toHaveCount(0);
});

test('admin console signs itself in — there is no second door', async ({ page }) => {
  loginCalls.length = 0;
  await page.goto('/admin');

  // Someone already past the gate is not asked for a persona again
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '운영자 콘솔' })).toHaveCount(0);
  await expect(page.locator('.login')).toHaveCount(0);

  // It signed itself in as the single seeded admin (slug from scripts/seed.ts)
  expect(loginCalls).toEqual(['admin']);

  // With nothing to choose, signing out here means leaving the demo
  await page.getByRole('button', { name: '로그아웃' }).first().click();
  await expect(page.getByRole('heading', { name: '로그인', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('chak.gate.token'))).toBeNull();
});

test('audit log lists payments alone, in plaintext', async ({ page }) => {
  await page.goto('/admin');
  await page.getByRole('button', { name: '감사 로그' }).first().click();

  const send = page.locator('tbody tr', { hasText: '12,000' });

  // The auditor sees parties and amounts in plaintext
  await expect(send).toContainText('결제');
  await expect(send).toContainText('김민수');
  await expect(send).toContainText('동네슈퍼');
  await expect(send).toContainText('12,000원');

  // Transactions open in a real explorer — PB's internal id used to be drawn as a hash
  await expect(send.getByRole('link')).toHaveAttribute(
    'href',
    'https://explorer.example/tx/0xaaaa',
  );
  await expect(page.getByText(/pb:audit:/)).toHaveCount(0);

  // Copy that is gone
  await expect(page.getByText('감사 자체도 감사됩니다')).toHaveCount(0);
  await expect(page.getByText(/온체인 트랜잭션이 발생하지 않습니다/)).toHaveCount(0);
  await expect(page.getByText('바깥에서 보이는 것')).toHaveCount(0);
  await expect(page.getByText(/은닉 전송 \d+건은 감사자에게만/)).toHaveCount(0);
  await expect(page.getByText(/노트를 쪼갠 흔적/)).toHaveCount(0);

  // A payment is a transfer between two parties inside the pool. The charge and
  // the payout around it are money entering and leaving the pool, not payments —
  // the fixture holds one of each, and only the payment takes a row. The filters
  // that sorted by kind and exposure went with them: one had a single value
  // left, the other split the table into everything and nothing.
  await expect(page.locator('.audit-table tbody tr')).toHaveCount(1);
  await expect(page.getByText('은닉 전송')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '예치', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '인출', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '거스름', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '노출 전체' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '비공개', exact: true })).toHaveCount(0);

  // Both sides of a payment sit inside the pool, so neither is tagged with a
  // wallet — the same tag twice per row buried what actually differs (the person)
  await expect(send).not.toContainText('은닉 잔액');
  await expect(send.locator('.flowcell')).not.toContainText('—');

  // Spent notes and change get no rows of their own — one transaction, one row.
  // Each note used to take a row like a payment, inflating count and amount
  await expect(page.locator('tbody tr', { hasText: '38,000' })).toHaveCount(0);
  await expect(page.getByText(/노트 \d+장/)).toHaveCount(0);

  // What is folded comes out on expand — the arithmetic has to show here
  await send.getByRole('button', { name: /거래 낱낱/ }).click();
  await expect(page.locator('tr.substep', { hasText: '쓴 노트' })).toContainText('50,000원');
  const change = page.locator('tr.substep', { hasText: '거스름' });
  await expect(change).toContainText('38,000원');
  await expect(change).toContainText('0xchange1');
});

test('the transaction table lives only in the audit log now, and folds the raw values away', async ({
  page,
}) => {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();

  // The two tables drawing the same events on two screens are now one
  await expect(page.getByRole('heading', { name: '시스템 이벤트 이력' })).toHaveCount(0);
  // Only the activity table remains on the dashboard (account status is gone too)
  await expect(page.getByRole('heading', { name: '계정 현황' })).toHaveCount(0);
  await expect(page.locator('.cpage .ctable')).toHaveCount(1);

  await page.getByRole('button', { name: '감사 로그' }).first().click();
  const send = page.locator('tbody tr', { hasText: '동네슈퍼' }).first();

  // A collapsed row carries only the name and a shortened hash
  await expect(send).toContainText('김민수');
  await expect(send).not.toContainText('0x0000000000000000000000000000000000000011');

  // Expanding reveals the raw address and PB ref that the name hid
  const shape = () =>
    page.$$eval('.audit-table th', (cells) => ({
      columns: cells.map((c) => Math.round(c.getBoundingClientRect().width)),
      table: Math.round(cells[0]!.closest('table')!.getBoundingClientRect().width),
    }));
  const folded = await shape();

  await send.getByRole('button', { name: /거래 낱낱/ }).click();
  const detail = page.locator('tr.substep', { hasText: '보낸 곳' });
  await expect(detail).toContainText('0x0000000000000000000000000000000000000011');
  await expect(detail).toContainText('김민수');
  await expect(page.locator('tr.substep', { hasText: 'PB 참조' })).toContainText('0xsend1');
  await expect(page.locator('tr.substep', { hasText: '트랜잭션 해시' })).toContainText(
    '0xaaaabbbbccccddddeeee1111222233334444555566667777888899990000aaaa',
  );

  // Details span the whole row and values wrap anywhere — a raw address inside one
  // cell recomputed the column widths on every expand, jolting the table and pushing
  // it off screen
  expect(await shape()).toEqual(folded);
});

test('audit log opens for anyone who reached the admin console', async ({ page }) => {
  await page.goto('/admin');
  await page.getByRole('button', { name: '감사 로그' }).first().click();

  // The second door is gone — the demo account is the whitelist, so an admin reads
  await expect(page.getByRole('heading', { name: '감사자 인증' })).toHaveCount(0);
  await expect(page.getByLabel('감사자 아이디')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '잠그기' })).toHaveCount(0);

  // Proof the door opened is that parties show in plaintext
  await expect(page.getByRole('heading', { name: '거래 열람' })).toBeVisible();
  await expect(page.getByText('동네슈퍼').first()).toBeVisible();
});

/**
 * The wallet address must read whole and on one line.
 *
 * Abbreviating it fit the row but left nothing to check an address against;
 * printing it in full beside the label wrapped onto three lines and pushed the
 * card out of shape. It now takes its own line, sized to fit the viewport.
 */
test('the wallet address shows in full on a single line', async ({ page }) => {
  await page.goto('/user');
  await page.getByRole('button', { name: '전체메뉴' }).click();
  await page.getByRole('button', { name: '계좌관리' }).click();

  const addr = page.locator('.frow--stack .fv');
  await expect(addr).toHaveText('0x0000000000000000000000000000000000000004');

  // One line: the rendered box is a single line-height, and nothing overflows it
  const box = await addr.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      lines: Math.round(el.getBoundingClientRect().height / parseFloat(cs.lineHeight || '16')),
      overflows: el.scrollWidth > el.clientWidth + 1,
      wrap: cs.whiteSpace,
    };
  });
  expect(box.wrap).toBe('nowrap');
  expect(box.lines).toBe(1);
  expect(box.overflows).toBe(false); // fits without needing the scroll safety valve
});

/** The bell had no handler at all — it opens 이용내역, which is what would fill a notification centre */
test('the user app bell opens 이용내역', async ({ page }) => {
  await page.goto('/user');
  await page.getByRole('button', { name: '알림' }).click();
  await expect(page.getByRole('heading', { name: '이용내역' })).toBeVisible();
});

/**
 * A payout in flight must not be contradicted by its own effect.
 *
 * payoutable is (상품권 + 정산지갑 원화) − 보류, and the withdrawal lowers it for
 * real: the won leave the settlement wallet for the payout wallet, which is not
 * part of that sum. summary polls every 3s, so on a 전액 withdrawal the new
 * ceiling — 0 — routinely arrives while the request is still in flight. The
 * screen used to validate against it and turn red with '가능 금액 초과' about the
 * very withdrawal that was succeeding.
 */
test('the payout ceiling holds while the request is in flight', async ({ page }) => {
  let sent = false;
  // Counted so the assertions wait for the lower ceiling to actually arrive,
  // rather than racing the poll and passing because it had not landed yet
  let pollsAfterSend = 0;
  await page.route('**/api/merchant/summary', async (route) => {
    if (sent) pollsAfterSend++;
    await route.fulfill({
      json: {
        unsettledLct: sent ? '0' : '55000',
        shieldedLct: sent ? '0' : '55000',
        settledMkrw: '0',
        payoutMkrw: sent ? '55000' : '0',
        softHold: '0',
        redeemable: sent ? '0' : '55000',
        withdrawable: '0',
        payoutable: sent ? '0' : '55000',
        pendingApprovals: 0,
      },
    });
  });
  await page.route('**/api/merchant/payouts', async (route) => {
    sent = true;
    // Long enough that the 3s poll lands mid-flight, as a real chain round-trip does
    await new Promise((r) => setTimeout(r, 4500));
    await route.fulfill({ json: { id: 'payout-1', status: 'completed' } });
  });

  await page.goto('/merchant');
  await page.getByRole('button', { name: '출금하기', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: '출금하기' })).toBeVisible();
  await page.getByRole('button', { name: /전액/ }).click();
  await page.locator('.screen__foot .btn-block').click();

  // Wait until the poll has actually served payoutable 0 — otherwise these
  // assertions can pass simply by running before it lands
  await expect.poll(() => pollsAfterSend, { timeout: 10000 }).toBeGreaterThan(0);
  // The counter increments in the route handler; give the response time to land
  // and React to re-render before reading the screen
  await page.waitForTimeout(600);

  // Snapshot, not a retrying matcher. This state is transient — the screen
  // leaves for 출금 완료 a moment later — and toHaveCount(0) would simply retry
  // until it did, passing even with the bug present.
  const overflowWarnings = await page.getByText('가능 금액 초과').count();
  const ceiling = await page.locator('.bal-row').innerText();
  expect(overflowWarnings).toBe(0);
  expect(ceiling).toContain('55,000');

  await expect(page.getByText('출금 완료')).toBeVisible({ timeout: 15000 });
});
