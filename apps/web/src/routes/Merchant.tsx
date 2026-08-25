import { useEffect, useState, type ReactNode } from 'react';
import {
  PhoneShell,
  Screen,
  Scroll,
  Foot,
  FieldCard,
  FRow,
  Banner,
  Success,
  RR,
  Li,
  Won,
  Ic,
  Qr,
  StatusBadge,
  statusLabel,
  AppHeader,
  HeadIcon,
  NavBar,
  TabBar,
  Sheet,
  VoucherCard,
  VoucherThumb,
  TileGrid,
  Tile,
  MenuGroup,
  MenuRow,
  TriRow,
  UTabs,
  Empty,
  KRow,
  Hello,
  Band,
  BottomSheet,
  PeriodBar,
  PERIODS,
  StatCard,
  SumRow,
  inRange,
  periodRange,
  ymdDot,
  type PeriodId,
  type IconName,
  type TabDef,
  api,
  idem,
  getToken,
  useAutoSession,
  usePoll,
  useSSE,
  useToasts,
  useChime,
  useNow,
  won,
  num,
  hhmm,
  mdhm,
} from '@chak/ui';
import { leaveApp, leaveDemo } from '../session.ts';

/**
 * Merchant app — merchant features on the same chak shell (ref-images/) as the
 * user app.
 *
 *   tab bar  홈 · 환불승인 · 결제받기(QR) · 매출내역 · 전체메뉴
 *   home     period → sales/payout cards → wallet card → white-sheet quick menu
 *   below    출금하기 · 가맹점 지갑 · 가맹점 정보
 *
 * This is read at the counter with a customer waiting, so home gives the most
 * room to "how much came in" and "is anything waiting for approval".
 *
 * The layout follows the chak merchant manual (p.73~87).
 *
 *   · One period (today/week/month) cuts home and sales by the same measure.
 *   · 결제받기 starts at the stand QR (customer enters the amount) and moves on
 *     to the APP QR (merchant enters it) — manual p.76~77, blog '방법①·②'.
 *   · Sales drills summary → medium → item → receipt (p.78~79).
 *
 * There is no settlement in this PoC — not a bank deposit cycle but a single
 * action converting vouchers to won and sending them to the payout wallet
 * (/merchant/payouts in server.ts). The label reads '출금(정산)' so readers of
 * the manual are not lost.
 */

type Scr =
  // tabs
  | { s: 'home' }
  | { s: 'refunds' }
  | { s: 'qr' }
  | { s: 'sales'; tab?: string }
  | { s: 'menu' }
  // taking payment — stand QR → (enter amount) APP QR → issued QR
  | { s: 'qr-amount' }
  | { s: 'qr-show'; qr: any }
  // sales drilldown
  | { s: 'sales-medium'; medium: MediumId }
  // refund approval
  | { s: 'refund-detail'; id: string }
  | { s: 'refund-reject'; id: string }
  | { s: 'refund-done'; amount: string; branch: string | null; after: string }
  | { s: 'refund-waiting'; amount: string }
  | { s: 'refund-rejected'; amount: string }
  // payout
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

// ─── Payment media ──────────────────────────────────────────────────

/**
 * chak splits sales by payment medium (manual p.78).
 *
 * We issue only two kinds of QR and the server does not flag them separately —
 * only an amount-bearing QR leaves a nonce, so `qrKind` is the medium
 * (apps/api/src/domain/payment.ts). The manual's '원격결제' is not in this PoC.
 */
type MediumId = 'app' | 'stand';

const MEDIA: { id: MediumId; label: string; short: string; sub: string }[] = [
  { id: 'app', label: '가맹점 APP QR', short: 'APP QR', sub: '가맹점이 금액을 입력한 QR' },
  { id: 'stand', label: '가맹점 STAND QR', short: 'STAND QR', sub: '고객이 금액을 입력한 QR' },
];

const mediumOf = (p: any): MediumId => (p.qrKind === 'stand' ? 'stand' : 'app');
const mediumInfo = (id: MediumId) => MEDIA.find((m) => m.id === id)!;

/**
 * Mask the customer name — the manual's '강*지'.
 *
 * Skimming sales needs a marker that tells rows apart, not an identity. That is
 * this PoC's whole subject, so the screens keep the same rule. Refund approval,
 * where the merchant judges with the customer present, keeps the full name.
 */
const mask = (n?: string | null) => {
  const c = [...(n ?? '')];
  if (c.length < 2) return n || '고객';
  if (c.length === 2) return `${c[0]}*`;
  return `${c[0]}${'*'.repeat(c.length - 2)}${c[c.length - 1]}`;
};

