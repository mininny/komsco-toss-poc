import { useState, type FormEvent } from 'react';
import { registerDemoAccount, signInDemoAccount, unlockAudit } from './api.ts';
import { Ic } from './icons.tsx';

/**
 * 접근 통제 화면 두 개.
 *
 *   DemoGate   데모 전체의 현관. 계정을 만들거나 로그인해야 어떤 화면도 열리지 않는다.
 *   AuditLock  운영자 콘솔 안쪽의 감사 로그 문. 운영자로 로그인했더라도, 감사자
 *              계정을 다시 대야 열린다 — 결제 평문을 보는 권한은 운영 권한과 다르다.
 *
 * 두 화면 모두 실제 판정은 서버가 한다(apps/api/src/lib/gate.ts). 여기서 하는 일은
 * 자격을 받아 토큰으로 바꾸는 것뿐이라, 화면 코드를 고쳐도 문이 열리지 않는다.
 */

export function DemoGate({ onUnlocked }: { onUnlocked: (username: string) => void }) {
  const [mode, setMode] = useState<'signin' | 'register'>('register');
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
      const name =
        mode === 'register'
          ? await registerDemoAccount(username.trim(), password)
          : await signInDemoAccount(username.trim(), password);
      onUnlocked(name);
    } catch (e: any) {
      // 이미 있는 아이디로 가입하려 한 경우엔 로그인 쪽으로 넘겨 준다
      if (e?.code === 'USERNAME_TAKEN') setMode('signin');
      setErr(e?.message ?? '처리하지 못했습니다');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate">
      <form className="gate__card" onSubmit={submit}>
        <div className="gate__brand">
          <div className="brand__mark">지</div>
          <div>
            <b>지역화폐 디지털화 PoC</b>
            <span>지역사랑상품권 QR Pay 토큰화</span>
          </div>
        </div>

        <h2>{mode === 'register' ? '데모 계정 만들기' : '데모 로그인'}</h2>
        <p className="gate__lead">
          {mode === 'register'
            ? '아이디와 비밀번호를 등록하면 사용자·가맹점·운영자 화면을 모두 시연할 수 있습니다.'
            : '등록한 계정으로 데모를 이어서 진행합니다.'}
        </p>

        <div className="gate__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            onClick={() => {
              setMode('register');
              setErr('');
            }}
          >
            회원가입
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'signin'}
            onClick={() => {
              setMode('signin');
              setErr('');
            }}
          >
            로그인
          </button>
        </div>

        <label className="p-label" htmlFor="gate-username">
          아이디
        </label>
        <input
          id="gate-username"
          className="p-input"
          value={username}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="username"
          placeholder="영문·숫자 3~24자"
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
          autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
          placeholder="8자 이상"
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
          {busy ? <span className="spin" /> : mode === 'register' ? '가입하고 시작하기' : '로그인'}
        </button>

        <p className="gate__note">
          데모 접근용 계정입니다. 블록체인 지갑·실명확인은 데모 안에서 따로 만들어집니다.
        </p>
      </form>
    </div>
  );
}

/** 감사 로그 잠금 — 콘솔 안에서 쓰는 인증 패널 */
export function AuditLock({ onUnlocked }: { onUnlocked: (auditor: string) => void }) {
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
      onUnlocked(await unlockAudit(username.trim(), password));
    } catch (e: any) {
      setErr(e?.message ?? '인증하지 못했습니다');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="cpage">
      <div className="cpage__head">
        <h3>감사 로그</h3>
        <p>은닉된 거래의 평문 열람 — 감사자 계정으로만 열립니다</p>
      </div>

      <form className="audit-lock" onSubmit={submit}>
        <div className="audit-lock__icon">
          <Ic n="lock" className="ic" />
        </div>
        <h4>감사자 인증</h4>
        <p>
          운영자 로그인만으로는 열람할 수 없습니다. 감사 권한은 별도 계정으로
          분리되어 있으며, 인증 후 1시간이 지나면 다시 잠깁니다.
        </p>

        <label className="cfield">
          <span className="k">감사자 아이디</span>
          <input
            className="cinput"
            value={username}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            onChange={(e) => setUsername(e.target.value)}
          />
        </label>
        <label className="cfield" style={{ marginTop: 10 }}>
          <span className="k">비밀번호</span>
          <input
            className="cinput"
            type="password"
            value={password}
            autoComplete="off"
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>

        {err && (
          <div className="banner bad" style={{ marginTop: 14 }}>
            <Ic n="warn" className="ic sm" />
            <p>{err}</p>
          </div>
        )}

        <button
          className="mini-btn primary"
          type="submit"
          style={{ marginTop: 16, alignSelf: 'flex-start' }}
          disabled={busy || !username.trim() || !password}
        >
          {busy ? '확인 중…' : '잠금 해제'}
        </button>
      </form>
    </section>
  );
}
