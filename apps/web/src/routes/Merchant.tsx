import { useEffect, useState, type ReactNode } from 'react';
import {
  PhoneShell, Screen, Scroll, Foot, FieldCard, FRow, Banner,
  Success, RR, Li, Won, Ic, Qr, StatusBadge, statusLabel,
  AppHeader, HeadIcon, NavBar, TabBar, Sheet, VoucherCard, VoucherThumb,
  TileGrid, Tile, MenuGroup, MenuRow, TriRow, UTabs, Empty, KRow, Hello,
  Band, BottomSheet, PeriodBar, PERIODS, StatCard, SumRow, inRange, periodRange, ymdDot,
  type PeriodId, type IconName, type TabDef,
  api, idem, embedded, getToken, pinnedRole, signOutDemo, GATE_EXPIRED_EVENT,
  useAutoSession, usePoll, useSSE, useToasts, useChime, useNow,
  won, num, hhmm, mdhm, type Persona,
} from '@chak/ui';
import { navigate } from '../App.tsx';

/**
 * 역할 선택 화면으로 나가기.
 *
 * 오리진이 한 역할에 고정된 배포에는 돌아갈 곳이 없고, 나란히 보기(/stage)의
 * iframe 안에서는 눌러 봐야 프레임 안에서만 이동하므로 둘 다 감춘다.
 */
const leaveApp = () => (pinnedRole() || embedded() ? undefined : () => navigate('/'));

/**
 * 가맹점 앱 — 사용자 앱과 같은 chak 셸(ref-images/) 위에 가맹점 기능을 얹었다.
 *
 *   탭바   홈 · 환불승인 · 결제받기(QR) · 매출내역 · 전체메뉴
 *   홈     조회기간 → 매출·출금 카드 → 지갑 카드 → 흰 시트의 퀵메뉴
 *   하위   출금하기 · 가맹점 지갑 · 가맹점 정보
 *
 * 카운터에서 손님을 앞에 두고 보는 화면이라 홈은 "얼마 들어왔나"와
 * "승인할 게 있나" 두 가지를 가장 크게 둔다.
 *
 * 화면 구성은 chak 가맹점 매뉴얼(p.73~87)을 따랐다.
 *
 *   · 조회기간(오늘·일주일·1개월)이 홈과 매출내역을 같은 자로 자른다.
 *   · 결제받기는 스탠드 QR(고객이 금액 입력)에서 시작해 APP QR(가맹점이 금액
 *     입력)로 넘어간다 — 매뉴얼 p.76~77, 블로그의 '방법①·②'.
 *   · 매출내역은 요약 → 결제매체 → 건 → 영수증으로 파고든다 (p.78~79).
 *
 * 다만 '정산'은 이 PoC에 없다 — 은행 입금 주기가 아니라 상품권을 원화로 바꿔
 * 출금 지갑까지 보내는 한 번의 동작뿐이다(server.ts의 /merchant/payouts).
 * 매뉴얼을 아는 사람이 길을 잃지 않도록 라벨만 '출금(정산)'으로 병기한다.
 */

type Scr =
  // 탭
  | { s: 'home' }
  | { s: 'refunds' }
  | { s: 'qr' }
  | { s: 'sales'; tab?: string }
  | { s: 'menu' }
  // 결제 받기 — 스탠드 QR → (금액 입력) APP QR → 발급된 QR
  | { s: 'qr-amount' }
  | { s: 'qr-show'; qr: any }
  // 매출내역 드릴다운
  | { s: 'sales-medium'; medium: MediumId }
  // 환불 승인
  | { s: 'refund-detail'; id: string }
  | { s: 'refund-reject'; id: string }
  | { s: 'refund-done'; amount: string; branch: string | null; after: string }
  | { s: 'refund-waiting'; amount: string }
  | { s: 'refund-rejected'; amount: string }
  // 출금
  | { s: 'swap' }
  | { s: 'swap-done'; amount: string }
  | { s: 'accounts' }
  | { s: 'mypage' };

const TABS: TabDef[] = [
  { id: 'home', label: '홈', icon: 'home' },
  { id: 'refunds', label: '환불승인', icon: 'refund' },
  { id: 'qr', label: '결제받기', icon: 'scan', center: true },
  { id: 'sales', label: '매출내역', icon: 'receipt' },
  { id: 'menu', label: '전체메뉴', icon: 'grid' },
];

// ─── 결제매체 ──────────────────────────────────────────────────────

/**
 * chak은 매출을 결제매체별로 갈라 보여 준다 (매뉴얼 p.78).
 *
 * 우리가 발급하는 QR은 두 종류뿐이고, 서버는 그 둘을 따로 표시하지 않는다 —
 * 금액이 박힌 QR만 nonce를 남기기 때문에 `qrKind`가 그대로 매체가 된다
 * (apps/api/src/domain/payment.ts). 매뉴얼의 '원격결제'는 이 PoC에 없다.
 */
type MediumId = 'app' | 'stand';

const MEDIA: { id: MediumId; label: string; short: string; sub: string }[] = [
  { id: 'app', label: '가맹점 APP QR', short: 'APP QR', sub: '가맹점이 금액을 입력한 QR' },
  { id: 'stand', label: '가맹점 STAND QR', short: 'STAND QR', sub: '고객이 금액을 입력한 QR' },
];

const mediumOf = (p: any): MediumId => (p.qrKind === 'stand' ? 'stand' : 'app');
const mediumInfo = (id: MediumId) => MEDIA.find((m) => m.id === id)!;

/**
 * 고객 이름 가리기 — 매뉴얼의 '강*지'.
 *
 * 가맹점이 매출을 훑을 때 필요한 것은 줄과 줄을 가르는 표지이지 신원이 아니다.
 * 이 PoC의 주제가 바로 그것이므로 화면에서도 같은 규칙을 지킨다. 환불 승인은
 * 가맹점이 손님을 눈앞에 두고 판단하는 자리라 지금처럼 이름을 그대로 둔다.
 */
const mask = (n?: string | null) => {
  const c = [...(n ?? '')];
  if (c.length < 2) return n || '고객';
  if (c.length === 2) return `${c[0]}*`;
  return `${c[0]}${'*'.repeat(c.length - 2)}${c[c.length - 1]}`;
};

/**
 * 부가세 분해 — 매뉴얼의 '과세 공급가액 / 부가세' (p.77·p.79).
 *
 * 표시 전용이다. 이 PoC는 결제에 과세 구분을 싣지 않으므로(payments 표에 칸이
 * 없다) 화면에서 10%로 되돌려 적을 뿐 어디에도 저장하지 않는다. 매뉴얼과 같은
 * 값이 나오도록 버림으로 계산한다 — 20,000원이면 18,181 + 1,819다.
 */
const vatOf = (gross: bigint) => {
  const supply = (gross * 10n) / 11n;
  return { supply, vat: gross - supply };
};

// ─── 퀵메뉴 편집 ───────────────────────────────────────────────────

/**
 * 홈 퀵메뉴에 놓을 수 있는 칸 전부 (매뉴얼 p.73의 '메뉴편집').
 *
 * `scr`이 없는 칸은 이 PoC가 구현하지 않은 기능이다 — 자리도 모양도 그대로
 * 두고 누르는 반응만 없다(packages/ui/src/appchrome.tsx의 규칙).
 */
const TILE_CATALOG: { id: string; icon: IconName; label: string; scr?: Scr }[] = [
  { id: 'qr', icon: 'scan', label: '결제받기', scr: { s: 'qr' } },
  { id: 'refunds', icon: 'refund', label: '환불승인', scr: { s: 'refunds' } },
  { id: 'swap', icon: 'swap', label: '출금하기', scr: { s: 'swap' } },
  { id: 'sales', icon: 'receipt', label: '매출내역', scr: { s: 'sales' } },
  { id: 'accounts', icon: 'bank', label: '가맹점 지갑', scr: { s: 'accounts' } },
  { id: 'mypage', icon: 'store', label: '가맹점 정보', scr: { s: 'mypage' } },
  { id: 'chart', icon: 'chart', label: '매출 분석' },
  { id: 'gear', icon: 'gear', label: '환경설정' },
  { id: 'coupon', icon: 'gift', label: '쿠폰 발행' },
  { id: 'mall', icon: 'blocks', label: '제휴몰 입점' },
  { id: 'staff', icon: 'members', label: '직원관리' },
  { id: 'notice', icon: 'bell', label: '공지사항' },
];

