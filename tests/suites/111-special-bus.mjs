/* A SPECIAL SERVICE'S BUS PER ROUTE, 28 December 2026. server w2.183.0.

   Asim: "what if it is just an event with one bus?" Change on each route's
   Bus line: any active bus, or back to the monthly bus; the bus on the
   other route swaps over; the named driver is told "Bus changed". */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("a special service's bus per route");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  let n = 0;

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-03");
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Bro Moses", "Driver"], ["Bro Tunde", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', 'Bro Moses', ?, 'driver')")
      .bind("https://push.example/d/moses", Date.now()).run();
    const coord = (b) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, b));
    const sp = (await coord({ op: "load" })).specials[0];
    await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date,
      church: sp.church, closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" } });
    await W.pushWhat(env, "https://push.example/d/moses");   /* "You are driving", read */
    return { db, env, coord, sp };
  }
  const buses = async (env) => {
    await W.loadSpecials(env);
    const row = await W.getRotaRow(env, SP), b = await W.getBuses(env);
    return { North: (await W.busFor(env, SP, "North", b, row)).reg, South: (await W.busFor(env, SP, "South", b, row)).reg };
  };

  s.test("a bus put on each route; the other route's bus swaps over; the North driver is told; back to the monthly bus", async (a) => {
    await atTime("2026-12-28T11:00:00Z", async () => {
      const { env, coord, sp } = await fresh();
      const go = (route, reg) => coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route, reg } });
      a.ok((await go("North", "YS70 PWE")).ok);
      a.ok((await go("South", "NH56 FWP")).ok);
      const first = await W.pushWhat(env, "https://push.example/d/moses");
      a.eq(first.body, "Crossover, Thu 31 Dec, North: YS70 PWE.");
      a.eq(JSON.stringify(await buses(env)), JSON.stringify({ North: "YS70 PWE", South: "NH56 FWP" }));
      G.calls.length = 0;
      const out = await go("South", "YS70 PWE");
      a.ok(out.ok, JSON.stringify(out));
      a.eq(JSON.stringify(await buses(env)), JSON.stringify({ North: "NH56 FWP", South: "YS70 PWE" }));
      a.ok(G.calls.some((c) => c.url === "https://push.example/d/moses"), "Moses told");
      const w = await W.pushWhat(env, "https://push.example/d/moses");
      a.eq(w.title, "Bus changed");
      a.eq(w.body, "Crossover, Thu 31 Dec, North: NH56 FWP.");
      a.ok((await go("North", "")).ok);
      a.eq((await buses(env)).North, "");
    });
  });

  s.test("a bus not on the list is refused; the same bus is no change", async (a) => {
    await atTime("2026-12-28T11:00:00Z", async () => {
      const { env, coord, sp } = await fresh();
      await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route: "North", reg: "YS70 PWE" } });
      const was = await buses(env);
      const bad = await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route: "North", reg: "ZZ99 ZZZ" } });
      a.ok(!bad.ok && /Choose a bus/.test(bad.error), JSON.stringify(bad));
      const same = await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route: "North", reg: was.North } });
      a.ok(!same.ok && /No change/.test(same.error), JSON.stringify(same));
      a.eq((await buses(env)).North, was.North);
    });
  });

  s.test("audit 28 Dec (w2.184.0): a started South blocks only a swap with its bus", async (a) => {
    await atTime("2026-12-28T11:00:00Z", async () => {
      const { env, coord, sp } = await fresh();
      const go = (route, reg) => coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route, reg } });
      a.ok((await go("North", "YS70 PWE")).ok);
      a.ok((await go("South", "NH56 FWP")).ok);
      await W.handleTrip(env, { trip: "ts", route: "South", driver: "Bro Tunde", reg: "NH56 FWP", sunday: SP, phone: "pS",
        events: [{ event: "start", at: Date.now() }] });
      const sw = await go("North", "NH56 FWP");
      a.ok(!sw.ok && /South run has started/.test(sw.error), JSON.stringify(sw));
      const other = await W.getBuses(env);
      const free = other.find((b) => b.active && b.reg !== "YS70 PWE" && b.reg !== "NH56 FWP");
      if (free) a.ok((await go("North", free.reg)).ok, "a bus South is not using");
      else a.ok((await go("North", "")).ok, "back to the monthly bus");
    });
  });

  s.test("audit 28 Dec (w2.184.0): no driver change once that route has started; no 'You are driving' on a called-off route", async (a) => {
    await atTime("2026-12-28T11:00:00Z", async () => {
      const { db, env, coord, sp } = await fresh();
      const save = (north, south) => coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "save", sid: sp.id, name: sp.name,
        date: sp.date, church: sp.church, closeDate: sp.closeDate, close: sp.close, north, south } });
      await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "status", sid: sp.id, mode: "North" } });
      await W.pushWhat(env, "https://push.example/d/moses");
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', 'Bro Asim', ?, 'driver')")
        .bind("https://push.example/d/asim", Date.now()).run();
      G.calls.length = 0;
      a.ok((await save("Bro Asim", "Bro Tunde")).ok);
      a.ok(!G.calls.some((c) => c.url === "https://push.example/d/asim"), "not told: North is called off");
      await W.handleTrip(env, { trip: "ts", route: "South", driver: "Bro Tunde", reg: "NH56 FWP", sunday: SP, phone: "pS",
        events: [{ event: "start", at: Date.now() }] });
      const r = await save("Bro Asim", "Bro Moses");
      a.ok(!r.ok && /South run has started/.test(r.error), JSON.stringify(r));
      a.ok((await save("", "Bro Tunde")).ok, "North still free to change");
    });
  });

  return s;
}
