import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgresql://bj:bj@localhost:5432/bj_test";

/** Builds a pristine schema from the real migration files once per test run. */
export default async function setup() {
  const client = new pg.Client({ connectionString: TEST_DB_URL });
  await client.connect();
  await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "prisma", "migrations");
  for (const m of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    await client.query(readFileSync(join(dir, m, "migration.sql"), "utf8"));
  }
  await client.end();
}
