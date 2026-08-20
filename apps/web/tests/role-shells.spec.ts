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

/**
 * 가맹점 매출 픽스처. 환불이 매출에서 빠지는지 보려면 세 갈래가 다 필요하다:
 * 환불 없음 · 전액 환불 · 부분 환불. 실매출은 40,000 + 0 + 15,000 = 55,000원이고,
 * 환불을 빼지 않으면 90,000원이 된다.
 *
 * `qrKind`는 결제매체다 — 금액을 가맹점이 넣은 QR(app)과 손님이 넣은 QR(stand).
 * 매출요약이 둘을 갈라 세우므로 양쪽에 최소 한 건씩 둔다.
 */
const merchantPayments = [
  { id: 'pay-1', amount: '40000', cancelledAmount: '0', pendingCancel: '0', qrKind: 'app',
    status: 'completed', userName: '김민수', merchantName: '동네슈퍼' },
  { id: 'pay-2', amount: '30000', cancelledAmount: '30000', pendingCancel: '0', qrKind: 'app',
    status: 'completed', userName: '이서연', merchantName: '동네슈퍼' },
  { id: 'pay-3', amount: '20000', cancelledAmount: '5000', pendingCancel: '0', qrKind: 'stand',
    status: 'completed', userName: '박지훈', merchantName: '동네슈퍼' },
];

/** 오늘 안에 두면 어떤 조회기간(오늘·일주일·1개월)으로도 같은 줄을 본다 */
const todayAt = (hour: number) => {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};

/** 콘솔이 스스로 어느 페르소나로 들어갔는지 확인한다 */
const loginCalls: string[] = [];

const GATE_TOKEN = 'test-gate-token';

/**
 * 은닉 전송과 예치를 하나씩 — 한 줄 안에서 '감사자에게 보이는 것'과 '바깥에서
 * 보이는 것'이 갈리는지 보려면 노출 성격이 다른 두 건이 필요하다.
 *
 * 은닉 전송에는 그 사건이 쓴 노트를 달아 둔다. 풀은 노트를 통째로 쓰고 남는 몫을
 * 돌려보내므로 12,000원 결제 한 번이 50,000짜리 노트를 쓰고 38,000을 거슬러 받는
 * 식으로 적힌다. 그 낱낱은 결제가 아니라 같은 트랜잭션의 나머지라 API가 parts로
 * 접어 보낸다 (배포된 샌드박스에서 실제로 이 모양이었다).
 */
const auditEntries = [
  {
    ref: '0xsend1', kind: 'send', from: '0x0000000000000000000000000000000000000011',
    fromName: '김민수', fromRole: 'user',
    to: '0x0000000000000000000000000000000000000012', toName: '동네슈퍼', toRole: 'merchant',
    amount: '12000', at: '2026-08-12T05:00:00.000Z', memo: null,
    tx: { hash: '0xaaaabbbbccccddddeeee1111222233334444555566667777888899990000aaaa', explorer: 'https://explorer.example/tx/0xaaaa' },
    parts: [
      {
        ref: '0xspent1', kind: 'send', from: '0x0000000000000000000000000000000000000011',
        fromName: '김민수', to: '0x0000000000000000000000000000000000000012', toName: '동네슈퍼',
        amount: '50000', at: '2026-08-12T05:00:00.000Z', memo: null,
      },
      {
        ref: '0xchange1', kind: 'send', from: '0x0000000000000000000000000000000000000011',
        fromName: '김민수', to: '0x0000000000000000000000000000000000000011', toName: '김민수',
        amount: '38000', at: '2026-08-12T05:00:00.000Z', memo: null,
      },
    ],
  },
  {
    // 예치·인출은 한쪽 당사자가 풀이라 비어서 온다 — 화면이 그 자리를 어떻게
    // 채우는지가 이 줄들의 요점이다
    ref: '0xshield1', kind: 'shield', from: '0x0000000000000000000000000000000000000011',
    fromName: '김민수', fromRole: 'user', to: null, toName: null, toRole: null,
    amount: '50000', at: '2026-08-12T04:00:00.000Z', memo: null,
    tx: { hash: '0x9999888877776666555544', explorer: 'https://explorer.example/tx/0x9999' },
    parts: [],
  },
  {
    ref: '0xunshield1', kind: 'unshield', from: null, fromName: null, fromRole: null,
    to: '0x0000000000000000000000000000000000000012', toName: '동네슈퍼', toRole: 'merchant',
    amount: '7000', at: '2026-08-12T03:00:00.000Z', memo: null, tx: null, parts: [],
  },
];

