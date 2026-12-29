/* THE GRID, PART TWO: WHEN THE SHEET COMES BACK. 28 December 2026.
   server w2.201.0 · pages v1.278.0.

   The grid runs with no sheet, so it proves the server tells people when
   Google is down. This proves the other half: when the sheet comes back and
   sends the same thing, nobody is told it twice, and the sheet's emails
   still go.

     1. A walkaround that stopped the bus: BUS STOPPED reaches the
        coordinators 5 minutes on; the sheet's own alert later wakes no phone
        but is told who has none, so its email goes.
     2. A coordinator turns a cover request down: the driver hears "Request
        not approved" 10 minutes on; the sheet's own, later, is taken as
        already pushed (no second push, no email).
     3. Each only once, however many sweeps. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SUN = "2027-01-03";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("grid part two: the sheet comes back, nobody told twice");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Pst Kehinde", "Coordinator"], ["Bro Moses", "Driver"], ["Bro Tunde", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, ?)")
        .bind("https://push.example/d/" + who, who, Date.now(), role === "Driver" ? "driver" : "coord").run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await W.cachePut(env, "coord_shelf", { builtAt: Date.now(), readAt: Date.now(), requests: [], defects: [] }).run();
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const pushedTo = () => G.calls.splice(0).map((c) => String(c.url)).filter((u) => u.startsWith("https://push.example/d/"))
    .map((u) => decodeURIComponent(u.slice("https://push.example/d/".length)));
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });

  /* 1. A stopped bus, Google down, then back. */
  let one = {};
  await atTime("2027-01-03T08:30:00Z", async () => {
    const { env } = await fresh();
    one.env = env;
    pushedTo();
    const r = await post(env, { action: "check", key: await W.keyFor(env, "Bro Moses"), check: { id: "chk-p2", reg: "YS70 PWE", driver: "Bro Moses",
      miles: 45000, level: "stop", defects: [{ name: "Brakes", crit: true, note: "Soft pedal" }], advisories: [], jobs: [] } });
    one.ok = r.ok;
    await tick(env);
    one.early = pushedTo().filter((n) => n === "Bro Asim" || n === "Pst Kehinde");
  });
  await atTime("2027-01-03T08:36:00Z", async () => { await tick(one.env); one.fell = pushedTo().filter((n) => n === "Bro Asim" || n === "Pst Kehinde"); });
  await atTime("2027-01-03T08:37:00Z", async () => { await tick(one.env); one.again = pushedTo().filter((n) => n === "Bro Asim" || n === "Pst Kehinde"); });
  await atTime("2027-01-03T08:40:00Z", async () => {
    await W.cachePut(one.env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    one.sheet = await J(await W.handleCoordAlert(one.env, { alert: { id: "check|chk-p2", kind: "stopped", urgent: true,
      title: "BUS STOPPED: YS70 PWE", body: "Critical defect on Bro Moses\u2019s check: Brakes.", not: ["Bro Moses"] } }));
    one.sheetPushed = pushedTo();
    one.sheet2 = await J(await W.handleCoordAlert(one.env, { alert: { id: "check|chk-p2", kind: "stopped", urgent: true,
      title: "BUS STOPPED: YS70 PWE", body: "Critical defect.", not: ["Bro Moses"] } }));
  });
  s.test("a stopped bus with the sheet silent: coordinators told 5 minutes on, not before, once", (a) => {
    a.ok(one.ok, "check taken");
    a.eq(one.early.length, 0, "nothing at once: the sheet's turn");
    a.eq(one.fell.sort().join(","), "Bro Asim,Pst Kehinde", "both coordinators at 5 minutes");
    a.eq(one.again.length, 0, "not again");
  });
  s.test("the sheet back: its alert wakes no phone, but is not a duplicate, so its email goes", (a) => {
    a.ok(one.sheet.ok && !one.sheet.duplicate && Array.isArray(one.sheet.unalerted), JSON.stringify(one.sheet));
    a.eq(one.sheetPushed.length, 0, "no phone woken again");
    a.ok(one.sheet2.duplicate, "a third time is a duplicate");
  });

  /* 2. A cover request turned down, Google down, then back. */
  let two = {};
  await atTime("2027-01-01T12:00:00Z", async () => {
    const { env } = await fresh();
    two.env = env;
    await W.handleRotaRequest(env, { id: "rq-p2", date: SUN, driver: "Bro Moses", type: "Request cover", reason: "Away" });
    two.no = await post(env, { action: "coord", who: "Bro Asim", pin: PIN, op: "act", act: { id: "dec-p2-1", kind: "decide", requestId: "rq-p2", choice: "Rejected" } });
    pushedTo();
  });
  await atTime("2027-01-01T12:05:00Z", async () => { await tick(two.env); two.early = pushedTo().filter((n) => n === "Bro Moses"); });
  await atTime("2027-01-01T12:11:00Z", async () => { await tick(two.env); two.told = pushedTo().filter((n) => n === "Bro Moses"); });
  await atTime("2027-01-01T12:12:00Z", async () => { await tick(two.env); two.again = pushedTo().filter((n) => n === "Bro Moses"); });
  await atTime("2027-01-01T13:00:00Z", async () => {
    two.sheet = await J(await W.handleDriverTell(two.env, { list: [{ name: "Bro Moses", title: "Request not approved",
      body: "Your request (Request cover) for Sunday 3 January 2027 was not approved. You are still down to drive on North Liverpool that morning." }] }));
    two.sheetPushed = pushedTo();
    two.other = await J(await W.handleDriverTell(two.env, { list: [{ name: "Bro Moses", title: "Request not approved",
      body: "Your request (Request cover) for Sunday 10 January 2027 was not approved." }] }));
    two.otherPushed = pushedTo();
  });
  s.test("a request turned down with the sheet silent: the driver told 10 minutes on, not before, once", (a) => {
    a.ok(two.no && two.no.ok, JSON.stringify(two.no));
    a.eq(two.early.length, 0, "the sheet's turn first");
    a.eq(two.told.length, 1, "told at 10 minutes");
    a.eq(two.again.length, 0, "not again");
  });
  s.test("the sheet back: its own line counts as pushed, no second push, no email; another Sunday's still goes", (a) => {
    a.eq((two.sheet.pushed || []).join(","), "Bro Moses", JSON.stringify(two.sheet));
    a.eq(two.sheetPushed.length, 0, "no phone woken again");
    a.eq(two.otherPushed.length, 1, "a different Sunday's answer is pushed");
  });
  return s;
}
