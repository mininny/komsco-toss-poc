import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  PhoneShell, Screen, Scroll, Foot, FieldCard, FRow, Banner, Chips, Timeline,
  Success, RR, Li, Won, Ic, QrScanner, PersonaPicker, ExplorerLink, StatusBadge,
  BRANCH_LABEL, FAILURE_GUIDE, statusLabel,
  AppHeader, HeadIcon, NavBar, TabBar, Sheet, BalanceRow, VoucherCard, VoucherThumb,
  TileGrid, Tile, MenuGroup, MenuRow, TriRow, UTabs, MonthNav, Empty, AlertBar, KRow,
  NoteCard, Hello, Band, monthOf, thisMonth, type TabDef,
  api, idem, clearAuth, embedded, getToken, pinnedRole, restoreSession, usePoll, useSSE, useToasts,
  won, num, shortAddr, hhmm, ymd, mdhm, type Persona, type Step,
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
 * 사용자 앱 — 실제 chak 앱(ref-images/)의 화면 구조를 그대로 구현했다.
 *
 *   탭바   홈 · 충전하기 · QR 결제 · 이용내역 · 전체메뉴
 *   홈     보유금액 → 상품권 카드 → 흰 시트의 8칸 퀵메뉴
 *   하위   내 지갑 상세 · 계좌관리 · 마이페이지 · 이용안내 · 환불받기
 *
 * 실제 앱에 있지만 이 PoC가 구현하지 않는 자리(선물하기·현금영수증·수당·제휴몰
 * …)는 지우지 않고 **누를 수 없게** 둔다. 화면 구조가 실제 앱과 같아야 무엇이
 * 구현됐고 무엇이 아닌지가 한눈에 보인다.
 */

type Scr =
  // 탭
  | { s: 'home' }
  | { s: 'charge' }
  | { s: 'pay' }
  | { s: 'hist' }
  | { s: 'menu' }
  // 충전
  | { s: 'charge-confirm'; amount: string }
  | { s: 'charge-done'; charge: any }
  // 결제
  | { s: 'pay-amount'; payload: string; merchantName: string }
  | { s: 'pay-confirm'; payload: string; merchantName: string; amount: string; dynamic: boolean }
  | { s: 'pay-done'; payment: any; seconds: string; balanceAfter: string }
  // 취소 · 환불
  | { s: 'refund-pick' }
  | { s: 'detail'; paymentId: string }
  | { s: 'refund-req'; paymentId: string }
  | { s: 'refund-done'; cancel: any }
  | { s: 'refund-status'; cancelId: string }
  // 그 밖
  | { s: 'wallet' }
  | { s: 'accounts' }
  | { s: 'mypage' }
  | { s: 'guide' };

const TABS: TabDef[] = [
  { id: 'home', label: '홈', icon: 'home' },
  { id: 'charge', label: '충전하기', icon: 'cardCharge' },
  { id: 'pay', label: 'QR 결제', icon: 'scan', center: true },
  { id: 'hist', label: '이용내역', icon: 'receipt' },
  { id: 'menu', label: '전체메뉴', icon: 'grid' },
];

const REASONS = ['단순 변심', '상품 불량', '서비스 미제공', '결제 금액 오류'];

/** 홈 배너 문구 — 목록의 상태 라벨보다 한 줄로 읽히는 말이 필요하다 */
const CANCEL_BANNER: Record<string, string> = {
  completed: '환불 완료',
  rejected: '취소 요청이 거절됐어요',
  expired: '가맹점 무응답으로 만료',
  failed: '취소 처리 실패',
};