const TILE_SLOTS = 8;
const TILE_KEY = 'chak.merchant.tiles';
const DEFAULT_TILES = TILE_CATALOG.slice(0, TILE_SLOTS).map((t) => t.id);

const loadTiles = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(TILE_KEY) ?? 'null');
    // 저장된 값이 깨졌거나 카탈로그가 바뀌었으면 조용히 기본값으로 돌아간다
    if (Array.isArray(v) && v.length === TILE_SLOTS &&
        v.every((x) => TILE_CATALOG.some((t) => t.id === x))) return v;
  } catch {
    /* 저장소를 못 읽는 브라우저(사파리 프라이빗 등) — 기본값이면 충분하다 */
  }
  return DEFAULT_TILES;
};

export function MerchantApp() {
  // 어느 매장으로 들어갈지 묻지 않는다 — 게이트를 지났으면 바로 가맹점 앱이다
  const { me, booting, error } = useAutoSession('merchant');
  const [scr, setScr] = useState<Scr>({ s: 'home' });
  // 조회기간은 홈과 매출내역이 함께 쓴다 — 화면마다 따로 두면 같은 숫자가
  // 두 자로 재어져 안 맞는 것처럼 읽힌다 (매뉴얼 p.73·p.78)
  const [period, setPeriod] = useState<PeriodId>('week');
  const [tiles, setTiles] = useState<string[]>(loadTiles);
  const [editingTiles, setEditingTiles] = useState(false);
  const { toasts, push, dismiss } = useToasts();
  const chime = useChime();

  const saveTiles = (next: string[]) => {
    setTiles(next);
    setEditingTiles(false);
    try {
      localStorage.setItem(TILE_KEY, JSON.stringify(next));
    } catch {
      /* 저장이 막혀도 이번 세션 동안은 바뀐 대로 쓴다 */
    }
  };

  const summary = usePoll<any>(() => api('/merchant/summary'), 3000, [me?.id]);
  const approvals = usePoll<any[]>(() => api('/merchant/refund-approvals'), 3000, [me?.id]);
  const history = usePoll<any>(() => api('/me/history'), 4000, [me?.id]);

  useSSE(
    '/merchant/feed',
    (type, d) => {
      // 손님이 보는 앞에서 1초 안에 울리는 것이 목표 (spec §12)
      if (type === 'payment.preconfirmed') {
        chime();
        push('결제 도착', 'ok', 5000, `${won(d.amount)} · 방금 수령`);
      }
      if (type === 'cancel.requested') {
        chime();
        push('환불 승인 요청', 'warn', 6000, `${won(d.amount)} · ${d.userName}`);
        void approvals.refresh();
      }
      if (type === 'cancel.resolved') void approvals.refresh();
      void summary.refresh();
      void history.refresh();
    },
    !!me && !!getToken(),
  );

  /**
   * 고를 화면이 없으므로 '페르소나 로그아웃'은 갈 곳이 없다 — 지워도 곧바로 같은
   * 매장으로 다시 들어올 뿐이다. 여기서 로그아웃은 데모에서 나가는 것을 뜻한다.
   */
  const logout = () => {
    signOutDemo();
    window.dispatchEvent(new Event(GATE_EXPIRED_EVENT));
  };

  const shell = (children: ReactNode) => (
    <PhoneShell toasts={toasts} onDismissToast={dismiss}>
      {children}
    </PhoneShell>
  );

  if (booting) {
    return shell(
      <Screen>
        <Scroll>
          <div className="li__empty">불러오는 중…</div>
        </Scroll>
      </Screen>,
    );
  }

  if (!me) {
    return shell(
      <Screen>
        <Scroll>
          <Banner tone="bad">
            앱을 열지 못했습니다 — {error || '알 수 없는 오류'}
          </Banner>
        </Scroll>
      </Screen>,
    );
  }

  const refreshAll = () => {
    void summary.refresh();
    void approvals.refresh();
    void history.refresh();
  };
  const go = (s: Scr) => setScr(s);
  const list = approvals.data ?? [];
  const req = (id: string) => list.find((c: any) => c.id === id);

  const body = (() => {
    switch (scr.s) {
      case 'home':
        return (
          <Home
            me={me}
            s={summary.data}
            pending={list.length}
            history={history.data}
            period={period}
            setPeriod={setPeriod}
            tiles={tiles}
            onEditTiles={() => setEditingTiles(true)}
            go={go}
          />
        );
      case 'qr':
        return <StandQr me={me} go={go} />;
      case 'qr-amount':
        return <AppQrAmount go={go} push={push} />;
      case 'qr-show':
        return <QrShow qr={scr.qr} me={me} go={go} push={push} />;
      case 'refunds':
        return <RefundList list={list} history={history.data} go={go} />;
      case 'refund-detail':
        return <RefundDetail c={req(scr.id)} s={summary.data} go={go} push={push} onDone={refreshAll} />;
      case 'refund-reject':
        return <RefundReject c={req(scr.id)} go={go} push={push} onDone={refreshAll} />;
      case 'refund-waiting':
        return <RefundWaiting scr={scr} go={go} />;
      case 'refund-done':
        return <RefundDone scr={scr} go={go} />;
      case 'refund-rejected':
        return <RefundRejected scr={scr} go={go} />;
      case 'swap':
        return <Swap s={summary.data} go={go} push={push} onDone={refreshAll} />;
      case 'swap-done':
        return <SwapDone scr={scr} go={go} />;
      case 'sales':
        return (
          <Sales
            history={history.data}
            period={period}
            setPeriod={setPeriod}
            initialTab={scr.tab}
            go={go}
          />
        );
      case 'sales-medium':
        return (
          <SalesMedium
            history={history.data}
            period={period}
            setPeriod={setPeriod}
            medium={scr.medium}
            go={go}
          />
        );
      case 'menu':
        return <AllMenu pending={list.length} go={go} onLogout={logout} />;
      case 'accounts':
        return <Accounts me={me} s={summary.data} go={go} />;
      case 'mypage':
        return <MyPage me={me} s={summary.data} go={go} onLogout={logout} />;
    }
  })();

  const tabs = TABS.map((t) => (t.id === 'refunds' && list.length ? { ...t, badge: list.length } : t));

  // 탭바는 홈에만 둔다 — 사용자 앱과 같은 규칙 (ref-images/)
  return shell(
    <>
      {body}
      {scr.s === 'home' && (
        <TabBar tabs={tabs} active="home" onSelect={(id) => go({ s: id } as Scr)} />
      )}
      {/* 시트는 화면·탭바 위를 통째로 덮으므로 셸 바로 아래에 둔다 */}
      {editingTiles && (
        <MenuEditSheet tiles={tiles} onSave={saveTiles} onClose={() => setEditingTiles(false)} />
      )}
    </>,
  );
}

const isToday = (d: string) => new Date(d).toDateString() === new Date().toDateString();

/**
 * 환불된 만큼은 매출이 아니다. 부분 환불이면 남은 금액만 매출로 잡는다.
 *
 * 승인 대기 중인 환불(pendingCancel)은 아직 빼지 않는다 — 가맹점이 승인하기
 * 전까지는 돈이 실제로 돌아가지 않았고, 화면에도 '승인 대기' 태그로 따로 선다.
 */
