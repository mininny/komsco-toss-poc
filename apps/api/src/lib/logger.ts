import pino from 'pino';

/**
 * 개인키·복호화 결과가 로그로 새어나가지 않도록 redact를 강제한다 (spec §6.2).
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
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