/** 데모 게이트를 이미 통과한 상태로 시작한다 (게이트 자체는 별도 테스트에서 검증) */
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
  // 어느 페르소나로 로그인했는지 따라간다 — /me가 역할에 맞는 사람을 돌려줘야
  // 가맹점 화면이 열린다
  let signedIn = personas[2]!;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = route.request().headers();

    // 게이트: 토큰 없는 요청은 서버가 401로 되돌린다
    if (!path.endsWith('/health') && !path.includes('/auth/signin')
        && headers['x-chak-gate'] !== GATE_TOKEN) {
      await route.fulfill({
        status: 401,
        json: { error: { code: 'AUTH_REQUIRED', message: '데모 계정으로 로그인해 주세요' } },
      });
      return;
    }
    // 미리 발급된 계정만 통과한다 — 가입 경로는 서버에 없다
    if (path.endsWith('/auth/signin')) {
      const sent = route.request().postDataJSON();
      if (sent.username !== 'demo-tester' || sent.password !== 'demo-password') {
        await route.fulfill({
          status: 401,
          json: { error: { code: 'AUTH_INVALID', message: '아이디 또는 비밀번호가 올바르지 않습니다' } },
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
    // 감사 로그: 운영자 세션이면 열린다 (별도 감사자 인증 없음)
    if (path.includes('/admin/audit')) {
      await route.fulfill({ json: path.endsWith('/reads') ? [] : auditEntries });
      return;
    }
    if (path.endsWith('/health')) {
      await route.fulfill({ json: { ok: true, chainId: 420120181, block: '42', privacyAdapter: 'mock' } });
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
          ...signedIn, displayName: signedIn.name,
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
    if (path.endsWith('/merchant/summary')) {
      await route.fulfill({
        json: {
          unsettledLct: '55000', shieldedLct: '55000', settledMkrw: '0', payoutMkrw: '0',
          softHold: '0', redeemable: '55000', withdrawable: '0', payoutable: '55000',
          pendingApprovals: 0,
        },
      });
      return;
    }
    // 금액 없이 부르면 스탠드 QR, amount를 붙이면 만료가 있는 APP QR이 나온다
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
          charges: [], cancels: [], settlements: [],
        },
      });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'not found' } } });
  });
}

test.beforeEach(async ({ page }) => {
  await mockPublicApi(page);
  await passGate(page);
});

test('every route stays behind the demo gate until a whitelisted account signs in', async ({ page }) => {
  // 앞의 beforeEach가 심어 둔 토큰을 지운다 — 처음 방문하는 사람과 같은 상태
  await page.addInitScript(() => localStorage.clear());

  for (const route of ['/', '/user', '/merchant', '/admin']) {
    await page.goto(route);
    await expect(page.getByRole('heading', { name: '로그인', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: /사용자 앱/ })).toHaveCount(0);
    await expect(page.locator('.phone-viewport, .console-viewport')).toHaveCount(0);
  }

  // 스스로 계정을 만들 방법이 화면에 없다 — 발급받은 사람만 들어온다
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
  // '나란히 보기' 카드 설명에도 '운영자 콘솔'이 들어가므로 시작 위치를 고정한다
  await expect(page.getByRole('link', { name: /^운영자 콘솔/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /^나란히 보기/ })).toBeVisible();

  // 랜딩은 "어느 앱을 열 것인가"만 묻는다 — 홍보 문구도, 내부 상태도 두지 않는다
  await expect(page.locator('.landing__hero')).toHaveCount(0);
  await expect(page.getByText(/장부 하나/)).toHaveCount(0);
  await expect(page.getByText(/420120181/)).toHaveCount(0);
  await expect(page.getByText('프라이버시 어댑터')).toHaveCount(0);
  await expect(page.getByText('즉시 정산 (D+0)')).toHaveCount(0);
  await expect(page.locator('.role-emoji')).toHaveCount(0);
  // 상단바는 제품명 한 줄만 남는다 (마크·서브타이틀 제거)
  await expect(page.locator('.topbar .brand__name')).toHaveText('지역화폐 디지털화 PoC');
  await expect(page.locator('.topbar .brand__mark')).toHaveCount(0);
  await expect(page.locator('.brand__sub')).toHaveCount(0);
});

