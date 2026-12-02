import { configDefaults, defineConfig } from 'vitest/config';
import { inRepository } from './scripts/copy-contents.mjs';
import { REAL_SERVER_TESTS } from './scripts/real-server-tests.mjs';
import { testBuildDefine } from './scripts/test-build-define.mjs';
import { versionDefine } from './scripts/version-define.mjs';

export default defineConfig({
  // A test build: Noise's known-answer tests may pin its ephemerals and lower its rekey interval.
  define: { ...versionDefine, ...testBuildDefine(true) },
  test: {
    // Plain Node, with no browser environment. The web UI and the desktop app are
    // tested in real browsers and Electron by the integration tests.
    environment: 'node',
    globals: true,
    // The tests against the real server need the server beside core: in core's source
    // archive, unpacked on its own, they're left out.
    exclude: [...configDefaults.exclude, ...(inRepository() ? [] : REAL_SERVER_TESTS)],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/tests/**', '**/scripts/**', '**/*.config.*'],
    },
  },
});
