/* SERVER PUSH. 6 December 2026. server w2.122.0, pages v1.202.0.

   Asim (6 Dec, after a cancellation took a long time to show on an open
   Sunday Bus): every open app holds one line to the live server, and is told
   "changed" after anything changes, so it asks again at once. The line
   carries nothing else. The five-second asking stays underneath. */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-09-27";
const SAT = "2026-09-26T11:00:00+01:00";

export default async function (root) {
  const s = new Suite("server push");
  const net = installGlobals();
  const { mod } = await loadWorker(root);

  /* A stand-in for the Durable Object binding: records every poke. */
  function hubFake() {
    const calls = [];
    return {
      calls,
      idFromName: (n) => "id:" + n,
      get: (id) => ({ fetch: async (req, init) => {
        const isReq = typeof req === "object" && req && req.url;
        calls.push({ id, url: isReq ? req.url : String(req), method: isReq ? req.method : (init && init.method) || "GET",
                     body: init && init.body ? JSON.parse(init.body) : null,
                     upgrade: isReq ? req.headers.get("upgrade") : null });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      } })
    };
  }
  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const hub = hubFake();
    const env = makeEnv(db, { HUB: hub });
    await seedSunday(db, KEY);
    return { db, env, hub };
  }
  const call = async (env, req) => {
    const waits = [];
    const res = await mod.default.fetch(req, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    return res;
  };
  const post = (body) => new Request("https://worker.test/", { method: "POST", body: JSON.stringify(body) });

  s.test("a booking tells every open app 'changed'; a look tells nobody", async (a) => {
    await atTime(SAT, async () => {
      const { env, hub } = await fresh();
      net.reset();
      await call(env, post({ action: "booking", booking: { date: KEY, ref: "dev1", phone: "07700900123", stopId: "S03", seats: 2 } }));
      const pokes = hub.calls.filter((c) => c.method === "POST");
      a.eq(pokes.length, 1, JSON.stringify(hub.calls));
      a.eq(pokes[0].body.what, "booking");
      a.eq(pokes[0].id, "id:hub");
      await call(env, new Request("https://worker.test/?bus=1&ref=dev1"));
      a.eq(hub.calls.filter((c) => c.method === "POST").length, 1, "a read poked the apps");
    });
  });

  s.test("a refused write tells nobody (w2.125.0, audit 6 Dec 2026)", async (a) => {
    await atTime(SAT, async () => {
      const { env, hub } = await fresh();
      const r = await call(env, post({ action: "booking", booking: { date: KEY, ref: "dev1", phone: "123", stopId: "S03", seats: 2 } }));
      a.not((await r.json()).ok === true, "the booking was taken");
      a.eq(hub.calls.filter((c) => c.method === "POST").length, 0, JSON.stringify(hub.calls));
      const t = await call(env, post({ action: "trip", trip: { trip: "x", route: "North", events: [] } }));
      a.not((await t.json()).ok === true, "the tap was taken");
      a.eq(hub.calls.filter((c) => c.method === "POST").length, 0, JSON.stringify(hub.calls));
    });
  });

  s.test("one address holds at most 200 lines; a second address is not held back", async (a) => {
    const held = {};
    const state = {
      getWebSockets: (tag) => tag ? (held[tag] || []) : [].concat(...Object.values(held)),
      acceptWebSocket: (ws, tags) => { const t = (tags || [])[0]; (held[t] = held[t] || []).push(ws); },
      setWebSocketAutoResponse: () => {}
    };
    /* Node has no WebSocketPair and no 101 answers: stand-ins for both. */
    const hadPair = globalThis.WebSocketPair;
    globalThis.WebSocketPair = function(){ return [{}, {}]; };
    const RealResponse = globalThis.Response;
    globalThis.Response = function(body, init){
      return (init && init.status === 101) ? { status: 101 } : new RealResponse(body, init);
    };
    const hubObj = new mod.Hub(state, {});
    const open = (ip) => hubObj.fetch(new Request("https://hub/", { headers: { upgrade: "websocket", "cf-connecting-ip": ip } }));
    held["ip:1.2.3.4"] = new Array(199).fill({});
    const r1 = await open("1.2.3.4");
    a.ok(!r1 || r1.status !== 429, "the 200th line was refused");
    a.eq(held["ip:1.2.3.4"].length, 200);
    const r2 = await open("1.2.3.4");
    a.eq(r2 && r2.status, 429, "the 201st line was let in");
    const r3 = await open("5.6.7.8");
    a.ok(!r3 || r3.status !== 429, "another address was held back");
    globalThis.Response = RealResponse;
    if (hadPair) globalThis.WebSocketPair = hadPair; else delete globalThis.WebSocketPair;
  });

  s.test("a change from the spreadsheet (Bus Bookings edit, sync) tells every open app too", async (a) => {
    await atTime(SAT, async () => {
      const { env, hub } = await fresh();
      await call(env, post({ action: "sheetbookings", token: "minibusapp", edits: [] }));
      await call(env, post({ action: "sync", token: "minibusapp" }));
      const what = hub.calls.filter((c) => c.method === "POST").map((c) => c.body.what);
      a.ok(what.indexOf("sheetbookings") > -1 && what.indexOf("sync") > -1, JSON.stringify(what));
    });
  });

  s.test("?ws=1 with a WebSocket upgrade goes to the one hub; without the binding, 503 and nothing breaks", async (a) => {
    const { db, env, hub } = await fresh();
    await call(env, new Request("https://worker.test/?ws=1&app=sunday", { headers: { upgrade: "websocket" } }));
    a.eq(hub.calls.length, 1);
    a.eq(hub.calls[0].upgrade, "websocket");
    a.eq(hub.calls[0].id, "id:hub");
    const bare = makeEnv(db);
    const r = await call(bare, new Request("https://worker.test/?ws=1", { headers: { upgrade: "websocket" } }));
    a.eq(r.status, 503);
  });

  s.test("the hub sends a bare 'changed' to every open line and nothing personal", async (a) => {
    const sent = [];
    const socks = [0, 1, 2].map((i) => ({ send: (m) => sent.push([i, m]) }));
    const state = { getWebSockets: () => socks, acceptWebSocket: () => {}, setWebSocketAutoResponse: () => {} };
    const hubObj = new mod.Hub(state, {});
    const r = await hubObj.fetch(new Request("https://hub/poke", { method: "POST", body: JSON.stringify({ what: "booking" }) }));
    a.eq((await r.json()).sent, 3);
    a.eq(sent.length, 3);
    const m = JSON.parse(sent[0][1]);
    a.eq(m.t, "changed");
    a.eq(Object.keys(m).sort().join(","), "at,t,what");
  });

  s.test("the clock tells every open app once a minute on a Sunday 07:00-14:00 London, and not otherwise", (a) => {
    a.ok(mod.clockPokeDue(new Date("2026-12-06T07:00:00Z")));
    a.ok(mod.clockPokeDue(new Date("2026-12-06T13:59:00Z")));
    a.not(mod.clockPokeDue(new Date("2026-12-06T14:00:00Z")));
    a.not(mod.clockPokeDue(new Date("2026-12-06T06:59:00Z")));
    a.not(mod.clockPokeDue(new Date("2026-12-05T10:00:00Z")));
    /* Summer time: 07:00 London is 06:00 UTC. */
    a.ok(mod.clockPokeDue(new Date("2026-06-07T06:00:00Z")));
  });

  s.test("the binding and its migration are in wrangler.toml", (a) => {
    const t = readFileSync(join(root, "wrangler.toml"), "utf8");
    a.ok(/\[\[durable_objects\.bindings\]\]\s*\nname = "HUB"\s*\nclass_name = "Hub"/.test(t));
    a.ok(/new_sqlite_classes = \["Hub"\]/.test(t));
  });

  s.test("all three apps hold the line and ask again when told", (a) => {
    for (const [f, ask] of [["sunday/index.html", "sharedFetch()"], ["coord/index.html", "refresh()"], ["index.html", "rotaCountsTick()"]]) {
      const src = readFileSync(join(root, f), "utf8");
      a.ok(src.includes('"/?ws=1&app='), f + " opens no line");
      a.ok(/function hubAsk\(\)\{[\s\S]{0,200}/.test(src) && src.slice(src.indexOf("function hubAsk(){"), src.indexOf("function hubAsk(){") + 300).includes(ask), f + " does not ask again");
      a.ok(src.includes("if(document.hidden) hubShut(); else hubOpen();"), f + " keeps the line while out of sight");
    }
  });

  return s;
}
