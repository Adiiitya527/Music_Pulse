import { defineConfig } from 'vitest/config'

// Kept separate from vite.config.ts so the Vite devtools plugin doesn't load in the test runner.
// Run through `npm test` (scripts/vitest.mjs), which works around a Windows drive-letter quirk.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
