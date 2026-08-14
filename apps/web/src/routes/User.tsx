import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  PhoneShell, Screen, AppBar, Scroll, Foot, FieldCard, FRow, Banner, Chips, Timeline, Keypad,
  applyKey, Success, RR, Li, Won, Ic, QrScanner, PersonaPicker, ExplorerLink, StatusBadge,
  BRANCH_LABEL, FAILURE_GUIDE, statusLabel,
  api, idem, clearAuth, embedded, getToken, pinnedRole, restoreSession, usePoll, useSSE, useToasts,
  won, num, shortAddr, hhmm, ymd, type Persona, type Step,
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
 * 사용자 앱 — 시안(tmp-toss/index.html)의 화면 스택을 그대로 구현했다.
 *
 *   홈 ─┬─ 충전 → 충전 완료
 *       ├─ QR 스캔 → (정적 QR이면 금액 입력) → 결제 확인 → 결제 완료
 *       ├─ 거래 상세 → 취소 요청 → 요청 완료 → 취소 요청 상태
 *       └─ 이용내역 · 내 지갑
 *
 * 탭바 대신 화면 스택을 쓴다. 결제·충전은 "한 번에 하나씩 끝내는" 흐름이라
 * 중간에 다른 탭으로 새는 길을 열어 둘 이유가 없고, 시안도 그렇게 잡혀 있다.
 */

type Scr =
  | { s: 'home' }
  | { s: 'charge' }
  | { s: 'charge-done'; charge: any }
  | { s: 'pay' }
  | { s: 'pay-amount'; payload: string; merchantName: string }
  | { s: 'pay-confirm'; payload: string; merchantName: string; amount: string; dynamic: boolean }
  | { s: 'pay-done'; payment: any; seconds: string; balanceAfter: string }
  | { s: 'detail'; paymentId: string }
  | { s: 'refund-req'; paymentId: string }
  | { s: 'refund-done'; cancel: any }
  | { s: 'refund-status'; cancelId: string }
  | { s: 'hist' }
  | { s: 'wallet' };

const REASONS = ['단순 변심', '상품 불량', '서비스 미제공', '결제 금액 오류'];

/** 홈 배너 문구 — 목록의 상태 라벨보다 한 줄로 읽히는 말이 필요하다 */
const CANCEL_BANNER: Record<string, string> = {
  completed: '환불 완료',
  rejected: '취소 요청이 거절됐어요',
  expired: '가맹점 무응답으로 만료',
  failed: '취소 처리 실패',
};

export function UserApp() {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [scr, setScr] = useState<Scr>({ s: 'home' });
  const { toasts, push } = useToasts();

  // 홈 화면에서 실행하거나 새로고침해도 로그인 화면을 다시 거치지 않는다
  useEffect(() => {
    restoreSession()
      .then((p) => p?.role === 'user' && setMe(p))
      .finally(() => setBooting(false));
  }, []);

  const balance = usePoll<any>(() => api('/me/balance'), 4000, [me?.id]);
  const history = usePoll<any>(() => api('/me/history'), 4000, [me?.id]);

  useSSE(
    '/me/feed',
    (type, d) => {
      if (type === 'payment.completed') push('결제가 확정되었습니다', 'ok');
      if (type === 'charge.completed') push('충전 완료', 'ok', 3600, won(d.amount));
      if (type === 'cancel.resolved') {
        if (d.status === 'completed') push('취소가 완료되었습니다', 'ok');
        else push(FAILURE_GUIDE[d.failureCode] ?? '취소가 실패했습니다', 'err', 6000);
        void history.refresh();
      }
      void balance.refresh();
    },
    !!me && !!getToken(),
  );

  const logout = () => {
    clearAuth();
    setMe(null);
    setScr({ s: 'home' });
  };

  const shell = (children: ReactNode) => (
    <PhoneShell toasts={toasts}>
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
          <PersonaPicker role="user" title="로그인" onPicked={setMe} onExit={leaveApp()} />
        </Scroll>
      </Screen>,
    );
  }

  const refreshAll = () => {
    void balance.refresh();
    void history.refresh();
  };
  const go = (s: Scr) => setScr(s);
  const payments: any[] = history.data?.payments ?? [];
  const cancels: any[] = history.data?.cancels ?? [];
  const payment = (id: string) => payments.find((p) => p.id === id);

  const body = (() => {
    switch (scr.s) {
      case 'home':
        return <Home me={me} balance={balance.data} history={history.data} go={go} onLogout={logout} />;
      case 'charge':
        return <Charge go={go} push={push} onDone={refreshAll} />;
      case 'charge-done':
        return <ChargeDone charge={scr.charge} go={go} />;
      case 'pay':
        return <PayScan go={go} push={push} />;
      case 'pay-amount':
        return <PayAmount scr={scr} go={go} balance={balance.data} />;
      case 'pay-confirm':
        return (
          <PayConfirm scr={scr} go={go} push={push} balance={balance.data} onDone={refreshAll} />
        );
      case 'pay-done':
        return <PayDone scr={scr} go={go} />;
      case 'detail':
        return <Detail p={payment(scr.paymentId)} cancels={cancels} go={go} />;
      case 'refund-req':
        return <RefundReq p={payment(scr.paymentId)} go={go} push={push} onDone={refreshAll} />;
      case 'refund-done':
        return <RefundDone cancel={scr.cancel} go={go} />;
      case 'refund-status':
        return <RefundStatus c={cancels.find((c) => c.id === scr.cancelId)} go={go} />;
      case 'hist':
        return <Hist history={history.data} go={go} />;
      case 'wallet':
        return <Wallet me={me} balance={balance.data} go={go} />;
    }
  })();

  return shell(body);
}

