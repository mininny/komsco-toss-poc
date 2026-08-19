import { useCallback, useEffect, useRef, useState } from 'react';
import {
  API_URL, authHeaders, getActorId, listPersonas, login, restoreSession,
  type Persona, type Role,
} from './api.ts';

const ROLE_NOUN: Record<Role, string> = {
  user: '사용자',
  merchant: '가맹점',
  admin: '운영자',
};

/**
 * 세션을 스스로 연다 — 고르는 화면 없이.
 *
 * 데모 게이트가 이미 사람을 가려 냈으므로, 그 안에서 페르소나를 한 번 더 고르게
 * 하는 것은 선택이 아니라 절차였다. 저장된 세션이 있으면 그것을 쓰고, 없으면 그
 * 역할의 첫 페르소나로 들어간다 — `/personas`가 slug 순으로 주므로 사용자 앱은
 * 김민수, 가맹점 앱은 동네슈퍼로 열린다(apps/api/src/config.ts의 이름 순서).
 *
 * 다른 사람으로 보려면 `pnpm demo:reset`처럼 데이터 쪽에서 바꾼다 — 화면에는
 * 더 이상 전환 경로가 없다.
 */
export function useAutoSession(role: Role) {
  const [me, setMe] = useState<Persona | null>(null);
  const [booting, setBooting] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      const restored = await restoreSession();
      if (restored?.role === role) return restored;
      const first = (await listPersonas()).find((p) => p.role === role);
      if (!first) {
        throw new Error(`${ROLE_NOUN[role]} 계정이 없습니다 — pnpm demo:seed를 먼저 돌리십시오`);
      }
      await login(first.slug);
      return first;
    })()
      .then((p) => alive && setMe(p))
      .catch((e: any) => alive && setError(e.message))
      .finally(() => alive && setBooting(false));
    return () => {
      alive = false;
    };
  }, [role]);

  return { me, booting, error };
}

/** 주기 폴링 훅 */
export function usePoll<T>(fn: () => Promise<T>, ms = 3000, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const refresh = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError(e as Error);
    }
  }, []);

  useEffect(() => {
    void refresh();
    if (ms <= 0) return;
    const t = setInterval(() => void refresh(), ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, ...deps]);

  return { data, error, refresh };
}

/**
 * SSE 구독. EventSource는 헤더를 못 붙이므로 토큰을 쿼리로 넘기지 않고,
 * fetch 스트림으로 직접 읽는다.
 */
export function useSSE(path: string, onEvent: (type: string, data: any) => void, enabled = true) {
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;

  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    let stopped = false;
    const cursorKey = `chak.sse.${getActorId() ?? 'anonymous'}.${path}`;
    let lastEventId = localStorage.getItem(cursorKey) ?? '';

    (async () => {
      while (!stopped) {
        try {
          const r = await fetch(`${API_URL}${path}`, {
            headers: {
              ...authHeaders(),
              accept: 'text/event-stream',
              ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
            },
            signal: ctrl.signal,
          });
          if (!r.ok) throw new Error(`SSE request failed: ${r.status}`);
          if (!r.body) throw new Error('no stream');
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (!stopped) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const chunks = buf.split('\n\n');
            buf = chunks.pop() ?? '';
            for (const chunk of chunks) {
              let type = 'message';
              let payload = '';
              let eventId = '';
              for (const line of chunk.split('\n')) {
                if (line.startsWith('id:')) eventId = line.slice(3).trim();
                else if (line.startsWith('event:')) type = line.slice(6).trim();
                else if (line.startsWith('data:')) payload += line.slice(5).trim();
              }
              if (payload) {
                try {
                  cbRef.current(type, JSON.parse(payload));
                  if (eventId) {
                    lastEventId = eventId;
                    localStorage.setItem(cursorKey, eventId);
                  }
                } catch {
                  /* keepalive 등 무시 */
                }
              }
            }
          }
        } catch {
          if (stopped) return;
        }
        await new Promise((r) => setTimeout(r, 1500)); // 재연결
      }
    })();

    return () => {
      stopped = true;
      ctrl.abort();
    };
  }, [path, enabled]);
}

export interface Toast {
  id: number;
  text: string;
  tone?: 'ok' | 'err' | 'warn';
  /** 두 번째 줄 — 금액·가맹점처럼 굵은 문구를 보조하는 설명 */
  sub?: string;
}

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // 자동으로 사라지는 타이머를 들고 있어야 손으로 닫은 뒤 뒤늦게 또 지우지 않는다
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((all) => all.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (text: string, tone?: Toast['tone'], ms = 3600, sub?: string) => {
      const id = Date.now() + Math.random();
      setToasts((all) => [...all, { id, text, tone, sub }]);
      timers.current.set(id, setTimeout(() => dismiss(id), ms));
    },
    [dismiss],
  );

  // 화면을 떠날 때 남은 타이머를 정리한다
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  return { toasts, push, dismiss };
}

/**
 * 현재 시각 — 상태바 시계·QR 만료 카운트다운처럼 흐르는 시간을 쓰는 화면용.
 * 갱신 주기를 호출부가 정한다 (시계는 30초, 카운트다운은 1초).
 */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * 결제 도착 알림음 (spec §13.2 "SSE 결제 도착 토스트 + 사운드").
 *
 * 오디오 파일을 두지 않고 WebAudio로 2음 차임을 합성한다 — 시연 자산이
 * 하나 줄고, 카운터에서 들리도록 볼륨·길이를 직접 조절할 수 있다.
 *
 * 브라우저 자동재생 정책상 AudioContext는 사용자 제스처 이후에만 소리가 난다.
 * 가맹점 앱은 로그인 버튼을 누르는 시점에 이미 제스처가 발생하므로 문제되지 않는다.
 */
export function useChime() {
  const ctxRef = useRef<AudioContext | null>(null);

  return useCallback(() => {
    try {
      const Ctor = window.AudioContext ?? (window as any).webkitAudioContext;
      if (!Ctor) return;
      const ctx = (ctxRef.current ??= new Ctor());
      if (ctx.state === 'suspended') void ctx.resume();

      // 도착 느낌을 주는 상승 2음 (E6 → A6)
      [1318.5, 1760].forEach((freq, i) => {
        const t0 = ctx.currentTime + i * 0.13;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.22, t0 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.24);
      });
    } catch {
      /* 소리는 있으면 좋은 것이지 필수가 아니다 */
    }
  }, []);
}
