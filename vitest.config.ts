import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'console-publish.frontend.test.cjs'],
    // Run tests sequentially to avoid database conflicts
    sequence: {
      concurrent: false,
    },
    // Disable parallel execution
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    // Use separate test database
    setupFiles: ['./src/test-setup.ts'],
  },
});