// ─── 거래 목록 ──────────────────────────────────────────────────────

interface Tx {
  kind: 'pay' | 'charge';
  id: string;
  at: string;
  name: string;
  amount: bigint;
  p?: any;
  c?: any;
}

function txList(history: any): Tx[] {
  const pays: Tx[] = (history?.payments ?? []).map((p: any) => ({
    kind: 'pay' as const,
    id: p.id,
    at: p.createdAt,
    name: p.merchantName,
    amount: -BigInt(p.amount),
    p,
  }));
  const charges: Tx[] = (history?.charges ?? []).map((c: any) => ({
    kind: 'charge' as const,
    id: c.id,
    at: c.createdAt,
    name: '충전',
    amount: BigInt(c.grossAmount),
    c,
  }));
  return [...pays, ...charges].sort((a, b) => +new Date(b.at) - +new Date(a.at));
}

function TxRow({ t, go }: { t: Tx; go: (s: Scr) => void }) {
  const cancelled = t.p && BigInt(t.p.cancelledAmount ?? '0') > 0n;
  const pending = t.p && BigInt(t.p.pendingCancel ?? '0') > 0n;
  return (
    <Li
      icon={<Ic n={t.kind === 'charge' ? 'plus' : 'store'} className="ic" />}
      title={t.name}
      tag={
        pending ? <span className="stag wait">승인 대기</span>
          : cancelled ? <span className="stag done">취소됨</span>
            : null
      }
      sub={`${ymd(t.at)} ${hhmm(t.at)} · ${t.kind === 'charge' ? '충전' : '결제'}`}
      amount={
        <>
          {t.amount > 0n ? '+' : ''}
          {num(t.amount)}원
        </>
      }
      tone={t.amount > 0n ? 'pos' : undefined}
      onClick={t.kind === 'pay' ? () => go({ s: 'detail', paymentId: t.id }) : undefined}
    />
  );
}

// ─── 홈 ────────────────────────────────────────────────────────────