/**
 * VAT split — the manual's '과세 공급가액 / 부가세' (p.77·p.79).
 *
 * Display only. This PoC carries no tax flag on a payment (no column in the
 * payments table), so the screen backs out 10% and stores nothing. Rounding is
 * down, to match the manual: 20,000원 gives 18,181 + 1,819.
 */
const vatOf = (gross: bigint) => {
  const supply = (gross * 10n) / 11n;
  return { supply, vat: gross - supply };
};

// ─── Quick-menu editing ─────────────────────────────────────────────

/**
 * Every tile that can sit in the home quick menu (manual p.73, '메뉴편집').
 *
 * A tile without `scr` is a feature this PoC does not implement — same slot,
 * same look, no response to a tap (the rule in packages/ui/src/appchrome.tsx).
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
    // Fall back to defaults quietly if the stored value broke or the catalog changed
    if (
      Array.isArray(v) &&
      v.length === TILE_SLOTS &&
      v.every((x) => TILE_CATALOG.some((t) => t.id === x))
    )
      return v;
  } catch {
    /* browsers that cannot read storage (Safari private, …) — defaults suffice */
  }
  return DEFAULT_TILES;
};

export function MerchantApp() {
  // No asking which store to enter — past the gate is straight into the merchant app
  const { me, booting, error } = useAutoSession('merchant');
  const [scr, setScr] = useState<Scr>({ s: 'home' });
  // Home and sales share one period — per-screen state measures the same
  // number two ways and reads as a mismatch (manual p.73·p.78)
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
      /* even if the write is blocked, the change holds for this session */
    }
  };

  const summary = usePoll<any>(() => api('/merchant/summary'), 3000, [me?.id]);
  const approvals = usePoll<any[]>(() => api('/merchant/refund-approvals'), 3000, [me?.id]);
  const history = usePoll<any>(() => api('/me/history'), 4000, [me?.id]);

  useSSE(
    '/merchant/feed',
    (type, d) => {
      // Target: it rings within 1s while the customer watches (spec §12)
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
          <Banner tone="bad">앱을 열지 못했습니다 — {error || '알 수 없는 오류'}</Banner>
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
        return (
          <RefundDetail c={req(scr.id)} s={summary.data} go={go} push={push} onDone={refreshAll} />
        );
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
        return <AllMenu pending={list.length} go={go} onLogout={leaveDemo} />;
      case 'accounts':
        return <Accounts me={me} s={summary.data} go={go} />;
      case 'mypage':
        return <MyPage me={me} s={summary.data} go={go} onLogout={leaveDemo} />;
    }
  })();

  const tabs = TABS.map((t) =>
    t.id === 'refunds' && list.length ? { ...t, badge: list.length } : t,
  );

  // The tab bar lives on home only — same rule as the user app (ref-images/)
  return shell(
    <>
      {body}
      {scr.s === 'home' && (
        <TabBar tabs={tabs} active="home" onSelect={(id) => go({ s: id } as Scr)} />
      )}
      {/* The sheet covers screen and tab bar entirely, so it sits directly under the shell */}
      {editingTiles && (
        <MenuEditSheet tiles={tiles} onSave={saveTiles} onClose={() => setEditingTiles(false)} />
      )}
    </>,
  );
}

const isToday = (d: string) => new Date(d).toDateString() === new Date().toDateString();

/**
 * A refunded amount is not sales; a partial refund counts only the remainder.
 *
 * Refunds awaiting approval (pendingCancel) are not deducted yet — no money has
 * gone back until the merchant approves, and the screen stands them apart under
 * a '승인 대기' tag.
 */
const netOf = (p: any) => BigInt(p.amount) - BigInt(p.cancelledAmount ?? '0');
const isRefunded = (p: any) => BigInt(p.cancelledAmount ?? '0') > 0n;

