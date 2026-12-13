#!/usr/bin/env python3
"""Runs every API suite in this directory and summarises. Exit 1 on any failure."""
import os, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
SUITES = ["security", "sessions", "sharing", "recurrence", "fatigue", "preferences", "commercial", "ops"]
selected = sys.argv[1:] or SUITES
results = {}
for name in selected:
    started = time.time()
    proc = subprocess.run([sys.executable, os.path.join(HERE, f"{name}.py")], cwd=HERE, capture_output=True, text=True, env={**os.environ, "PYTHONPATH": HERE})
    out = proc.stdout + proc.stderr
    oks = out.count("[OK]")
    fails = out.count("[FAIL]")
    results[name] = (proc.returncode, oks, fails, time.time() - started)
    status = "PASS" if proc.returncode == 0 else "FAIL"
    print(f"== {name}: {status} ({oks} ok, {fails} failed, {results[name][3]:.0f}s)")
    if proc.returncode != 0:
        print(out[-4000:])
print()
bad = [n for n, r in results.items() if r[0] != 0]
total_ok = sum(r[1] for r in results.values())
print(f"{len(results) - len(bad)}/{len(results)} suites passed, {total_ok} checks ok" + (f", FAILED: {', '.join(bad)}" if bad else ""))
sys.exit(1 if bad else 0)
