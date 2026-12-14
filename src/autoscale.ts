// Vertical autoscaling for previews. Orchard makes a deployment's reservation
// its hard limit too, so a preview near its limit gets more (memory before it's
// OOM-killed, CPU before it's throttled), and one that stays well under it is
// stepped down so idle previews hold as little as possible.
import { config } from "./config.ts";
import { audit, kvGet, kvSet, listPreviews } from "./db.ts";
import { orchard } from "./orchard.ts";

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

export const bounds = {
  memMinMiB: Number(process.env.SCALE_MEM_MIN_MIB ?? 128),
  memMaxMiB: Number(process.env.SCALE_MEM_MAX_MIB ?? 1024),
  // Page renders are bursty and 30 s averages hide the bursts, so keep a floor
  // that serves a page without throttling.
  cpuMin: Number(process.env.SCALE_CPU_MIN_MILLI ?? 50),
  cpuMax: Number(process.env.SCALE_CPU_MAX_MILLI ?? 500),
};

const UP_WINDOW = 5 * 60_000; // look at the last 5 minutes to scale up
const DOWN_WINDOW = 30 * 60_000; // need 30 calm minutes to scale down
const DOWN_COOLDOWN = 30 * 60_000; // and no resize in the last 30 minutes

type Point = { x: number; y: number };
export type Current = { cpuMilli: number; memMiB: number };
export type Decision = { cpuMilli: number; memMiB: number; reason: string } | null;

const roundUp = (v: number, step: number) => Math.ceil(v / step) * step;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const inWindow = (pts: Point[], now: number, ms: number, after = 0) => pts.filter((p) => p.x >= now - ms && p.x > after && Number.isFinite(p.y));
const max = (pts: Point[]) => pts.reduce((m, p) => Math.max(m, p.y), 0);

export function decide(o: { cur: Current; cpu: Point[]; mem: Point[]; now: number; lastScaledAt: number; oomKilled: boolean }): Decision {
  const { cur, now } = o;
  const fresh = o.lastScaledAt + 60_000; // samples from the old size don't count
  let cpu = cur.cpuMilli;
  let mem = cur.memMiB;
  const why: string[] = [];

  // ---- scale up (no cooldown: running out is worse than a restart) ----
  if (o.oomKilled) {
    mem = roundUp(mem * 2, 32);
    why.push("memory: killed for running out");
  }
  const memRecent = inWindow(o.mem, now, UP_WINDOW, fresh);
  const memPeak = max(memRecent);
  if (!o.oomKilled && memPeak > 0.8 * cur.memMiB) {
    mem = Math.max(mem + 64, roundUp(memPeak * 1.5, 32));
    why.push(`memory: peak ${Math.round(memPeak)} MiB of ${cur.memMiB}`);
  }
  const cpuRecent = inWindow(o.cpu, now, UP_WINDOW, fresh);
  // 30 s averages hide short bursts, so any sample near the limit (or a busy
  // average) means requests are being throttled.
  const cpuAvg = cpuRecent.reduce((t, p) => t + p.y, 0) / Math.max(cpuRecent.length, 1);
  if (cpuRecent.length >= 1 && (max(cpuRecent) >= 0.75 * cur.cpuMilli || cpuAvg >= 0.5 * cur.cpuMilli)) {
    cpu = cur.cpuMilli * 2;
    why.push(`cpu: at its ${cur.cpuMilli}m limit`);
  }

  // ---- scale down (only after a calm, well-observed stretch) ----
  if (!why.length && now - o.lastScaledAt >= DOWN_COOLDOWN) {
    const memCalm = inWindow(o.mem, now, DOWN_WINDOW, fresh);
    const cpuCalm = inWindow(o.cpu, now, DOWN_WINDOW, fresh);
    const enough = (pts: Point[]) => pts.length >= 30 && now - pts[0].x >= DOWN_WINDOW - 2 * 60_000;
    if (enough(memCalm)) {
      const peak = max(memCalm);
      if (peak < 0.4 * cur.memMiB) {
        mem = roundUp(peak * 1.6, 32);
        why.push(`memory: peak ${Math.round(peak)} MiB of ${cur.memMiB} for 30 min`);
      }
    }
    if (enough(cpuCalm)) {
      const peak = max(cpuCalm);
      if (peak < 0.3 * cur.cpuMilli) {
        cpu = roundUp(Math.max(peak * 2, 1), 5);
        why.push(`cpu: peak ${Math.round(peak)}m of ${cur.cpuMilli}m for 30 min`);
      }
    }
  }

  cpu = clamp(cpu, bounds.cpuMin, bounds.cpuMax);
  mem = clamp(mem, bounds.memMinMiB, bounds.memMaxMiB);
  if (cpu === cur.cpuMilli && mem === cur.memMiB) return null;
  return { cpuMilli: cpu, memMiB: mem, reason: why.join("; ") };
}

export async function autoscale() {
  for (const p of listPreviews(["ready", "building", "waking"])) {
    if (!p.deploymentId) continue;
    try {
      const d = await orchard("GET", `/deployments/${p.deploymentId}`);
      if (d.status !== "running" || d.stopped) continue;
      const cur: Current = {
        cpuMilli: Number(d.cpuRequestMilli ?? config.previewCpuMilli),
        memMiB: Math.round(Number(d.memoryRequestBytes ?? config.previewMemoryMiB * 1048576) / 1048576),
      };
      const pods: any[] = d.pods ?? [];
      const restarts = pods.reduce((n, x) => n + Number(x.restartCount ?? 0), 0);
      const seenKey = `restarts:${p.deploymentId}`;
      const prevRestarts = Number(kvGet(seenKey) ?? restarts);
      kvSet(seenKey, String(restarts));
      const oomKilled = restarts > prevRestarts && pods.some((x) => /oom/i.test(String(x.lastTerminationReason ?? "")));

      const m = await orchard<{ data?: { cpu?: Point[]; mem?: Point[] } }>("GET", `/deployments/${p.deploymentId}/metrics`);
      const scaledKey = `scaled_at:${p.deploymentId}`;
      const decision = decide({
        cur,
        cpu: m.data?.cpu ?? [],
        mem: m.data?.mem ?? [],
        now: Date.now(),
        lastScaledAt: Number(kvGet(scaledKey) ?? 0),
        oomKilled,
      });
      if (!decision) continue;
      await orchard("PATCH", `/deployments/${p.deploymentId}/resources`, {
        cpuRequestMilli: decision.cpuMilli,
        memoryRequestBytes: decision.memMiB * 1048576,
      });
      kvSet(scaledKey, String(Date.now()));
      audit("preview resized", p.key, `${cur.cpuMilli}m/${cur.memMiB}MiB -> ${decision.cpuMilli}m/${decision.memMiB}MiB (${decision.reason})`);
    } catch (e) {
      // Usually the project quota: the preview keeps its current size.
      log("autoscale failed", p.key, (e as Error).message.slice(0, 200));
    }
  }
}