const netOf = (p: any) => BigInt(p.amount) - BigInt(p.cancelledAmount ?? '0');
const isRefunded = (p: any) => BigInt(p.cancelledAmount ?? '0') > 0n;

/**
 * 결제 한 줄의 금액 칸. 환불이 있었다면 원 금액을 취소선으로 남겨 두고 — 영수증에서
 * 지워지지 않는 것과 같다 — 실제로 손에 남은 금액을 옆에 세운다. 전액 환불이면
 * 남은 금액이 0이라 취소선 그은 원 금액만 보인다.
 */
function PayAmount({ p }: { p: any }) {
  if (!isRefunded(p)) return <>+{num(p.amount)}원</>;
  const net = netOf(p);
  return (
    <>
      <span className="void">+{num(p.amount)}원</span>
      {net > 0n && <span className="net">+{num(net)}원</span>}
    </>
  );
}

// ─── 홈 ────────────────────────────────────────────────────────────

function Home({ me, s, pending, history, period, setPeriod, tiles, onEditTiles, go }: any) {
  const r = periodRange(period);
  const payments: any[] = (history?.payments ?? []).filter((p: any) => inRange(p.createdAt, r));
  // 출금은 상환(상품권→원화)과 짝을 이뤄 한 요청에서 함께 만들어진다. 둘을 다
  // 세면 같은 돈이 두 번 잡히므로 지갑 밖으로 나간 쪽만 센다 (server.ts)
  const payouts: any[] = (history?.settlements ?? []).filter(
    (x: any) => x.kind === 'withdraw' && inRange(x.createdAt, r),
  );

  const sales = payments.reduce((a: bigint, p: any) => a + netOf(p), 0n);
  const refundCount = payments.filter(isRefunded).length;
  const cancelReq = payments.filter((p: any) => BigInt(p.pendingCancel ?? '0') > 0n).length;
  const outDone = payouts.filter((w: any) => w.status === 'completed');
  const outWait = payouts.filter((w: any) => !['completed', 'failed'].includes(w.status));
  const outSum = outDone.reduce((a: bigint, w: any) => a + BigInt(w.amount), 0n);
  const periodLabel = PERIODS.find((x) => x.id === period)?.label ?? '';
  // 보류가 있으면 카드의 잔액과 '출금하기'의 상한이 갈린다. 눌러 보고서야 알면
  // 잔액이 틀린 것처럼 읽히므로, 카드 띠에서 미리 갈라 준다
  const hold = BigInt(s?.softHold ?? '0');

  return (
    <Screen>
      <AppHeader lead={<span className="store-name">{me.name}</span>}>
        <HeadIcon
          n="bell"
          label="환불 승인 요청"
          dot={pending > 0}
          onClick={() => go({ s: 'refunds' })}
        />
        <HeadIcon n="user" label="가맹점 정보" onClick={() => go({ s: 'mypage' })} />
      </AppHeader>

      <Scroll flush>
        <div className="home-top">
          <PeriodBar value={period} onChange={setPeriod} />

          <StatCard
            icon="receipt"
            label="총 매출 금액"
            more="매출내역보기"
            onMore={() => go({ s: 'sales', tab: 'pay' })}
            amount={<Won v={sales} />}
            chips={[
              { label: '결제완료', value: num(payments.length), tone: 'pos' },
              { label: '취소요청', value: num(cancelReq), tone: cancelReq ? 'neg' : undefined },
            ]}
          />

          <StatCard
            icon="bank"
            label="총 출금(정산) 금액"
            more="출금내역보기"
            onMore={() => go({ s: 'sales', tab: 'settle' })}
            amount={<Won v={outSum} />}
            chips={[
              { label: '출금완료', value: num(outDone.length) },
              {
                label: '진행 중',
                value: num(outWait.length),
                tone: outWait.length ? 'neg' : undefined,
              },
            ]}
          />

          <VoucherCard
            tone="merchant"
            name="가맹점 지갑"
            lead={
              <>
                지갑 잔액
                <br />
                {won(s?.unsettledLct)}
              </>
            }
            badge="출금하기"
            hint={
              hold > 0n ? (
                // 보류액과 출금 가능액은 서로 다른 두 사실이다 — 한 줄에 이어 붙이면
                // 어느 쪽이 지금 뺄 수 있는 돈인지 눈으로 갈라내기 어렵다
                <span className="vc-lines">
                  <span>
                    승인 대기로 <b>{won(hold)}</b> 보류
                  </span>
                  <span>
                    출금 가능 <b>{won(s?.payoutable)}</b>
                  </span>
                </span>
              ) : (
                <>
                  결제 <b>{payments.length}건</b> · 환불 <b>{refundCount}건</b> · {periodLabel}
                </>
              )
            }
            onClick={() => go({ s: 'swap' })}
          />

          {pending > 0 && (
            <button className="rf-banner wait" onClick={() => go({ s: 'refunds' })}>
              <span className="rfi">
                <Ic n="refund" className="ic sm" />
              </span>
              <span>
                <b>환불 승인 대기 {pending}건</b>
                <span>승인하면 즉시 차감·환급됩니다</span>
              </span>
              <Ic n="chevron" className="ic sm rf-chev" />
            </button>
          )}

          <button className="manage-link" onClick={() => go({ s: 'accounts' })}>
            <Ic n="wallet" className="ic sm" />
            지갑 관리
          </button>
        </div>

        <Sheet>
          <div className="sec-row" style={{ margin: '0 8px 2px' }}>
            <button className="more" onClick={onEditTiles}>
              메뉴편집
              <Ic n="chevron" className="ic sm" />
            </button>
          </div>
          <TileGrid>
            {tiles.map((id: string) => {
              const t = TILE_CATALOG.find((x) => x.id === id);
              if (!t) return null;
              return (
                <Tile
                  key={t.id}
                  icon={t.icon}
                  label={t.label}
                  badge={t.id === 'refunds' ? pending : undefined}
                  onClick={t.scr ? () => go(t.scr as Scr) : undefined}
                />
              );
            })}
          </TileGrid>

          <div className="sec-row" style={{ margin: '18px 8px 10px' }}>
            <b>수령 내역</b>
            <span className="more">{periodLabel}</span>
          </div>
          <div className="list flat">
            {payments.slice(0, 8).map((p) => (
              <Li
                key={p.id}
                icon={<Ic n="won" className="ic" />}
                title={mask(p.userName)}
                tag={
                  isRefunded(p) ? <span className="stag done">환불됨</span>
                    : BigInt(p.pendingCancel ?? '0') > 0n ? <span className="stag wait">승인 대기</span>
                      : <span className="stag qr">{mediumInfo(mediumOf(p)).short}</span>
                }
                // 오늘만 볼 때는 시각이면 충분하지만, 일주일·1개월에서는 날짜가
                // 없으면 '18:00'이 어느 날인지 알 수 없다
                sub={`${period === 'today' ? hhmm(p.createdAt) : mdhm(p.createdAt)} · ${statusLabel(p.status)}`}
                amount={<PayAmount p={p} />}
                tone={isRefunded(p) ? undefined : 'pos'}
              />
            ))}
            {!payments.length && (
              <div className="li__empty">{periodLabel} 안에 받은 결제가 없습니다</div>
            )}
          </div>
        </Sheet>
      </Scroll>
    </Screen>
  );
}

/**
 * 퀵메뉴 편집 — 8칸에 무엇을 둘지 고른다 (매뉴얼 p.73의 '메뉴편집').
 *
 * 고른 값은 이 브라우저에만 남는다. 서버에 둘 만한 설정이 아니고, 시연 중
 * 가맹점 기기에서 한 번 맞춰 두면 그 기기에서 계속 그대로면 충분하다.
 */
