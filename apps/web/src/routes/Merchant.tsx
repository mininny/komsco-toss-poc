import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  PhoneShell, Screen, Scroll, Foot, FieldCard, FRow, Banner,
  Success, RR, Li, Won, Ic, Qr, PersonaPicker, ExplorerLink, StatusBadge, BRANCH_LABEL,
  statusLabel,
  AppHeader, HeadIcon, NavBar, TabBar, Sheet, BalanceRow, VoucherCard, VoucherThumb,
  TileGrid, Tile, MenuGroup, MenuRow, TriRow, UTabs, MonthNav, Empty, KRow, NoteCard, Hello,
  Band, monthOf, thisMonth, type TabDef,
  api, idem, clearAuth, embedded, getToken, pinnedRole, restoreSession, usePoll, useSSE, useToasts,
  useChime, useNow,
  won, num, shortAddr, hhmm, mdhm, type Persona,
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
 *   홈     오늘 매출 → 정산 카드 → 흰 시트의 퀵메뉴
 *   하위   스왑·출금 · 정산계좌 · 가맹점 정보
 *
 * 카운터에서 손님을 앞에 두고 보는 화면이라 홈은 "오늘 얼마 들어왔나"와
 * "승인할 게 있나" 두 가지를 가장 크게 둔다.
 */

type Scr =
  // 탭
  | { s: 'home' }
  | { s: 'refunds' }
  | { s: 'qr' }
  | { s: 'sales' }
  | { s: 'menu' }
  // 결제 받기
  | { s: 'qr-show'; qr: any }
  // 환불 승인
  | { s: 'refund-detail'; id: string }
  | { s: 'refund-reject'; id: string }
  | { s: 'refund-done'; amount: string; branch: string | null; after: string }
  | { s: 'refund-rejected'; amount: string }
  // 정산
  | { s: 'swap' }
  | { s: 'swap-done'; kind: 'redeem' | 'withdraw'; amount: string }
  | { s: 'accounts' }
  | { s: 'mypage' };

const TABS: TabDef[] = [
  { id: 'home', label: '홈', icon: 'home' },
  { id: 'refunds', label: '환불승인', icon: 'refund' },
  { id: 'qr', label: '결제받기', icon: 'scan', center: true },
  { id: 'sales', label: '매출내역', icon: 'receipt' },
  { id: 'menu', label: '전체메뉴', icon: 'grid' },
];

export function MerchantApp() {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [scr, setScr] = useState<Scr>({ s: 'home' });
  const { toasts, push } = useToasts();
  const chime = useChime();

  useEffect(() => {
    restoreSession()
      .then((p) => p?.role === 'merchant' && setMe(p))
      .finally(() => setBooting(false));
  }, []);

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

  const logout = () => {
    clearAuth();
    setMe(null);
    setScr({ s: 'home' });
  };

  const shell = (children: ReactNode) => <PhoneShell toasts={toasts}>{children}</PhoneShell>;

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
          <PersonaPicker role="merchant" title="가맹점 로그인" onPicked={setMe} onExit={leaveApp()} />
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
          <Home me={me} s={summary.data} pending={list.length} history={history.data} go={go} />
        );
      case 'qr':
        return <QrIssue go={go} push={push} />;
      case 'qr-show':
        return <QrShow qr={scr.qr} me={me} go={go} push={push} />;
      case 'refunds':
        return <RefundList list={list} history={history.data} go={go} />;
      case 'refund-detail':
        return <RefundDetail c={req(scr.id)} s={summary.data} go={go} push={push} onDone={refreshAll} />;
      case 'refund-reject':
        return <RefundReject c={req(scr.id)} go={go} push={push} onDone={refreshAll} />;
      case 'refund-done':
        return <RefundDone scr={scr} go={go} />;
      case 'refund-rejected':
        return <RefundRejected scr={scr} go={go} />;
      case 'swap':
        return <Swap me={me} s={summary.data} go={go} push={push} onDone={refreshAll} />;
      case 'swap-done':
        return <SwapDone scr={scr} me={me} go={go} />;
      case 'sales':
        return <Sales history={history.data} go={go} />;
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
    </>,
  );
}

