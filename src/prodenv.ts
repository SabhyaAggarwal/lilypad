import { config } from "./config.ts";
import { OrchardError } from "./orchard.ts";

export type EnvVar = { key: string; value: string; secret: boolean };

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;

async function prod<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(config.orchardApi + path, {
    method,
    headers: {
      Authorization: `Bearer ${config.prodOrchardToken}`,
      Accept: "application/json",
      "User-Agent": "lilypad",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new OrchardError(res.status, `${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const items = (r: any): any[] => (Array.isArray(r) ? r : r?.items ?? r?.deployments ?? r?.pods ?? []);
const repoUrl = (repo: string) => `https://github.com/${repo}`.toLowerCase();

async function productionDeployment(repo: string): Promise<any | null> {
  const want = repoUrl(repo);
  const all = [];
  for (let page = 0, cursor: string | undefined; page < 20; page++) {
    const r = await prod("GET", `/deployments?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    all.push(...items(r));
    cursor = r?.nextCursor;
    if (!cursor) break;
  }
  const matches = all.filter(
    (d) => String(d.githubRepo ?? "").toLowerCase().replace(/\.git$/, "") === want && d.project?.id !== config.previewProjectId,
  );
  return matches.find((d) => ["main", "master"].includes(d.githubBranch)) ?? matches[0] ?? null;
}

async function readSecrets(deploymentId: string, namespace: string, keys: string[]): Promise<Record<string, string>> {
  if (!keys.length) return {};
  const pod = items(await prod("GET", `/deployments/${deploymentId}/pods`)).find((p) => p.phase === "Running" && (p.status === "ready" || p.ready === true));
  if (!pod?.name) throw new Error("no running production pod to read secrets from");
  const script = keys.map((k) => `printf '%s=' ${k}; printenv ${k} | base64 | tr -d '\\n'; echo`).join("; ");
  const r = await prod("POST", `/pods/${encodeURIComponent(pod.name)}/exec`, { namespace: pod.namespace ?? namespace, command: script, timeoutMs: 15000 });
  const out: Record<string, string> = {};
  for (const line of String(r?.stdout ?? "").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0 && keys.includes(line.slice(0, i))) out[line.slice(0, i)] = Buffer.from(line.slice(i + 1), "base64").toString("utf8");
  }
  return out;
}

/** Every env var of the repo's production deployment, with per-repo overrides applied on top. */
export async function productionEnv(repo: string): Promise<{ env: EnvVar[]; source: string | null; missing: string[] }> {
  const overrides = config.previewEnvOverrides[repo.toLowerCase()] ?? {};
  const env = new Map<string, EnvVar>();
  let source: string | null = null;
  const missing: string[] = [];
  if (config.prodOrchardToken) {
    try {
      const d = await productionDeployment(repo);
      if (d) {
        source = d.id;
        const full = await prod("GET", `/deployments/${d.id}`);
        const vars = (full?.envVars ?? []).filter((v) => KEY.test(v.key));
        const needed = vars.filter((v) => v.secret && !(v.key in overrides)).map((v) => v.key);
        const secrets = await readSecrets(d.id, full?.namespace ?? "", needed).catch((e) => {
          log("production secrets unreadable", repo, (e as Error).message);
          return {} as Record<string, string>;
        });
        for (const v of vars) {
          const value = v.secret ? secrets[v.key] : v.value;
          if (typeof value === "string") env.set(v.key, { key: v.key, value, secret: Boolean(v.secret) });
          else if (!(v.key in overrides)) missing.push(v.key);
        }
      }
    } catch (e) {
      log("production env unavailable", repo, (e as Error).message);
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (KEY.test(k) && typeof v === "string") env.set(k, { key: k, value: v, secret: true });
  }
  return { env: [...env.values()], source, missing };
}