function MenuEditSheet({
  tiles,
  onSave,
  onClose,
}: {
  tiles: string[];
  onSave: (next: string[]) => void;
  onClose: () => void;
}) {
  const [sel, setSel] = useState<string[]>(tiles);
  const full = sel.length >= TILE_SLOTS;

  // 고른 순서를 그대로 자리 순서로 쓴다 — 카탈로그 순으로 되돌리면 방금 넣은
  // 칸이 엉뚱한 곳에 나타나 '내가 놓은 자리'를 잃는다
  const toggle = (id: string) =>
    setSel((v) => (v.includes(id) ? v.filter((x) => x !== id) : full ? v : [...v, id]));

  return (
    <BottomSheet
      title="메뉴편집"
      onClose={onClose}
      foot={
        <>
          <button className="btn-ghost" onClick={() => setSel(DEFAULT_TILES)}>
            기본값
          </button>
          <button className="btn-block" disabled={!full} onClick={() => onSave(sel)}>
            완료
          </button>
        </>
      }
    >
      <p className="me-count">
        퀵메뉴에 둘 {TILE_SLOTS}개를 고르십시오 · {sel.length}/{TILE_SLOTS}
      </p>
      {TILE_CATALOG.map((t) => {
        const on = sel.includes(t.id);
        return (
          <button
            key={t.id}
            className={`meopt ${on ? 'on' : ''}`}
            aria-pressed={on}
            disabled={!on && full}
            onClick={() => toggle(t.id)}
          >
            <Ic n={t.icon} className="ic me-ic" />
            <span className="me-l">{t.label}</span>
            <span className="me-k">{on && <Ic n="check" className="ic" />}</span>
          </button>
        );
      })}
    </BottomSheet>
  );
}

// ─── 결제 받기 (QR) ────────────────────────────────────────────────

/**
 * 스탠드 QR — 금액이 없는 고정 QR (매뉴얼 p.76, 블로그 '방법① 금액 미입력 QR').
 *
 * 결제받기를 누르면 여기부터 나온다. 카운터에서 가장 잦은 일이 "QR 보여 주고
 * 손님이 금액을 넣는 것"이기 때문이다 — 블로그가 "QR 스탠드가 없어도 휴대폰
 * 하나면 된다"고 말하는 자리가 정확히 이 화면이다.
 *
 * 서명만 있고 nonce가 없어 만료도 재사용 제한도 없다(apps/api/src/qr.ts).
 * 그래서 스탠드에 붙여 두는 QR과 같은 물건이고, 매출에는 STAND QR로 잡힌다.
 */
function StandQr({ me, go }: any) {
  const [qr, setQr] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api('/merchant/qr')
      .then((r) => alive && setQr(r))
      .catch((e: any) => alive && setErr(e.message));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Screen>
      <NavBar title="스탠드 QR" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="standqr">
          <div className="sq-store">{me.name}</div>
          <div className="sq-row">
            {/* 스탠드 QR은 하나뿐이다. 매뉴얼의 좌우 넘김 자리는 그대로 두되
                넘길 곳이 없으므로 눌리지 않는다 */}
            <button className="sq-arrow" aria-label="이전 QR" disabled>
              <Ic n="back" className="ic sm" />
            </button>
            {qr ? (
              <Qr value={qr.payload} size={188} />
            ) : (
              <div className="li__empty" style={{ width: 188 }}>
                {err ?? 'QR 발급 중…'}
              </div>
            )}
            <button className="sq-arrow" aria-label="다음 QR" disabled>
              <Ic n="chevron" className="ic sm" />
            </button>
          </div>
          <div className="sq-page tnum">1 / 1</div>

          <p className="sq-guide">
            고객에게 QR코드 이미지를 보여주고 앱을 통해 결제하도록 안내해 주십시오.
            <em>(고객이 결제금액 입력)</em>
          </p>
          <p className="sq-guide">
            고객에게 결제금액이 설정된 QR을 제공할 경우 아래 [APP 결제] 버튼을 누르십시오.
            <em>(가맹점에서 결제금액 입력)</em>
          </p>
        </div>
      </Scroll>
      <Foot>
        <button className="btn-block" onClick={() => go({ s: 'qr-amount' })}>
          APP 결제
        </button>
      </Foot>
    </Screen>
  );
}

/**
 * APP QR 금액 설정 — 가맹점이 금액을 넣어 QR을 만든다
 * (매뉴얼 p.77, 블로그 '방법② 금액 입력 QR').
 *
 * 과세/면세와 부가세 분해는 매뉴얼의 화면을 그대로 옮긴 것이되 표시일 뿐이다
 * (vatOf 참조) — 고른 값은 QR에도 결제에도 실리지 않는다.
 */
