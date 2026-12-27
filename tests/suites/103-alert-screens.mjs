/* AN ALERT OPENS THE SCREEN IT IS ABOUT (pages v1.235.0 · server w2.151.0,
   Asim, 20 Dec 2026: "as many other things that can or should open to their
   source rather than just home. Check all apps").

   The live server names a screen with every alert it hands a phone: the
   Driver App's Rota, Stops and bookings or vehicle check, and the
   Coordinator App's screen at "coord/#open:<screen>". The pages open it,
   signed out or already open. Sunday Bus has one screen, so nothing there. */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { atTime } from "../lib/clock.mjs";

const EP = (who) => "https://push.test/" + who;

export default async function (root) {
  const s = new Suite("alerts open the screen they are about");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    G.reset();
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    for (const d of [["Bro Arthur", "Coordinator"], ["Bro Trevor", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(d[0], d[1], "North", await W.pinHashOf(env, d[0], "1234")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["Coordinator"], sameHandBothWays: true }).run();
    const sub = (endpoint, driver) => db.prepare(
      "INSERT INTO push_subs (endpoint, p256dh, auth, role, driver, made) VALUES (?,?,?,?,?,?)")
      .bind(endpoint, "p", "a", "driver", driver, Date.now()).run();
    await sub(EP("arthur"), "Bro Arthur");
    await sub(EP("trevor"), "Bro Trevor");
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {});

  s.test("each coordinator alert kind names its Coordinator App screen", async (a) => {
    const want = {
      request: "requests", rota: "rota", bookings: "bookings", overbooked: "bookings",
      split: "sunday", late: "sunday", morning: "sunday", unchecked: "sunday",
      defect: "defects", advisory: "defects", authorised: "defects",
      message: "alerts", contact: "alerts", mail: "alerts",
      stopped: "", handask: "", mileage: "", arrange: "", test: ""
    };
    for (const k of Object.keys(want)) a.eq(W.coordGo({ kind: k }), want[k], k);
    a.eq(W.coordGo({ kind: "renewal", reg: "YS70 PWE" }), "bus/YS70%20PWE");
    a.eq(W.coordGo({ kind: "renewal" }), "buses");
    a.eq(W.coordGo({ kind: "rota", sunday: "2026-12-27" }), "sunday/2026-12-27");
    a.eq(W.coordGo({ kind: "rota", go: "bad<thing>" }), "", "a go that is not a route is dropped");
  });

  s.test("the phone is handed coord/#open:<screen>, and the first screen for a stopped bus", async (a) => {
    const { env } = await fresh();
    let one, two;
    await atTime("2026-12-16T14:00:00+00:00", async () => {
      await post(env, { action: "coordAlert", alert: { id: "q1", kind: "request", title: "Rota request from Bro Trevor", body: "Cover." } });
      await post(env, { action: "coordAlert", alert: { id: "q2", kind: "stopped", urgent: true, title: "BUS STOPPED: YS70 PWE", reg: "YS70 PWE" } });
      one = await W.pushWhat(env, EP("arthur"));
      two = await W.pushWhat(env, EP("arthur"));
    });
    a.eq(one.url, "coord/#open:requests");
    a.eq(two.url, "coord/");
  });

  s.test("the Alerts list carries each alert's screen", async (a) => {
    const { env } = await fresh();
    /* An hour ago: the Alerts list keeps a week from the real clock, so a
       fixed date here aged out on 23 Dec 2026. */
    await atTime(new Date(Date.now() - 3600000).toISOString(), async () => {
      await post(env, { action: "coordAlert", alert: { id: "q1", kind: "overbooked", title: "North over", body: "By 2." } });
    });
    const list = (await W.coordAlertsFor(env, "Bro Arthur")).list;
    const m = list.find((x) => x.title === "North over");
    a.ok(m, "not on the list");
    a.eq(m.go, "bookings");
  });

  s.test("a driver's rota alerts open the Rota, run alerts Stops and bookings", async (a) => {
    a.eq(W.tellDriverGo("wedduty", "You are driving on Sunday"), "rota");
    a.eq(W.tellDriverGo("sheet", "You are now driving"), "rota");
    a.eq(W.tellDriverGo("plan", "Rota updated"), "rota");
    a.eq(W.tellDriverGo(undefined, "Bus changed"), "rota");
    a.eq(W.tellDriverGo("plan", "North: Leave Church 09:50"), "stops");
    for (const t of ["split", "trip2", "move", "moveback"]) a.eq(W.tellDriverGo(t, "x"), "stops", t);
  });

  s.test("\"You are now driving\" from the sheet reaches the phone as ./#rota", async (a) => {
    const { env } = await fresh();
    let got;
    await atTime("2026-12-16T14:00:00+00:00", async () => {
      const out = await J(await post(env, { action: "drivertell",
        list: [{ name: "Bro Trevor", title: "You are now driving", body: "Sun 27 Dec, North." }] }));
      a.ok(out.ok, JSON.stringify(out));
      got = await W.pushWhat(env, EP("trevor"));
    });
    a.eq(got.title, "You are now driving");
    a.eq(got.url, "./#rota");
  });

  s.test("the driver's own run alerts name their screen", async (a) => {
    const src = readFileSync(join(root, "server", "worker.js"), "utf8");
    a.has(src, 'tag: "check", url: "./#check"');
    a.has(src, 'tag: "duty", url: "./#stops"');
    a.has(src, 'tag: "church", url: "./#stops"');
    a.eq((src.match(/tag: "start", url: "\.\/#stops"/g) || []).length, 2);
  });

  s.test("the pages open the screen named", async (a) => {
    const drv = readFileSync(join(root, "index.html"), "utf8");
    a.has(drv, 'var goCheckWanted = (location.hash === "#check");');
    a.has(drv, 'if(to !== "stops" && to !== "rota" && to !== "check") return;');
    const co = readFileSync(join(root, "coord", "index.html"), "utf8");
    a.has(co, "var OPEN_WANTED = ");
    a.has(co, "else openWanted();");
    a.has(co, '/^open:/.test(e.data.go)');
    const sw = readFileSync(join(root, "sw.js"), "utf8");
    a.has(sw, "/^(coord|sunday)\\//");
  });

  return s;
}
