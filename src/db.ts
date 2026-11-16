import pg from "pg";
import { log } from "./log.ts";
import type { Db } from "./store.ts";

/**
 * Postgres through a small pool. On Supabase use the session pooler string
 * (port 5432 on *.pooler.supabase.com): Render cannot reach the IPv6-only
 * direct connection.
 */
export function connect(databaseUrl: string, maxConnections: number): Db {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: maxConnections,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    // Supabase requires TLS; a local database does not offer it.
    ssl: /localhost|127\.0\.0\.1/.test(databaseUrl) ? undefined : { rejectUnauthorized: false },
  });
  // An idle connection dropped by the pooler must not crash the process.
  pool.on("error", (error) => log("warn", "database connection lost", { error }));
  return {
    async query<Row>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return { rows: result.rows as Row[] };
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}
