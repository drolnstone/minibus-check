/* STOOD DOWN. 21 December 2026. server w2.154.0 · sheet v1.165.0.

   Asim (go 21 Dec): a driver whose cover request was approved with nobody
   covering is not told "You are driving on Sunday" on Wednesday nor any
   Sunday morning alert. On Wednesday the coordinators are told the route
   needs a driver, once. A cover on the route, a swap, a turned down request
   or another Sunday changes nothing. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const WED = "2026-12-02T18:05:00Z";
const SUN = "2026-12-06T07:05:00Z";
const KEY = "2026-12-06";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("Stood down after an approved request");
  installGlobals();
  const { mod: W } = await loadWorker(root);

  async function fresh(over, req) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY, Object.assign({ north: "Bro Adrian", south: "Bro Moses" }, over || {}));
    for (const d of [["Bro Asim", "Coordinator"], ["Bro Adrian", "Driver"], ["Bro Moses", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(d[0], d[1], "North", await W.pinHashOf(env, d[0], PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    for (const n of ["Bro Adrian", "Bro Moses"]) {
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, route, made) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind("https://push.test/" + n.split(" ")[1], "p", "a", "driver", "", "", n, "North", Date.now()).run();
    }
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, route, made) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind("https://push.test/Asim", "p", "a", "coordinator", "", "", "Bro Asim", "", Date.now()).run();
    await W.cachePut(env, "coord_shelf", { readAt: Date.now(), requests: [Object.assign({
      id: "r1", sunday: KEY, driver: "Bro Adrian", type: "Holiday / planned leave", reason: "Away",
      status: "Approved", replacement: "", onSheet: true }, req || {})] }).run();
    return { db, env };
  }
  const box = async (env, who) => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/" + who))) || []);
  const log = async (env) => ((await W.cacheGet(env, W.COORD_LOG_KEY)) || []);
  const last = (db, n) => (db._rows("SELECT last FROM push_subs WHERE driver=?", n)[0] || {}).last || "";

  s.test("Wed: approved, nobody covering: driver not told, coordinators told once", async (a) => {
    await atTime(WED, async () => {
      const { env } = await fresh();
      await W.sweeps(env);
      a.eq((await box(env, "Adrian")).length, 0, JSON.stringify(await box(env, "Adrian")));
      a.eq((await box(env, "Moses")).length, 1, "the other route's driver is still told");
      const l = (await log(env)).filter((m) => m.title === "North needs a driver");
      a.eq(l.length, 1, JSON.stringify(await log(env)));
      a.eq(l[0].body, "Sun 6 Dec. Nobody is covering Bro Adrian.");
      a.eq(l[0].go, "sunday/" + KEY);
      await W.sweeps(env);
      a.eq((await log(env)).filter((m) => m.title === "North needs a driver").length, 1, "told twice");
    });
  });

  s.test("Wed: a cover on the route, a cover named, a turned down request or a swap: as before", async (a) => {
    for (const [over, req, who] of [[{ northCover: "Bro Asim" }, {}, "Asim"], [{}, { replacement: "Bro Asim" }, "Adrian"],
                                    [{}, { status: "Rejected" }, "Adrian"], [{}, { type: "Request a swap" }, "Adrian"],
                                    [{}, { sunday: "2026-12-13" }, "Adrian"]]) {
      await atTime(WED, async () => {
        const { env } = await fresh(over, req);
        await W.sweeps(env);
        a.eq((await log(env)).filter((m) => m.title === "North needs a driver").length, 0, JSON.stringify(req));
        if (who === "Adrian") a.eq((await box(env, "Adrian")).length, 1, JSON.stringify(req));
      });
    }
  });

  s.test("Sun 07:05: no morning alert to the stood down driver; the other route's driver told", async (a) => {
    await atTime(SUN, async () => {
      const { db, env } = await fresh();
      await W.wakeDrivers(env);
      a.eq(last(db, "Bro Adrian"), "", "stood down driver woken: " + last(db, "Bro Adrian"));
      a.has(last(db, "Bro Moses"), "duty|");
    });
  });

  s.test("Sun 07:05: request turned down: told he is driving", async (a) => {
    await atTime(SUN, async () => {
      const { db, env } = await fresh({}, { status: "Rejected" });
      await W.wakeDrivers(env);
      a.has(last(db, "Bro Adrian"), "duty|");
    });
  });

  return s;
}
