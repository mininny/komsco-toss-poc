import { useState, type FormEvent } from 'react';
import { signInDemoAccount } from './api.ts';
import { Ic } from './icons.tsx';

/**
 * Front door to the whole demo: no screen opens without a pre-issued account.
 * There is no sign-up — accounts are created only via CLI
 * (apps/api/src/scripts/users.ts).
 *
 * The server decides (apps/api/src/lib/gate.ts); this only trades credentials
 * for a token, so patching the UI cannot open the door.
 */

export function DemoGate({ onUnlocked }: { onUnlocked: (username: string) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      onUnlocked(await signInDemoAccount(username.trim(), password));
    } catch (e: any) {
      setErr(e?.message ?? '처리하지 못했습니다');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate">
      <form className="gate__card" onSubmit={submit}>
        <div className="gate__brand">
          <div>
            <b>지역사랑상품권</b>
            <span>QR 결제 · 충전 · 환불</span>
          </div>
        </div>

        <h2>로그인</h2>
        <p className="gate__lead">전달받은 아이디와 비밀번호로 로그인하십시오.</p>

        <label className="p-label" htmlFor="gate-username" style={{ marginTop: 22 }}>
          아이디
        </label>
        <input
          id="gate-username"
          className="p-input"
          value={username}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="username"
          onChange={(e) => setUsername(e.target.value)}
        />

        <label className="p-label" htmlFor="gate-password" style={{ marginTop: 14 }}>
          비밀번호
        </label>
        <input
          id="gate-password"
          className="p-input"
          type="password"
          value={password}
          autoComplete="current-password"
          onChange={(e) => setPassword(e.target.value)}
        />

        {err && (
          <div className="banner bad" style={{ marginTop: 16 }}>
            <Ic n="warn" className="ic sm" />
            <p>{err}</p>
          </div>
        )}

        <button
          className="btn-block"
          type="submit"
          style={{ marginTop: 20 }}
          disabled={busy || !username.trim() || !password}
        >
          {busy ? <span className="spin" /> : '로그인'}
        </button>

        <p className="gate__note">계정은 발급받은 분만 사용할 수 있습니다.</p>
      </form>
    </div>
  );
}
