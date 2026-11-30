import type { DataApiConfig } from "./config";
import { openDatabase } from "./db";
import { DataApi } from "./http";
import { migrate } from "./migrations";
import { Store } from "./store";

/** Opens the configured store, applies pending migrations and builds the HTTP handler. */
export async function createApp(config: DataApiConfig): Promise<{ api: DataApi; store: Store }> {
  const db = openDatabase(config.databaseUrl, config.sqlitePath);
  await migrate(db);
  const store = new Store(db);
  return { api: new DataApi(store, config), store };
}