const isToday = (d: string) => new Date(d).toDateString() === new Date().toDateString();

// ─── 홈 ────────────────────────────────────────────────────────────

function Home({ me, s, pending, history, go }: any) {
  const payments: any[] = history?.payments ?? [];
  const today = payments.filter((p) => isToday(p.createdAt));
  const sales = today.reduce((a: bigint, p: any) => a + BigInt(p.amount), 0n);
  const refundCount = today.filter((p) => BigInt(p.cancelledAmount ?? '0') > 0n).length;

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
          <BalanceRow label="오늘 매출" onClick={() => go({ s: 'sales' })}>
            <Won v={sales} />
          </BalanceRow>

          <VoucherCard
            tone="merchant"
            name="정산 지갑"
            lead={
              <>
                미정산 지역화폐
                <br />
                {won(s?.unsettledLct)}
              </>
            }
            badge="스왑·출금"
            hint={
              <>
                결제 <b>{today.length}건</b> · 환불 <b>{refundCount}건</b> · 오늘
              </>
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
            정산계좌 관리
          </button>
        </div>

        <Sheet>
          <TileGrid>
            <Tile icon="scan" label="결제받기" onClick={() => go({ s: 'qr' })} />
            <Tile icon="refund" label="환불승인" badge={pending} onClick={() => go({ s: 'refunds' })} />
            <Tile icon="swap" label="스왑·출금" onClick={() => go({ s: 'swap' })} />
            <Tile icon="receipt" label="매출내역" onClick={() => go({ s: 'sales' })} />
            <Tile icon="bank" label="정산계좌" onClick={() => go({ s: 'accounts' })} />
            <Tile icon="store" label="가맹점 정보" onClick={() => go({ s: 'mypage' })} />
            <Tile icon="chart" label="매출 분석" />
            <Tile icon="gear" label="환경설정" />
          </TileGrid>

          <div className="sec-row" style={{ margin: '18px 8px 10px' }}>
            <b>당일 수령 내역</b>
            <span className="more">고객 정보는 비공개</span>
          </div>
          <div className="list flat">
            {today.slice(0, 8).map((p) => (
              <Li
                key={p.id}
                icon={<Ic n="won" className="ic" />}
                title={p.userName}
                tag={
                  BigInt(p.cancelledAmount ?? '0') > 0n ? <span className="stag done">환불됨</span>
                    : BigInt(p.pendingCancel ?? '0') > 0n ? <span className="stag wait">승인 대기</span>
                      : null
                }
                sub={`${hhmm(p.createdAt)} · ${statusLabel(p.status)}`}
                amount={<>+{num(p.amount)}원</>}
                tone="pos"
              />
            ))}
            {!today.length && <div className="li__empty">오늘 받은 결제가 없습니다</div>}
          </div>
        </Sheet>
      </Scroll>
    </Screen>
  );
}

// ─── 결제 받기 (QR) ────────────────────────────────────────────────

