import pino from 'pino';
import { recordActivity, type ActivityLevel } from '../realtime/activity.ts';

const levels: Record<number, ActivityLevel> = {
  10: 'debug',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'error',
};

const ACTIVITY_MESSAGE: Record<string, string> = {
  'Backend activity': '백엔드 활동',
  'transition skipped (already advanced)': '상태 전이 생략 · 이미 다음 단계로 진행됨',
  'nonce resynced': '릴레이어 논스 동기화 완료',
  'chak api ready': 'Chak API 준비 완료',
  'boot failed': 'Chak API 시작 실패',
  unhandled: '처리되지 않은 서버 오류',
  'cancel execution failed': '결제 취소 실행 실패',
  'cancel re-branching': '결제 취소 경로 재분기',
  'recovery resumed': '중단 작업 복구 재개',
  'recovery failed': '중단 작업 복구 실패',
  'provisioning resumed': '계정 프로비저닝 복구 재개',
  'provisioning resume failed': '계정 프로비저닝 복구 실패',
  'force recovery resume failed': '강제 복구 재개 실패',
  'initial sweep failed': '초기 복구 점검 실패',
  'sweep failed': '복구 점검 실패',
  'sse write failed': '실시간 이벤트 전송 실패',
  'charge failed': '충전 처리 실패',
  'payment completion failed': '결제 완료 처리 실패',
  'actor created': '사용자 계정 생성',
  'provisioning complete': '계정 프로비저닝 완료',
  'provisioning failed': '계정 프로비저닝 실패',
  'app tables truncated': '애플리케이션 데이터 초기화',
  'pool drained to sink merchant': '풀 잔액 회수 완료',
  'LCT burned': 'LCT 소각 완료',
  'runtime-created actors removed': '실행 중 생성된 계정 제거 완료',
  'reset complete': '로컬 데이터 초기화 완료',
  'seed complete': '초기 데이터 생성 완료',
  'shielding pre-existing LCT': '기존 LCT 은닉 예치 중',
};

/**
 * Forces redaction so private keys and decrypted output never reach logs (spec §6.2).
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  hooks: {
    logMethod(args, method, level) {
      const first = args[0];
      const metadata = first && typeof first === 'object' ? (first as Record<string, unknown>) : {};
      const message =
        typeof first === 'string'
          ? first
          : typeof args[1] === 'string'
            ? args[1]
            : 'Backend activity';
      if (metadata.activity !== false) {
        recordActivity(
          'backend',
          ACTIVITY_MESSAGE[message] ?? message,
          metadata,
          levels[level] ?? 'info',
        );
      }
      return method.apply(this, args);
    },
  },
  redact: {
    paths: [
      '*.privateKey',
      '*.private_key',
      '*.ciphertext',
      '*.mnemonic',
      '*.enc_key',
      '*.encKey',
      'req.headers.authorization',
    ],
    censor: '[REDACTED]',
  },
  transport:
    process.env.NODE_ENV === 'production'
      ? undefined
      : { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } },
});