/**
 * The amount cell of a payment row. After a refund the original stays struck
 * through — as it would on a receipt — with what was actually kept beside it.
 * A full refund leaves 0, so only the struck-through original shows.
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

// ─── Home ───────────────────────────────────────────────────────────

function Home({ me, s, pending, history, period, setPeriod, tiles, onEditTiles, go }: any) {
  const r = periodRange(period);
  const payments: any[] = (history?.payments ?? []).filter((p: any) => inRange(p.createdAt, r));
  // A payout is created together with its redemption (voucher → won) in one
  // request. Counting both double-counts the same money, so only the leg that
  // left the wallet is counted (server.ts)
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
  // With a hold, the card's balance and the payout ceiling diverge. Finding
  // that out only after tapping makes the balance look wrong, so the card's
  // strip splits them up front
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
                // Held and payable are two different facts — run together on
                // one line, it is hard to see which is withdrawable now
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
                  isRefunded(p) ? (
                    <span className="stag done">환불됨</span>
                  ) : BigInt(p.pendingCancel ?? '0') > 0n ? (
                    <span className="stag wait">승인 대기</span>
                  ) : (
                    <span className="stag qr">{mediumInfo(mediumOf(p)).short}</span>
                  )
                }
                // Time alone suffices for today, but over a week or a month
                // '18:00' says nothing about which day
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
 * Quick-menu editing — pick what fills the 8 slots (manual p.73, '메뉴편집').
 *
 * The choice lives in this browser only. It is not server-worthy config, and
 * setting it once on the demo's merchant device is enough.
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

  // Selection order is slot order — sorting back to catalog order drops a
  // just-added tile somewhere unexpected, losing the placement just made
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

// ─── Taking payment (QR) ────────────────────────────────────────────

/**
 * Stand QR — a fixed QR with no amount (manual p.76, blog '방법① 금액 미입력 QR').
 *
 * 결제받기 opens here because the commonest thing at a counter is showing the
 * QR and letting the customer enter the amount — exactly the screen the blog
 * means by "a phone is enough, no QR stand needed".
 *
 * It carries a signature but no nonce, so it never expires and reuse is
 * unrestricted (apps/api/src/qr.ts). It is the same object as the QR taped to a
 * stand, and sales record it as STAND QR.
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
            {/* There is only one stand QR. The manual's left/right pager stays
                in place but has nowhere to go, so it is disabled */}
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
 * APP QR amount entry — the merchant sets the amount and issues the QR
 * (manual p.77, blog '방법② 금액 입력 QR').
 *
 * Taxable/exempt and the VAT split copy the manual's screen but are display
 * only (see vatOf) — the choice rides on neither the QR nor the payment.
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