function QrIssue({ go, push }: any) {
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const gross = BigInt(amount || '0');

  const issue = async (dynamic: boolean) => {
    setBusy(true);
    try {
      go({ s: 'qr-show', qr: await api(`/merchant/qr${dynamic ? `?amount=${amount}` : ''}`) });
    } catch (e: any) {
      push(e.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <NavBar title="결제받기" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="amt-display">
          <div className={`big tnum ${gross > 0n ? '' : 'ph'}`}>{num(gross)}원</div>
          <div className="hint">받을 금액을 입력하세요</div>
        </div>
        <input
          className="amt-input"
          inputMode="numeric"
          aria-label="받을 금액"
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

        <div style={{ marginTop: 20 }}>
          <NoteCard tone="grey" title="QR 두 가지">
            <ul>
              <li>동적 QR — 금액이 담긴 1회용 QR입니다. 5분 뒤 만료됩니다.</li>
              <li>정적 QR — 금액 없이 가게에 붙여 두고, 손님이 금액을 입력합니다.</li>
            </ul>
          </NoteCard>
        </div>
      </Scroll>
      <Foot>
        <div className="foot-row">
          <button className="btn-ghost" disabled={busy} onClick={() => void issue(false)}>
            정적 QR
          </button>
          <button className="btn-block" disabled={busy || gross <= 0n} onClick={() => void issue(true)}>
            {busy ? <span className="spin" /> : '동적 QR 발급'}
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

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
        title={qr.nonce ? '동적 QR' : '정적 QR'}
        onBack={() => go({ s: 'qr' })}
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
                  {num(qr.amount)}원
                </div>
              </div>
            )}
            {!qr.amount && <div className="warncheck">금액은 손님이 입력합니다</div>}
            {mmss && (
              <div className="timer">
                남은시간 <b>{mmss}</b>
              </div>
            )}
            {left === 0 && <div className="warncheck">만료되었습니다 · 다시 발급하세요</div>}
          </div>
          <div style={{ marginTop: 14 }}>
            <Banner>
              이 QR에는 정산 지갑 주소와 결제 금액이 담깁니다. 손님이 스캔한 내용 그대로 서명하며,
              서버 HMAC 서명이 위조를 막습니다.
            </Banner>
          </div>
        </div>
      </Scroll>
      <Foot>
        <div className="foot-row">
          <button
            className="btn-ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(qr.payload);
              push('페이로드를 복사했습니다', 'ok', 1500);
            }}
          >
            페이로드 복사
          </button>
          <button className="btn-block" onClick={() => go({ s: 'qr' })}>
            새 QR 발급
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

// ─── 환불 승인 ─────────────────────────────────────────────────────

