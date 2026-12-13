#!/usr/bin/env node
// Runs every browser suite in this directory and summarises. Exit 1 on any failure.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITES = ["sessions", "security", "sharing", "recurrence", "fatigue", "commercial"];
const selected = process.argv.slice(2).length ? process.argv.slice(2) : SUITES;
const results = {};
for (const name of selected) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [join(HERE, `${name}.mjs`)], { encoding: "utf8", env: process.env });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  results[name] = { code: r.status, ok: (out.match(/\[OK\]/g) ?? []).length, fail: (out.match(/\[FAIL\]/g) ?? []).length, secs: (Date.now() - started) / 1000 };
  console.log(`== ${name}: ${r.status === 0 ? "PASS" : "FAIL"} (${results[name].ok} ok, ${results[name].fail} failed, ${results[name].secs.toFixed(0)}s)`);
  if (r.status !== 0) console.log(out.slice(-4000));
}
const bad = Object.entries(results).filter(([, r]) => r.code !== 0).map(([n]) => n);
console.log();
console.log(`${Object.keys(results).length - bad.length}/${Object.keys(results).length} suites passed, ${Object.values(results).reduce((a, r) => a + r.ok, 0)} checks ok${bad.length ? `, FAILED: ${bad.join(", ")}` : ""}`);
process.exit(bad.length ? 1 : 0);
