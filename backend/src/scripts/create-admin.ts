/**
 * Bootstrap the first super administrator. Prints a one-time set-password link (valid 72h).
 *   npm run create-admin -- --email you@company.com --name "Your Name"
 */
import { loadConfig } from "../config/env.js";
import { createDb } from "../lib/db.js";
import { createContainer } from "../container.js";

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

async function main() {
  const email = arg("email")?.toLowerCase();
  const name = arg("name");
  if (!email || !name) throw new Error('Usage: npm run create-admin -- --email you@company.com --name "Your Name"');
  const config = loadConfig();
  const db = createDb(config.DATABASE_URL);
  const log = { info: console.log, warn: console.warn, error: console.error, debug() {}, trace() {}, fatal: console.error, child() { return log; }, level: "info", silent() {} } as never;
  const c = createContainer({ config, db, log });
  let user = await db.adminUser.findUnique({ where: { email } });
  if (!user) user = await db.adminUser.create({ data: { email, name, role: "SUPER_ADMIN" } });
  const raw = await c.auth.issueToken(user.id, "INVITE");
  await c.audit.record({ email: "cli" }, "admin_user.bootstrap", "AdminUser", user.id);
  console.log(`\nSuper admin ready: ${email}\nSet your password here (valid 72 hours, single use):\n\n  ${c.auth.setPasswordLink(raw)}\n`);
  await db.$disconnect();
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
