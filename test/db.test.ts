import { describe, expect, it } from "vitest";
import { testDb } from "./helpers/pglite.js";

describe("migrations", () => {
  it("apply cleanly and are idempotent", async () => {
    const db = await testDb();
    const r = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations");
    expect(r.rows[0]!.n).toBe(1);
    const { migrate } = await import("../src/store/db.js");
    expect(await migrate(db)).toEqual([]);
    await db.close();
  });
});
