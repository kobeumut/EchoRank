import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";

/** Fresh SQLite test DB with all migrations applied. TEST_DB_NAME lets parallel runs use separate files. */
export default function setup() {
  const name = process.env.TEST_DB_NAME || "test.db";
  const db = path.resolve(__dirname, "../prisma", name);
  rmSync(db, { force: true });
  rmSync(`${db}-journal`, { force: true });
  execSync("npx prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: `file:./${name}` },
  });
  return () => rmSync(db, { force: true });
}
