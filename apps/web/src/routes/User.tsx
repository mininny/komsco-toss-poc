import { useEffect, useState } from 'react';
import {
  AppShell, Card, PersonaPicker, Toasts, Field, StatusBadge, QrScanner, ExplorerLink,
  BRANCH_LABEL, FAILURE_GUIDE,
  api, idem, clearAuth, getToken, restoreSession, usePoll, useSSE, useToasts, won, shortAddr,
  type Persona,
} from '@chak/ui';
import { RoleSwitch } from '../RoleSwitch.tsx';

type Tab = 'home' | 'pay' | 'history';

export function UserApp() {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<Tab>('home');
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
      if (type === 'charge.completed') push(`충전 완료 ${won(d.amount)}`, 'ok');
      if (type === 'cancel.resolved') {
        if (d.status === 'completed') push('취소가 완료되었습니다', 'ok');
        else push(FAILURE_GUIDE[d.failureCode] ?? '취소가 실패했습니다', 'err', 6000);
        void history.refresh();
      }
      void balance.refresh();
    },
    !!me && !!getToken(),
  );

  if (booting) {
    return (
      <AppShell title="지역사랑상품권" right={<RoleSwitch active="user" />}>
        <div className="muted">불러오는 중…</div>
      </AppShell>
    );
  }

  if (!me) {
    return (
      <AppShell title="지역사랑상품권" right={<RoleSwitch active="user" />}>
        <PersonaPicker role="user" title="로그인" onPicked={setMe} />
      </AppShell>
    );
  }

  const refreshAll = () => {
    void balance.refresh();
    void history.refresh();
  };

  return (
    <>
      <Toasts toasts={toasts} />
      <AppShell
        title={me.name}
        subtitle={shortAddr(me.gov)}
        nav={[
          { id: 'home', label: '홈' },
          { id: 'pay', label: 'QR 결제' },
          { id: 'history', label: '내역' },
        ]}
        active={tab}
        onNav={(t) => setTab(t as Tab)}
        right={<RoleSwitch active="user" />}
        onExit={() => {
          clearAuth();
          setMe(null);
        }}
        exitLabel="로그아웃"
      >
        {tab === 'home' && <Home me={me} balance={balance.data} onDone={refreshAll} push={push} />}
        {/* 결제 후 탭을 옮기지 않는다 — '결제 완료' 화면이 시연의 핵심 장면이다 */}
        {tab === 'pay' && <Pay onDone={refreshAll} push={push} />}
        {tab === 'history' && <History data={history.data} onDone={refreshAll} push={push} />}
      </AppShell>
    </>
  );
}

// ─── 홈 · 충전 ──────────────────────────────────────────────────────

function Home({ me, balance, onDone, push }: any) {
  const [amount, setAmount] = useState('100000');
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
      push(`충전 완료 · ${won(r.grossAmount)}`, 'ok');
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="지역화폐 잔액">
        <div className="big-amount">{won(balance?.lct)}</div>
        <div className="tiny muted mt">
          은닉 {won(balance?.shieldedLct)} · 공개 {won(balance?.openLct)}
        </div>
        <hr className="hr" />
        <div className="row">
          <span className="small muted">연결 계좌 (개인지갑)</span>
          <strong className="small">{won(balance?.mkrwPersonal)}</strong>
        </div>
        <div className="row mt">
          <span className="tiny muted">지자체 지갑</span>
          <ExplorerLink href={me.explorer?.gov}>{shortAddr(me.gov)}</ExplorerLink>
        </div>
      </Card>

      <Card title="충전">
        <Field label="충전 금액" hint="할인율 10% — 9만원 내고 10만원을 받습니다">
          <input
            className="input"
            type="number"
            inputMode="numeric"
            step={10000}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <div className="mt col" style={{ gap: 6 }}>
          <div className="row small">
            <span className="muted">내가 내는 금액</span>
            <strong>{preview ? won(preview.payerAmount) : '-'}</strong>
          </div>
          <div className="row small">
            <span className="muted">지자체 할인 보전</span>
            <strong style={{ color: 'var(--ok)' }}>
              {preview ? `+${won(preview.subsidyAmount)}` : '-'}
            </strong>
          </div>
          <hr className="hr" style={{ margin: '6px 0' }} />
          <div className="row">
            <span>받는 지역화폐</span>
            <strong style={{ fontSize: 18 }}>{won(gross)}</strong>
          </div>
        </div>
        <button className="btn mt" disabled={busy || gross <= 0n} onClick={charge}>
          {busy ? <span className="spin" /> : '충전하기'}
        </button>
      </Card>
    </div>
  );
}

