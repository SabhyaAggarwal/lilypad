import { appJwt, gh } from "./github.ts";
import { kvGet, kvSet } from "./db.ts";

// GitHub doesn't retry failed webhook deliveries. While this service restarts
// (deploys) events are lost, so ask GitHub to resend recent failures.
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

type Delivery = { id: string; guid: string; delivered_at: string; redelivery: boolean; status_code: number; event: string; action: string | null };

export async function redeliverFailed(windowMinutes = 60): Promise<number> {
  const jwt = await appJwt();
  // Delivery ids exceed Number.MAX_SAFE_INTEGER; keep them as strings.
  const res = await fetch("https://api.github.com/app/hook/deliveries?per_page=100", {
    headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "redeliver" },
  });
  if (!res.ok) throw new Error(`list deliveries -> ${res.status}`);
  const list = JSON.parse((await res.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"')) as Delivery[];
  const since = Date.now() - windowMinutes * 60_000;
  const done = new Set<string>(JSON.parse(kvGet("redelivered_guids") ?? "[]"));
  // A guid is fine if any attempt (original or redelivery) succeeded.
  const ok = new Set(list.filter((d) => d.status_code >= 200 && d.status_code < 300).map((d) => d.guid));
  let count = 0;
  for (const d of list) {
    if (Date.parse(d.delivered_at) < since || ok.has(d.guid) || done.has(d.guid) || d.redelivery) continue;
    try {
      await gh(jwt, "POST", `/app/hook/deliveries/${d.id}/attempts`);
      done.add(d.guid);
      count++;
      log("redelivered", d.event, d.action ?? "", d.guid, `(was ${d.status_code})`);
    } catch (e) {
      log("redeliver failed", d.guid, (e as Error).message);
    }
  }
  kvSet("redelivered_guids", JSON.stringify([...done].slice(-500)));
  return count;
}