const LIVE_CANCEL = ['pending_approval', 'approved', 'executing', 'post_shield'];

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
  const home = () => setScr({ s: 'home' });
  const payments: any[] = history.data?.payments ?? [];
  const cancels: any[] = history.data?.cancels ?? [];
  const payment = (id: string) => payments.find((p) => p.id === id);

  const body = (() => {
    switch (scr.s) {
      case 'home':
        return <Home balance={balance.data} history={history.data} go={go} />;
      case 'charge':
        return <Charge me={me} balance={balance.data} go={go} />;
      case 'charge-confirm':
        return <ChargeConfirm scr={scr} balance={balance.data} go={go} push={push} onDone={refreshAll} />;
      case 'charge-done':
        return <ChargeDone charge={scr.charge} go={go} />;
      case 'pay':
        return <PayScan go={go} push={push} />;
      case 'pay-amount':
        return <PayAmount scr={scr} go={go} balance={balance.data} />;
      case 'pay-confirm':
        return <PayConfirm scr={scr} go={go} push={push} balance={balance.data} onDone={refreshAll} />;
      case 'pay-done':
        return <PayDone scr={scr} go={go} />;
      case 'hist':
        return <Hist history={history.data} go={go} />;
      case 'menu':
        return <AllMenu go={go} onLogout={logout} />;
      case 'refund-pick':
        return <RefundPick payments={payments} cancels={cancels} go={go} />;
      case 'detail':
        return <Detail p={payment(scr.paymentId)} cancels={cancels} go={go} />;
      case 'refund-req':
        return <RefundReq p={payment(scr.paymentId)} go={go} push={push} onDone={refreshAll} />;
      case 'refund-done':
        return <RefundDone cancel={scr.cancel} go={go} />;
      case 'refund-status':
        return <RefundStatus c={cancels.find((c) => c.id === scr.cancelId)} go={go} />;
      case 'wallet':
        return <Wallet me={me} balance={balance.data} go={go} />;
      case 'accounts':
        return <Accounts me={me} balance={balance.data} go={go} />;
      case 'mypage':
        return <MyPage me={me} balance={balance.data} go={go} onLogout={logout} />;
      case 'guide':
        return <Guide go={go} />;
    }
  })();

  // 탭바는 홈에만 둔다. 실제 앱에서도 탭을 누르면 그 화면이 통째로 밀려 올라오고
  // (뒤로·홈 내비바만 남는다) 탭바는 사라진다 — ref-images/의 충전하기·이용내역·
  // 전체메뉴 화면이 모두 그렇다.
  return shell(
    <>
      {body}
      {scr.s === 'home' && (
        <TabBar
          tabs={TABS}
          active="home"
          onSelect={(id) => (id === 'home' ? home() : go({ s: id } as Scr))}
        />
      )}
    </>,
  );
}

// ─── 홈 ────────────────────────────────────────────────────────────

