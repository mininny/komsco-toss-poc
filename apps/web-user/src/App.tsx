import { useState } from 'react';
import {
  Phone, Card, PersonaPicker, Toasts, Field, StatusBadge, BRANCH_LABEL, FAILURE_GUIDE,
  api, idem, clearAuth, getToken, usePoll, useSSE, useToasts, won, shortAddr,
  type Persona,
} from '@chak/ui';

type Tab = 'home' | 'pay' | 'history';

export function App() {
  const [me, setMe] = useState<Persona | null>(null);
  const [tab, setTab] = useState<Tab>('home');
  const { toasts, push } = useToasts();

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

  if (!me) {
    return (
      <div className="stage">
        <div className="stage-title">사용자 앱 · web-user</div>
        <Phone title="지역사랑상품권">
          <PersonaPicker role="user" title="로그인" onPicked={setMe} />
        </Phone>
      </div>
    );
  }

  const refreshAll = () => {
    void balance.refresh();
    void history.refresh();
  };

  return (
    <div className="stage">
      <Toasts toasts={toasts} />
      <div className="stage-title">사용자 앱 · web-user</div>
      <Phone
        title={me.name}
        subtitle={shortAddr(me.gov)}
        tabs={[
          { id: 'home', label: '홈' },
          { id: 'pay', label: 'QR 결제' },
          { id: 'history', label: '내역' },
        ]}
        active={tab}
        onTab={(t) => setTab(t as Tab)}
        onExit={() => {
          clearAuth();
          setMe(null);
        }}
      >
        {tab === 'home' && <Home balance={balance.data} onDone={refreshAll} push={push} />}
        {tab === 'pay' && <Pay onDone={() => { refreshAll(); setTab('history'); }} push={push} />}
        {tab === 'history' && <History data={history.data} onDone={refreshAll} push={push} />}
      </Phone>
    </div>
  );
}

// ─── 홈 · 충전 ──────────────────────────────────────────────────────

function Home({ balance, onDone, push }: any) {
  const [amount, setAmount] = useState('100000');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<any>(null);

  const gross = BigInt(amount || '0');
  // 컨트랙트 previewCharge와 동일 규칙 (보조금 내림, 사용자 부담이 나머지 흡수)
  const subsidy = (gross * 1000n) / 10000n;
  const payer = gross - subsidy;

  const charge = async () => {
    setBusy(true);
    try {
      const r = await api('/charges', {
        method: 'POST',
        body: { amount, idempotencyKey: idem() },
      });
      setPreview(r);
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
      </Card>

      <Card title="충전">
        <Field label="충전 금액" hint="할인율 10% — 9만원 내고 10만원을 받습니다">
          <input
            className="input"
            type="number"
            step={10000}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <div className="mt col" style={{ gap: 6 }}>
          <div className="row small">
            <span className="muted">내가 내는 금액</span>
            <strong>{won(payer)}</strong>
          </div>
          <div className="row small">
            <span className="muted">지자체 할인 보전</span>
            <strong style={{ color: 'var(--ok)' }}>+{won(subsidy)}</strong>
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

      {preview && (
        <Card title="최근 충전">
          <div className="row small">
            <span className="muted">결제</span>
            <span>{won(preview.payerAmount)}</span>
          </div>
          <div className="row small">
            <span className="muted">할인 보전</span>
            <span>{won(preview.subsidyAmount)}</span>
          </div>
          <div className="row small mt">
            <span className="muted">상태</span>
            <StatusBadge status={preview.status} />
          </div>
        </Card>
      )}
    </div>
  );
}

// ─── QR 결제 ────────────────────────────────────────────────────────

function Pay({ onDone, push }: any) {
  const [payload, setPayload] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<any>(null);

  const pay = async () => {
    setBusy(true);
    try {
      const r = await api('/payments', {
        method: 'POST',
        body: {
          qrPayload: payload.trim(),
          ...(amount ? { amount } : {}),
          idempotencyKey: idem(),
        },
      });
      setDone(r);
      push(`결제 완료 · ${won(r.amount)}`, 'ok');
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="col" style={{ gap: 14 }}>
        <Card>
          <div className="center col" style={{ gap: 8, padding: '18px 0' }}>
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
        <button className="btn sec" onClick={() => { setDone(null); setPayload(''); setAmount(''); }}>
          다시 결제하기
        </button>
      </div>
    );
  }

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="QR 스캔">
        <div className="small muted mb">
          데스크톱 시연에서는 가맹점 앱의 QR 페이로드를 붙여넣습니다.
        </div>
        <Field label="QR 페이로드">
          <textarea
            className="input mono"
            rows={4}
            placeholder="chak://pay?d=..."
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
          />
        </Field>
        <div className="mt">
          <Field label="금액 (정적 QR일 때만 입력)">
            <input
              className="input"
              type="number"
              placeholder="동적 QR이면 비워두세요"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
        </div>
        <button className="btn mt" disabled={busy || !payload.trim()} onClick={pay}>
          {busy ? <span className="spin" /> : '결제하기'}
        </button>
      </Card>
    </div>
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
    const max = BigInt(target.amount) - BigInt(target.cancelledAmount) - BigInt(target.pendingCancel ?? '0');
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
                    <div className="tiny muted">
                      {new Date(p.createdAt).toLocaleString('ko-KR')}
                    </div>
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