function AppQrAmount({ go, push }: any) {
  const [amount, setAmount] = useState('');
  const [taxable, setTaxable] = useState(true);
  const [busy, setBusy] = useState(false);
  const gross = BigInt(amount || '0');
  const { supply, vat } = vatOf(gross);

  const issue = async () => {
    setBusy(true);
    try {
      go({ s: 'qr-show', qr: await api(`/merchant/qr?amount=${gross}`) });
    } catch (e: any) {
      push(e.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <NavBar title="결제하기" onBack={() => go({ s: 'qr' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="sec-row" style={{ marginTop: 4 }}>
          <b>결제 금액정보</b>
        </div>

        <button
          className={`taxopt ${taxable ? 'on' : ''}`}
          aria-pressed={taxable}
          onClick={() => setTaxable(true)}
        >
          <span className="tk">{taxable && <Ic n="check" className="ic" />}</span>
          과세상품 (부가세 포함)
        </button>
        <button
          className={`taxopt ${taxable ? '' : 'on'}`}
          aria-pressed={!taxable}
          onClick={() => setTaxable(false)}
        >
          <span className="tk">{!taxable && <Ic n="check" className="ic" />}</span>
          면세상품
        </button>

        <input
          className="amt-input tnum"
          style={{ marginTop: 10 }}
          inputMode="numeric"
          aria-label="결제할 금액"
          placeholder="금액입력(원)"
          value={gross > 0n ? num(gross) : ''}
          onChange={(e) => setAmount(e.target.value.replace(/\D/g, '').slice(0, 12))}
        />
        <div className="addrow">
          {[1000, 5000, 10000].map((v) => (
            <button key={v} className="addbtn" onClick={() => setAmount(String(gross + BigInt(v)))}>
              +{num(v)}원
            </button>
          ))}
        </div>
        <p className="cnote center" style={{ margin: '12px 0 0' }}>
          금액 클릭시 받을 금액에 증가됩니다.
        </p>

        <div className="taxbox">
          <h6>최종 결제 금액</h6>
          {taxable ? (
            <>
              <KRow k="과세 공급가액">{won(supply)}</KRow>
              <KRow k="부가세">{won(vat)}</KRow>
            </>
          ) : (
            <KRow k="면세 공급가액">{won(gross)}</KRow>
          )}
          <div className="tb-total">
            <span>결제 금액</span>
            <b className="tnum">{num(gross)}원</b>
          </div>
        </div>
      </Scroll>
      <Foot>
        <button className="btn-block" disabled={busy || gross <= 0n} onClick={() => void issue()}>
          {busy ? <span className="spin" /> : '결제 QR코드 생성'}
        </button>
      </Foot>
    </Screen>
  );
}

/** 발급된 QR — 금액이 박힌 APP QR을 손님에게 내미는 화면 (매뉴얼 p.77) */
function QrShow({ qr, me, go, push }: any) {
  const now = useNow(1000);
  const left = qr.expiresAt ? Math.max(0, Math.floor((+new Date(qr.expiresAt) - now) / 1000)) : null;
  const mmss =
    left === null
      ? null
      : `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;

  return (
    <Screen>
      <NavBar
        title="결제 QR"
        onBack={() => go({ s: qr.amount ? 'qr-amount' : 'qr' })}
        onHome={() => go({ s: 'home' })}
      />
      <Scroll>
        <div className="showqr">
          <div className="qwrap">
            <Qr value={qr.payload} size={200} />
            <div className="store">{me.name}</div>
            {qr.amount && (
              <div className="amt-display" style={{ padding: '8px 0 0' }}>
                <div className="big tnum" style={{ fontSize: 28 }}>
                  결제금액 {num(qr.amount)}원
                </div>
              </div>
            )}
            {!qr.amount && <div className="warncheck">금액은 손님이 입력합니다</div>}
            {mmss && (
              <div className="timer">
                남은시간 <b>{mmss}</b>
              </div>
            )}
            {left === 0 && <div className="warncheck">만료되었습니다 · 다시 발급하십시오</div>}
          </div>
          <p className="cnote center" style={{ marginTop: 14 }}>
            고객 휴대폰의 지역상품권 chak 앱에서 결제를 선택한 다음 스캔해 주십시오.
          </p>
        </div>
      </Scroll>
      <Foot>
        <div className="foot-row">
          <button
            className="btn-ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(qr.payload);
              push('결제 코드를 복사했습니다', 'ok', 1500);
            }}
          >
            결제 코드 복사
          </button>
          <button className="btn-block" onClick={() => go({ s: 'home' })}>
            완료
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

// ─── 환불 승인 ─────────────────────────────────────────────────────

function RefundList({ list, history, go }: any) {
  const doneToday = (history?.payments ?? []).filter(
    (p: any) => isRefunded(p) && isToday(p.createdAt),
  );

  return (
    <Screen>
      <NavBar title="환불승인" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="sec-row" style={{ marginTop: 6 }}>
          <b>승인 대기</b>
          <span className="more">{list.length}건</span>
        </div>
        {list.length ? (
          <div className="list flat">
            {list.map((c: any) => (
              <Li
                key={c.id}
                icon={<Ic n="refund" className="ic" />}
                title={c.userName}
                sub={`${hhmm(c.requestedAt)} 요청${c.reason ? ` · ${c.reason}` : ''}`}
                amount={won(c.amount)}
                onClick={() => go({ s: 'refund-detail', id: c.id })}
              />
            ))}
          </div>
        ) : (
          <Empty icon="refund" text="승인 대기 중인 요청이 없습니다." />
        )}

        <div className="sec-row" style={{ marginTop: 18 }}>
          <b>처리 완료</b>
          <span className="more">오늘</span>
        </div>
        <div className="list flat">
          {doneToday.map((p: any) => (
            <Li
              key={p.id}
              icon={<Ic n="check" className="ic" />}
              title={p.userName}
              sub={`원 결제 ${won(p.amount)} · ${hhmm(p.createdAt)}`}
              amount={<>-{num(p.cancelledAmount)}원</>}
            />
          ))}
          {!doneToday.length && <div className="li__empty">오늘 처리한 환불이 없습니다</div>}
        </div>
      </Scroll>
    </Screen>
  );
}

function RefundDetail({ c, s, go, push, onDone }: any) {
  const [busy, setBusy] = useState(false);

  // 승인·반려는 체인과 PB를 거쳐 몇 초가 걸린다. 서버는 그 시작과 동시에 요청을
  // pending_approval에서 빼므로, 3초 폴링이 도는 사이 이 화면이 보고 있던 목록에서
  // 행이 사라진다. 그때마다 다시 찾는 구조라 처리 중에 화면이 '이미 처리된
  // 요청입니다'로 바뀌었다가 완료 화면으로 넘어갔다 — 사용자에게는 실패처럼 보인다.
  //
  // 열었을 때의 행을 붙들어 둔다. 빈 화면은 원래 의도대로 '남이 이미 처리한 요청을
  // 열었을 때'만 나온다.
  const [opened] = useState(c);
  const shown = c ?? opened;

  if (!shown) {
    return (
      <Screen>
        <NavBar title="환불 요청 상세" onBack={() => go({ s: 'refunds' })} onHome={() => go({ s: 'home' })} />
        <Scroll white>
          <Empty icon="check" text="이미 처리된 요청입니다." />
        </Scroll>
      </Screen>
    );
  }

  // 환불 재원은 상품권만이 아니다. 이미 원화로 바꿔 둔 정산 지갑 잔액도 그대로
  // 나간다 (cancel.resolveBranch의 S1·S2·S3). 상품권만 세면 '출금하기'가 상품권을
  // 원화로 바꿔 놓는 사이에 이 줄이 0원으로 떨어져, 승인하면 나갈 돈이 멀쩡히
  // 있는데도 가맹점은 '지갑에 돈이 없다'고 읽는다.
  //
  // 출금 지갑(payoutMkrw)은 세지 않는다 — 이미 빼 간 돈이고, 그 돈이 자동 환불
  // 대상에서 빠진다는 것은 출금하기 화면이 미리 알린 사실이다.
  const nowAmt = BigInt(s?.unsettledLct ?? '0') + BigInt(s?.settledMkrw ?? '0');
  const after = nowAmt - BigInt(shown.amount);
  const short = after < 0n;

  const approve = async () => {
    setBusy(true);
    try {
      const r = await api(`/merchant/refund-approvals/${shown.id}`, {
        method: 'POST',
        body: { approve: true, idempotencyKey: idem() },
      });
      onDone();
      // 승인은 받았지만 지금 줄 돈이 없는 경우. 실패로 끝내지 않고 매출이 들어오면
      // 자동으로 환급되므로, 가맹점에게는 '지금은 못 준다'는 사실만 분명히 알린다
      if (r.status === 'awaiting_funds') {
        push('지갑 잔액이 부족합니다', 'err', 6000, '매출이 들어오면 자동으로 환불됩니다');
        go({ s: 'refund-waiting', amount: shown.amount });
        return;
      }
      go({
        s: 'refund-done',
        amount: shown.amount,
        branch: r.branch ?? null,
        after: String(after > 0n ? after : 0n),
      });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <NavBar title="환불 요청 상세" onBack={() => go({ s: 'refunds' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="amt-display" style={{ padding: '12px 0 8px' }}>
          <div className="big tnum">{num(shown.amount)}원</div>
          <div className="hint">고객이 요청한 환불 금액</div>
        </div>
        <FieldCard>
          <FRow k="요청 번호" mono>
            {String(shown.id).slice(0, 8)}
          </FRow>
          <FRow k="원 결제">{won(shown.paymentAmount)}</FRow>
          <FRow k="요청 시각">{hhmm(shown.requestedAt)}</FRow>
          <FRow k="취소 사유">{shown.reason ?? '미기재'}</FRow>
          <FRow k="요청 고객">{shown.userName}</FRow>
          <FRow k="고객 상세정보" sub>
            표시되지 않음
          </FRow>
          <FRow k="응답 기한">{hhmm(shown.expiresAt)} · 무응답 시 자동 실패</FRow>
        </FieldCard>

        <FieldCard style={{ marginTop: 12 }}>
          {/* '지갑 잔액'이라 적지 않는다 — 홈과 가맹점 지갑 화면에서 그 이름은
              상품권 잔액 하나만 가리킨다. 여기 서는 숫자는 상품권과 정산 지갑
              원화를 합한, 이 환불에 실제로 쓸 수 있는 돈이다 */}
          <FRow k="환불 가능 잔액">
            <span className="tnum">{won(nowAmt)}</span>
          </FRow>
          <FRow k="승인 후 잔액">
            <span className="tnum">{won(after > 0n ? after : 0n)}</span>
          </FRow>
        </FieldCard>

        <div style={{ marginTop: 12 }}>
          {/* 돈이 모자라면 승인해도 그 자리에서 끝나지 않는다 — 서버는 실패로 두지
              않고 자금 대기에 세운다(cancel.executeCancel). 그 사실을 누르기 전에
              알려 주지 않으면, 승인 직후의 '지금은 환불할 수 없습니다' 화면이
              가맹점에게는 실패로 읽힌다 */}
          <Banner tone="warn">
            {short ? (
              <>
                요청 금액이 지금 있는 돈보다 큽니다. 승인하면 <b>매출이 들어오는 즉시</b> 자동으로
                환급됩니다.
              </>
            ) : (
              <>
                승인하면 <b>지갑에서 즉시 차감</b>되어 고객에게 환급됩니다. 그 자리에서 끝납니다.
              </>
            )}
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <div className="foot-row">
          <button className="btn-ghost" disabled={busy} onClick={() => go({ s: 'refund-reject', id: shown.id })}>
            반려
          </button>
          <button className="btn-block danger" disabled={busy} onClick={approve}>
            {busy ? <span className="spin" /> : '환불 승인'}
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

function RefundReject({ c, go, push, onDone }: any) {
  const [busy, setBusy] = useState(false);

  // 승인·반려는 체인과 PB를 거쳐 몇 초가 걸린다. 서버는 그 시작과 동시에 요청을
  // pending_approval에서 빼므로, 3초 폴링이 도는 사이 이 화면이 보고 있던 목록에서
  // 행이 사라진다. 그때마다 다시 찾는 구조라 처리 중에 화면이 '이미 처리된
  // 요청입니다'로 바뀌었다가 완료 화면으로 넘어갔다 — 사용자에게는 실패처럼 보인다.
  //
  // 열었을 때의 행을 붙들어 둔다. 빈 화면은 원래 의도대로 '남이 이미 처리한 요청을
  // 열었을 때'만 나온다.
  const [opened] = useState(c);
  const shown = c ?? opened;

  if (!shown) {
    return (
      <Screen>
        <NavBar title="요청 반려" onBack={() => go({ s: 'refunds' })} onHome={() => go({ s: 'home' })} />
        <Scroll white>
          <Empty icon="check" text="이미 처리된 요청입니다." />
        </Scroll>
      </Screen>
    );
  }

  const reject = async () => {
    setBusy(true);
    try {
      await api(`/merchant/refund-approvals/${shown.id}`, {
        method: 'POST',
        body: { approve: false, idempotencyKey: idem() },
      });
      onDone();
      go({ s: 'refund-rejected', amount: shown.amount });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <NavBar
        title="요청 반려"
        onBack={() => go({ s: 'refund-detail', id: shown.id })}
        onHome={() => go({ s: 'home' })}
      />
      <Scroll white>
        <FieldCard style={{ marginTop: 8 }}>
          <FRow k="요청 번호" mono>
            {String(shown.id).slice(0, 8)}
          </FRow>
          <FRow k="요청 금액">
            <span className="tnum">{won(shown.amount)}</span>
          </FRow>
          <FRow k="고객 사유">{shown.reason ?? '미기재'}</FRow>
        </FieldCard>

        <div style={{ marginTop: 16 }}>
          <Banner tone="warn">
            반려하면 고객 앱에 <b>“가맹점이 거절했습니다”</b>가 표시되고, 이후에는 고객과 직접
            협의(민사)로 넘어갑니다. 되돌릴 수 없습니다.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <div className="foot-row">
          <button className="btn-ghost" onClick={() => go({ s: 'refund-detail', id: shown.id })}>
            돌아가기
          </button>
          <button className="btn-block danger" disabled={busy} onClick={reject}>
            {busy ? <span className="spin" /> : '반려하기'}
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

function RefundDone({ scr, go }: any) {
  return (
    <Screen>
      <Success title="환불 승인 완료" amount={scr.amount} note="고객에게 즉시 환급되었습니다">
        <RR k="지갑에서 차감">-{won(scr.amount)}</RR>
        <RR k="처리 방식">승인 즉시 처리</RR>
        <RR k="남은 잔액" total>
          {won(scr.after)}
        </RR>
      </Success>
      <Foot>
        <button className="btn-block" onClick={() => go({ s: 'home' })}>
          확인
        </button>
      </Foot>
    </Screen>
  );
}

function RefundWaiting({ scr, go }: any) {
  return (
    <Screen>
      <Success
        tone="wait"
        title="지금은 환불할 수 없습니다"
        amount={scr.amount}
        note="지갑 잔액이 부족합니다"
      >
        <RR k="승인">완료</RR>
        <RR k="환불 시점" total>
          매출이 들어오는 즉시 자동 처리
        </RR>
      </Success>
      <Foot>
        <button className="btn-block" onClick={() => go({ s: 'home' })}>
          확인
        </button>
      </Foot>
    </Screen>
  );
}

function RefundRejected({ scr, go }: any) {
  return (
    <Screen>
      <Success
        tone="bad"
        title="요청을 반려했습니다"
        amount={scr.amount}
        note="고객 앱에 거절 사실이 전달됐습니다"
      >
        <RR k="처리">가맹점 반려</RR>
        <RR k="이후 절차" total>
          고객과 직접 협의
        </RR>
      </Success>
      <Foot>
        <button className="btn-block" onClick={() => go({ s: 'home' })}>
          확인
        </button>
      </Foot>
    </Screen>
  );
}

// ─── 스왑 · 출금 ───────────────────────────────────────────────────

function Swap({ s, go, push, onDone }: any) {
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);

  // 뺄 수 있는 상한은 보류를 뺀 자유 자금이다 — 아직 상품권인 돈과 앞선 출금이
  // 끊겨 정산 지갑에 원화로 남은 돈을 가리지 않는다. 원화로 바꾸는 일과 지갑으로
  // 보내는 일이 한 번에 일어나므로 가맹점이 고를 것은 금액 하나뿐이다.
  const cap = BigInt(s?.payoutable ?? '0');
  const amt = BigInt(amount || '0');

  const run = async () => {
    setBusy(true);
    try {
      await api('/merchant/payouts', { method: 'POST', body: { amount, idempotencyKey: idem() } });
      onDone();
      go({ s: 'swap-done', amount });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      {/* 사용자 앱의 go는 'back'을 받아 이력을 되감지만(User.tsx) 가맹점 앱의
          go는 화면을 바로 갈아끼운다 — 여기에 'back'을 주면 어느 case에도 걸리지
          않아 화면이 통째로 비었다. 다른 화면들처럼 갈 곳을 적는다 */}
      <NavBar title="출금하기" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="bal-row" style={{ paddingTop: 12 }}>
          <span className="lbl">출금 가능</span>
          <span className="amt tnum">
            <Won v={cap} />
          </span>
        </div>

        <FieldCard>
          <div className="fc-head">
            <Ic n="card" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">가맹점 지갑</span>
          </div>
          <div className="frow">
            <span className="fk">출금할 금액</span>
            <input
              className="fv-input tnum"
              type="number"
              inputMode="numeric"
              aria-label="출금할 금액"
              placeholder="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          {BigInt(s?.softHold ?? '0') > 0n && (
            <FRow k="환불 대기로 보류">
              <span style={{ color: '#A96D0A' }}>{won(s?.softHold)}</span>
            </FRow>
          )}
        </FieldCard>

        <div className="swap-arrow">
          <div className="sa">
            <Ic n="arrowDown" className="ic sm" />
          </div>
        </div>

        <FieldCard>
          <div className="fc-head">
            <Ic n="bank" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">출금 지갑 (원화 스테이블코인)</span>
          </div>
          <FRow k="받는 금액">{won(amt)}</FRow>
        </FieldCard>

        <div style={{ marginTop: 14 }}>
          <Banner tone="warn">
            출금한 금액은 자동 환불 대상에서 빠집니다. 이후 환불은 고객과 직접 협의해야 합니다.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <div className="row" style={{ padding: '0 4px 10px' }}>
          <button className="mini-btn" onClick={() => setAmount(String(cap))}>
            전액 {won(cap)}
          </button>
          {amt > cap && (
            <span className="cnote" style={{ color: 'var(--p-danger)' }}>
              가능 금액 초과
            </span>
          )}
        </div>
        <button className="btn-block" disabled={busy || amt <= 0n || amt > cap} onClick={run}>
          {busy ? <span className="spin" /> : '출금하기'}
        </button>
      </Foot>
    </Screen>
  );
}

function SwapDone({ scr, go }: any) {
  return (
    <Screen>
      <Success title="출금 완료" amount={scr.amount} note="출금 지갑으로 보냈습니다">
        <RR k="보낸 곳">가맹점 지갑</RR>
        <RR k="받는 곳">출금 지갑 (원화 스테이블코인)</RR>
        <RR k="처리" total>
          완료
        </RR>
      </Success>
      <Foot>
        <button className="btn-block" onClick={() => go({ s: 'home' })}>
          확인
        </button>
      </Foot>
    </Screen>
  );
}

// ─── 매출내역 ──────────────────────────────────────────────────────

const SALES_TABS = [
  { id: 'pay', label: '결제' },
  { id: 'refund', label: '환불' },
  { id: 'settle', label: '출금(정산)' },
  { id: 'tax', label: '세금계산서', off: true },
];

/**
 * 이 결제가 지금 어디에 있는가 — 매뉴얼의 '정산상태' 자리 (p.79).
 *
 * 이 PoC에는 은행 정산이 없으므로 '정산예정' 대신 그 돈을 지금 뺄 수 있는지를
 * 적는다. 환불 승인 대기분은 소프트 홀드로 묶여 실제로 뺄 수 없다 (spec §5.4).
 */
const payoutState = (p: any) =>
  netOf(p) === 0n ? '전액 환불'
    : BigInt(p.pendingCancel ?? '0') > 0n ? '환불 승인 대기로 보류'
      : ['completed', 'preconfirmed'].includes(p.status) ? '출금 가능'
        : statusLabel(p.status);

/**
 * 매출내역 — 매뉴얼의 '매출요약'(p.78).
 *
 * 결제 탭은 기간 총계 한 줄 아래에 결제매체별 줄을 세우고, 줄을 누르면 그 매체의
 * 건들로 들어간다. 100건을 한 번에 쏟는 것보다 "어느 QR로 얼마가 들어왔나"를
 * 먼저 보여 주는 편이 카운터에서 읽힌다.
 */
function Sales({ history, period, setPeriod, initialTab, go }: any) {
  const [tab, setTab] = useState<string>(initialTab ?? 'pay');
  const [receipt, setReceipt] = useState<any>(null);

  const r = periodRange(period);
  const payments: any[] = (history?.payments ?? []).filter((p: any) => inRange(p.createdAt, r));
  const settlements: any[] = (history?.settlements ?? []).filter((x: any) =>
    inRange(x.createdAt, r),
  );

  const body = () => {
    if (tab === 'settle') {
      // 상품권을 원화로 바꾼 기록과 출금 지갑으로 보낸 기록을 한 줄기로 보여 준다.
      // 합계는 지갑 밖으로 실제로 나간 것만 센다 — 둘을 더하면 같은 돈이 두 번
      // 잡히고, 진행 중·실패한 줄까지 더하면 홈의 '총 출금(정산) 금액'과 갈려
      // 홈에서 눌러 들어온 순간 숫자가 뛴다
      const out = settlements
        .filter((x) => x.kind === 'withdraw' && x.status === 'completed')
        .reduce((a: bigint, x: any) => a + BigInt(x.amount), 0n);
      return (
        <>
          <div style={{ padding: '0 0 14px' }}>
            <KRow k="이 기간 출금(정산) 합계">{won(out)}</KRow>
          </div>
          {settlements.length ? (
            <div className="list flat">
              {settlements.map((x) => (
                <Li
                  key={x.id}
                  icon={<Ic n={x.kind === 'redeem' ? 'swap' : 'bank'} className="ic" />}
                  title={x.kind === 'redeem' ? '원화로 전환' : '지갑으로 출금'}
                  tag={<StatusBadge status={x.status} />}
                  sub={mdhm(x.createdAt)}
                  amount={<>{num(x.amount)}원</>}
                />
              ))}
            </div>
          ) : (
            <Empty icon="bank" text="출금 내역이 없습니다." />
          )}
        </>
      );
    }

    if (tab === 'refund') {
      const rows = payments.filter(
        (p) => isRefunded(p) || BigInt(p.pendingCancel ?? '0') > 0n,
      );
      const sum = payments.reduce((a: bigint, p: any) => a + BigInt(p.cancelledAmount ?? '0'), 0n);
      return (
        <>
          <div style={{ padding: '0 0 14px' }}>
            <KRow k="이 기간 환불 합계">{won(sum)}</KRow>
          </div>
          {rows.length ? (
            <div className="list flat">
              {rows.map((p) => (
                <Li
                  key={p.id}
                  icon={<Ic n="refund" className="ic" />}
                  title={mask(p.userName)}
                  tag={
                    BigInt(p.pendingCancel ?? '0') > 0n ? (
                      <span className="stag wait">승인 대기</span>
                    ) : null
                  }
                  sub={`${mdhm(p.createdAt)} · 원 결제 ${won(p.amount)}`}
                  amount={<>-{num(p.cancelledAmount ?? p.pendingCancel)}원</>}
                  onClick={() => setReceipt(p)}
                />
              ))}
            </div>
          ) : (
            <Empty icon="refund" text="환불 내역이 없습니다." />
          )}
        </>
      );
    }

    // 결제 — 기간 총계 한 줄 + 결제매체별 요약
    const total = payments.reduce((a: bigint, p: any) => a + netOf(p), 0n);
    return (
      <>
        <SumRow
          head
          title="해당 기간 내 매출"
          count={num(payments.length)}
          amount={won(total)}
        />
        {MEDIA.map((m) => {
          const rows = payments.filter((p) => mediumOf(p) === m.id);
          const sum = rows.reduce((a: bigint, p: any) => a + netOf(p), 0n);
          return (
            <SumRow
              key={m.id}
              title={m.label}
              sub={m.sub}
              count={num(rows.length)}
              amount={won(sum)}
              onClick={rows.length ? () => go({ s: 'sales-medium', medium: m.id }) : undefined}
            />
          );
        })}
      </>
    );
  };

  return (
    <Screen>
      <NavBar title="매출내역" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <UTabs tabs={SALES_TABS} value={tab} onChange={setTab} />
      <PeriodBar bar value={period} onChange={setPeriod} />
      <Scroll white>{body()}</Scroll>
      {receipt && <Receipt p={receipt} onClose={() => setReceipt(null)} />}
    </Screen>
  );
}

/** 결제매체별 매출 상세 — 매뉴얼 p.79의 '매출내역 상세' */
function SalesMedium({ history, period, setPeriod, medium, go }: any) {
  const [receipt, setReceipt] = useState<any>(null);
  const m = mediumInfo(medium);
  const r = periodRange(period);
  const rows: any[] = (history?.payments ?? []).filter(
    (p: any) => inRange(p.createdAt, r) && mediumOf(p) === medium,
  );
  const sum = rows.reduce((a: bigint, p: any) => a + netOf(p), 0n);

  return (
    <Screen>
      <NavBar
        title="매출내역"
        onBack={() => go({ s: 'sales', tab: 'pay' })}
        onHome={() => go({ s: 'home' })}
      />
      <PeriodBar bar value={period} onChange={setPeriod} />
      <Scroll white>
        <SumRow head title={m.label} sub={m.sub} count={num(rows.length)} amount={won(sum)} />
        {rows.length ? (
          <div className="list flat">
            {rows.map((p) => (
              <Li
                key={p.id}
                icon={<Ic n="won" className="ic" />}
                title={mask(p.userName)}
                tag={
                  isRefunded(p) ? <span className="stag done">환불됨</span>
                    : BigInt(p.pendingCancel ?? '0') > 0n ? <span className="stag wait">승인 대기</span>
                      : null
                }
                sub={`${mdhm(p.createdAt)} · ${payoutState(p)}`}
                amount={<PayAmount p={p} />}
                tone={isRefunded(p) ? undefined : 'pos'}
                onClick={() => setReceipt(p)}
              />
            ))}
          </div>
        ) : (
          <Empty icon="receipt" text="매출 내역이 없습니다." />
        )}
      </Scroll>
      {receipt && <Receipt p={receipt} onClose={() => setReceipt(null)} />}
    </Screen>
  );
}

/**
 * 결제 상세(영수증) — 매뉴얼 p.79의 시트.
 *
 * 새 화면으로 밀지 않고 목록 위를 덮는다. 어느 줄을 열었는지 뒤에 그대로 보인다.
 */
function Receipt({ p, onClose }: { p: any; onClose: () => void }) {
  const gross = BigInt(p.amount);
  const { supply, vat } = vatOf(gross);
  const m = mediumInfo(mediumOf(p));
  const pending = BigInt(p.pendingCancel ?? '0');

  return (
    <BottomSheet title="결제 상세" onClose={onClose}>
      <div className="rcpt-top">
        <div className="who">{mask(p.userName)}</div>
        <div className="amt tnum">{num(gross)} 원</div>
      </div>

      <div className="rcpt-sec">
        <KRow k="과세 공급가액">{won(supply)}</KRow>
        <KRow k="부가가치세">{won(vat)}</KRow>
        <KRow k="면세 공급가액">{won(0)}</KRow>
        <KRow k="결제일시">{`${ymdDot(p.createdAt)} ${hhmm(p.createdAt)}`}</KRow>
        <KRow k="결제코드">
          <span className="mono">{String(p.id).slice(0, 8).toUpperCase()}</span>
        </KRow>
        <KRow k="출금(정산) 상태">{payoutState(p)}</KRow>
      </div>

      <div className="rcpt-sec">
        <h6>고객 결제방법</h6>
        <KRow k="결제 유형">{m.label}</KRow>
        <KRow k="지역사랑상품권">{won(gross)}</KRow>
      </div>

      {(isRefunded(p) || pending > 0n) && (
        <div className="rcpt-sec">
          <h6>환불</h6>
          {isRefunded(p) && <KRow k="환불 완료">-{num(p.cancelledAmount)}원</KRow>}
          {pending > 0n && <KRow k="승인 대기">-{num(pending)}원</KRow>}
          <KRow k="남은 금액">{won(netOf(p))}</KRow>
        </div>
      )}

      <p className="cnote" style={{ padding: '12px 0 4px' }}>
        고객 상세정보는 가맹점에 표시되지 않습니다.
      </p>
    </BottomSheet>
  );
}

// ─── 전체메뉴 ──────────────────────────────────────────────────────

function AllMenu({ pending, go, onLogout }: any) {
  const leave = leaveApp();
  return (
    <Screen>
      <NavBar title="전체메뉴" onBack={() => go({ s: 'home' })} />
      <div className="menu-card-wrap">
        <div className="menu-card">
          <VoucherThumb tone="merchant" />
          <b>가맹점 지갑</b>
          <Ic n="chevronDown" className="ic" />
        </div>
      </div>

      <Scroll>
        <MenuGroup>
          <MenuRow icon="receipt" label="매출내역" onClick={() => go({ s: 'sales' })} />
          <MenuRow
            icon="refund"
            label="환불승인"
            note={pending ? `${pending}건 대기` : undefined}
            onClick={() => go({ s: 'refunds' })}
          />
          <MenuRow icon="scan" label="결제받기" onClick={() => go({ s: 'qr' })} />
          <MenuRow icon="swap" label="출금하기" onClick={() => go({ s: 'swap' })} />
        </MenuGroup>

        <MenuGroup>
          <MenuRow icon="bank" label="가맹점 지갑" onClick={() => go({ s: 'accounts' })} />
          <MenuRow icon="user" label="가맹점 정보" onClick={() => go({ s: 'mypage' })} />
          <MenuRow icon="chart" label="매출 분석" />
          <MenuRow icon="store" label="제휴몰 입점" />
          <MenuRow icon="gift" label="쿠폰 발행" />
          <MenuRow icon="gear" label="환경설정" />
        </MenuGroup>

        <TriRow
          items={[
            { label: '로그아웃', onClick: onLogout },
            { label: '공지사항' },
            { label: '고객센터' },
          ]}
        />
        {leave && (
          <button className="pill-btn" onClick={leave}>
            앱 선택으로
          </button>
        )}
      </Scroll>
    </Screen>
  );
}

// ─── 가맹점 지갑 · 가맹점 정보 ────────────────────────────────────────

function Accounts({ me, s, go }: any) {
  return (
    <Screen>
      <NavBar title="가맹점 지갑" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <div className="wdhead">
        <VoucherThumb tone="merchant" />
        <div className="wd-r">
          <div className="wd-name">지갑 잔액</div>
          <div className="wd-amt tnum">
            <Won v={s?.unsettledLct} />
          </div>
        </div>
      </div>
      <button className="wdrow" onClick={() => go({ s: 'swap' })}>
        <b>출금하기</b>
        <span className="wd-link">
          바로가기 <Ic n="chevron" className="ic sm" />
        </span>
      </button>
      <Band />

      <Scroll>
        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="won" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">가맹점 지갑</span>
          </div>
          <FRow k="지갑 잔액">{won(s?.unsettledLct)}</FRow>
          <FRow k="원화 스테이블코인">{won(s?.settledMkrw)}</FRow>
          {BigInt(s?.softHold ?? '0') > 0n && (
            <FRow k="승인 대기로 보류">
              <span style={{ color: '#A96D0A' }}>{won(s?.softHold)}</span>
            </FRow>
          )}
          {/* 출금하기 화면의 상한과 같은 값이어야 한다 — 한 이름이 두 숫자를
              가리키면 가맹점은 어느 쪽이 맞는지 알 길이 없다 */}
          <FRow k="출금 가능">{won(s?.payoutable)}</FRow>
        </FieldCard>

        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="bank" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">출금 지갑</span>
          </div>
          {/* 여기는 이미 빼 간 돈이 쌓이는 곳이다. 정산 지갑의 원화를 적던 때는
              출금이 끝날 때마다 0원으로 되돌아가 아무것도 알려 주지 못했다 */}
          <FRow k="잔액">{won(s?.payoutMkrw)}</FRow>
        </FieldCard>

        <div style={{ marginTop: 18 }}>
          <button className="btn-outline" disabled>
            <Ic n="plus" className="ic sm" />
            지갑 추가
          </button>
        </div>
        <p className="cnote center" style={{ marginTop: 12 }}>
          가맹점 등록 시 지갑 두 개가 자동으로 연결됩니다.
        </p>
      </Scroll>
    </Screen>
  );
}

function MyPage({ me, s, go, onLogout }: any) {
  const leave = leaveApp();
  return (
    <Screen>
      <NavBar title="가맹점 정보" onBack={() => go({ s: 'home' })} rightIcon="gear" rightLabel="환경설정" />
      <Hello name={me.name} />
      <Scroll>
        <MenuGroup>
          <MenuRow icon="store" label="가맹점 정보 변경" />
          <MenuRow
            icon="wallet"
            label="가맹점 지갑"
            note={won(s?.unsettledLct)}
            noteTone="plain"
            onClick={() => go({ s: 'accounts' })}
          />
          <MenuRow icon="swap" label="출금하기" onClick={() => go({ s: 'swap' })} />
          <MenuRow icon="receipt" label="매출내역" onClick={() => go({ s: 'sales' })} />
          <MenuRow icon="lock" label="간편비밀번호 재설정" />
          <MenuRow icon="monitor" label="PC로그인" />
          <MenuRow icon="gear" label="환경설정" />
        </MenuGroup>


        <button className="btn-ghost" onClick={onLogout}>
          로그아웃
        </button>
        {leave && (
          <button className="pill-btn" onClick={leave}>
            앱 선택으로
          </button>
        )}
      </Scroll>
    </Screen>
  );
}