function Home({ me, balance, history, go, onLogout }: any) {
  const txs = txList(history).slice(0, 5);
  const cancels: any[] = history?.cancels ?? [];
  const live = cancels.find((c) =>
    ['pending_approval', 'approved', 'executing', 'post_shield'].includes(c.status),
  );
  const recent = cancels[0];

  return (
    <Screen>
      <div className="phead">
        <span className="chak">
          chak
          <svg viewBox="0 0 9 13">
            <path d="M2 2l5 4.5L2 11" />
          </svg>
        </span>
        <span className="hicons">
          <button onClick={() => go({ s: 'hist' })} aria-label="이용내역">
            <Ic n="receipt" className="ic thin" />
          </button>
          <button onClick={() => go({ s: 'wallet' })} aria-label="내 지갑">
            <Ic n="user" className="ic thin" />
          </button>
          <button onClick={onLogout} aria-label="로그아웃" title="로그아웃">
            <Ic n="logout" className="ic thin" />
          </button>
          {leaveApp() && (
            <button onClick={leaveApp()} aria-label="앱 선택으로" title="앱 선택으로">
              <Ic n="back" className="ic thin" />
            </button>
          )}
        </span>
      </div>

      <Scroll>
        <button className="bal-line" style={{ width: '100%' }} onClick={() => go({ s: 'wallet' })}>
          <span className="bl-lbl">보유금액</span>
          <span className="bl-amt tnum">
            <Won v={balance?.lct} />
          </span>
          <Ic n="chevron" className="ic sm bl-chev" />
        </button>

        <div className="cur-card">
          <div className="cc-mark">₩</div>
          <span className="cc-badge">지자체 발행</span>
          <div className="cc-name">지역사랑상품권</div>
          <div className="cc-slogan">우리 동네에서 함께 쓰는 지역화폐</div>
          <div className="cc-actions">
            <button className="cc-btn solid" onClick={() => go({ s: 'charge' })}>
              충전하기
            </button>
            <button className="cc-btn" onClick={() => go({ s: 'pay' })}>
              QR 결제
            </button>
          </div>
        </div>

        {live ? (
          <button className="rf-banner wait" onClick={() => go({ s: 'refund-status', cancelId: live.id })}>
            <span className="rfi">
              <Ic n="clock" className="ic sm" />
            </span>
            <span>
              <b>취소 요청 {statusLabel(live.status)}</b>
              <span>
                {live.merchantName} · {won(live.amount)}
              </span>
            </span>
            <Ic n="chevron" className="ic sm rf-chev" />
          </button>
        ) : recent && ['completed', 'rejected', 'expired', 'failed'].includes(recent.status) ? (
          <button
            className={`rf-banner ${recent.status === 'completed' ? 'ok' : ''}`}
            onClick={() => go({ s: 'refund-status', cancelId: recent.id })}
          >
            <span className="rfi">
              <Ic n={recent.status === 'completed' ? 'check' : 'warn'} className="ic sm" />
            </span>
            <span>
              <b>{CANCEL_BANNER[recent.status] ?? statusLabel(recent.status)}</b>
              <span>
                {recent.merchantName} · {won(recent.amount)}
              </span>
            </span>
            <Ic n="chevron" className="ic sm rf-chev" />
          </button>
        ) : null}

        <button className="manage-link" onClick={() => go({ s: 'wallet' })}>
          <Ic n="card" className="ic sm" />
          지역상품권 관리
          <Ic n="chevron" className="ic sm" style={{ color: 'var(--p-sub)' }} />
        </button>

        <div className="qmenu">
          <button className="qm" onClick={() => go({ s: 'charge' })}>
            <Ic n="plus" className="qm-ic" />
            <span>충전</span>
          </button>
          <button className="qm" onClick={() => go({ s: 'pay' })}>
            <Ic n="qr" className="qm-ic" />
            <span>QR 결제</span>
          </button>
          <button className="qm" onClick={() => go({ s: 'hist' })}>
            <Ic n="receipt" className="qm-ic" />
            <span>이용내역</span>
          </button>
          <button className="qm" onClick={() => go({ s: 'wallet' })}>
            <Ic n="wallet" className="qm-ic" />
            <span>내 지갑</span>
          </button>
        </div>

        <div className="promo">
          <div className="pic">🎁</div>
          <div>
            <b>충전하면 지자체가 10%를 보태줍니다</b>
            <p>9만원 결제로 10만원을 받으세요</p>
          </div>
          <Ic n="chevron" className="ic sm pchev" />
        </div>

        <div className="sec-row">
          <b>최근 거래</b>
          <button className="more" onClick={() => go({ s: 'hist' })}>
            전체 <Ic n="chevron" className="ic sm" />
          </button>
        </div>
        <div className="list">
          {txs.map((t) => (
            <TxRow key={`${t.kind}-${t.id}`} t={t} go={go} />
          ))}
          {!txs.length && <div className="li__empty">아직 거래가 없습니다</div>}
        </div>
      </Scroll>
    </Screen>
  );
}

