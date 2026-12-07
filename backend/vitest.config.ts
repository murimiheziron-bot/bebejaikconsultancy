import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["test/global-setup.ts"],
    fileParallelism: false, // integration tests share one PostgreSQL database
    testTimeout: 20000,
    hookTimeout: 30000,
    include: ["test/**/*.test.ts"],
  },
});
