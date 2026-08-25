import { useCallback, useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Ic, type IconName } from './icons.tsx';

/**
 * QR scanner (spec §13.1 "카메라 or QR 이미지 붙여넣기/선택").
 *
 * Decoder
 *   - BarcodeDetector when available (Android Chrome — native, fast, cheap on battery)
 *   - jsQR otherwise. iOS Safari has no BarcodeDetector, so iPhone demos always
 *     take the jsQR path.
 *
 * Three input paths
 *   camera  real scan. getUserMedia needs a secure context (HTTPS or localhost).
 *   image   take or pick a photo. Way around blocked camera permission.
 *   paste   type the payload string. For desktop demos.
 */

type Mode = 'camera' | 'image' | 'paste';

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}

const hasBarcodeDetector = () => typeof (globalThis as any).BarcodeDetector === 'function';
const cameraAvailable = () =>
  typeof navigator !== 'undefined' &&
  !!navigator.mediaDevices?.getUserMedia &&
  (window.isSecureContext || location.hostname === 'localhost');

/** Read a QR out of ImageData. jsQR also tries inverted codes. */
function decodeImageData(d: ImageData): string | null {
  const r = jsQR(d.data, d.width, d.height, { inversionAttempts: 'attemptBoth' });
  return r?.data ?? null;
}