// ─── 충전 ──────────────────────────────────────────────────────────

function Charge({ go, push, onDone }: any) {
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ payerAmount: string; subsidyAmount: string } | null>(null);

  // 분해 금액은 컨트랙트의 previewCharge를 그대로 읽는다.
  // 프론트에서 할인율을 다시 계산하면 DISCOUNT_RATE_BPS를 바꿨을 때 조용히 어긋난다.
  useEffect(() => {
    const gross = BigInt(amount || '0');
    if (gross <= 0n) return setPreview(null);
    let stale = false;
    const t = setTimeout(() => {
      api(`/charges/preview?amount=${gross}`)
        .then((r) => !stale && setPreview(r))
        .catch(() => !stale && setPreview(null));
    }, 200);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [amount]);

  const gross = BigInt(amount || '0');

  const charge = async () => {
    setBusy(true);
    try {
      const r = await api('/charges', { method: 'POST', body: { amount, idempotencyKey: idem() } });
      onDone();
      go({ s: 'charge-done', charge: r });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <AppBar title="충전" onBack={() => go({ s: 'home' })} />
      <div className="amt-display">
        <div className={`big tnum ${gross > 0n ? '' : 'ph'}`}>{num(gross)}원</div>
        <div className="hint">충전할 지역화폐 금액을 입력하세요</div>
      </div>
      <div className="presets">
        {[10000, 50000, 100000].map((v) => (
          <button key={v} className="preset" onClick={() => setAmount(String(v))}>
            {v / 10000}만원
          </button>
        ))}
      </div>
      <Keypad onKey={(k) => setAmount((a) => applyKey(a, k))} />
      <Foot>
        <div className="row" style={{ padding: '0 4px 6px', fontSize: 12.5, fontWeight: 600 }}>
          <span className="muted">내가 내는 금액 (연결 계좌)</span>
          <b className="tnum">{preview ? won(preview.payerAmount) : '-'}</b>
        </div>
        <div className="row" style={{ padding: '0 4px 11px', fontSize: 12.5, fontWeight: 600 }}>
          <span className="muted">지자체 할인 보전</span>
          <b className="tnum" style={{ color: 'var(--p-primary)' }}>
            {preview ? `+${won(preview.subsidyAmount)}` : '-'}
          </b>
        </div>
        <button className="btn-block" disabled={busy || gross <= 0n} onClick={charge}>
          {busy ? <span className="spin" /> : '충전하기'}
        </button>
      </Foot>
    </Screen>
  );
}

function ChargeDone({ charge, go }: any) {
  return (
    <Screen>
      <Success title="충전 완료" amount={charge.grossAmount} note="지역사랑상품권이 충전되었어요">
        <RR k="결제 금액 (연결 계좌)">{won(charge.payerAmount)}</RR>
        <RR k="할인 지원 (지자체)" em>
          +{won(charge.subsidyAmount)}
        </RR>
        <RR k="보관 위치">지자체 컨트랙트 · 프라이버시 풀</RR>
        <RR k="사용 가능 지역화폐" total>
          {won(charge.grossAmount)}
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

// ─── QR 결제 ───────────────────────────────────────────────────────

function PayScan({ go, push }: any) {
  const [busy, setBusy] = useState(false);
  const [scanKey, setScanKey] = useState(0);

  const onScanned = async (text: string) => {
    setBusy(true);
    try {
      const pv = await api(`/payments/preview?qrPayload=${encodeURIComponent(text)}`);
      if (pv.amount) {
        go({
          s: 'pay-confirm',
          payload: text,
          merchantName: pv.merchantName,
          amount: pv.amount,
          dynamic: pv.dynamic,
        });
      } else {
        // 정적 QR — 금액은 사용자가 입력한다 (spec §11)
        go({ s: 'pay-amount', payload: text, merchantName: pv.merchantName });
      }
    } catch (e: any) {
      push(e.message, 'err', 5000);
      setScanKey((k) => k + 1); // 스캐너를 다시 마운트해 재시도를 받는다
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <AppBar title="결제 QR 스캔" center onClose={() => go({ s: 'home' })} />
      <Scroll grow>
        {busy ? (
          <div className="li__empty" style={{ padding: '60px 0' }}>
            <span className="spin dark" /> QR 확인 중…
          </div>
        ) : (
          <QrScanner key={scanKey} onResult={(t) => void onScanned(t)} />
        )}
      </Scroll>
    </Screen>
  );
}

function PayAmount({ scr, go, balance }: any) {
  const [amount, setAmount] = useState('');
  const gross = BigInt(amount || '0');
  const bal = BigInt(balance?.lct ?? '0');

  return (
    <Screen>
      <AppBar title="결제 금액 입력" onBack={() => go({ s: 'pay' })} />
      <div className="amt-display">
        <div className={`big tnum ${gross > 0n ? '' : 'ph'}`}>{num(gross)}원</div>
        <div className="hint">
          {scr.merchantName} · 금액이 없는 정적 QR입니다
        </div>
      </div>
      <Keypad onKey={(k) => setAmount((a) => applyKey(a, k))} />
      <Foot>
        <div className="row" style={{ padding: '0 4px 11px', fontSize: 12.5, fontWeight: 600 }}>
          <span className="muted">보유 지역화폐</span>
          <b className="tnum">{won(bal)}</b>
        </div>
        <button
          className="btn-block"
          disabled={gross <= 0n || gross > bal}
          onClick={() =>
            go({
              s: 'pay-confirm',
              payload: scr.payload,
              merchantName: scr.merchantName,
              amount,
              dynamic: false,
            })
          }
        >
          {gross > bal ? '잔액이 부족합니다' : '다음'}
        </button>
      </Foot>
    </Screen>
  );
}

function PayConfirm({ scr, go, push, balance, onDone }: any) {
  const [busy, setBusy] = useState(false);
  const amount = BigInt(scr.amount);
  const after = BigInt(balance?.lct ?? '0') - amount;

  const pay = async () => {
    setBusy(true);
    const t0 = Date.now();
    try {
      const r = await api('/payments', {
        method: 'POST',
        body: {
          qrPayload: scr.payload,
          ...(scr.dynamic ? {} : { amount: scr.amount }),
          idempotencyKey: idem(),
        },
      });
      onDone();
      go({
        s: 'pay-done',
        payment: r,
        seconds: ((Date.now() - t0) / 1000).toFixed(1),
        balanceAfter: String(after > 0n ? after : 0n),
      });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <AppBar title="결제 확인" onBack={() => go({ s: 'pay' })} />
      <Scroll>
        <div className="merchant-head" style={{ margin: '10px 0 18px' }}>
          <div className="mi">🛒</div>
          <div>
            <b>{scr.merchantName}</b>
            <span>등록 가맹점 · {scr.dynamic ? '동적 QR' : '정적 QR'}</span>
          </div>
        </div>
        <div className="amt-display" style={{ padding: '6px 0 10px' }}>
          <div className="big tnum">{num(amount)}원</div>
          <div className="hint">결제 금액</div>
        </div>
        <FieldCard>
          <FRow k="가맹점">{scr.merchantName}</FRow>
          <FRow k="결제 수단">지역사랑상품권</FRow>
          <FRow k="결제 후 잔액">
            <span className="tnum">{won(after > 0n ? after : 0n)}</span>
          </FRow>
        </FieldCard>
        <div style={{ marginTop: 12 }}>
          <Banner>
            QR에 담긴 가맹점 지갑과 금액 그대로 서명합니다. 전송은 프라이버시 풀 안에서 일어나
            블록 익스플로러에는 남지 않습니다.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <button className="btn-block" disabled={busy} onClick={pay}>
          {busy ? <span className="spin" /> : `${won(amount)} 결제하기`}
        </button>
      </Foot>
    </Screen>
  );
}

function PayDone({ scr, go }: any) {
  return (
    <Screen>
      <Success
        title="결제 완료"
        amount={scr.payment.amount}
        note={`승인 ${scr.seconds}초 · 즉시 정산`}
      >
        <RR k="가맹점">{scr.payment.merchantName}</RR>
        <RR k="처리 상태">{statusLabel(scr.payment.status)}</RR>
        <RR k="기록 위치">풀 내부 은닉 전송</RR>
        <RR k="남은 잔액" total>
          {won(scr.balanceAfter)}
        </RR>
      </Success>
      <Foot>
        <div className="foot-row">
          <button className="btn-ghost" onClick={() => go({ s: 'pay' })}>
            계속 결제
          </button>
          <button className="btn-block" onClick={() => go({ s: 'home' })}>
            확인
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

// ─── 결제 상세 · 취소 ───────────────────────────────────────────────

function Detail({ p, cancels, go }: any) {
  if (!p) {
    return (
      <Screen>
        <AppBar title="결제 상세" onBack={() => go({ s: 'home' })} />
        <Scroll>
          <div className="li__empty">거래를 찾을 수 없습니다</div>
        </Scroll>
      </Screen>
    );
  }

  const remaining =
    BigInt(p.amount) - BigInt(p.cancelledAmount ?? '0') - BigInt(p.pendingCancel ?? '0');
  const mine = (cancels ?? []).filter((c: any) => c.paymentId === p.id);

  return (
    <Screen>
      <AppBar title="결제 상세" onBack={() => go({ s: 'home' })} />
      <Scroll>
        <div className="merchant-head" style={{ margin: '10px 0 14px' }}>
          <div className="mi">🛒</div>
          <div>
            <b>{p.merchantName}</b>
            <span>
              {ymd(p.createdAt)} {hhmm(p.createdAt)}
            </span>
          </div>
        </div>
        <div className="amt-display" style={{ padding: '2px 0 10px' }}>
          <div className="big tnum">{num(p.amount)}원</div>
          <div className="hint">결제 금액</div>
        </div>

        <FieldCard>
          <FRow k="가맹점">{p.merchantName}</FRow>
          <FRow k="결제 수단">지역사랑상품권</FRow>
          <FRow k="거래 상태">{statusLabel(p.status)}</FRow>
          {BigInt(p.cancelledAmount ?? '0') > 0n && (
            <FRow k="취소된 금액">{won(p.cancelledAmount)}</FRow>
          )}
          {BigInt(p.pendingCancel ?? '0') > 0n && (
            <FRow k="승인 대기 금액">{won(p.pendingCancel)}</FRow>
          )}
        </FieldCard>

        {mine.length > 0 && (
          <>
            <div className="sec-row" style={{ marginTop: 18 }}>
              <b>취소 요청</b>
            </div>
            <div className="list">
              {mine.map((c: any) => (
                <Li
                  key={c.id}
                  icon={<Ic n="refund" className="ic" />}
                  title={won(c.amount)}
                  tag={<StatusBadge status={c.status} />}
                  sub={`${hhmm(c.requestedAt)} 요청${c.reason ? ` · ${c.reason}` : ''}`}
                  onClick={() => go({ s: 'refund-status', cancelId: c.id })}
                />
              ))}
            </div>
          </>
        )}

        <div style={{ marginTop: 14 }}>
          <Banner>
            이 결제는 프라이버시 풀 내부에서 처리되어 블록 익스플로러에 나타나지 않습니다.
            등록된 감사자만 평문으로 열람할 수 있습니다.
          </Banner>
        </div>
      </Scroll>
      {remaining > 0n && (
        <Foot>
          <button className="btn-ghost" onClick={() => go({ s: 'refund-req', paymentId: p.id })}>
            결제 취소 요청
          </button>
        </Foot>
      )}
    </Screen>
  );
}

function RefundReq({ p, go, push, onDone }: any) {
  const max = p
    ? BigInt(p.amount) - BigInt(p.cancelledAmount ?? '0') - BigInt(p.pendingCancel ?? '0')
    : 0n;
  const [amount, setAmount] = useState(String(max));
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!p) {
    return (
      <Screen>
        <AppBar title="결제 취소 요청" onBack={() => go({ s: 'home' })} />
        <Scroll>
          <div className="li__empty">거래를 찾을 수 없습니다</div>
        </Scroll>
      </Screen>
    );
  }

  const amt = BigInt(amount || '0');
  const submit = async () => {
    setBusy(true);
    try {
      const c = await api('/refund-requests', {
        method: 'POST',
        body: { paymentId: p.id, amount, reason: reason ?? undefined, idempotencyKey: idem() },
      });
      onDone();
      go({ s: 'refund-done', cancel: { ...c, merchantName: p.merchantName, reason } });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <AppBar title="결제 취소 요청" onBack={() => go({ s: 'detail', paymentId: p.id })} />
      <Scroll>
        <FieldCard style={{ marginTop: 8 }}>
          <FRow k="가맹점">{p.merchantName}</FRow>
          <FRow k="결제 일시">
            {ymd(p.createdAt)} {hhmm(p.createdAt)}
          </FRow>
          <div className="frow">
            <span className="fk">요청 금액</span>
            <input
              className="fv-input tnum"
              type="number"
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
        </FieldCard>
        <div className="cnote" style={{ padding: '8px 4px 0' }}>
          취소 가능 {won(max)} — 부분 취소도 됩니다
        </div>

        <div className="sec-row" style={{ marginTop: 18 }}>
          <b>취소 사유</b>
          <span className="more">가맹점에 전달돼요</span>
        </div>
        <Chips options={REASONS} value={reason} onChange={setReason} />

        <div style={{ marginTop: 16 }}>
          <Banner>
            요청은 <b>가맹점이 승인해야</b> 최종 환불됩니다. 승인 즉시 가맹점 잔액에서 차감되어 내
            계정으로 환급돼요.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <button
          className="btn-block danger"
          disabled={busy || !reason || amt <= 0n || amt > max}
          onClick={submit}
        >
          {busy ? <span className="spin" /> : !reason ? '취소 사유를 선택하세요' : '취소 요청하기'}
        </button>
      </Foot>
    </Screen>
  );
}

function RefundDone({ cancel, go }: any) {
  return (
    <Screen>
      <Success
        tone="wait"
        title="취소 요청을 보냈어요"
        amount={cancel.amount}
        note="가맹점이 승인하면 즉시 환급됩니다"
      >
        <RR k="가맹점">{cancel.merchantName}</RR>
        <RR k="취소 사유">{cancel.reason ?? '-'}</RR>
        <RR k="요청 번호">
          <span className="mono" style={{ fontSize: 12 }}>
            {String(cancel.id).slice(0, 8)}
          </span>
        </RR>
        <RR k="상태" total>
          <span style={{ color: '#A96D0A' }}>가맹점 승인 대기</span>
        </RR>
      </Success>
      <Foot>
        <div className="foot-row">
          <button className="btn-ghost" onClick={() => go({ s: 'refund-status', cancelId: cancel.id })}>
            진행 상태
          </button>
          <button className="btn-block" onClick={() => go({ s: 'home' })}>
            확인
          </button>
        </div>
      </Foot>
    </Screen>
  );
}

function RefundStatus({ c, go }: any) {
  if (!c) {
    return (
      <Screen>
        <AppBar title="취소 요청 상태" onBack={() => go({ s: 'home' })} />
        <Scroll>
          <div className="li__empty">요청을 찾을 수 없습니다</div>
        </Scroll>
      </Screen>
    );
  }

  const failed = ['rejected', 'expired', 'failed'].includes(c.status);
  const done = c.status === 'completed';
  const approved = ['approved', 'executing', 'post_shield'].includes(c.status);

  const steps: Step[] = [
    { label: '취소 요청 접수', sub: hhmm(c.requestedAt), state: 'done' },
    {
      label: failed ? statusLabel(c.status) : '가맹점 승인',
      sub: failed
        ? (FAILURE_GUIDE[c.failureCode] ?? '가맹점과 직접 협의가 필요합니다')
        : done || approved
          ? '승인 완료'
          : `기한 ${hhmm(c.expiresAt)}까지 · 무응답 시 자동 실패`,
      state: failed ? 'bad' : done || approved ? 'done' : 'cur',
    },
    {
      label: '환급 완료',
      sub: done ? (BRANCH_LABEL[c.branch] ?? '') : '승인 즉시 자동 처리',
      state: done ? 'done' : failed ? 'pend' : approved ? 'cur' : 'pend',
    },
  ];

  return (
    <Screen>
      <AppBar title="취소 요청 상태" onBack={() => go({ s: 'home' })} />
      <Scroll>
        <div className="merchant-head" style={{ margin: '10px 0 14px' }}>
          <div className="mi">
            <Ic n="refund" className="ic" />
          </div>
          <div>
            <b>{c.merchantName}</b>
            <span>{won(c.amount)} 취소 요청</span>
          </div>
        </div>
        <FieldCard>
          <FRow k="요청 번호" mono>
            {String(c.id).slice(0, 8)}
          </FRow>
          <FRow k="취소 사유">{c.reason ?? '-'}</FRow>
          <FRow k="현재 상태">{statusLabel(c.status)}</FRow>
        </FieldCard>

        <div className="sec-row" style={{ marginTop: 18 }}>
          <b>진행 상태</b>
        </div>
        <Timeline steps={steps} />

        {failed && (
          <Banner tone="bad">
            {FAILURE_GUIDE[c.failureCode] ?? '취소가 실패했습니다. 가맹점과 직접 협의해 주세요.'}
          </Banner>
        )}
        {done && c.branch && <Banner>{BRANCH_LABEL[c.branch]} 경로로 처리되었습니다.</Banner>}
      </Scroll>
      <Foot>
        <button className="btn-ghost" onClick={() => go({ s: 'home' })}>
          홈으로
        </button>
      </Foot>
    </Screen>
  );
}

// ─── 이용내역 · 지갑 ────────────────────────────────────────────────

function Hist({ history, go }: any) {
  const txs = useMemo(() => txList(history), [history]);
  return (
    <Screen>
      <AppBar title="이용내역" onBack={() => go({ s: 'home' })} />
      <Scroll>
        <div className="list">
          {txs.map((t) => (
            <TxRow key={`${t.kind}-${t.id}`} t={t} go={go} />
          ))}
          {!txs.length && <div className="li__empty">내역이 없습니다</div>}
        </div>
      </Scroll>
    </Screen>
  );
}

function Wallet({ me, balance, go }: any) {
  return (
    <Screen>
      <AppBar title="내 지갑" onBack={() => go({ s: 'home' })} />
      <Scroll>
        <div className="bal-line" style={{ paddingTop: 12 }}>
          <span className="bl-lbl">보유 지역화폐</span>
          <span className="bl-amt tnum">
            <Won v={balance?.lct} />
          </span>
        </div>

        <FieldCard>
          <div className="fc-head">
            <Ic n="lock" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">지자체 지갑 (수탁형)</span>
            <span className="cbadge cust" style={{ marginLeft: 'auto' }}>
              <span className="d" />
              수탁형
            </span>
          </div>
          <FRow k="주소" mono>
            <ExplorerLink href={me.explorer?.gov}>{shortAddr(me.gov)}</ExplorerLink>
          </FRow>
          <FRow k="풀 안 (은닉)">{won(balance?.shieldedLct)}</FRow>
          <FRow k="풀 밖 (공개)">{won(balance?.openLct)}</FRow>
        </FieldCard>

        <div className="swap-arrow">
          <div className="sa">
            <Ic n="arrowDown" className="ic sm" />
          </div>
        </div>

        <FieldCard>
          <div className="fc-head">
            <Ic n="user" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">연결 계좌 · 개인지갑 (비수탁형)</span>
            <span className="cbadge noncust" style={{ marginLeft: 'auto' }}>
              <span className="d" />
              비수탁형
            </span>
          </div>
          <FRow k="주소" mono>
            <ExplorerLink href={me.explorer?.personal}>{shortAddr(me.personal)}</ExplorerLink>
          </FRow>
          <FRow k="원화 스테이블코인">{won(balance?.mkrwPersonal)}</FRow>
        </FieldCard>

        <div style={{ marginTop: 14 }}>
          <Banner>
            지역화폐는 개인지갑으로 나올 수 없습니다(I2). 충전은 개인지갑의 스테이블코인을
            소각하고 지자체 컨트랙트가 같은 금액을 담보로 보관하는 구조입니다.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <button className="btn-ghost" onClick={() => go({ s: 'home' })}>
          홈으로
        </button>
      </Foot>
    </Screen>
  );
}
