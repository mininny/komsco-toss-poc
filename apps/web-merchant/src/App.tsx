import { useState } from 'react';
import {
  Phone, Card, PersonaPicker, Toasts, Field, Qr, StatusBadge, BRANCH_LABEL,
  api, idem, clearAuth, getToken, usePoll, useSSE, useToasts, won, shortAddr,
  type Persona,
} from '@chak/ui';

type Tab = 'home' | 'qr' | 'approvals' | 'settle';

export function App() {
  const [me, setMe] = useState<Persona | null>(null);
  const [tab, setTab] = useState<Tab>('home');
  const { toasts, push } = useToasts();

  const summary = usePoll<any>(() => api('/merchant/summary'), 3000, [me?.id]);
  const approvals = usePoll<any[]>(() => api('/merchant/refund-approvals'), 3000, [me?.id]);
  const history = usePoll<any>(() => api('/me/history'), 4000, [me?.id]);

  useSSE(
    '/merchant/feed',
    (type, d) => {
      // 손님이 보는 앞에서 1초 안에 울리는 것이 목표 (spec §12)
      if (type === 'payment.preconfirmed') push(`결제 도착 ${won(d.amount)} · ${d.userName}`, 'ok', 5000);
      if (type === 'cancel.requested') {
        push(`취소 승인 요청 ${won(d.amount)} · ${d.userName}`, 'warn', 6000);
        void approvals.refresh();
      }
      if (type === 'cancel.resolved') void approvals.refresh();
      void summary.refresh();
      void history.refresh();
    },
    !!me && !!getToken(),
  );

  if (!me) {
    return (
      <div className="stage">
        <div className="stage-title">가맹점 앱 · web-merchant</div>
        <Phone title="가맹점 모드">
          <PersonaPicker role="merchant" title="가맹점 로그인" onPicked={setMe} />
        </Phone>
      </div>
    );
  }

  const refreshAll = () => {
    void summary.refresh();
    void approvals.refresh();
    void history.refresh();
  };
  const pending = approvals.data?.length ?? 0;

  return (
    <div className="stage">
      <Toasts toasts={toasts} />
      <div className="stage-title">가맹점 앱 · web-merchant</div>
      <Phone
        title={me.name}
        subtitle={`정산 지갑 ${shortAddr(me.gov)}`}
        tabs={[
          { id: 'home', label: '대시보드' },
          { id: 'qr', label: 'QR' },
          { id: 'approvals', label: '취소 승인', badge: pending || undefined },
          { id: 'settle', label: '정산' },
        ]}
        active={tab}
        onTab={(t) => setTab(t as Tab)}
        onExit={() => {
          clearAuth();
          setMe(null);
        }}
      >
        {tab === 'home' && <Dash s={summary.data} pending={pending} history={history.data} />}
        {tab === 'qr' && <QrTab push={push} />}
        {tab === 'approvals' && (
          <Approvals list={approvals.data ?? []} onDone={refreshAll} push={push} />
        )}
        {tab === 'settle' && <Settle s={summary.data} onDone={refreshAll} push={push} />}
      </Phone>
    </div>
  );
}

// ─── 대시보드 ───────────────────────────────────────────────────────

