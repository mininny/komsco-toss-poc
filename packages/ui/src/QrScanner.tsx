import { useCallback, useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Ic, type IconName } from './icons.tsx';

/**
 * QR 스캐너 (spec §13.1 "카메라 or QR 이미지 붙여넣기/선택").
 *
 * 디코더 선택
 *   - BarcodeDetector가 있으면 사용한다 (Android Chrome — 네이티브라 빠르고 배터리도 덜 먹는다)
 *   - 없으면 jsQR로 폴백한다. iOS Safari에는 BarcodeDetector가 없으므로
 *     아이폰 시연에서는 사실상 jsQR 경로가 쓰인다.
 *
 * 입력 경로 3종
 *   camera  실제 스캔. getUserMedia는 보안 컨텍스트(HTTPS 또는 localhost)에서만 동작한다.
 *   image   사진 촬영·앨범 선택. 카메라 권한이 막힌 환경의 우회로.
 *   paste   페이로드 문자열 직접 입력. 데스크톱 화면 시연용.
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

/** ImageData에서 QR을 읽는다. jsQR은 반전된 코드도 시도한다. */
function decodeImageData(d: ImageData): string | null {
  const r = jsQR(d.data, d.width, d.height, { inversionAttempts: 'attemptBoth' });
  return r?.data ?? null;
}

export function QrScanner({
  onResult,
  hint,
}: {
  onResult: (text: string) => void;
  hint?: string;
}) {
  const canUseCamera = cameraAvailable();
  const [mode, setMode] = useState<Mode>(canUseCamera ? 'camera' : 'paste');
  const [err, setErr] = useState<string | null>(null);
  const [paste, setPaste] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // 같은 코드가 프레임마다 반복 인식되는 것을 막는다
  const firedRef = useRef(false);

  /**
   * 콜백은 ref로 받는다 — emit의 정체성이 카메라의 수명이기 때문이다.
   *
   * 부모(사용자 앱)는 잔액·거래내역을 4초마다 다시 읽으므로 스캔 중에도 계속
   * 다시 그려지고, 그때마다 onResult로 넘어오는 화살표 함수가 새로 만들어진다.
   * 이것을 그대로 deps에 두면 아래 카메라 이펙트가 매번 정리 → 재실행되어
   * getUserMedia 스트림이 몇 초 간격으로 끊겼다 다시 열린다(화면이 검게
   * 깜빡이고 초점이 처음부터 다시 잡힌다). 최신 콜백만 ref로 따라가면
   * 카메라는 mode가 바뀔 때만 다시 열린다.
   */
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  const emit = useCallback((text: string) => {
    if (firedRef.current) return;
    firedRef.current = true;
    onResultRef.current(text);
  }, []);

  // ─── 카메라 루프 ─────────────────────────────────────────────────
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
        // iOS는 playsInline 없이는 전체화면으로 튀어나간다 (JSX 속성으로도 지정)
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
        // 10fps로 제한 — 매 프레임 디코딩은 발열·배터리만 먹는다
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
          // jsQR 경로 — 긴 변을 480px로 줄여 디코딩 비용을 낮춘다
          const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
          c.width = Math.round(v.videoWidth * scale);
          c.height = Math.round(v.videoHeight * scale);
          const ctx = c.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(v, 0, 0, c.width, c.height);
          const text = decodeImageData(ctx.getImageData(0, 0, c.width, c.height));
          if (text) emit(text);
        } catch {
          /* 프레임 단위 실패는 무시하고 다음 프레임에서 재시도 */
        }
      };
      raf = requestAnimationFrame(tick);
    })();

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      // 끊긴 스트림을 붙들고 있으면 마지막 프레임이 그대로 얼어붙는다
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [mode, emit]);

  // ─── 이미지 파일 ─────────────────────────────────────────────────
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

  // 클립보드 이미지 붙여넣기 (데스크톱에서 QR 캡처 → Cmd+V)
  useEffect(() => {
    if (mode !== 'image') return;
    const onPaste = (e: ClipboardEvent) => {
      const item = Array.from(e.clipboardData?.items ?? []).find((i) =>
        i.type.startsWith('image/'),
      );
      if (item) void onFile(item.getAsFile());
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
          <p>카메라는 HTTPS(또는 localhost)에서만 열립니다. 휴대폰 시연은 터널 URL로 접속하십시오.</p>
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
          <div style={{ fontWeight: 600, color: 'var(--p-text)' }}>QR 사진을 찍거나 선택하십시오</div>
          <div>클립보드 이미지는 붙여넣기(⌘V)도 됩니다</div>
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
