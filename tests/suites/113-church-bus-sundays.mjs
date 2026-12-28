/* CHURCH BUS OFFERS THE SUNDAYS A COORDINATOR CAN BOOK. 28 December 2026.
   pages v1.273.0 · server w2.193.0.

   Asim: "Just matching up against what the coordinator can do on their
   behalf as well." The date list carries the coming Sunday and the one
   after (and, from Sunday 16:00, the next two), plus any special. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

export default async function (root) {
  const s = new Suite("Church Bus: the Sundays a coordinator can book");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-03");
    return { db, env };
  }
  const get = (env, q) => W.default.fetch(new Request("https://worker.test/?bus=1&ref=dev1" + (q || "")), env, {}).then(J);

  s.test("a Monday: the coming Sunday and the one after; the second can be booked", async (a) => {
    await atTime("2027-01-04T13:00:00Z", async () => {
      const { env, db } = await fresh();
      const out = await get(env);
      a.eq((out.sundays || []).join(","), "2027-01-10,2027-01-17");
      const r = await J(await W.default.fetch(new Request("https://worker.test/", { method: "POST", body: JSON.stringify({ token: "minibusapp",
        action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: "2027-01-17", stopId: "N03", seats: 1 } }) }), env, {}));
      a.ok(r.ok, JSON.stringify(r));
      a.eq(db._one("SELECT sunday FROM bookings").sunday, "2027-01-17");
      const later = await get(env, "&date=2027-01-17");
      a.eq(later.date, "2027-01-17");
      a.eq((later.sundays || []).join(","), "2027-01-10,2027-01-17", "the same list from the second Sunday's page");
    });
  });

  s.test("a Sunday after 16:00: the next two, as the coordinator", async (a) => {
    await atTime("2027-01-10T16:30:00Z", async () => {
      const { env } = await fresh();
      const out = await get(env);
      a.eq((out.sundays || []).join(","), "2027-01-17,2027-01-24");
      a.ok(W.busDateAllowed("2027-01-24"));
    });
  });

  return s;
}
