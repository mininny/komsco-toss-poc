# Chak API 컨테이너 (AWS App Runner)
#
# tsx로 TS를 그대로 실행한다 — 로컬 개발과 배포가 같은 코드 경로를 쓰므로
# "빌드 산출물에서만 나는 버그"가 생기지 않는다. PB SDK는 순수 WASM이라
# 네이티브 빌드 도구가 필요 없다.
#
# 워크스페이스 전체가 아니라 @chak/api와 그 의존 패키지만 설치한다
# (--filter @chak/api...): apps/web의 Playwright·Vite를 컨테이너에 넣을 이유가 없다.
FROM node:22-slim

ENV NODE_ENV=production \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable

WORKDIR /app

# RDS 루트 CA — DATABASE_URL이 sslmode=verify-full로 서버 인증서를 검증한다.
# PoC의 DB는 퍼블릭 서브넷에 있으므로, 암호화만으로는 부족하고 상대가 정말
# 우리 RDS인지까지 확인해야 한다. (pg-connection-string이 이 파일을 읽는다)
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem
RUN chmod 644 /etc/ssl/rds/global-bundle.pem

# 의존성 레이어 — 매니페스트만 먼저 복사해 소스가 바뀌어도 재설치하지 않는다
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json      apps/api/
COPY packages/shared/package.json  packages/shared/
COPY packages/privacy/package.json packages/privacy/

# tsx가 devDependency라 --prod로는 실행할 수 없다. 대신 필터로 범위를 좁힌다.
RUN pnpm install --frozen-lockfile --filter @chak/api...

COPY packages/shared packages/shared
COPY packages/privacy packages/privacy
COPY apps/api apps/api

# 설정은 전부 환경변수로 주입된다. config.ts는 ENV_FILE이 없으면 .env를 읽으려
# 하지만, 컨테이너에는 .env가 없고(.dockerignore) dotenv는 파일이 없으면
# 조용히 넘어가므로 process.env가 그대로 쓰인다.
ENV PORT=3001
EXPOSE 3001

# 스키마는 CREATE ... IF NOT EXISTS로만 되어 있어 매 기동마다 걸어도 안전하다.
# 인스턴스를 1대로 고정하므로(App Runner min=max=1) 동시 마이그레이션도 없다.
CMD ["sh", "-c", "pnpm --filter @chak/api migrate && pnpm --filter @chak/api start"]
