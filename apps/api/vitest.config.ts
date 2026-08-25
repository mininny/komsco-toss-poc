import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // config.ts demands its env vars the moment it loads, so fill them in before
    // any test file is imported (test/env.setup.ts).
    setupFiles: ['./test/env.setup.ts'],
  },
});
