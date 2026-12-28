/* THE GRID, ON EVERY RUN. 28 December 2026, audit PR 1-304.

   Asim: "My goal is about anytime, anywhere, any route, any setting." Every
   change, at every point of the day, on every kind of day, both routes or
   North called off: answered, sent once, nobody told twice, told or
   refused, a cover request reaches a coordinator. See tests/grid/grid.mjs.
   The five days run side by side, one process each. */

import { join } from "node:path";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Suite } from "../lib/t.mjs";

export default async function (root) {
  const s = new Suite("the grid: every change x every moment x every kind of day");
  const dir = mkdtempSync(join(tmpdir(), "grid-"));
  const days = ["sun", "split", "night", "day", "journey"];
  const runs = await Promise.all(days.map((d) => new Promise((done) => {
    const out = join(dir, d + ".json");
    const p = spawn(process.execPath, [join(root, "tests", "grid", "grid.mjs"), d],
                    { env: Object.assign({}, process.env, { GRID_OUT: out, TZ: "Europe/London" }), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (b) => { err += b; });
    p.on("close", (code) => {
      let cells = null;
      try { cells = JSON.parse(readFileSync(out, "utf8")); } catch (e) {}
      done({ day: d, code, err, cells });
    });
  })));
  for (const r of runs) {
    s.test("grid " + r.day + ": ran", (a) => {
      a.ok(r.code === 0 && Array.isArray(r.cells) && r.cells.length > 50, "exit " + r.code + " " + r.err.split("\n").filter((l) => !/Experimental|trace-warnings/.test(l)).join(" ").slice(0, 400));
    });
    if (!r.cells) continue;
    for (const k of ["A", "B", "C", "D", "E"]) {
      s.test("grid " + r.day + ": check " + k + " holds in every cell", (a) => {
        const bad = r.cells.filter((c) => !c[k]).map((c) => c.day + (c.off ? "/N-off" : "") + " " + c.phase + " " + c.action +
          (k === "A" ? " (" + c.error.slice(0, 80) + ")" : k === "C" ? " (" + c.twice.join(" / ").slice(0, 120) + ")" : ""));
        a.eq(bad.length, 0, bad.join("; "));
      });
    }
  }
  return s;
}
