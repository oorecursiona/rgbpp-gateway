import { PGlite } from "@electric-sql/pglite";
import { migrate, type Db, type Queryable } from "../../src/store/db.js";

/** Real Postgres (WASM) for tests: same SQL, same constraints, no server. */
export class PgliteDb implements Db {
  constructor(readonly pg: PGlite) {}

  async query<T>(sql: string, params?: unknown[]) {
    const r = await this.pg.query<T>(sql, params as any[]);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  }

  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (t) =>
      fn({
        query: async <R>(sql: string, params?: unknown[]) => {
          const r = await t.query<R>(sql, params as any[]);
          return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
        },
      }),
    );
  }

  close() {
    return this.pg.close();
  }
}

export async function testDb(): Promise<PgliteDb> {
  const db = new PgliteDb(new PGlite());
  await migrate(db);
  return db;
}