test('side-by-side stage embeds user and merchant, and toggles the console', async ({ page }) => {
  await page.goto('/stage');

  // 두 앱은 iframe으로 얹는다 — 한 문서에 함께 두면 activeRole이 서로를 덮어쓴다
  const phones = page.locator('iframe.stage-phone');
  await expect(phones).toHaveCount(2);
  await expect(phones.nth(0)).toHaveAttribute('src', '/user?embed=1');
  await expect(phones.nth(1)).toHaveAttribute('src', '/merchant?embed=1');
  await expect(phones.nth(0)).toHaveAttribute('allow', 'camera'); // QR 스캔

  // 운영자 콘솔은 폭이 넓어 기본으로는 접어 둔다
  await expect(page.locator('iframe.stage-console')).toHaveCount(0);
  await page.getByRole('button', { name: '운영자 콘솔 보기' }).click();
  await expect(page.locator('iframe.stage-console')).toHaveAttribute('src', '/admin?embed=1');
  await page.getByRole('button', { name: '운영자 콘솔 닫기' }).click();
  await expect(page.locator('iframe.stage-console')).toHaveCount(0);

  // 임베드된 앱은 자기 자신을 벗어나는 버튼을 감춘다 (프레임 안에서만 이동하므로)
  const user = page.frameLocator('iframe.stage-phone >> nth=0');
  await expect(user.getByText('보유금액')).toBeVisible();
  await expect(user.getByRole('button', { name: '앱 선택으로' })).toHaveCount(0);
});

