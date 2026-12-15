import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src"), "@locales": path.resolve(import.meta.dirname, "locales") } },
  test: {
    environment: "node",
    globalSetup: ["./tests/global-setup.ts"],
    // Pinned to `api` so the suite never falls back to a real claude/codex/agy installed on the machine.
    // GEO_AUDIT_BIN and API_TOKEN are blanked so a local .env (loaded by Prisma) cannot start a real audit runner or
    // switch the auth mode in tests (tests that need a token stub it).
    env: { DATABASE_URL: `file:./${process.env.TEST_DB_NAME || "test.db"}`, NODE_ENV: "test", LLM_TRANSPORT: "api", GEO_AUDIT_BIN: "", API_TOKEN: "" },
    fileParallelism: false,
  },
});
