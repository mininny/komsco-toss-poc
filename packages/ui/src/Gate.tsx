import { useState, type FormEvent } from 'react';
import { signInDemoAccount } from './api.ts';
import { Ic } from './icons.tsx';

/**
 * 데모 전체의 현관. 미리 발급된 계정으로 로그인해야 어떤 화면도 열리지 않는다.
 * 가입 화면은 없다 — 계정은 운영자가 CLI로만 만든다
 * (apps/api/src/scripts/users.ts).
 *
 * 실제 판정은 서버가 한다(apps/api/src/lib/gate.ts). 여기서 하는 일은 자격을 받아
 * 토큰으로 바꾸는 것뿐이라, 화면 코드를 고쳐도 문이 열리지 않는다.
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
        <p className="gate__lead">
          전달받은 아이디와 비밀번호로 로그인하십시오.
        </p>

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
