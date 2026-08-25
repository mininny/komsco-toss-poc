# Chak API container (AWS App Runner)
#
# Runs TS directly through tsx, so local development and deployment share one code
# path and there are no "only in the build output" bugs. The PB SDK is pure WASM
# and needs no native build tooling.
#
# Installs only @chak/api and its dependencies rather than the whole workspace
# (--filter @chak/api...): apps/web's Playwright and Vite do not belong in the image.
FROM node:22-slim

ENV NODE_ENV=production \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable

WORKDIR /app

# RDS root CA — DATABASE_URL uses sslmode=verify-full to verify the server cert.
# The PoC database sits in a public subnet, so encryption alone is not enough; the
# peer must be proven to be our RDS. (pg-connection-string reads this file.)
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem
RUN chmod 644 /etc/ssl/rds/global-bundle.pem

# Dependency layer — manifests are copied first so source changes do not reinstall
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json      apps/api/
COPY packages/shared/package.json  packages/shared/
COPY packages/privacy/package.json packages/privacy/

# tsx is a devDependency, so --prod cannot run it. The filter narrows scope instead.
RUN pnpm install --frozen-lockfile --filter @chak/api...

COPY packages/shared packages/shared
COPY packages/privacy packages/privacy
COPY apps/api apps/api

# All config arrives as environment variables. config.ts falls back to reading .env
# when ENV_FILE is unset, but the image has no .env (.dockerignore) and dotenv skips
# a missing file silently, so process.env is used as is.
ENV PORT=3001
EXPOSE 3001

# The schema is CREATE ... IF NOT EXISTS throughout, so running it on every boot is
# safe. The instance count is pinned to one (App Runner min=max=1), so migrations
# never run concurrently.
CMD ["sh", "-c", "pnpm --filter @chak/api migrate && pnpm --filter @chak/api start"]