function Home({ balance, history, go }: any) {
  const cancels: any[] = history?.cancels ?? [];
  const live = cancels.find((c) => LIVE_CANCEL.includes(c.status));
  const recent = cancels[0];
  const wallet = () => go({ s: 'wallet' });

  return (
    <Screen>
      <AppHeader>
        {/* 검색·알림 화면은 이 PoC의 범위 밖이다 — 자리만 남기고 누를 수 없게 둔다 */}
        <HeadIcon n="search" label="검색" />
        <HeadIcon n="bell" label="알림" />
        <HeadIcon n="user" label="마이페이지" onClick={() => go({ s: 'mypage' })} />
      </AppHeader>

      <Scroll flush>
        <div className="home-top">
          <BalanceRow label="보유금액" onClick={wallet}>
            <Won v={balance?.lct} />
          </BalanceRow>

          <VoucherCard
            name="지역사랑상품권"
            lead={
              <>
                우리 동네에서
                <br />
                함께 쓰는 지역화폐
              </>
            }
            badge="잔액보기"
            hint={
              <>
                상품권 <b>세부 잔액</b>을 확인할 수 있어요.
              </>
            }
            onClick={wallet}
          />

          {live ? (
            <button
              className="rf-banner wait"
              onClick={() => go({ s: 'refund-status', cancelId: live.id })}
            >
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

          <button className="manage-link" onClick={wallet}>
            <Ic n="wallet" className="ic sm" />
            지역상품권 관리
          </button>
        </div>

        <Sheet>
          <TileGrid>
            <Tile icon="cardCharge" label="충전하기" onClick={() => go({ s: 'charge' })} />
            <Tile icon="gift" label="선물하기" />
            <Tile icon="pin" label="가맹점 찾기" />
            <Tile icon="receipt" label="이용안내" onClick={() => go({ s: 'guide' })} />
            <Tile icon="bank" label="계좌관리" onClick={() => go({ s: 'accounts' })} />
            <Tile icon="won" label="현금영수증" />
            <Tile icon="refund" label="환불받기" onClick={() => go({ s: 'refund-pick' })} />
            <Tile icon="gear" label="환경설정" />
          </TileGrid>
          <button className="pill-btn" disabled>
            메뉴편집
          </button>
        </Sheet>
      </Scroll>
    </Screen>
  );
}

// ─── 충전 ──────────────────────────────────────────────────────────

/** 할인율 표기용 표본 — previewCharge를 한 번 찔러 보고 헤드라인 문구를 만든다 */
const RATE_PROBE = 100000n;

function Charge({ me, balance, go }: any) {
  const [amount, setAmount] = useState('');
  const [rate, setRate] = useState<number | null>(null);
  const [preview, setPreview] = useState<{ payerAmount: string; subsidyAmount: string } | null>(null);
  const gross = BigInt(amount || '0');

  // 할인율은 컨트랙트의 previewCharge에서 얻는다. 프론트에서 다시 계산하면
  // DISCOUNT_RATE_BPS를 바꿨을 때 조용히 어긋난다.
  useEffect(() => {
    let stale = false;
    api(`/charges/preview?amount=${RATE_PROBE}`)
      .then((r) => {
        if (stale) return;
        const pct = Number((BigInt(r.subsidyAmount) * 1000n) / RATE_PROBE) / 10;
        setRate(pct);
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, []);

  useEffect(() => {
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

  const add = (v: number) => setAmount(String(gross + BigInt(v)));

  return (
    <Screen>
      <NavBar title="충전하기" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      {/* 실제 앱의 '계좌등록 후 설정 가능합니다' 자리 — 우리는 계정을 만들 때
          개인지갑이 이미 연결되므로, 그 계좌를 그대로 보여 준다 */}
      <AlertBar icon="bank" action="계좌관리" onAction={() => go({ s: 'accounts' })}>
        연결 계좌 · 개인지갑 <span className="mono">{shortAddr(me.personal)}</span>
      </AlertBar>

      <Scroll white>
        <div style={{ padding: '18px 0 16px' }}>
          <KRow k="보유 지역화폐">{won(balance?.lct)}</KRow>
          <KRow k="연결 계좌 잔액">{won(balance?.mkrwPersonal)}</KRow>
        </div>

        <input
          className="amt-input"
          inputMode="numeric"
          aria-label="충전 금액"
          placeholder="금액입력(원)"
          value={gross > 0n ? num(gross) : ''}
          onChange={(e) => setAmount(e.target.value.replace(/\D/g, '').slice(0, 12))}
        />
        <div className="addrow">
          {[5000, 10000, 50000].map((v) => (
            <button key={v} className="addbtn" onClick={() => add(v)}>
              +{num(v)}원
            </button>
          ))}
        </div>
        <p className="cnote center" style={{ margin: '12px 0 20px' }}>
          금액 클릭시 충전금액에 증가됩니다.
        </p>

        <button
          className="btn-block"
          disabled={gross <= 0n}
          onClick={() => go({ s: 'charge-confirm', amount })}
        >
          다음
        </button>

        <div style={{ marginTop: 22 }}>
          <NoteCard title={rate === null ? '지자체 할인 지원' : `충전 금액의 ${rate}% 할인 지원`}>
            <p>
              {preview ? (
                <>
                  {won(gross)} 충전 시 연결 계좌에서 <b>{won(preview.payerAmount)}</b>만 빠져나가고,
                  차액 <b>{won(preview.subsidyAmount)}</b>은 지자체 예산이 보전합니다.
                </>
              ) : (
                <>
                  충전 금액의 일부를 지자체 예산이 보전합니다. 금액을 입력하면 내가 내는 금액과
                  보전액이 정확히 계산됩니다.
                </>
              )}
            </p>
          </NoteCard>
        </div>

        <div style={{ marginTop: 14 }}>
          <NoteCard tone="grey" title="이용안내">
            <ul>
              <li>충전은 연결 계좌(개인지갑)의 원화 스테이블코인을 소각해 이뤄집니다.</li>
              <li>충전된 지역화폐는 지자체 컨트랙트가 담보로 보관합니다.</li>
              <li>지역화폐는 개인지갑으로 나올 수 없습니다.</li>
              <li>충전 즉시 비공개로 보관되어 잔액이 외부에 드러나지 않습니다.</li>
            </ul>
          </NoteCard>
        </div>
      </Scroll>
    </Screen>
  );
}

function ChargeConfirm({ scr, balance, go, push, onDone }: any) {
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ payerAmount: string; subsidyAmount: string } | null>(null);
  const gross = BigInt(scr.amount);

  useEffect(() => {
    let stale = false;
    api(`/charges/preview?amount=${gross}`)
      .then((r) => !stale && setPreview(r))
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [scr.amount]);

  const charge = async () => {
    setBusy(true);
    try {
      const r = await api('/charges', {
        method: 'POST',
        body: { amount: scr.amount, idempotencyKey: idem() },
      });
      onDone();
      go({ s: 'charge-done', charge: r });
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  const after = BigInt(balance?.lct ?? '0') + gross;

  return (
    <Screen>
      <NavBar title="충전 확인" onBack={() => go({ s: 'charge' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="amt-display">
          <div className="big tnum">{num(gross)}원</div>
          <div className="hint">충전할 지역화폐</div>
        </div>
        <FieldCard>
          <FRow k="내가 내는 금액 (연결 계좌)">
            <span className="tnum">{preview ? won(preview.payerAmount) : '-'}</span>
          </FRow>
          <FRow k="지자체 할인 보전">
            <span className="tnum" style={{ color: 'var(--p-primary)' }}>
              {preview ? `+${won(preview.subsidyAmount)}` : '-'}
            </span>
          </FRow>
          <FRow k="충전 후 보유 지역화폐">
            <span className="tnum">{won(after)}</span>
          </FRow>
        </FieldCard>
        <div style={{ marginTop: 14 }}>
          <Banner>
            개인지갑의 원화 스테이블코인이 같은 금액의 지역화폐로 바뀌어 Chak 지갑에
            들어옵니다. 충전된 지역화폐는 곧바로 비공개로 보관됩니다.
          </Banner>
        </div>
      </Scroll>
      <Foot>
        <button className="btn-block" disabled={busy} onClick={charge}>
          {busy ? <span className="spin" /> : `${won(gross)} 충전하기`}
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
        <RR k="보관 위치">Chak 지갑 · 비공개 보관</RR>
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
      <NavBar title="QR 결제" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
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
      <NavBar title="결제 금액 입력" onBack={() => go({ s: 'pay' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="amt-display">
          <div className={`big tnum ${gross > 0n ? '' : 'ph'}`}>{num(gross)}원</div>
          <div className="hint">{scr.merchantName} · 금액이 없는 정적 QR입니다</div>
        </div>
        <input
          className="amt-input"
          inputMode="numeric"
          aria-label="결제 금액"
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
        <div style={{ marginTop: 20 }}>
          <KRow k="보유 지역화폐">{won(bal)}</KRow>
        </div>
      </Scroll>
      <Foot>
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
      <NavBar title="결제 확인" onBack={() => go({ s: 'pay' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="merchant-head" style={{ margin: '10px 0 18px' }}>
          <div className="mi">
            <Ic n="store" className="ic" />
          </div>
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
            QR에 담긴 가맹점 지갑과 금액 그대로 서명합니다. 전송은 비공개로 처리되어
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
        <RR k="기록 위치">비공개 전송</RR>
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

// ─── 이용내역 ──────────────────────────────────────────────────────

const HIST_TABS = [
  { id: 'voucher', label: '상품권' },
  { id: 'pay', label: '결제' },
  { id: 'refund', label: '환불' },
  { id: 'gift', label: '선물', off: true },
  { id: 'cashback', label: '캐시백', off: true },
  { id: 'receipt', label: '현금영수증', off: true },
];

function Hist({ history, go }: any) {
  const [tab, setTab] = useState('voucher');
  const [month, setMonth] = useState(thisMonth);

  const charges: any[] = history?.charges ?? [];
  const payments: any[] = history?.payments ?? [];
  const cancels: any[] = history?.cancels ?? [];

  const rows = useMemo(() => {
    if (tab === 'voucher') {
      return charges
        .filter((c) => monthOf(c.createdAt) === month)
        .map((c) => (
          <Li
            key={c.id}
            icon={<Ic n="cardCharge" className="ic" />}
            title="충전"
            sub={`${mdhm(c.createdAt)} · 할인 지원 ${won(c.subsidyAmount)}`}
            amount={<>+{num(c.grossAmount)}원</>}
            tone="pos"
          />
        ));
    }
    if (tab === 'pay') {
      return payments
        .filter((p) => monthOf(p.createdAt) === month)
        .map((p) => (
          <Li
            key={p.id}
            icon={<Ic n="store" className="ic" />}
            title={p.merchantName}
            tag={
              BigInt(p.pendingCancel ?? '0') > 0n ? <span className="stag wait">승인 대기</span>
                : BigInt(p.cancelledAmount ?? '0') > 0n ? <span className="stag done">취소됨</span>
                  : null
            }
            sub={`${mdhm(p.createdAt)} · 결제`}
            amount={<>-{num(p.amount)}원</>}
            onClick={() => go({ s: 'detail', paymentId: p.id })}
          />
        ));
    }
    return cancels
      .filter((c) => monthOf(c.requestedAt) === month)
      .map((c) => (
        <Li
          key={c.id}
          icon={<Ic n="refund" className="ic" />}
          title={c.merchantName}
          tag={<StatusBadge status={c.status} />}
          sub={`${mdhm(c.requestedAt)} 요청${c.reason ? ` · ${c.reason}` : ''}`}
          amount={won(c.amount)}
          onClick={() => go({ s: 'refund-status', cancelId: c.id })}
        />
      ));
  }, [tab, month, history]);

  return (
    <Screen>
      <NavBar title="이용내역" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <UTabs tabs={HIST_TABS} value={tab} onChange={setTab} />
      <MonthNav value={month} onChange={setMonth} />
      <Scroll white>
        {rows.length ? (
          <div className="list flat">{rows}</div>
        ) : (
          <Empty icon="receipt" text="이용내역이 없습니다." />
        )}
      </Scroll>
    </Screen>
  );
}

// ─── 전체메뉴 ──────────────────────────────────────────────────────

function AllMenu({ go, onLogout }: any) {
  const leave = leaveApp();
  return (
    <Screen>
      <NavBar title="전체메뉴" onBack={() => go({ s: 'home' })} />
      <div className="menu-card-wrap">
        <div className="menu-card">
          <VoucherThumb />
          <b>지역사랑상품권</b>
          <Ic n="chevronDown" className="ic" />
        </div>
      </div>

      <Scroll>
        <MenuGroup>
          <MenuRow icon="receipt" label="이용내역" onClick={() => go({ s: 'hist' })} />
          <MenuRow icon="gift" label="선물함" />
          <MenuRow icon="won" label="수당신청내역" />
          <MenuRow icon="card" label="카드관리" note="연결된 카드가 없습니다." />
          <MenuRow icon="grid" label="퀵메뉴설정" />
        </MenuGroup>

        <MenuGroup>
          <MenuRow icon="scan" label="결제하기" onClick={() => go({ s: 'pay' })} />
          <MenuRow icon="refund" label="환불받기" onClick={() => go({ s: 'refund-pick' })} />
          <MenuRow icon="gift" label="선물하기" />
          <MenuRow icon="cardCharge" label="충전하기" onClick={() => go({ s: 'charge' })} />
          <MenuRow icon="pin" label="가맹점 찾기" />
          <MenuRow icon="won" label="수당신청" />
          <MenuRow icon="store" label="제휴몰" />
          <MenuRow icon="heart" label="기부하기" />
        </MenuGroup>

        <MenuGroup>
          <MenuRow icon="bank" label="계좌관리" onClick={() => go({ s: 'accounts' })} />
          <MenuRow icon="user" label="마이페이지" onClick={() => go({ s: 'mypage' })} />
          <MenuRow icon="info" label="이용안내" onClick={() => go({ s: 'guide' })} />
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

// ─── 내 지갑 상세 ──────────────────────────────────────────────────

const WALLET_TABS = [
  { id: 'voucher', label: '상품권' },
  { id: 'policy', label: '정책수당', off: true },
  { id: 'corp', label: '법인수당', off: true },
];

function Wallet({ me, balance, go }: any) {
  return (
    <Screen>
      <NavBar title="내 지갑 상세" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <div className="wdhead">
        <VoucherThumb />
        <div className="wd-r">
          <div className="wd-name">지역사랑상품권</div>
          <div className="wd-amt tnum">
            <Won v={balance?.lct} />
          </div>
        </div>
      </div>
      <button className="wdrow" onClick={() => go({ s: 'accounts' })}>
        <b>연결 계좌</b>
        <span className="wd-link">
          계좌관리 <Ic n="chevron" className="ic sm" />
        </span>
      </button>
      <Band />
      <UTabs fill tabs={WALLET_TABS} value="voucher" onChange={() => undefined} />

      <Scroll white>
        {!balance ? (
          <Empty text="잔액을 불러오는 중입니다." />
        ) : BigInt(balance.lct) === 0n ? (
          <>
            <Empty text="잔여 상품권이 존재하지 않습니다." />
            <button className="btn-block" onClick={() => go({ s: 'charge' })}>
              충전하기
            </button>
          </>
        ) : (
          <>
            <FieldCard style={{ marginTop: 14 }}>
              <div className="fc-head">
                <Ic n="lock" className="ic sm" style={{ color: 'var(--p-sub)' }} />
                <span className="fh-name">Chak 지갑</span>
              </div>
              <FRow k="주소" mono>
                <ExplorerLink href={me.explorer?.gov}>{shortAddr(me.gov)}</ExplorerLink>
              </FRow>
              {/* 은닉분·공개분은 이 지갑 안에서 오가는 처리 단계일 뿐이라 나누지 않는다.
                  둘의 합계를 지자체·감사자가 보는 곳은 운영 콘솔이다 */}
              <FRow k="지역사랑상품권">{won(balance.lct)}</FRow>
            </FieldCard>

            <div className="swap-arrow">
              <div className="sa">
                <Ic n="arrowDown" className="ic sm" />
              </div>
            </div>

            <FieldCard>
              <div className="fc-head">
                <Ic n="user" className="ic sm" style={{ color: 'var(--p-sub)' }} />
                <span className="fh-name">연결 개인지갑</span>
              </div>
              <FRow k="주소" mono>
                <ExplorerLink href={me.explorer?.personal}>{shortAddr(me.personal)}</ExplorerLink>
              </FRow>
              <FRow k="원화 스테이블코인">{won(balance.mkrwPersonal)}</FRow>
            </FieldCard>

            <div style={{ marginTop: 14 }}>
              <Banner>지역화폐는 개인지갑으로 나올 수 없습니다.</Banner>
            </div>
          </>
        )}
      </Scroll>
    </Screen>
  );
}

// ─── 계좌관리 ──────────────────────────────────────────────────────

function Accounts({ me, balance, go }: any) {
  return (
    <Screen>
      <NavBar title="계좌관리" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll>
        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="user" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">연결 개인지갑 (충전 출금 계좌)</span>
          </div>
          <FRow k="주소" mono>
            <ExplorerLink href={me.explorer?.personal}>{shortAddr(me.personal)}</ExplorerLink>
          </FRow>
          <FRow k="원화 스테이블코인">{won(balance?.mkrwPersonal)}</FRow>
        </FieldCard>

        <FieldCard style={{ marginTop: 12 }}>
          <div className="fc-head">
            <Ic n="lock" className="ic sm" style={{ color: 'var(--p-sub)' }} />
            <span className="fh-name">Chak 지갑 (상품권 보관)</span>
          </div>
          <FRow k="주소" mono>
            <ExplorerLink href={me.explorer?.gov}>{shortAddr(me.gov)}</ExplorerLink>
          </FRow>
          <FRow k="지역화폐">{won(balance?.lct)}</FRow>
        </FieldCard>

        <div style={{ marginTop: 18 }}>
          <button className="btn-outline" disabled>
            <Ic n="plus" className="ic sm" />
            계좌등록
          </button>
        </div>
        <p className="cnote center" style={{ marginTop: 12 }}>
          계정을 만들 때 지갑 두 개가 자동으로 연결됩니다. 은행 계좌 연동은 이 PoC의 범위 밖입니다.
        </p>
      </Scroll>
    </Screen>
  );
}

// ─── 마이페이지 ────────────────────────────────────────────────────

function MyPage({ me, balance, go, onLogout }: any) {
  const leave = leaveApp();
  return (
    <Screen>
      {/* 톱니바퀴(환경 설정)는 실제 앱과 같은 자리에 두되 누를 수 없다 */}
      <NavBar title="마이페이지" onBack={() => go({ s: 'home' })} rightIcon="gear" rightLabel="환경 설정" />
      <Hello name={me.name} />
      <Scroll>
        <MenuGroup>
          <MenuRow icon="user" label="내정보 변경" />
          <MenuRow
            icon="wallet"
            label="내 지갑"
            note={won(balance?.lct)}
            noteTone="plain"
            onClick={() => go({ s: 'wallet' })}
          />
          <MenuRow
            icon="bank"
            label="계좌관리"
            note="지갑 2개 연결됨"
            noteTone="plain"
            onClick={() => go({ s: 'accounts' })}
          />
          <MenuRow icon="swap" label="결제 순서 변경" />
          <MenuRow icon="lock" label="간편비밀번호 재설정" />
          <MenuRow icon="receipt" label="현금영수증 발급 설정" />
          <MenuRow icon="monitor" label="PC로그인" />
          <MenuRow icon="store" label="가맹점 신청/확인" />
          <MenuRow icon="gear" label="환경 설정" />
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

// ─── 이용안내 ──────────────────────────────────────────────────────

function Guide({ go }: any) {
  return (
    <Screen>
      <NavBar title="이용안내" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div style={{ paddingTop: 14 }}>
          <NoteCard title="충전">
            <p>
              연결 계좌(개인지갑)의 원화 스테이블코인을 소각하고, 같은 금액의 지역화폐를 지자체
              컨트랙트가 담보로 보관합니다. 지자체 예산이 할인분을 보전하므로 실제로 내는 금액은
              충전액보다 적습니다.
            </p>
          </NoteCard>
        </div>
        <div style={{ marginTop: 12 }}>
          <NoteCard title="QR 결제">
            <p>
              가맹점 QR에 담긴 정산 지갑 주소와 금액 그대로 서명합니다. 전송은 비공개로 처리되어
              블록 익스플로러에 남지 않고, 등록된 감사자만 평문으로 열람할 수 있습니다.
            </p>
          </NoteCard>
        </div>
        <div style={{ marginTop: 12 }}>
          <NoteCard title="환불받기">
            <p>
              결제 취소는 가맹점이 승인해야 최종 환불됩니다. 승인 즉시 가맹점 정산 잔액에서
              차감되어 환급되며, 가맹점이 기한 내 응답하지 않으면 자동으로 실패 처리됩니다.
            </p>
          </NoteCard>
        </div>
        <div style={{ marginTop: 12 }}>
          <NoteCard tone="grey" title="지갑 구조">
            <ul>
              <li>Chak 지갑 — 지역화폐를 보관합니다. 정책 규칙 안에서만 움직입니다.</li>
              <li>연결 개인지갑 — 원화 스테이블코인을 보관하는 본인 지갑입니다.</li>
              <li>지역화폐는 개인지갑으로 나올 수 없습니다.</li>
            </ul>
          </NoteCard>
        </div>
      </Scroll>
    </Screen>
  );
}

// ─── 환불받기 ──────────────────────────────────────────────────────

const cancelable = (p: any) =>
  BigInt(p.amount) - BigInt(p.cancelledAmount ?? '0') - BigInt(p.pendingCancel ?? '0');

function RefundPick({ payments, cancels, go }: any) {
  const open = payments.filter((p: any) => cancelable(p) > 0n);
  return (
    <Screen>
      <NavBar title="환불받기" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="sec-row" style={{ marginTop: 6 }}>
          <b>취소를 요청할 결제</b>
          <span className="more">가맹점 승인 후 환급</span>
        </div>
        {open.length ? (
          <div className="list flat">
            {open.map((p: any) => (
              <Li
                key={p.id}
                icon={<Ic n="store" className="ic" />}
                title={p.merchantName}
                sub={
                  cancelable(p) === BigInt(p.amount)
                    ? mdhm(p.createdAt)
                    : `${mdhm(p.createdAt)} · 취소 가능 ${won(cancelable(p))}`
                }
                amount={won(p.amount)}
                onClick={() => go({ s: 'refund-req', paymentId: p.id })}
              />
            ))}
          </div>
        ) : (
          <Empty icon="refund" text="취소할 수 있는 결제가 없습니다." />
        )}

        <div className="sec-row" style={{ marginTop: 20 }}>
          <b>요청 내역</b>
          <span className="more">{cancels.length}건</span>
        </div>
        <div className="list flat">
          {cancels.map((c: any) => (
            <Li
              key={c.id}
              icon={<Ic n="refund" className="ic" />}
              title={c.merchantName}
              tag={<StatusBadge status={c.status} />}
              sub={`${mdhm(c.requestedAt)} 요청`}
              amount={won(c.amount)}
              onClick={() => go({ s: 'refund-status', cancelId: c.id })}
            />
          ))}
          {!cancels.length && <div className="li__empty">아직 요청한 취소가 없습니다</div>}
        </div>
      </Scroll>
    </Screen>
  );
}

// ─── 결제 상세 · 취소 ───────────────────────────────────────────────

function Detail({ p, cancels, go }: any) {
  if (!p) {
    return (
      <Screen>
        <NavBar title="결제 상세" onBack={() => go({ s: 'hist' })} onHome={() => go({ s: 'home' })} />
        <Scroll white>
          <Empty icon="receipt" text="거래를 찾을 수 없습니다." />
        </Scroll>
      </Screen>
    );
  }

  const remaining = cancelable(p);
  const mine = (cancels ?? []).filter((c: any) => c.paymentId === p.id);

  return (
    <Screen>
      <NavBar title="결제 상세" onBack={() => go({ s: 'hist' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
        <div className="merchant-head" style={{ margin: '10px 0 14px' }}>
          <div className="mi">
            <Ic n="store" className="ic" />
          </div>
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
            이 결제는 비공개로 처리되어 블록 익스플로러에 나타나지 않습니다. 등록된
            감사자만 평문으로 열람할 수 있습니다.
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
  const max = p ? cancelable(p) : 0n;
  const [amount, setAmount] = useState(String(max));
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!p) {
    return (
      <Screen>
        <NavBar title="결제 취소 요청" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
        <Scroll white>
          <Empty icon="receipt" text="거래를 찾을 수 없습니다." />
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
      <NavBar
        title="결제 취소 요청"
        onBack={() => go({ s: 'detail', paymentId: p.id })}
        onHome={() => go({ s: 'home' })}
      />
      <Scroll white>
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
              aria-label="요청 금액"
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
        <NavBar title="취소 요청 상태" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
        <Scroll white>
          <Empty icon="refund" text="요청을 찾을 수 없습니다." />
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
      <NavBar title="취소 요청 상태" onBack={() => go({ s: 'home' })} onHome={() => go({ s: 'home' })} />
      <Scroll white>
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