test('each role app offers a way back to the role picker', async ({ page }) => {
  // 로그인 화면이 없어졌으므로 나가는 길은 전체메뉴에 있다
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
  // 고르는 화면 없이 첫 사용자로 열린다
  await expect(page.getByText('보유금액')).toBeVisible();
  await expect(page.locator('.login')).toHaveCount(0);
  await expect(page.getByText('동네슈퍼')).toHaveCount(0);
  await expect(page.locator('.phone-viewport')).toBeVisible();
  await expect(page.locator('.phone, .phone__notch, .statusbar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);

  await page.goto('/merchant');
  await expect(page.locator('.chead .store-name')).toHaveText('동네슈퍼');
  await expect(page.locator('.login')).toHaveCount(0);
  // 고객 이름은 가려서 보여 준다
  await expect(page.getByText('김민수')).toHaveCount(0);
  await expect(page.locator('.phone-viewport')).toBeVisible();
  await expect(page.locator('.phone, .phone__notch, .statusbar, .topbar')).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '화면 전환' })).toHaveCount(0);

  await page.goto('/admin');
  // 운영자 페르소나는 하나뿐이라 고르는 화면 없이 바로 열린다
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
  await expect(page.locator('.login')).toHaveCount(0);
  await expect(page.getByText('동네슈퍼', { exact: true })).toHaveCount(0);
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

test('merchant revenue excludes refunds, and refunded rows read as struck through', async ({ page }) => {
  await page.goto('/merchant');

  // 총 매출 = 40,000 + (30,000 전액 환불 → 0) + (20,000 중 5,000 환불 → 15,000)
  await expect(page.locator('.home-top')).toContainText('55,000');
  await expect(page.locator('.home-top')).not.toContainText('90,000');

  // 고객 이름은 가려서 보여 준다 — 가맹점에게 필요한 것은 신원이 아니라 구분이다
  await expect(page.getByText('박*훈')).toBeVisible();
  await expect(page.getByText('박지훈')).toHaveCount(0);

  // 수령 내역: 환불된 건은 원 금액에 취소선이 그어지고 초록(pos)이 벗겨진다
  const fullyRefunded = page.locator('.li', { hasText: '이*연' });
  await expect(fullyRefunded.locator('.li__amt .void')).toHaveText('+30,000원');
  await expect(fullyRefunded.locator('.li__amt .net')).toHaveCount(0);
  await expect(fullyRefunded.locator('.li__amt.pos')).toHaveCount(0);
  await expect(fullyRefunded.locator('.li__amt .void')).toHaveCSS(
    'text-decoration-line', 'line-through',
  );

  // 부분 환불은 원 금액을 지우고 남은 금액을 옆에 세운다
  const partlyRefunded = page.locator('.li', { hasText: '박*훈' });
  await expect(partlyRefunded.locator('.li__amt .void')).toHaveText('+20,000원');
  await expect(partlyRefunded.locator('.li__amt .net')).toHaveText('+15,000원');

  // 환불이 없는 건은 예전 그대로다
  const untouched = page.locator('.li', { hasText: '김*수' });
  await expect(untouched.locator('.li__amt')).toHaveText('+40,000원');
  await expect(untouched.locator('.li__amt .void')).toHaveCount(0);

  // 매출내역의 기간 합계도 같은 숫자를 말한다
  await page.getByRole('button', { name: '매출내역보기' }).click();
  await expect(page.locator('.sumrow.head')).toContainText('해당 기간 내 매출');
  await expect(page.locator('.sumrow.head')).toContainText('55,000원');
});

test('sales summary splits by QR medium and drills down to a receipt', async ({ page }) => {
  await page.goto('/merchant');
  await page.getByRole('button', { name: '매출내역보기' }).click();

  // 100건을 한 번에 쏟는 대신 "어느 QR로 얼마가 들어왔나"를 먼저 세운다
  const app = page.locator('.sumrow', { hasText: '가맹점 APP QR' });
  const stand = page.locator('.sumrow', { hasText: '가맹점 STAND QR' });
  await expect(app).toContainText('40,000원');   // 40,000 + 전액 환불된 30,000 → 0
  await expect(stand).toContainText('15,000원'); // 20,000 중 5,000 환불

  await stand.click();
  await expect(page.locator('.li', { hasText: '박*훈' })).toBeVisible();
  await expect(page.locator('.li', { hasText: '김*수' })).toHaveCount(0);

  // 상세는 새 화면으로 밀지 않고 목록 위를 시트로 덮는다
  await page.locator('.li', { hasText: '박*훈' }).click();
  const sheet = page.getByRole('dialog', { name: '결제 상세' });
  await expect(sheet).toContainText('가맹점 STAND QR');
  await expect(sheet).toContainText('18,181원'); // 20,000의 과세 공급가액
  await expect(sheet).toContainText('1,819원');  // 부가가치세
  await expect(sheet).toContainText('고객 상세정보는 가맹점에 표시되지 않습니다.');

  await sheet.getByRole('button', { name: '닫기' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('taking a payment starts at the amount-free stand QR', async ({ page }) => {
  await page.goto('/merchant');
  await page.getByRole('button', { name: '결제받기' }).first().click();

  // 카운터에서 가장 잦은 일 — QR을 보여 주고 손님이 금액을 넣는다
  await expect(page.getByRole('heading', { name: '스탠드 QR' })).toBeVisible();
  await expect(page.getByText('고객이 결제금액 입력')).toBeVisible();
  await expect(page.locator('.standqr').getByAltText('QR')).toBeVisible();
  await expect(page.locator('.sq-page')).toHaveText('1 / 1');

  // 금액을 가맹점이 넣는 쪽은 한 번 더 들어간다
  await page.getByRole('button', { name: 'APP 결제' }).click();
  await expect(page.getByRole('heading', { name: '결제하기' })).toBeVisible();
  await page.getByLabel('결제할 금액').fill('20000');

  // 부가세 분해는 매뉴얼과 같은 값이 나와야 한다 — 20,000이면 18,181 + 1,819
  await expect(page.locator('.taxbox')).toContainText('18,181원');
  await expect(page.locator('.taxbox')).toContainText('1,819원');

  await page.getByRole('button', { name: '면세상품' }).click();
  await expect(page.locator('.taxbox')).toContainText('면세 공급가액');
  await expect(page.locator('.taxbox')).not.toContainText('부가세');

  await page.getByRole('button', { name: '결제 QR코드 생성' }).click();
  await expect(page.getByText('결제금액 20,000원')).toBeVisible();
});

/**
 * 스캔 중에는 카메라가 한 번만 열려야 한다.
 *
 * 사용자 앱은 잔액·거래내역을 4초마다 다시 읽고 그때마다 다시 그려진다.
 * 스캐너가 부모에게서 받은 콜백의 정체성에 카메라 수명을 걸어 두면, 그 폴링이
 * 돌 때마다 스트림이 끊겼다 다시 열려 손님이 QR을 맞추는 도중에 화면이
 * 깜빡이고 초점이 처음부터 다시 잡힌다.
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

  // 4초 폴링이 두 바퀴 이상 돌 만큼 들고 있는다 — 손님이 QR을 맞추는 시간이다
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
      themeColors: [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')]
        .map((m) => m.content),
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
  // '새 계정 만들기'는 그 화면에 붙어 있던 것이라 함께 사라졌다
  await expect(page.getByRole('button', { name: '새 계정 만들기' })).toHaveCount(0);
  expect(loginCalls).toEqual(['user1']);

  loginCalls.length = 0;
  await page.goto('/merchant');
  await expect(page.locator('.chead .store-name')).toHaveText('동네슈퍼');
  await expect(page.locator('.login')).toHaveCount(0);
  expect(loginCalls).toEqual(['merchant1']);
});

test('refund approval counts the settlement wallet, not just the voucher balance', async ({ page }) => {
  // 출금하기가 상품권을 원화로 바꿔 정산 지갑에 놓아 둔 상태. 상품권 잔액만 세면
  // 이 줄이 0원으로 떨어져, 승인하면 나갈 돈이 있는데도 잔액이 빈 것처럼 읽혔다
  await page.route('**/api/merchant/summary', async (route) => {
    await route.fulfill({
      json: {
        unsettledLct: '0', shieldedLct: '0', settledMkrw: '20000', payoutMkrw: '35000',
        softHold: '12000', redeemable: '0', withdrawable: '20000', payoutable: '8000',
        pendingApprovals: 1,
      },
    });
  });
  await page.route('**/api/merchant/refund-approvals', async (route) => {
    await route.fulfill({
      json: [{
        id: '11111111-2222-3333-4444-555555555555',
        amount: '12000', paymentAmount: '20000', userName: '김민수', reason: '단순 변심',
        requestedAt: todayAt(9), expiresAt: todayAt(10), status: 'pending_approval',
      }],
    });
  });

  await page.goto('/merchant');
  await page.getByRole('button', { name: '환불승인' }).first().click();
  await page.getByText('김민수').first().click();

  const card = page.locator('.fieldcard', { hasText: '환불 가능 잔액' });
  await expect(card).toContainText('20,000원');
  await expect(card).toContainText('8,000원');
  // 상품권 잔액만 세던 이름은 남기지 않는다 — 홈에서 '지갑 잔액'은 상품권만 가리킨다
  await expect(page.getByText('현재 지갑 잔액')).toHaveCount(0);
  await expect(page.getByText(/지갑에서 즉시 차감/)).toBeVisible();

  // 정말로 모자랄 때는 누르기 전에 알려 준다 — 승인은 되지만 그 자리에서 끝나지
  // 않고 자금 대기로 간다 (폴링이 돌면 화면이 스스로 바뀐다)
  await page.route('**/api/merchant/summary', async (route) => {
    await route.fulfill({
      json: {
        unsettledLct: '0', shieldedLct: '0', settledMkrw: '0', payoutMkrw: '55000',
        softHold: '12000', redeemable: '0', withdrawable: '0', payoutable: '0',
        pendingApprovals: 1,
      },
    });
  });
  await expect(page.getByText(/매출이 들어오는 즉시/)).toBeVisible({ timeout: 8000 });
  await expect(page.getByText(/지갑에서 즉시 차감/)).toHaveCount(0);
});

test('admin console drops the budget page — the console only reads, it does not fund', async ({ page }) => {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();

  // 예산 편성 화면은 통째로 걷어냈다 — 남은 액수는 대시보드가 그대로 보여 준다
  await expect(page.getByRole('button', { name: '예산', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '할인 예산' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '예산 편성' })).toHaveCount(0);
  await expect(page.getByText('할인 예산 잔액')).toBeVisible();

  // 명부를 손으로 고치는 자리도 없다 — 통제는 컨트롤러가 하고 결과는 대시보드에 선다
  for (const gone of ['사용자 명부 — 실명확인(KYC)', '가맹점 명부', '계정 상태']) {
    await expect(page.getByText(gone)).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: '회원 · 가맹점' })).toHaveCount(0);
});