/** Issued QR — the amount-bearing APP QR held out to the customer (manual p.77) */
function QrShow({ qr, me, go, push }: any) {
  const now = useNow(1000);
  const left = qr.expiresAt
    ? Math.max(0, Math.floor((+new Date(qr.expiresAt) - now) / 1000))
    : null;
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

// ─── Refund approval ────────────────────────────────────────────────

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

  // Approve and reject take seconds through the chain and PB, and the server
  // drops the request from pending_approval the moment it starts — so the 3s
  // poll makes the row vanish from the list this screen reads. Looking it up on
  // every render turned the screen into '이미 처리된 요청입니다' mid-flight
  // before the success screen, which reads as failure.
  //
  // Hold the row as it was on open. The empty state then appears only for what
  // it was meant for: opening a request someone else already handled.
  const [opened] = useState(c);
  const shown = c ?? opened;

  if (!shown) {
    return (
      <Screen>
        <NavBar
          title="환불 요청 상세"
          onBack={() => go({ s: 'refunds' })}
          onHome={() => go({ s: 'home' })}
        />
        <Scroll white>
          <Empty icon="check" text="이미 처리된 요청입니다." />
        </Scroll>
      </Screen>
    );
  }

  // Refunds are not funded from vouchers alone; won already converted into the
  // settlement wallet goes out too (S1/S2/S3 in cancel.resolveBranch). Counting
  // vouchers only dropped this line to 0 while a payout was converting them, so
  // the merchant read "no money in the wallet" although approval would have
  // paid fine.
  //
  // The payout wallet (payoutMkrw) is excluded — that money is already taken
  // out, and the payout screen says up front it leaves auto-refund behind.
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
      // Approved, but nothing to pay with right now. Not a failure — it refunds
      // automatically once sales arrive, so state plainly only that it cannot pay yet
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
      <NavBar
        title="환불 요청 상세"
        onBack={() => go({ s: 'refunds' })}
        onHome={() => go({ s: 'home' })}
      />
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
          {/* Not labelled '지갑 잔액' — on home and the wallet screen that name
              means the voucher balance alone. This number is vouchers plus
              settlement-wallet won: what this refund can actually draw on */}
          <FRow k="환불 가능 잔액">
            <span className="tnum">{won(nowAmt)}</span>
          </FRow>
          <FRow k="승인 후 잔액">
            <span className="tnum">{won(after > 0n ? after : 0n)}</span>
          </FRow>
        </FieldCard>

        <div style={{ marginTop: 12 }}>
          {/* Short of funds, approval does not finish on the spot — the server
              queues it for funds rather than failing (cancel.executeCancel).
              Left unsaid before the tap, the '지금은 환불할 수 없습니다' screen
              right after approval reads as failure */}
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
          <button
            className="btn-ghost"
            disabled={busy}
            onClick={() => go({ s: 'refund-reject', id: shown.id })}
          >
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

  // Approve and reject take seconds through the chain and PB, and the server
  // drops the request from pending_approval the moment it starts — so the 3s
  // poll makes the row vanish from the list this screen reads. Looking it up on
  // every render turned the screen into '이미 처리된 요청입니다' mid-flight
  // before the success screen, which reads as failure.
  //
  // Hold the row as it was on open. The empty state then appears only for what
  // it was meant for: opening a request someone else already handled.
  const [opened] = useState(c);
  const shown = c ?? opened;

  if (!shown) {
    return (
      <Screen>
        <NavBar
          title="요청 반려"
          onBack={() => go({ s: 'refunds' })}
          onHome={() => go({ s: 'home' })}
        />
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

// ─── Swap · payout ──────────────────────────────────────────────────

function Swap({ s, go, push, onDone }: any) {
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);

  // The ceiling is free funds after the hold — it does not distinguish money
  // still in vouchers from won left in the settlement wallet by an interrupted
  // payout. Conversion and transfer happen in one go, so the only thing the
  // merchant chooses is the amount.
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
      {/* The user app's go takes 'back' and rewinds history (User.tsx); the
          merchant app's go swaps the screen directly — passing 'back' here
          matched no case and blanked the screen. Name the destination, as the
          other screens do */}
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
              <span style={{ color: 'var(--p-wait)' }}>{won(s?.softHold)}</span>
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

// ─── Sales ──────────────────────────────────────────────────────────

const SALES_TABS = [
  { id: 'pay', label: '결제' },
  { id: 'refund', label: '환불' },
  { id: 'settle', label: '출금(정산)' },
  { id: 'tax', label: '세금계산서', off: true },
];

/**
 * Where this payment stands — the manual's '정산상태' slot (p.79).
 *
 * With no bank settlement in this PoC, it says whether the money is
 * withdrawable now instead of '정산예정'. Amounts awaiting refund approval are
 * bound by the soft hold and genuinely cannot be withdrawn (spec §5.4).
 */
const payoutState = (p: any) =>
  netOf(p) === 0n
    ? '전액 환불'
    : BigInt(p.pendingCancel ?? '0') > 0n
      ? '환불 승인 대기로 보류'
      : ['completed', 'preconfirmed'].includes(p.status)
        ? '출금 가능'
        : statusLabel(p.status);

/**
 * Sales — the manual's '매출요약' (p.78).
 *
 * The payment tab puts a period total on top and one row per medium below;
 * tapping a row opens that medium's items. "Which QR brought in how much" reads
 * better at a counter than 100 rows at once.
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
      // Conversion to won and transfer to the payout wallet show as one thread.
      // The total counts only what actually left the wallet — adding both
      // double-counts, and including in-flight or failed rows diverges from
      // home's '총 출금(정산) 금액', so the number jumps on the way in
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
      const rows = payments.filter((p) => isRefunded(p) || BigInt(p.pendingCancel ?? '0') > 0n);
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

    // Payments — one period total, then a summary per medium
    const total = payments.reduce((a: bigint, p: any) => a + netOf(p), 0n);
    return (
      <>
        <SumRow head title="해당 기간 내 매출" count={num(payments.length)} amount={won(total)} />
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

/** Sales detail by medium — the manual's '매출내역 상세' (p.79) */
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
                  isRefunded(p) ? (
                    <span className="stag done">환불됨</span>
                  ) : BigInt(p.pendingCancel ?? '0') > 0n ? (
                    <span className="stag wait">승인 대기</span>
                  ) : null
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
 * Payment detail (receipt) — the sheet from manual p.79.
 *
 * It covers the list rather than pushing a new screen, so which row was opened
 * stays visible behind it.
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

// ─── All menu ───────────────────────────────────────────────────────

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

// ─── Merchant wallet · merchant info ────────────────────────────────

function Accounts({ s, go }: any) {
  return (
    <Screen>
      <NavBar
        title="가맹점 지갑"
        onBack={() => go({ s: 'home' })}
        onHome={() => go({ s: 'home' })}
      />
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
              <span style={{ color: 'var(--p-wait)' }}>{won(s?.softHold)}</span>
            </FRow>
          )}
          {/* Must equal the ceiling on the payout screen — one name pointing at
              two numbers leaves the merchant no way to tell which is right */}
          <FRow k="출금 가능">{won(s?.payoutable)}</FRow>
        </FieldCard>

        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="bank" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">출금 지갑</span>
          </div>
          {/* This is where money already withdrawn piles up. Showing the
              settlement wallet's won instead reset it to 0 after every payout
              and told the merchant nothing */}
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
      <NavBar
        title="가맹점 정보"
        onBack={() => go({ s: 'home' })}
        rightIcon="gear"
        rightLabel="환경설정"
      />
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
