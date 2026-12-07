/** Writes docs/openapi.json (the single source of truth for the frontend/admin contract). */
import { writeFileSync } from "node:fs";
import { loadConfig } from "../config/env.js";
import { createDb } from "../lib/db.js";
import { buildApp } from "../app.js";

const config = { ...loadConfig(), docsEnabled: false };
const db = createDb(config.DATABASE_URL);
const { app } = await buildApp({ config, db });
await app.ready();
const out = new URL("../../../docs/openapi.json", import.meta.url);
writeFileSync(out, JSON.stringify(app.swagger(), null, 2) + "\n");
console.log("wrote docs/openapi.json");
await app.close();
await db.$disconnect();