function Dash({ s, pending, history }: any) {
  const today = (history?.payments ?? []).filter(
    (p: any) => new Date(p.createdAt).toDateString() === new Date().toDateString(),
  );
  const sales = today.reduce((a: bigint, p: any) => a + BigInt(p.amount), 0n);
  const cancelled = (history?.payments ?? []).reduce(
    (a: bigint, p: any) => a + BigInt(p.cancelledAmount ?? '0'),
    0n,
  );

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="금일 매출">
        <div className="big-amount">{won(sales)}</div>
        <div className="tiny muted mt">{today.length}건</div>
      </Card>

      <div className="grid c2" style={{ gap: 10 }}>
        <Card title="미정산 지역화폐">
          <div style={{ fontSize: 19, fontWeight: 700 }}>{won(s?.unsettledLct)}</div>
        </Card>
        <Card title="정산된 스테이블코인">
          <div style={{ fontSize: 19, fontWeight: 700 }}>{won(s?.settledMkrw)}</div>
        </Card>
      </div>

      <Card>
        <div className="row">
          <span className="small muted">취소</span>
          <strong className="small">{won(cancelled)}</strong>
        </div>
        <div className="row mt">
          <span className="small muted">승인 대기</span>
          <span className={`badge ${pending ? 'warn' : ''}`}>{pending}건</span>
        </div>
        {BigInt(s?.softHold ?? '0') > 0n && (
          <>
            <hr className="hr" />
            <div className="row">
              <span className="small muted">승인 대기로 보류된 금액</span>
              <strong className="small" style={{ color: 'var(--warn)' }}>
                {won(s?.softHold)}
              </strong>
            </div>
            <div className="tiny muted mt">
              취소 승인 대기 중인 금액만큼 정산·출금 가능액이 일시 보류됩니다.
            </div>
          </>
        )}
      </Card>

      <Card title="최근 결제">
        <div className="list">
          {(history?.payments ?? []).slice(0, 6).map((p: any) => (
            <div key={p.id} className="item">
              <div className="row">
                <div>
                  <div style={{ fontWeight: 700 }}>{p.userName}</div>
                  <div className="tiny muted">{new Date(p.createdAt).toLocaleTimeString('ko-KR')}</div>
                </div>
                <div className="right">
                  <div style={{ fontWeight: 700 }}>{won(p.amount)}</div>
                  <StatusBadge status={p.status} />
                </div>
              </div>
            </div>
          ))}
          {!(history?.payments ?? []).length && <div className="muted small">결제가 없습니다</div>}
        </div>
      </Card>
    </div>
  );
}

// ─── QR 표시 ────────────────────────────────────────────────────────