// ─── QR 결제 ────────────────────────────────────────────────────────

/**
 * QR 페이로드를 클라이언트에서 미리 들여다본다.
 *
 * 서명 검증은 서버 몫이고(HMAC 비밀은 서버에만 있다), 여기서는 금액이 들어 있는
 * 동적 QR인지 아닌지만 본다. 정적 QR이면 금액 입력 화면으로 보내야 하는데,
 * 그 분기를 서버 에러 코드로 판정하면 '진짜 잘못된 QR'과 구분되지 않는다.
 */
function peekQr(text: string): { ok: boolean; hasAmount: boolean } {
  const prefix = 'chak://pay?d=';
  if (!text.startsWith(prefix)) return { ok: false, hasAmount: false };
  try {
    const json = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(text.slice(prefix.length).replace(/-/g, '+').replace(/_/g, '/')),
          (c) => c.charCodeAt(0),
        ),
      ),
    );
    return { ok: true, hasAmount: typeof json.amount === 'number' && json.amount > 0 };
  } catch {
    return { ok: false, hasAmount: false };
  }
}

function Pay({ onDone, push }: any) {
  const [payload, setPayload] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<any>(null);

  const pay = async (qrPayload: string, userAmount?: string) => {
    setBusy(true);
    try {
      const r = await api('/payments', {
        method: 'POST',
        body: {
          qrPayload,
          ...(userAmount ? { amount: userAmount } : {}),
          idempotencyKey: idem(),
        },
      });
      setDone(r);
      setPayload(null);
      push(`결제 완료 · ${won(r.amount)}`, 'ok');
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  const onScanned = (text: string) => {
    const peek = peekQr(text);
    if (!peek.ok) return push('지역사랑상품권 QR이 아닙니다', 'err', 5000);
    // 정적 QR — 금액은 사용자가 입력한다 (spec §11)
    if (!peek.hasAmount) {
      setAmount('');
      return setPayload(text);
    }
    void pay(text);
  };

  if (done) {
    return (
      <div className="col" style={{ gap: 14 }}>
        <Card>
          <div className="center col" style={{ gap: 8, padding: '18px 0', alignItems: 'center' }}>
            <div style={{ fontSize: 44 }}>✓</div>
            <div style={{ fontSize: 20, fontWeight: 800 }}>결제 완료</div>
            <div className="big-amount">{won(done.amount)}</div>
            <div className="muted">{done.merchantName}</div>
            <StatusBadge status={done.status} />
          </div>
        </Card>
        <div className="tiny muted center">
          이 결제는 프라이버시 풀 내부에서 처리되어 블록 익스플로러에 나타나지 않습니다.
        </div>
        <button className="btn sec" onClick={() => { setDone(null); setAmount(''); }}>
          다시 결제하기
        </button>
      </div>
    );
  }

  // 정적 QR(금액 미지정) — 금액 입력 후 재시도
  if (payload) {
    return (
      <Card title="결제 금액 입력">
        <div className="small muted mb">금액이 없는 정적 QR입니다. 결제할 금액을 입력하세요.</div>
        <Field label="금액">
          <input
            className="input"
            type="number"
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <div className="row mt" style={{ gap: 8 }}>
          <button className="btn sec" onClick={() => setPayload(null)}>
            취소
          </button>
          <button
            className="btn"
            disabled={busy || !amount || BigInt(amount || '0') <= 0n}
            onClick={() => void pay(payload, amount)}
          >
            {busy ? <span className="spin" /> : '결제하기'}
          </button>
        </div>
      </Card>
    );
  }

  return (
    <Card title="QR 스캔">
      {busy ? (
        <div className="center col" style={{ gap: 10, padding: '30px 0' }}>
          <span className="spin" />
          <div className="small muted">결제 처리 중…</div>
        </div>
      ) : (
        <QrScanner
          onResult={onScanned}
          hint="가맹점 화면의 QR을 비추면 자동으로 결제됩니다."
        />
      )}
    </Card>
  );
}

// ─── 내역 · 취소 요청 ───────────────────────────────────────────────

function History({ data, onDone, push }: any) {
  const [target, setTarget] = useState<any>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);

  const request = async () => {
    setBusy(true);
    try {
      await api('/refund-requests', {
        method: 'POST',
        body: { paymentId: target.id, amount, idempotencyKey: idem() },
      });
      push('취소를 요청했습니다 · 가맹점 승인 대기중', 'warn', 5000);
      setTarget(null);
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  if (target) {
    const max =
      BigInt(target.amount) - BigInt(target.cancelledAmount) - BigInt(target.pendingCancel ?? '0');
    return (
      <div className="col" style={{ gap: 14 }}>
        <Card title="취소 요청">
          <div className="row">
            <span className="muted small">{target.merchantName}</span>
            <strong>{won(target.amount)}</strong>
          </div>
          <hr className="hr" />
          <Field label="취소 금액" hint={`취소 가능 ${won(max)}`}>
            <input
              className="input"
              type="number"
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
          <div className="tiny muted mt">
            가맹점이 승인해야 처리됩니다. 거절하거나 응답이 없으면 실패하며, 가맹점과 직접 협의가
            필요합니다.
          </div>
          <div className="row mt" style={{ gap: 8 }}>
            <button className="btn sec" onClick={() => setTarget(null)}>
              취소
            </button>
            <button
              className="btn"
              disabled={busy || !amount || BigInt(amount || '0') <= 0n || BigInt(amount || '0') > max}
              onClick={request}
            >
              {busy ? <span className="spin" /> : '요청하기'}
            </button>
          </div>
        </Card>
      </div>
    );
  }

  const cancels: any[] = data?.cancels ?? [];

  return (
    <div className="col" style={{ gap: 14 }}>
      {cancels.length > 0 && (
        <Card title="취소 요청 상태">
          <div className="list">
            {cancels.slice(0, 6).map((c) => (
              <div key={c.id} className={`item ${c.status === 'pending_approval' ? 'pending' : ''}`}>
                <div className="row">
                  <strong>{won(c.amount)}</strong>
                  <StatusBadge status={c.status} />
                </div>
                <div className="tiny muted mt">{c.merchantName}</div>
                {c.branch && <div className="tiny muted">{BRANCH_LABEL[c.branch]}</div>}
                {c.failureCode && FAILURE_GUIDE[c.failureCode] && (
                  <div className="tiny mt" style={{ color: 'var(--err)' }}>
                    {FAILURE_GUIDE[c.failureCode]}
                  </div>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card title="결제 내역">
        <div className="list">
          {(data?.payments ?? []).map((p: any) => {
            const remaining =
              BigInt(p.amount) - BigInt(p.cancelledAmount) - BigInt(p.pendingCancel ?? '0');
            return (
              <div key={p.id} className="item">
                <div className="row">
                  <div>
                    <div style={{ fontWeight: 700 }}>{p.merchantName}</div>
                    <div className="tiny muted">{new Date(p.createdAt).toLocaleString('ko-KR')}</div>
                  </div>
                  <div className="right">
                    <div style={{ fontWeight: 700 }}>-{won(p.amount)}</div>
                    <StatusBadge status={p.status} />
                  </div>
                </div>
                {BigInt(p.cancelledAmount) > 0n && (
                  <div className="tiny mt" style={{ color: 'var(--ok)' }}>
                    취소됨 {won(p.cancelledAmount)}
                  </div>
                )}
                {remaining > 0n && (
                  <button
                    className="btn sec sm mt"
                    onClick={() => {
                      setTarget(p);
                      setAmount(String(remaining));
                    }}
                  >
                    취소 요청
                  </button>
                )}
              </div>
            );
          })}
          {!(data?.payments ?? []).length && <div className="muted small">결제 내역이 없습니다</div>}
        </div>
      </Card>

      <Card title="충전 내역">
        <div className="list">
          {(data?.charges ?? []).slice(0, 8).map((c: any) => (
            <div key={c.id} className="item">
              <div className="row">
                <div>
                  <div style={{ fontWeight: 700 }}>+{won(c.grossAmount)}</div>
                  <div className="tiny muted">
                    결제 {won(c.payerAmount)} · 할인 {won(c.subsidyAmount)}
                  </div>
                </div>
                <StatusBadge status={c.status} />
              </div>
            </div>
          ))}
          {!(data?.charges ?? []).length && <div className="muted small">충전 내역이 없습니다</div>}
        </div>
      </Card>
    </div>
  );
}
