import { defineConfig } from "vitest/config";

// Unit tests cover the pure modules in src/lib (no Workers runtime needed).
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