test('admin console signs itself in — there is no second door', async ({ page }) => {
  loginCalls.length = 0;
  await page.goto('/admin');

  // 게이트를 이미 지난 사람에게 페르소나를 한 번 더 묻지 않는다
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '운영자 콘솔' })).toHaveCount(0);
  await expect(page.locator('.login')).toHaveCount(0);

  // 시드가 만든 운영자 하나로 스스로 들어갔다 (scripts/seed.ts의 slug)
  expect(loginCalls).toEqual(['admin']);

  // 고를 것이 없으므로 여기서 로그아웃은 데모에서 나가는 것을 뜻한다
  await page.getByRole('button', { name: '로그아웃' }).first().click();
  await expect(page.getByRole('heading', { name: '로그인', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('chak.gate.token'))).toBeNull();
});

test('audit log shows the auditor plaintext and filters by kind and exposure', async ({ page }) => {
  await page.goto('/admin');
  await page.getByRole('button', { name: '감사 로그' }).first().click();

  const send = page.locator('tbody tr', { hasText: '12,000' });
  const shield = page.locator('tbody tr', { hasText: '50,000' });
  const unshield = page.locator('tbody tr', { hasText: '7,000' });

  // 감사자에게는 당사자와 금액이 평문으로 선다
  await expect(send).toContainText('은닉 전송');
  await expect(send).toContainText('김민수');
  await expect(send).toContainText('12,000원');
  await expect(shield).toContainText('예치');

  // 트랜잭션은 실제 익스플로러로 열린다 — 예전엔 PB 내부 식별자를 해시처럼 그렸다
  await expect(send.getByRole('link')).toHaveAttribute('href', 'https://explorer.example/tx/0xaaaa');
  await expect(page.getByText(/pb:audit:/)).toHaveCount(0);

  // 없어진 문구
  await expect(page.getByText('감사 자체도 감사됩니다')).toHaveCount(0);
  await expect(page.getByText(/온체인 트랜잭션이 발생하지 않습니다/)).toHaveCount(0);
  await expect(page.getByText('바깥에서 보이는 것')).toHaveCount(0);

  // 노출은 칸에서 빼고 거르는 축으로만 남겼다 — 줄마다 붙던 알약도, 표 위의 긴
  // 설명도 유형만 보면 이미 아는 값을 되풀이하고 있었다
  await expect(page.getByText(/은닉 전송 \d+건은 감사자에게만/)).toHaveCount(0);
  await expect(page.getByText(/노트를 쪼갠 흔적/)).toHaveCount(0);
  await expect(send.getByText('비공개')).toHaveCount(0);
  await expect(shield.getByText('공개')).toHaveCount(0);

  // 쓴 노트와 거스름은 줄을 따로 세우지 않는다 — 한 트랜잭션이므로 한 줄이다.
  // 예전에는 노트 하나하나가 결제처럼 줄을 차지해 건수와 금액이 함께 부풀었다
  await expect(page.locator('tbody tr', { hasText: '38,000' })).toHaveCount(0);
  // 은닉 전송 한 줄과 예치 한 줄, 그것이 전부다 (노트는 줄이 아니다)
  await expect(page.locator('.audit-table tbody tr')).toHaveCount(3);
  await expect(page.getByText(/노트 \d+장/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '거스름', exact: true })).toHaveCount(0);

  // 접힌 것은 펼치면 나온다 — 셈이 어떻게 맞는지 여기서 보여야 한다
  await send.getByRole('button', { name: /거래 낱낱/ }).click();
  await expect(page.locator('tr.substep', { hasText: '쓴 노트' })).toContainText('50,000원');
  const change = page.locator('tr.substep', { hasText: '거스름' });
  await expect(change).toContainText('38,000원');
  await expect(change).toContainText('0xchange1');
  await send.getByRole('button', { name: /거래 낱낱/ }).click();

  // 예치·인출은 한쪽 당사자가 풀이라 비어서 오는데, '—'로 두면 돈이 어디서 와서
  // 어디로 갔는지가 사라진다. 풀 안의 그 자리도 같은 사람의 것이므로 이름은 그대로
  // 두고 지갑만 갈아 부른다 — 역할마다 부르는 이름이 다르다
  await expect(shield).toContainText('김민수 (지자체지갑)');
  await expect(shield).toContainText('김민수 (은닉 잔액)');
  await expect(unshield).toContainText('동네슈퍼 (은닉 잔액)');
  await expect(unshield).toContainText('동네슈퍼 (가맹점 지갑)');
  // 당사자 칸에는 더 이상 빈 자리가 없다 (트랜잭션 칸의 '—'는 별개다)
  await expect(shield.locator('.flowcell')).not.toContainText('—');
  await expect(unshield.locator('.flowcell')).not.toContainText('—');
  // 은닉 전송은 양쪽 다 은닉 잔액이라 꼬리표를 달지 않는다 — 유형 알약이 이미 그
  // 말을 하고 있고, 두 번 붙이면 정작 다른 것(사람)이 묻힌다
  await expect(send).not.toContainText('은닉 잔액');

  // 펼친 낱낱에서도 빈 쪽은 같은 말로 채운다
  await unshield.getByRole('button', { name: /거래 낱낱/ }).click();
  await expect(page.locator('tr.substep', { hasText: '보낸 곳' }))
    .toContainText('동네슈퍼 (은닉 잔액)');
  await unshield.getByRole('button', { name: /거래 낱낱/ }).click();

  // 유형 필터
  await page.getByRole('button', { name: '예치', exact: true }).click();
  await expect(shield).toBeVisible();
  await expect(send).toHaveCount(0);

  // 노출 필터 — 비공개만 남기면 은닉 전송만 선다
  await page.getByRole('button', { name: '전체', exact: true }).click();
  await page.getByRole('button', { name: '비공개', exact: true }).click();
  await expect(send).toBeVisible();
  await expect(shield).toHaveCount(0);
});