export function QrScanner({ onResult, hint }: { onResult: (text: string) => void; hint?: string }) {
  const canUseCamera = cameraAvailable();
  const [mode, setMode] = useState<Mode>(canUseCamera ? 'camera' : 'paste');
  const [err, setErr] = useState<string | null>(null);
  const [paste, setPaste] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Stops the same code from firing again on every frame
  const firedRef = useRef(false);

  /**
   * The callback is held in a ref because emit's identity is the camera's
   * lifetime.
   *
   * The parent (user app) re-reads balance and history every 4s, so it re-renders
   * mid-scan and hands in a fresh arrow function as onResult each time. With that
   * in the deps, the camera effect below would tear down and re-run every few
   * seconds, killing and reopening the getUserMedia stream (black flicker, focus
   * restarting). Tracking only the latest callback by ref means the camera
   * reopens only when mode changes.
   */
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  const emit = useCallback((text: string) => {
    if (firedRef.current) return;
    firedRef.current = true;
    onResultRef.current(text);
  }, []);

  // ─── Camera loop ─────────────────────────────────────────────────
  useEffect(() => {
    if (mode !== 'camera') return;
    let stopped = false;
    let raf = 0;
    let detector: BarcodeDetectorLike | null = null;
    firedRef.current = false;

    if (hasBarcodeDetector()) {
      try {
        detector = new (globalThis as any).BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        detector = null;
      }
    }

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const v = videoRef.current;
        if (!v) return;
        v.srcObject = stream;
        // Without playsInline iOS jumps to fullscreen (also set as a JSX prop)
        v.setAttribute('playsinline', 'true');
        await v.play();
        setErr(null);
      } catch (e: any) {
        setErr(
          e?.name === 'NotAllowedError'
            ? '카메라 권한이 거부되었습니다. 사진 선택이나 직접 입력을 사용하십시오.'
            : '카메라를 열 수 없습니다. 사진 선택이나 직접 입력을 사용하십시오.',
        );
        return;
      }

      let last = 0;
      const tick = async (ts: number) => {
        if (stopped) return;
        raf = requestAnimationFrame(tick);
        // Cap at 10fps — decoding every frame only burns heat and battery
        if (ts - last < 100) return;
        last = ts;

        const v = videoRef.current;
        const c = canvasRef.current;
        if (!v || !c || v.readyState < 2 || !v.videoWidth) return;

        try {
          if (detector) {
            const found = await detector.detect(v);
            if (found[0]?.rawValue) return emit(found[0].rawValue);
            return;
          }
          // jsQR path — shrink the long edge to 480px to cut decode cost
          const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
          c.width = Math.round(v.videoWidth * scale);
          c.height = Math.round(v.videoHeight * scale);
          const ctx = c.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(v, 0, 0, c.width, c.height);
          const text = decodeImageData(ctx.getImageData(0, 0, c.width, c.height));
          if (text) emit(text);
        } catch {
          /* ignore per-frame failures; the next frame retries */
        }
      };
      raf = requestAnimationFrame(tick);
    })();

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      // Holding on to a stopped stream freezes the last frame on screen
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [mode, emit]);

  // ─── Image file ──────────────────────────────────────────────────
  const onFile = async (file: File | null | undefined) => {
    if (!file) return;
    setErr(null);
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 1000 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * scale);
      c.height = Math.round(bmp.height * scale);
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      const text = decodeImageData(ctx.getImageData(0, 0, c.width, c.height));
      if (text) {
        firedRef.current = false;
        emit(text);
      } else {
        setErr('이미지에서 QR을 찾지 못했습니다. 더 크게 찍어 보십시오.');
      }
    } catch {
      setErr('이미지를 읽을 수 없습니다.');
    }
  };

  // Clipboard image paste (screenshot a QR on desktop → Cmd+V)
  //
  // onFile is recreated every render, so listing it as a dependency would detach
  // and reattach the listener each time. A ref to the latest one keeps the effect
  // reacting to mode alone while still calling the current onFile.
  const onFileRef = useRef(onFile);
  onFileRef.current = onFile;

  useEffect(() => {
    if (mode !== 'image') return;
    const onPaste = (e: ClipboardEvent) => {
      const item = Array.from(e.clipboardData?.items ?? []).find((i) =>
        i.type.startsWith('image/'),
      );
      if (item) void onFileRef.current(item.getAsFile());
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [mode]);

  const MODES: [Mode, string, IconName, boolean][] = [
    ['camera', '카메라', 'camera', canUseCamera],
    ['image', '사진', 'image', true],
    ['paste', '직접 입력', 'keyboard', true],
  ];

  return (
    <div className="col" style={{ gap: 12 }}>
      <div className="qtabs">
        {MODES.filter(([, , , ok]) => ok).map(([m, label, icon]) => (
          <button
            key={m}
            className={`qtab ${mode === m ? 'on' : ''}`}
            onClick={() => {
              setErr(null);
              setMode(m);
            }}
          >
            <Ic n={icon} className="ic sm" style={{ verticalAlign: -3, marginRight: 5 }} />
            {label}
          </button>
        ))}
      </div>

      {!canUseCamera && mode !== 'paste' && (
        <div className="banner info">
          <Ic n="info" className="ic sm" />
          <p>
            카메라는 HTTPS(또는 localhost)에서만 열립니다. 휴대폰 시연은 터널 URL로 접속하십시오.
          </p>
        </div>
      )}
      {err && (
        <div className="banner bad">
          <Ic n="warn" className="ic sm" />
          <p>{err}</p>
        </div>
      )}

      {mode === 'camera' && (
        <div className="scanner">
          <video ref={videoRef} playsInline muted autoPlay />
          <div className="warn-tag">가맹점명 반드시 확인</div>
          <div className="frame">
            <span />
            <span />
            <span />
            <span />
            <div className="laser" />
          </div>
          <div className="cap">{hint ?? '가맹점 결제 QR을 화면 안에 맞춰 주십시오'}</div>
          <canvas ref={canvasRef} style={{ display: 'none' }} />
        </div>
      )}

      {mode === 'image' && (
        <label className="dropzone">
          <input
            type="file"
            accept="image/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(e) => void onFile(e.target.files?.[0])}
          />
          <Ic n="image" className="ic" style={{ width: 30, height: 30 }} />
          <div style={{ fontWeight: 600, color: 'var(--p-text)' }}>
            QR 사진을 찍거나 선택하십시오
          </div>
        </label>
      )}

      {mode === 'paste' && (
        <div className="col" style={{ gap: 10 }}>
          <textarea
            className="cinput mono"
            rows={4}
            placeholder="chak://pay?d=..."
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
          />
          <button
            className="btn-ghost"
            disabled={!paste.trim()}
            onClick={() => {
              firedRef.current = false;
              emit(paste.trim());
            }}
          >
            이 페이로드로 결제
          </button>
        </div>
      )}

      {mode !== 'camera' && hint && <div className="cnote">{hint}</div>}
    </div>
  );
}
