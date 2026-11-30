// `bun src/migrate.ts`: applies pending migrations and exits. The server also migrates on start.

import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { migrate, schemaVersion } from "./migrations";

const config = loadConfig();
const db = openDatabase(config.databaseUrl, config.sqlitePath);
try {
  const applied = await migrate(db);
  console.log(
    `[crewdesk] ${db.dialect}: applied ${applied.length ? applied.join(", ") : "nothing"}; schema version ${await schemaVersion(db)}`,
  );
} finally {
  await db.close();
}
