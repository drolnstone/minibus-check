/* INDEPENDENT AUDIT PR 1-301. 28 December 2026. pages v1.275.0 · server w2.196.0.

   Asim: "All". The Driver App keeps the drop-off list until 06:00 whatever
   Bus used says, and leads with Bus used only from the service's end; Start
   trip is refused on a route called off; "Remember your bus" skips a stop
   marked Nobody there. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const NOW = "2026-12-27T13:00:00Z";
const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PR 1-301: called off, Nobody there, the drop-off list");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh(sun) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, sun || "2026-12-27");
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a301-" + (++n) }, a) });
  const book = (env, ref, phone, b) => post(env, { action: "booking", booking: Object.assign({ ref, phone }, b) });
  async function passenger(env, db, ref, phone, ep) {
    const pid = await W.passengerId(env, W.normalisePhone(phone));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)").bind(ep, ref, pid, Date.now()).run();
  }
  const lastOf = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;

  const fs = await import("node:fs");
  const page = fs.readFileSync(join(root, "index.html"), "utf8");

  s.test("Crossover South called off: Start trip refused, nobody told again", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      const sp = (await coord(env, { op: "load" })).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                       closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" });
      a.ok((await book(env, "dev2", "07700 900112", { date: SP, stopId: "S03", seats: 1 })).ok);
      await passenger(env, db, "dev2", "07700 900112", "https://push.example/p2");
    });
    await atTime("2026-12-31T17:00:00Z", async () => {
      a.ok((await act(env, { kind: "special", op: "status", sid: "sp1", mode: "South" })).ok);
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2026-12-31T20:20:00Z", async () => {
      const key = await W.keyFor(env, "Bro Tunde");
      const r = await post(env, { action: "trip", key, trip: { trip: "off-s", route: "South", driver: "Bro Tunde", reg: "NH56 FWP",
        sunday: SP, events: [{ event: "start", at: Date.now() }] } });
      a.eq(r.ok, false); a.eq(r.error, "called off");
      a.ok(!(await W.tripState(env, SP, "South", "latest")).started, "no run");
      a.eq(lastOf(db, "https://push.example/p2"), "", "not told again");
      const k2 = await W.keyFor(env, "Bro Moses");
      a.ok((await post(env, { action: "trip", key: k2, trip: { trip: "off-n", route: "North", driver: "Bro Moses", reg: "YS70 PWE",
        sunday: SP, events: [{ event: "start", at: Date.now() }] } })).ok, "North still runs");
    });
  });

  s.test("a Sunday route called off: Start trip refused", async (a) => {
    const SUN = "2027-01-03";
    let env;
    await atTime("2026-12-29T10:00:00Z", async () => {
      ({ env } = await fresh(SUN));
      await W.loadSpecials(env);
      await env.DB.prepare("UPDATE rota SET status='North cancelled' WHERE sunday=?").bind(SUN).run();
    });
    await atTime("2027-01-03T09:50:00Z", async () => {
      const key = await W.keyFor(env, "Bro Moses");
      const r = await post(env, { action: "trip", key, trip: { trip: "off-sun", route: "North", driver: "Bro Moses", reg: "YS70 PWE",
        sunday: SUN, events: [{ event: "start", at: Date.now() }] } });
      a.eq(r.error, "called off");
    });
  });

  s.test("Remember your bus: not to a stop marked Nobody there; yes once picked up after", async (a) => {
    const SUN = "2027-01-03";
    let env, db;
    await atTime("2026-12-29T10:00:00Z", async () => {
      ({ db, env } = await fresh(SUN));
      await W.loadSpecials(env);
      a.ok((await book(env, "dev1", "07700 900111", { date: SUN, stopId: "N03", seats: 1 })).ok);
      a.ok((await book(env, "dev2", "07700 900112", { date: SUN, stopId: "N05", seats: 1 })).ok);
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      await passenger(env, db, "dev2", "07700 900112", "https://push.example/p2");
    });
    const key = await atTime("2027-01-03T09:50:00Z", () => W.keyFor(env, "Bro Moses"));
    const send = (t, ev) => atTime(t, () => post(env, { action: "trip", key, trip: { trip: "nb-1", route: "North", driver: "Bro Moses",
      reg: "YS70 PWE", sunday: SUN, events: [Object.assign({ at: Date.now() }, ev)] } }));
    a.ok((await send("2027-01-03T09:50:00Z", { event: "start" })).ok);
    a.ok((await send("2027-01-03T10:20:00Z", { event: "empty", stopId: "N03" })).ok);
    a.ok((await send("2027-01-03T10:35:00Z", { event: "pickup", stopId: "N05" })).ok);
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-03T13:00:30Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "", "Nobody there: not told");
    a.eq(lastOf(db, "https://push.example/p2"), "after|" + SUN + "|North", "picked up: told");
  });

  s.test("Driver App: drop-off list kept after the end; the event's card leads, parked mileage on the hub; called off shown", async (a) => {
    a.ok(/if\(x\.end\) return t < x\.end \+ 6\*3600000;/.test(page), "list until end + 6 h");
    a.ok(!/held = function\(x\)\{[^}]*spUsedSaved/.test(page), "Bus used does not end the list");
    a.ok(/if\(ranOn\(sp\.date\)\) return "special";/.test(page), "the event's card leads after its run (w2.222.0)");
    a.ok(/return o\.end \? d\.getTime\(\) >= Number\(o\.end\)/.test(page), "parked mileage overdue from the event's end");
    a.ok(/is called off\.<\/b><\/p>/.test(page) && /out\.error==="called off"/.test(page), "called off line and refusal handled");
  });

  return s;
}
