import { useCallback, useEffect, useRef, useState } from 'react';
import {
  API_URL,
  authHeaders,
  getActorId,
  listPersonas,
  login,
  restoreSession,
  signOutDemo,
  GATE_EXPIRED_EVENT,
  type Persona,
  type Role,
} from './api.ts';

const ROLE_NOUN: Record<Role, string> = {
  user: '사용자',
  merchant: '가맹점',
  admin: '운영자',
};

/**
 * Which persona each role opens as.
 *
 * There is no picker (it went in ed3455e), so the choice has to be written down
 * somewhere, and this is it. A slug missing from the seed falls back to the
 * first persona of that role, so lowering DEMO_USER_COUNT cannot lock an app
 * out — it just opens as whoever is there.
 *
 * The seed creates 5 users and 4 merchants (apps/api/src/config.ts); any of
 * those slugs works here.
 */
const DEFAULT_PERSONA: Record<Role, string> = {
  user: 'user2', // 이서연
  merchant: 'merchant2', // 우리정육점
  admin: 'admin', // 조폐공사 운영자 — the only one
};

/**
 * Opens a session on its own — no picker screen.
 *
 * The demo gate already identified the person, so picking a persona afterwards
 * was paperwork, not a choice. A stored session is reused; otherwise the role's
 * DEFAULT_PERSONA is signed in.
 *
 * Note a stored session wins over a changed default: a device already signed in
 * as someone else keeps them until it signs out. That is what makes reload and
 * home-screen launch keep their place, and it is why changing the default above
 * does not move a phone that has already opened the demo.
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
      const personas = await listPersonas();
      const ofRole = personas.filter((p) => p.role === role);
      const pick = ofRole.find((p) => p.slug === DEFAULT_PERSONA[role]) ?? ofRole[0];
      if (!pick) {
        throw new Error(`${ROLE_NOUN[role]} 계정이 없습니다 — pnpm demo:seed를 먼저 돌리십시오`);
      }
      await login(pick.slug);
      return pick;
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

/**
 * Interval polling hook.
 *
 * Responses are not assumed to arrive in order. These screens poll every 3-4s
 * and also refresh on every SSE event, so overlapping requests are normal, and a
 * slow response landing after a fast one would roll a freshly updated balance
 * back to a stale value. Each call is numbered; only the latest one is applied.
 *
 * `loading` is returned too. Previously both loading and failure were
 * data === null, so a screen could not tell them apart and showed "no balance"
 * while the server was returning 500s.
 */
export function usePoll<T>(fn: () => Promise<T>, ms = 3000, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seq = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await fnRef.current();
      // Discard the result unless this is the most recently started request
      if (!alive.current || mine !== seq.current) return;
      setData(next);
      setError(null);
    } catch (e) {
      if (!alive.current || mine !== seq.current) return;
      setError(e as Error);
    } finally {
      if (alive.current && mine === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    if (ms <= 0) return;
    const t = setInterval(() => void refresh(), ms);
    return () => clearInterval(t);
    // deps is a caller-supplied variable-length array, beyond static analysis
  }, [ms, refresh, ...deps]);

  return { data, error, loading, refresh };
}

/**
 * SSE subscription. EventSource cannot send headers, so rather than passing the
 * token in the query string this reads a fetch stream directly.
 *
 * Reconnects on drop, but distinguishes two cases.
 *
 *   A dead token (401) will answer the same on retry. It signals gate expiry
 *   exactly like api() does, returning to login — previously only this path
 *   skipped that signal, so three apps hammered every 1.5s forever on an expired
 *   token while the screens kept showing stale values.
 *
 *   Any other drop backs off (1.5s → 30s max): a quick server restart reconnects
 *   promptly, and a long outage widens the retry interval on its own.
 */
export function useSSE(path: string, onEvent: (type: string, data: any) => void, enabled = true) {
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;

  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    let stopped = false;
    let backoffMs = 1_500;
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
          if (r.status === 401 || r.status === 403) {
            signOutDemo();
            window.dispatchEvent(new Event(GATE_EXPIRED_EVENT));
            return;
          }
          if (!r.ok) throw new Error(`SSE request failed: ${r.status}`);
          backoffMs = 1_500; // any successful connect resets the backoff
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
                  /* ignore keepalives and other non-JSON frames */
                }
              }
            }
          }
        } catch {
          if (stopped) return;
        }
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30_000);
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
  /** Second line — detail supporting the bold text, e.g. amount or merchant */
  sub?: string;
}

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // Hold the auto-dismiss timers so a manual close does not fire a late removal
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
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), ms),
      );
    },
    [dismiss],
  );

  // Clear any pending timers when leaving the screen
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
 * Current time — for screens that show flowing time (status-bar clock, QR expiry
 * countdown). The caller picks the tick (30s for a clock, 1s for a countdown).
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
 * Payment-arrival chime (spec §13.2 "SSE 결제 도착 토스트 + 사운드").
 *
 * Synthesised as a two-note chime via WebAudio instead of shipping an audio file
 * — one less demo asset, and volume/length stay tunable to carry at a counter.
 *
 * Autoplay policy means an AudioContext only sounds after a user gesture. The
 * merchant app already has one from pressing the login button.
 */
export function useChime() {
  const ctxRef = useRef<AudioContext | null>(null);

  return useCallback(() => {
    try {
      const Ctor = window.AudioContext ?? (window as any).webkitAudioContext;
      if (!Ctor) return;
      const ctx = (ctxRef.current ??= new Ctor());
      if (ctx.state === 'suspended') void ctx.resume();

      // Rising two-note figure that reads as "arrived" (E6 → A6)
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
      /* sound is nice to have, not required */
    }
  }, []);
}