test('the transaction table lives only in the audit log now, and folds the raw values away', async ({ page }) => {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();

  // 같은 사건을 두 화면이 각자 그리던 표는 하나로 합쳤다
  await expect(page.getByRole('heading', { name: '시스템 이벤트 이력' })).toHaveCount(0);
  // 대시보드에 남는 표는 활동 내역 하나뿐이다 (계정 현황도 걷어냈다)
  await expect(page.getByRole('heading', { name: '계정 현황' })).toHaveCount(0);
  await expect(page.locator('.cpage .ctable')).toHaveCount(1);

  await page.getByRole('button', { name: '감사 로그' }).first().click();
  const send = page.locator('tbody tr', { hasText: '동네슈퍼' }).first();

  // 접힌 줄에는 이름과 줄인 해시만 선다
  await expect(send).toContainText('김민수');
  await expect(send).not.toContainText('0x0000000000000000000000000000000000000011');

  // 펼치면 이름 뒤에 가려져 있던 주소 원문과 PB 참조가 나온다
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
  await expect(page.locator('tr.substep', { hasText: '트랜잭션 해시' }))
    .toContainText('0xaaaabbbbccccddddeeee1111222233334444555566667777888899990000aaaa');

  // 낱낱은 줄 전체를 쓰고 값은 어디서든 접힌다 — 주소 원문이 칸 하나에 들어앉으면
  // 펼칠 때마다 열 너비가 다시 잡혀 표가 들썩였고, 표가 화면 밖으로 밀려 나갔다
  expect(await shape()).toEqual(folded);
});