function QrTab({ push }: any) {
  const [amount, setAmount] = useState('30000');
  const [qr, setQr] = useState<any>(null);
  const [busy, setBusy] = useState(false);

  const issue = async (dynamic: boolean) => {
    setBusy(true);
    try {
      setQr(await api(`/merchant/qr${dynamic ? `?amount=${amount}` : ''}`));
    } catch (e: any) {
      push(e.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="QR 발급">
        <Field label="금액" hint="동적 QR은 5분 유효, 1회용입니다">
          <input
            className="input"
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <div className="row mt" style={{ gap: 8 }}>
          <button className="btn" disabled={busy} onClick={() => issue(true)}>
            동적 QR
          </button>
          <button className="btn sec" disabled={busy} onClick={() => issue(false)}>
            정적 QR
          </button>
        </div>
      </Card>

      {qr && (
        <Card title={qr.nonce ? '동적 QR' : '정적 QR (금액은 사용자가 입력)'}>
          <div className="center">
            <Qr value={qr.payload} />
            {qr.amount && <div className="big-amount mt">{won(qr.amount)}</div>}
          </div>
          <div className="mt">
            <Field label="페이로드 (사용자 앱에 붙여넣기)">
              <textarea className="input mono" rows={3} readOnly value={qr.payload} />
            </Field>
            <button
              className="btn sec mt"
              onClick={() => {
                void navigator.clipboard.writeText(qr.payload);
                push('복사했습니다', 'ok', 1500);
              }}
            >
              페이로드 복사
            </button>
          </div>
          {qr.expiresAt && (
            <div className="tiny muted mt">
              만료 {new Date(qr.expiresAt).toLocaleTimeString('ko-KR')}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

// ─── 취소 승인 (v2 §11: 취소 QR 발급 방식 폐기 → 승인 대기 카드) ────

function Approvals({ list, onDone, push }: any) {
  const [busy, setBusy] = useState<string | null>(null);

  const decide = async (id: string, approve: boolean) => {
    setBusy(id);
    try {
      const r = await api(`/merchant/refund-approvals/${id}`, {
        method: 'POST',
        body: { approve, idempotencyKey: idem() },
      });
      push(approve ? '승인했습니다' : '거절했습니다', approve ? 'ok' : 'warn');
      if (approve && r.branch) push(BRANCH_LABEL[r.branch] ?? r.branch, 'ok', 5000);
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title={`승인 대기 ${list.length}건`}>
        <div className="small muted mb">
          사용자의 취소 요청은 가맹점이 승인해야만 처리됩니다. 승인 시 정산 상태에 따라
          자동으로 처리 경로가 결정됩니다.
        </div>
        <div className="list">
          {list.map((c: any) => (
            <div key={c.id} className="item pending">
              <div className="row">
                <div>
                  <div style={{ fontWeight: 700 }}>{c.userName}</div>
                  <div className="tiny muted">
                    원 결제 {won(c.paymentAmount)} ·{' '}
                    {new Date(c.requestedAt).toLocaleTimeString('ko-KR')}
                  </div>
                </div>
                <div className="right">
                  <div className="big-amount" style={{ fontSize: 20 }}>
                    {won(c.amount)}
                  </div>
                </div>
              </div>
              {c.reason && <div className="tiny muted mt">사유: {c.reason}</div>}
              <div className="tiny muted mt">
                기한 {new Date(c.expiresAt).toLocaleTimeString('ko-KR')} — 무응답 시 자동 실패
              </div>
              <div className="row mt" style={{ gap: 8 }}>
                <button
                  className="btn err"
                  disabled={busy === c.id}
                  onClick={() => decide(c.id, false)}
                >
                  거절
                </button>
                <button
                  className="btn ok"
                  disabled={busy === c.id}
                  onClick={() => decide(c.id, true)}
                >
                  {busy === c.id ? <span className="spin" /> : '승인'}
                </button>
              </div>
            </div>
          ))}
          {!list.length && <div className="muted small">승인 대기 중인 취소가 없습니다</div>}
        </div>
      </Card>
    </div>
  );
}

// ─── 정산 · 출금 ────────────────────────────────────────────────────

function Settle({ s, onDone, push }: any) {
  const [redeemAmt, setRedeemAmt] = useState('');
  const [wdAmt, setWdAmt] = useState('');
  const [busy, setBusy] = useState('');

  const run = async (kind: 'redeem' | 'withdraw', amount: string) => {
    setBusy(kind);
    try {
      const path = kind === 'redeem' ? '/redemptions' : '/merchant/withdrawals';
      await api(path, { method: 'POST', body: { amount, idempotencyKey: idem() } });
      push(kind === 'redeem' ? '정산 완료' : '출금 완료', 'ok');
      setRedeemAmt('');
      setWdAmt('');
      onDone();
    } catch (e: any) {
      push(e.message, 'err', 6000);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      <Card title="정산">
        <div className="small muted mb">
          원하는 시점에 즉시 정산됩니다. 지역화폐가 소각되고 동액 스테이블코인이 정산
          지갑으로 지급됩니다 (D+0).
        </div>
        <div className="row">
          <span className="small muted">정산 가능</span>
          <strong>{won(s?.redeemable)}</strong>
        </div>
        {BigInt(s?.softHold ?? '0') > 0n && (
          <div className="tiny mt" style={{ color: 'var(--warn)' }}>
            승인 대기 취소 {won(s?.softHold)}이 보류되어 있습니다
          </div>
        )}
        <div className="mt">
          <input
            className="input"
            type="number"
            placeholder="정산 금액"
            value={redeemAmt}
            onChange={(e) => setRedeemAmt(e.target.value)}
          />
        </div>
        <div className="row mt" style={{ gap: 8 }}>
          <button className="btn sec sm" onClick={() => setRedeemAmt(s?.redeemable ?? '0')}>
            전액
          </button>
          <button
            className="btn"
            disabled={!!busy || !redeemAmt || BigInt(redeemAmt || '0') <= 0n}
            onClick={() => run('redeem', redeemAmt)}
          >
            {busy === 'redeem' ? <span className="spin" /> : '정산하기'}
          </button>
        </div>
      </Card>

      <Card title="출금">
        <div className="small muted mb">
          정산 지갑의 스테이블코인을 개인 지갑으로 보냅니다. 출금 후에는 취소 처리가
          불가능합니다.
        </div>
        <div className="row">
          <span className="small muted">출금 가능</span>
          <strong>{won(s?.withdrawable)}</strong>
        </div>
        <div className="mt">
          <input
            className="input"
            type="number"
            placeholder="출금 금액"
            value={wdAmt}
            onChange={(e) => setWdAmt(e.target.value)}
          />
        </div>
        <div className="row mt" style={{ gap: 8 }}>
          <button className="btn sec sm" onClick={() => setWdAmt(s?.withdrawable ?? '0')}>
            전액
          </button>
          <button
            className="btn sec"
            disabled={!!busy || !wdAmt || BigInt(wdAmt || '0') <= 0n}
            onClick={() => run('withdraw', wdAmt)}
          >
            {busy === 'withdraw' ? <span className="spin" /> : '출금하기'}
          </button>
        </div>
      </Card>
    </div>
  );
}
