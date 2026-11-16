import { PGlite } from "@electric-sql/pglite";
import { createStore, type Db } from "../../src/store.ts";

/** A real Postgres for tests, in-process. No Docker or Supabase needed. */
export async function testDb(): Promise<Db> {
  const pglite = await PGlite.create();
  return {
    async query<Row>(sql: string, params: unknown[] = []) {
      const result = await pglite.query(sql, params);
      return { rows: result.rows as Row[] };
    },
    async exec(sql) {
      await pglite.exec(sql);
    },
    async close() {
      await pglite.close();
    },
  };
}

export async function testStore() {
  const db = await testDb();
  const store = createStore(db, "signals");
  await store.migrate();
  return { db, store };
}