test('audit log opens for anyone who reached the admin console', async ({ page }) => {
  await page.goto('/admin');
  await page.getByRole('button', { name: '감사 로그' }).first().click();

  // 두 번째 문은 없앴다 — 데모 계정 자체가 화이트리스트이므로 운영자로 들어왔으면 읽는다
  await expect(page.getByRole('heading', { name: '감사자 인증' })).toHaveCount(0);
  await expect(page.getByLabel('감사자 아이디')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '잠그기' })).toHaveCount(0);

  // 문이 열렸다는 증거는 평문 당사자가 보이는 것이다
  await expect(page.getByRole('heading', { name: '거래 열람' })).toBeVisible();
  await expect(page.getByText('동네슈퍼').first()).toBeVisible();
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
  await expect(page.getByRole('heading', { name: '대시보드' })).toBeVisible();
  await page.getByRole('button', { name: '실시간 로그' }).first().click();

  await expect(page.getByRole('heading', { name: '실시간 로그' })).toBeVisible();
  await expect(page.getByText('은닉 예치 완료 · 풀 잔액 대사 일치')).toBeVisible();
  await expect(page.getByRole('log').getByText('프라이버시 부스트', { exact: true })).toBeVisible();
  await expect(page.getByText(/키, 인증 헤더, 복구 문구/)).toBeVisible();
  await expect(page.getByText('정보', { exact: true })).toBeVisible();
  await expect(page.getByText(/작업=charge:test:shield/)).toBeVisible();
});
