import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          PLAYBACK_ALLOWED_HOSTS: 'media.example.com,captions.example.net',
          ACCESS_AUTH_DISABLED: 'true',
          APP_ENV: 'development',
        },
      },
    }),
  ],
  test: {
    include: ['test/playback.runtime.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
