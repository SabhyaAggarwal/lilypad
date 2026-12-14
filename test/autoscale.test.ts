import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "lilypad-as-"));
const { decide } = await import("../src/autoscale.ts");

const now = 10_000_000_000;
// one sample every 30 s for the last `minutes`, all with value v
const series = (minutes: number, v: number | ((i: number) => number)) =>
  Array.from({ length: minutes * 2 }, (_, i) => ({ x: now - (minutes * 60_000) + i * 30_000 + 30_000, y: typeof v === "function" ? v(i) : v }));
const cur = { cpuMilli: 25, memMiB: 256 };
const base = { cur, now, lastScaledAt: 0, oomKilled: false };

test("memory near the limit scales up with headroom", () => {
  const d = decide({ ...base, cur: { cpuMilli: 100, memMiB: 256 }, cpu: series(5, 5), mem: series(5, 230) })!;
  assert.ok(d.memMiB >= 345, `got ${d.memMiB}`);
  assert.equal(d.cpuMilli, 100);
  assert.match(d.reason, /memory/);
});

test("an OOM kill doubles memory", () => {
  assert.equal(decide({ ...base, oomKilled: true, cpu: [], mem: [] })!.memMiB, 512);
});

test("CPU pinned at its limit doubles CPU", () => {
  const d = decide({ ...base, cur: { cpuMilli: 50, memMiB: 256 }, cpu: series(5, 49), mem: series(5, 100) })!;
  assert.equal(d.cpuMilli, 100);
});

test("a CPU burst near the limit scales up (30 s averages hide bursts)", () => {
  assert.equal(decide({ ...base, cur: { cpuMilli: 100, memMiB: 256 }, cpu: series(5, (i) => (i === 3 ? 80 : 2)), mem: series(5, 120) })!.cpuMilli, 200);
});

test("light CPU use doesn't scale up", () => {
  assert.equal(decide({ ...base, cur: { cpuMilli: 100, memMiB: 256 }, cpu: series(5, (i) => (i === 3 ? 40 : 2)), mem: series(5, 120) }), null);
});

test("30 calm minutes scale down, but never below the floor", () => {
  const d = decide({ ...base, cur: { cpuMilli: 100, memMiB: 512 }, cpu: series(31, 3), mem: series(31, 60) })!;
  assert.equal(d.memMiB, 128); // 60*1.6 = 96 -> floor 128
  assert.equal(d.cpuMilli, 50); // 3*2 = 6 -> floor 50
});

test("no scale-down without 30 minutes of data or within the cooldown", () => {
  assert.equal(decide({ ...base, cur: { cpuMilli: 100, memMiB: 512 }, cpu: series(10, 3), mem: series(10, 60) }), null);
  assert.equal(decide({ ...base, cur: { cpuMilli: 100, memMiB: 512 }, cpu: series(31, 3), mem: series(31, 60), lastScaledAt: now - 10 * 60_000 }), null);
});

test("samples from before the last resize are ignored", () => {
  // was pinned at 25m, but we already doubled to 50m two minutes ago
  assert.equal(decide({ ...base, cur: { cpuMilli: 100, memMiB: 256 }, cpu: series(5, 49), mem: series(5, 100), lastScaledAt: now - 2 * 60_000 }), null);
});

test("ceilings hold", () => {
  const d = decide({ ...base, cur: { cpuMilli: 400, memMiB: 900 }, cpu: series(5, 399), mem: series(5, 890) })!;
  assert.equal(d.cpuMilli, 500);
  assert.equal(d.memMiB, 1024);
});

test("steady, comfortable usage changes nothing", () => {
  assert.equal(decide({ ...base, cur: { cpuMilli: 100, memMiB: 256 }, cpu: series(31, 40), mem: series(31, 150) }), null);
});