function RefundList({ list, history, go }: any) {
  const doneToday = (history?.payments ?? []).filter(
    (p: any) => BigInt(p.cancelledAmount ?? '0') > 0n && isToday(p.createdAt),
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

  if (!c) {
    return (
      <Screen>
        <NavBar title="환불 요청 상세" onBack={() => go({ s: 'refunds' })} onHome={() => go({ s: 'home' })} />
        <Scroll white>
          <Empty icon="check" text="이미 처리된 요청입니다." />
        </Scroll>
      </Screen>
    );
  }

  const nowAmt = BigInt(s?.unsettledLct ?? '0');
  const after = nowAmt - BigInt(c.amount);

  const approve = async () => {
    setBusy(true);
    try {
      const r = await api(`/merchant/refund-approvals/${c.id}`, {
        method: 'POST',
        body: { approve: true, idempotencyKey: idem() },
      });
      onDone();
      go({
        s: 'refund-done',
        amount: c.amount,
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
          <div className="big tnum">{num(c.amount)}원</div>
          <div className="hint">고객이 요청한 환불 금액</div>
        </div>
        <FieldCard>
          <FRow k="요청 번호" mono>
            {String(c.id).slice(0, 8)}
          </FRow>
          <FRow k="원 결제">{won(c.paymentAmount)}</FRow>
          <FRow k="요청 시각">{hhmm(c.requestedAt)}</FRow>
          <FRow k="취소 사유">{c.reason ?? '미기재'}</FRow>
          <FRow k="요청 고객">{c.userName}</FRow>
          <FRow k="고객 상세정보" sub>
            비공개
          </FRow>
          <FRow k="응답 기한">{hhmm(c.expiresAt)} · 무응답 시 자동 실패</FRow>
        </FieldCard>

        <FieldCard style={{ marginTop: 12 }}>
          <FRow k="현재 미정산액">
            <span className="tnum">{won(nowAmt)}</span>
          </FRow>
          <FRow k="승인 후 미정산액">
            <span className="tnum">{won(after > 0n ? after : 0n)}</span>
          </FRow>
        </FieldCard>

        <div style={{ marginTop: 12 }}>
          <Banner tone="warn">
            승인하면 <b>정산 잔액에서 즉시 차감</b>되어 고객에게 환급됩니다. 별도 역정산 배치 없이
            그 자리에서 끝납니다.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <div className="foot-row">
          <button className="btn-ghost" disabled={busy} onClick={() => go({ s: 'refund-reject', id: c.id })}>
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

  if (!c) {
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
      await api(`/merchant/refund-approvals/${c.id}`, {
        method: 'POST',
        body: { approve: false, idempotencyKey: idem() },
      });
      onDone();
      go({ s: 'refund-rejected', amount: c.amount });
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
        onBack={() => go({ s: 'refund-detail', id: c.id })}
        onHome={() => go({ s: 'home' })}
      />
      <Scroll white>
        <FieldCard style={{ marginTop: 8 }}>
          <FRow k="요청 번호" mono>
            {String(c.id).slice(0, 8)}
          </FRow>
          <FRow k="요청 금액">
            <span className="tnum">{won(c.amount)}</span>
          </FRow>
          <FRow k="고객 사유">{c.reason ?? '미기재'}</FRow>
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
          <button className="btn-ghost" onClick={() => go({ s: 'refund-detail', id: c.id })}>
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
      <Success title="환불 승인 완료" amount={scr.amount} note="고객에게 즉시 환급됐어요">
        <RR k="정산 잔액 차감">-{won(scr.amount)}</RR>
        <RR k="처리 방식">승인 즉시 정산</RR>
        {scr.branch && <RR k="처리 경로">{BRANCH_LABEL[scr.branch] ?? scr.branch}</RR>}
        <RR k="남은 미정산액" total>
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

function RefundRejected({ scr, go }: any) {
  return (
    <Screen>
      <Success
        tone="bad"
        title="요청을 반려했어요"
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

function Swap({ me, s, go, push, onDone }: any) {
  const [mode, setMode] = useState<'redeem' | 'withdraw'>('redeem');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);

  const cap = BigInt((mode === 'redeem' ? s?.redeemable : s?.withdrawable) ?? '0');
  const amt = BigInt(amount || '0');

  const run = async () => {
    setBusy(true);
    try {
      const path = mode === 'redeem' ? '/redemptions' : '/merchant/withdrawals';
      await api(path, { method: 'POST', body: { amount, idempotencyKey: idem() } });
      onDone();
      go({ s: 'swap-done', kind: mode, amount });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <NavBar title="스왑·출금" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <UTabs
        fill
        tabs={[
          { id: 'redeem', label: '스테이블코인 전환' },
          { id: 'withdraw', label: '개인지갑 출금' },
        ]}
        value={mode}
        onChange={(v) => {
          setMode(v as 'redeem' | 'withdraw');
          setAmount('');
        }}
      />
      <Scroll white>
        <div className="bal-row" style={{ paddingTop: 12 }}>
          <span className="lbl">{mode === 'redeem' ? '정산 가능' : '출금 가능'}</span>
          <span className="amt tnum">
            <Won v={cap} />
          </span>
        </div>

        <FieldCard>
          <div className="fc-head">
            <Ic n="card" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">정산 지갑 (수령 계좌)</span>
          </div>
          <div className="frow">
            <span className="fk">{mode === 'redeem' ? '전환할 금액' : '출금할 금액'}</span>
            <input
              className="fv-input tnum"
              type="number"
              inputMode="numeric"
              aria-label={mode === 'redeem' ? '전환할 금액' : '출금할 금액'}
              placeholder="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <FRow k={mode === 'redeem' ? '스왑모듈' : '전송'} sub>
            {mode === 'redeem' ? '지역화폐 → 원화 스테이블코인' : '정산 지갑 → 개인 지갑'}
          </FRow>
          {BigInt(s?.softHold ?? '0') > 0n && (
            <FRow k="승인 대기 보류">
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
            <Ic n={mode === 'redeem' ? 'coin' : 'user'} className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">
              {mode === 'redeem' ? '정산 지갑 (스테이블코인)' : '연결 개인지갑 (출금처)'}
            </span>
          </div>
          <FRow k="받는 지갑" mono>
            <ExplorerLink href={mode === 'redeem' ? me.explorer?.gov : me.explorer?.personal}>
              {shortAddr(mode === 'redeem' ? me.gov : me.personal)}
            </ExplorerLink>
          </FRow>
          <FRow k="받는 자산">원화 스테이블코인</FRow>
        </FieldCard>

        <div style={{ marginTop: 14 }}>
          <Banner>
            {mode === 'redeem'
              ? '지역화폐가 소각되고 동액 스테이블코인이 정산 지갑으로 지급됩니다 (D+0).'
              : '출금하면 해당 금액은 자동 취소 대상에서 빠집니다 (S4 · 고객과 직접 협의).'}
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
          {busy ? <span className="spin" /> : mode === 'redeem' ? '스테이블코인으로 전환' : '개인 지갑으로 출금'}
        </button>
      </Foot>
    </Screen>
  );
}

function SwapDone({ scr, me, go }: any) {
  const redeem = scr.kind === 'redeem';
  return (
    <Screen>
      <Success
        title={redeem ? '전환 완료' : '출금 완료'}
        amount={scr.amount}
        note={redeem ? '정산 지갑에 스테이블코인이 들어왔어요' : '개인 지갑으로 출금됐어요'}
      >
        <RR k="받는 지갑">
          <span className="mono" style={{ fontSize: 12.5 }}>
            {shortAddr(redeem ? me.gov : me.personal)}
          </span>
        </RR>
        <RR k="자산 종류">원화 스테이블코인</RR>
        <RR k="구분">{redeem ? '정산 지갑' : '연결 개인지갑'}</RR>
        <RR k="처리" total>
          온체인 확정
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
  { id: 'settle', label: '정산', off: true },
  { id: 'tax', label: '세금계산서', off: true },
];

function Sales({ history, go }: any) {
  const [tab, setTab] = useState('pay');
  const [month, setMonth] = useState(thisMonth);
  const payments: any[] = history?.payments ?? [];

  const rows = useMemo(() => {
    const inMonth = payments.filter((p) => monthOf(p.createdAt) === month);
    if (tab === 'refund') {
      return inMonth
        .filter((p) => BigInt(p.cancelledAmount ?? '0') > 0n || BigInt(p.pendingCancel ?? '0') > 0n)
        .map((p) => (
          <Li
            key={p.id}
            icon={<Ic n="refund" className="ic" />}
            title={p.userName}
            tag={
              BigInt(p.pendingCancel ?? '0') > 0n ? <span className="stag wait">승인 대기</span> : null
            }
            sub={`${mdhm(p.createdAt)} · 원 결제 ${won(p.amount)}`}
            amount={<>-{num(p.cancelledAmount ?? p.pendingCancel)}원</>}
          />
        ));
    }
    return inMonth.map((p) => (
      <Li
        key={p.id}
        icon={<Ic n="won" className="ic" />}
        title={p.userName}
        tag={<StatusBadge status={p.status} />}
        sub={
          <>
            {mdhm(p.createdAt)}
            {BigInt(p.cancelledAmount ?? '0') > 0n && ` · 환불 ${won(p.cancelledAmount)}`}
            {BigInt(p.pendingCancel ?? '0') > 0n && ` · 승인 대기 ${won(p.pendingCancel)}`}
          </>
        }
        amount={<>+{num(p.amount)}원</>}
        tone="pos"
      />
    ));
  }, [tab, month, history]);

  const total = useMemo(
    () =>
      payments
        .filter((p) => monthOf(p.createdAt) === month)
        .reduce((a: bigint, p: any) => a + BigInt(p.amount), 0n),
    [payments, month],
  );

  return (
    <Screen>
      <NavBar title="매출내역" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <UTabs tabs={SALES_TABS} value={tab} onChange={setTab} />
      <MonthNav value={month} onChange={setMonth} />
      <Scroll white>
        <div style={{ padding: '0 0 14px' }}>
          <KRow k="이 달 결제 합계">{won(total)}</KRow>
        </div>
        {rows.length ? (
          <div className="list flat">{rows}</div>
        ) : (
          <Empty icon="receipt" text="매출 내역이 없습니다." />
        )}
      </Scroll>
    </Screen>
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
          <b>가맹점 정산 지갑</b>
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
          <MenuRow icon="swap" label="스왑·출금" onClick={() => go({ s: 'swap' })} />
        </MenuGroup>

        <MenuGroup>
          <MenuRow icon="bank" label="정산계좌" onClick={() => go({ s: 'accounts' })} />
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

// ─── 정산계좌 · 가맹점 정보 ────────────────────────────────────────

function Accounts({ me, s, go }: any) {
  return (
    <Screen>
      <NavBar title="정산계좌" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <div className="wdhead">
        <VoucherThumb tone="merchant" />
        <div className="wd-r">
          <div className="wd-name">미정산 지역화폐</div>
          <div className="wd-amt tnum">
            <Won v={s?.unsettledLct} />
          </div>
        </div>
      </div>
      <button className="wdrow" onClick={() => go({ s: 'swap' })}>
        <b>스왑·출금</b>
        <span className="wd-link">
          바로가기 <Ic n="chevron" className="ic sm" />
        </span>
      </button>
      <Band />

      <Scroll>
        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="lock" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">정산 지갑 (수령 계좌)</span>
          </div>
          <FRow k="주소" mono>
            <ExplorerLink href={me.explorer?.gov}>{shortAddr(me.gov)}</ExplorerLink>
          </FRow>
          <FRow k="미정산 지역화폐">{won(s?.unsettledLct)}</FRow>
          <FRow k="정산된 스테이블코인">{won(s?.settledMkrw)}</FRow>
          {BigInt(s?.softHold ?? '0') > 0n && (
            <FRow k="승인 대기로 보류">
              <span style={{ color: '#A96D0A' }}>{won(s?.softHold)}</span>
            </FRow>
          )}
        </FieldCard>

        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="user" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">연결 개인지갑 (출금처)</span>
          </div>
          <FRow k="주소" mono>
            <ExplorerLink href={me.explorer?.personal}>{shortAddr(me.personal)}</ExplorerLink>
          </FRow>
          <FRow k="출금 가능">{won(s?.withdrawable)}</FRow>
        </FieldCard>

        <div style={{ marginTop: 18 }}>
          <button className="btn-outline" disabled>
            <Ic n="plus" className="ic sm" />
            정산계좌 추가
          </button>
        </div>
        <p className="cnote center" style={{ marginTop: 12 }}>
          가맹점 등록 시 정산 지갑과 개인지갑이 자동으로 연결됩니다. 은행 계좌 연동은 이 PoC의
          범위 밖입니다.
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
            label="정산계좌"
            note={won(s?.unsettledLct)}
            noteTone="plain"
            onClick={() => go({ s: 'accounts' })}
          />
          <MenuRow icon="swap" label="스왑·출금" onClick={() => go({ s: 'swap' })} />
          <MenuRow icon="receipt" label="매출내역" onClick={() => go({ s: 'sales' })} />
          <MenuRow icon="lock" label="간편비밀번호 재설정" />
          <MenuRow icon="monitor" label="PC로그인" />
          <MenuRow icon="gear" label="환경설정" />
        </MenuGroup>

        <div style={{ marginBottom: 12 }}>
          <Banner>
            정산 지갑{' '}
            <ExplorerLink href={me.explorer?.gov}>{shortAddr(me.gov)}</ExplorerLink> 을
            익스플로러에서 열어도 결제 내역은 보이지 않습니다 — 매출은 비공개로 보관됩니다.
          </Banner>
        </div>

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
