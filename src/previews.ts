import { createHash } from "node:crypto";
import { config } from "./config.ts";
import { audit, getCredentials, getPreview, lastActive, listPreviews, now, previewKey, savePreview, touch, type Preview } from "./db.ts";
import { gh, GitHubError, serviceToken } from "./github.ts";
import { productionEnv } from "./prodenv.ts";
import { currentToken, orchard, OrchardError, RENEW_COMMAND, tokenDaysLeft } from "./orchard.ts";

const NOT_CONNECTED = "Lilypad isn't connected to Orchard yet. It will retry by itself once it is.";

export const MARKER = "<!-- lilypad:preview -->";
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// "{pr}-{owner}-{repo}.preview.sabhya.me", kept to one valid DNS label.
export function previewHost(repo: string, number: number): string {
  const raw = `${number}-${repo.replace("/", "-")}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const label = raw.length <= 63 ? raw : `${raw.slice(0, 54).replace(/-$/, "")}-${createHash("sha1").update(raw).digest("hex").slice(0, 8)}`;
  return `${label}.${config.previewDomain}`;
}

// Orchard deployment name: short, unique, DNS-safe.
export function deploymentName(repo: string, number: number): string {
  const base = `pr${number}-${repo.split("/")[1]}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-");
  const hash = createHash("sha1").update(repo.toLowerCase()).digest("hex").slice(0, 6);
  return `${base.slice(0, 40).replace(/-$/, "")}-${hash}`;
}

export type RepoPreviewConfig = {
  disabled?: boolean;
  buildType?: "railpack" | "dockerfile";
  dockerfilePath?: string;
  rootDirectory?: string;
  port?: number;
  buildCommand?: string;
  installCommand?: string;
  startCommand?: string;
  outputDirectory?: string;
  env?: Record<string, string>;
};

// Optional .github/preview.json on the PR's head commit overrides detection.
// It is public repo content, so env values from it must not be secrets.
async function repoConfig(token: string, repo: string, sha: string): Promise<RepoPreviewConfig | null> {
  try {
    const f = await gh<{ content: string }>(token, "GET", `/repos/${repo}/contents/.github/preview.json?ref=${sha}`);
    const parsed = JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as RepoPreviewConfig) : null;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    if (e instanceof SyntaxError) throw new Error(".github/preview.json is not valid JSON");
    throw e;
  }
}

const str = (v: unknown, max = 300) => (typeof v === "string" && v.length <= max ? v : undefined);

async function buildSettings(token: string, repo: string, sha: string) {
  const cfg = await repoConfig(token, repo, sha);
  if (cfg?.disabled) return { disabled: true as const };
  const d = await detectFromRepo(token, repo, sha, cfg?.rootDirectory);
  const prod = await productionEnv(repo);
  const env: { key: string; value: string; secret?: boolean }[] = [...prod.env];
  for (const e of d.env ?? []) if (!env.some((x) => x.key === e.key)) env.push({ key: e.key, value: e.value });
  for (const [k, v] of Object.entries(cfg?.env ?? {})) {
    if (/^[A-Z_][A-Z0-9_]{0,100}$/.test(k) && typeof v === "string" && v.length < 2000) {
      const i = env.findIndex((x) => x.key === k);
      if (i >= 0) env[i] = { key: k, value: v };
      else env.push({ key: k, value: v });
    }
  }
  const port = Number.isInteger(cfg?.port) ? cfg!.port! : d.ports?.[0] ?? 3000;
  if (!env.some((e) => e.key === "PORT")) env.push({ key: "PORT", value: String(port) });
  const buildType = cfg?.buildType === "dockerfile" || cfg?.buildType === "railpack" ? cfg.buildType : d.buildType ?? "railpack";
  return {
    disabled: false as const,
    port,
    body: {
      buildType,
      ...(buildType === "dockerfile" ? { dockerfilePath: str(cfg?.dockerfilePath) ?? d.dockerfilePath ?? "Dockerfile", buildFromRoot: true } : {}),
      rootDirectory: str(cfg?.rootDirectory) ?? d.rootDirectory ?? null,
      buildCommand: str(cfg?.buildCommand) ?? d.buildCommand ?? null,
      installCommand: str(cfg?.installCommand) ?? d.installCommand ?? null,
      startCommand: str(cfg?.startCommand) ?? d.startCommand ?? null,
      outputDirectory: str(cfg?.outputDirectory) ?? d.outputDirectory ?? null,
      env: env.map((e) => ({ ...e, secret: Boolean(e.secret) })),
    },
    missing: prod.missing,
  };
}

// Orchard's own detection is an account route our project token can't use, so
// look at the repo: a Dockerfile means a Dockerfile build (port from EXPOSE),
// anything else goes to Railpack, which detects the framework when it builds.
type Detected = { buildType?: "railpack" | "dockerfile"; dockerfilePath?: string; rootDirectory?: string | null; ports?: number[]; env?: { key: string; value: string }[]; buildCommand?: null; installCommand?: null; startCommand?: null; outputDirectory?: null };
async function detectFromRepo(token: string, repo: string, sha: string, rootDirectory?: string): Promise<Detected> {
  const dir = rootDirectory ? rootDirectory.replace(/^\/+|\/+$/g, "") + "/" : "";
  const read = async (path: string) => {
    try {
      const f = await gh<{ content: string }>(token, "GET", `/repos/${repo}/contents/${dir}${path}?ref=${sha}`);
      return Buffer.from(f.content, "base64").toString("utf8");
    } catch {
      return null;
    }
  };
  const dockerfile = await read("Dockerfile");
  if (dockerfile) {
    const port = Number(dockerfile.match(/^\s*EXPOSE\s+(\d+)/im)?.[1] ?? 8080);
    return { buildType: "dockerfile", dockerfilePath: `${dir}Dockerfile`, rootDirectory: null, ports: [port] };
  }
  const pkg = await read("package.json");
  let port = 3000;
  if (pkg) {
    try {
      const deps = { ...JSON.parse(pkg).dependencies, ...JSON.parse(pkg).devDependencies };
      if (deps.vite && !deps.next) port = 4173;
    } catch {}
  }
  return { buildType: "railpack", rootDirectory: rootDirectory ?? null, ports: [port] };
}

function tokenWarning(): string {
  const days = tokenDaysLeft();
  if (days === null || days > 14) return "";
  return `\n\n> [!WARNING]\n> Lilypad's Orchard token expires in about ${Math.max(days, 0)} day(s). The repo owner can renew it with:\n> \`${RENEW_COMMAND}\``;
}

// ---------- PR comment ----------
async function upsertComment(token: string, repo: string, number: number, body: string) {
  const bot = `${getCredentials()?.slug}[bot]`;
  const full = `${body}${tokenWarning()}\n${MARKER}`;
  for (let page = 1; page <= 10; page++) {
    const list: any[] = await gh(token, "GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    const mine = list.find((c) => c.user?.login === bot && String(c.body).includes(MARKER));
    if (mine) {
      if (mine.body !== full) await gh(token, "PATCH", `/repos/${repo}/issues/comments/${mine.id}`, { body: full });
      return;
    }
    if (list.length < 100) break;
  }
  await gh(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body: full });
}

export const wakeUrl = (host: string) => `${config.publicUrl}/p/${host}`;

function commentBody(p: Preview, extra?: string): string {
  const url = p.status === "ready" || p.status === "sleeping" || p.status === "waking" ? wakeUrl(p.host) : `https://${p.host}`;
  const sha = p.headSha.slice(0, 7);
  const logs = p.deploymentId ? `${config.orchardDashboard}/deployments/${p.deploymentId}` : null;
  const row = (status: string) =>
    `| Status | Commit | Preview | Updated |\n|---|---|---|---|\n| ${status} | \`${sha}\` | ${p.status === "removed" ? `~~${url}~~` : `[${p.host}](${url})`} | ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC |`;
  switch (p.status) {
    case "building":
      return `### 🪷 ${config.appName} preview\n\n${row("🔨 Building")}\n\nThe preview URL will start working when the build finishes.${extra ? `\n\n${extra}` : ""}`;
    case "ready":
    case "waking":
      return `### 🪷 ${config.appName} preview\n\n${row("✅ Ready")}\n\n**[Open the preview →](${url})**\n\nIt's rebuilt on every push and removed when this PR is closed or merged. To save resources it sleeps after ${config.sleepAfterMinutes} minutes without visits; this link wakes it up in a few seconds.`;
    case "sleeping":
      return `### 🪷 ${config.appName} preview\n\n${row("💤 Sleeping")}\n\n**[Wake and open the preview →](${url})**\n\nIt went to sleep after ${config.sleepAfterMinutes} minutes without visits and takes a few seconds to wake up.`;
    case "failed":
      return `### 🪷 ${config.appName} preview\n\n${row("❌ Failed")}\n\n${p.detail ?? "The build failed."}${logs ? ` Build logs are in Orchard (repo owners only).` : ""} Push a fix to try again.`;
    case "removed":
      return `### 🪷 ${config.appName} preview\n\n${row("🧹 Removed")}\n\n${extra ?? "This PR was closed, so its preview was taken down."}`;
  }
}

// ---------- GitHub deployments (the "View deployment" button) ----------
async function ghDeploymentStart(token: string, p: Preview): Promise<number | null> {
  try {
    const d = await gh(token, "POST", `/repos/${p.repo}/deployments`, {
      ref: p.headSha,
      environment: `preview/pr-${p.number}`,
      transient_environment: true,
      production_environment: false,
      auto_merge: false,
      required_contexts: [],
      description: `${config.appName} preview for #${p.number}`,
    });
    await ghDeploymentStatus(token, p.repo, d.id, "in_progress", p);
    return d.id;
  } catch (e) {
    log("github deployment failed", p.repo, (e as Error).message);
    return null;
  }
}

/** Points an existing preview at the build type detected for this commit, with the cache on. */
async function syncBuildConfig(deploymentId: string, body: { buildType: string; dockerfilePath?: string; buildFromRoot?: boolean; rootDirectory?: string | null }) {
  try {
    const d = await orchard("GET", `/deployments/${deploymentId}`);
    const want = body.buildType === "dockerfile"
      ? { buildType: "dockerfile", dockerfilePath: body.dockerfilePath ?? "Dockerfile", buildFromRoot: true }
      : { buildType: "railpack", rootDirectory: body.rootDirectory ?? null };
    const changed = d?.buildType !== want.buildType || (want.buildType === "dockerfile" && d?.dockerfilePath !== want.dockerfilePath);
    if (changed || !d?.persistentBuildCache) {
      await orchard("PUT", `/deployments/${deploymentId}/build-config`, { ...(changed ? want : {}), persistentBuildCache: true });
      if (changed) log("preview build type", deploymentId, `${d?.buildType} -> ${want.buildType}`);
    }
  } catch (e) {
    log("build config sync failed", deploymentId, (e as Error).message);
  }
}

/** Turns on Orchard's shared build cache for a preview. True if it was off. */
async function useBuildCache(deploymentId: string): Promise<boolean> {
  try {
    const d = await orchard("GET", `/deployments/${deploymentId}`);
    if (d?.persistentBuildCache) return false;
    await orchard("PUT", `/deployments/${deploymentId}/build-config`, { persistentBuildCache: true });
    return true;
  } catch (e) {
    log("build cache not enabled", deploymentId, (e as Error).message);
    return false;
  }
}

async function ghDeploymentStatus(token: string, repo: string, id: number | null, state: string, p: Preview) {
  if (!id) return;
  try {
    await gh(token, "POST", `/repos/${repo}/deployments/${id}/statuses`, {
      state,
      environment_url: state === "success" ? `https://${p.host}` : undefined,
      log_url: p.deploymentId ? `${config.orchardDashboard}/deployments/${p.deploymentId}` : undefined,
      auto_inactive: true,
    });
  } catch (e) {
    log("github deployment status failed", repo, (e as Error).message);
  }
}

// ---------- lifecycle ----------
export async function upsertPreview(repo: string, installationId: number, pr: any, action: string): Promise<string> {
  const token = await serviceToken(installationId);
  const number: number = pr.number;
  const sameRepo = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
  if (!sameRepo) {
    // Fork code would run on our server with nobody vouching for it.
    if (action === "opened") {
      await upsertComment(token, repo, number, `### 🪷 ${config.appName} preview\n\nPreviews are only built for branches in this repository, not forks.`);
    }
    return "fork: skipped";
  }
  const existing = getPreview(repo, number);
  if (existing && existing.headSha === pr.head.sha && existing.status !== "removed" && existing.status !== "failed" && action !== "reopened") {
    return "already building/built this commit";
  }
  const settings = await buildSettings(token, repo, pr.head.sha);
  if (settings.disabled) return "disabled by .github/preview.json";

  if (!existing?.deploymentId || existing.status === "removed") {
    const owner = repo.split("/")[0].toLowerCase();
    const mine = listPreviews(["building", "ready", "failed", "sleeping", "waking"]).filter((p) => p.deploymentId && p.repo.split("/")[0] === owner);
    if (mine.length >= config.maxPreviewsPerAccount) {
      await upsertComment(token, repo, number, `### 🪷 ${config.appName} preview\n\nSkipped: this account already has ${config.maxPreviewsPerAccount} live previews (${mine.map((p) => `${p.repo}#${p.number}`).join(", ")}). Close one of those PRs, then push to this one.`);
      audit("account preview limit reached", previewKey(repo, number));
      return "account limit reached";
    }
    const active = listPreviews(["building", "ready", "failed"]).filter((p) => p.deploymentId).length;
    if (active >= config.maxPreviews) {
      await upsertComment(token, repo, number, `### 🪷 ${config.appName} preview\n\nSkipped: ${config.maxPreviews} previews are already running. One will free up when another PR closes.`);
      audit("preview limit reached", previewKey(repo, number));
      return "limit reached";
    }
  }

  const p: Preview = {
    key: previewKey(repo, number),
    repo: repo.toLowerCase(),
    number,
    installationId,
    branch: pr.head.ref,
    headSha: pr.head.sha,
    host: previewHost(repo, number),
    deploymentId: existing?.status === "removed" ? null : existing?.deploymentId ?? null,
    ingressId: existing?.status === "removed" ? null : existing?.ingressId ?? null,
    ghDeploymentId: null,
    status: "building",
    detail: null,
    buildRequestedAt: now(),
    createdAt: existing?.createdAt ?? now(),
    updatedAt: now(),
  };

  if (!currentToken() || !config.previewProjectId) {
    p.status = "failed";
    p.detail = NOT_CONNECTED;
    savePreview(p);
    await upsertComment(token, repo, number, commentBody(p));
    return "not connected";
  }
  try {
    if (!p.deploymentId) {
      const dep = await orchard("POST", `/projects/${config.previewProjectId}/deployments/from-github`, {
        name: deploymentName(repo, number),
        githubRepo: repo,
        branch: p.branch,
        port: settings.port,
        replicas: 1,
        cpuRequestMilli: config.previewCpuMilli,
        memoryRequestBytes: config.previewMemoryMiB * 1024 * 1024,
        ...settings.body,
      });
      p.deploymentId = dep.id;
      savePreview(p);
      // Use Orchard's shared build cache. Without it Railpack downloads the
      // whole toolchain on every build (~2.5 min). Creating the deployment
      // already started a cold build, so restart it with the cache on.
      if (await useBuildCache(p.deploymentId)) {
        await orchard("POST", `/deployments/${p.deploymentId}/cancel`).catch(() => {});
        await orchard("POST", `/deployments/${p.deploymentId}/rebuild`).catch((e) => log("cached rebuild failed", (e as Error).message));
      }
      // We start builds ourselves (one per push), so Orchard shouldn't as well.
      await orchard("POST", `/deployments/${p.deploymentId}/auto-deploy/disable`).catch((e) => log("auto-deploy disable failed", (e as Error).message));
      const ing = await orchard("POST", `/deployments/${p.deploymentId}/ingresses`, { host: p.host, servicePort: settings.port, tlsEnabled: true });
      p.ingressId = ing?.id ?? null;
      audit("preview created", p.key, `${p.host} -> ${p.deploymentId}`);
    } else {
      // Branch may have been renamed; keep the deployment pointed at it, then rebuild.
      if (existing && existing.branch !== p.branch) {
        await orchard("PUT", `/deployments/${p.deploymentId}/github-repo`, { repoUrl: repo, branch: p.branch }).catch(() => {});
      }
      if (existing?.status === "sleeping") await orchard("POST", `/deployments/${p.deploymentId}/start`).catch(() => {});
      // Re-detect every push: a PR can add or drop a Dockerfile after its
      // preview was created.
      await syncBuildConfig(p.deploymentId, settings.body);
      await orchard("PUT", `/deployments/${p.deploymentId}/env`, { env: settings.body.env }).catch((e) => log("preview env sync failed", (e as Error).message));
      await orchard("POST", `/deployments/${p.deploymentId}/rebuild`);
      audit("preview rebuild", p.key, p.headSha.slice(0, 7));
    }
  } catch (e) {
    p.status = "failed";
    p.detail = e instanceof OrchardError ? `Orchard refused the deployment (${e.status}).` : `Couldn't start the build: ${(e as Error).message.slice(0, 200)}`;
    savePreview(p);
    await upsertComment(token, repo, number, commentBody(p));
    log("preview start failed", p.key, (e as Error).message);
    return "failed to start";
  }
  // The previous commit's GitHub deployment is superseded; don't leave it "in progress".
  if (existing?.ghDeploymentId) await ghDeploymentStatus(token, repo, existing.ghDeploymentId, "inactive", p);
  p.ghDeploymentId = await ghDeploymentStart(token, p);
  savePreview(p);
  touch(p.key);
  await upsertComment(token, repo, number, commentBody(p));
  return "building";
}

export async function removePreview(repo: string, number: number, reason: string): Promise<string> {
  const p = getPreview(repo, number);
  if (!p || p.status === "removed") return "nothing to remove";
  if (p.deploymentId) {
    try {
      await orchard("DELETE", `/deployments/${p.deploymentId}`);
    } catch (e) {
      if (!(e instanceof OrchardError && e.status === 404)) {
        log("preview delete failed", p.key, (e as Error).message);
        return "delete failed, will retry";
      }
    }
  }
  p.status = "removed";
  p.detail = reason;
  savePreview(p);
  audit("preview removed", p.key, reason);
  try {
    const token = await serviceToken(p.installationId);
    // Every deployment this PR ever had, including builds a later push replaced.
    const env = encodeURIComponent(`preview/pr-${p.number}`);
    const all = ((await gh(token, "GET", `/repos/${p.repo}/deployments?environment=${env}&per_page=100`).catch(() => [])) ?? []) as { id: number }[];
    const ids = new Set([p.ghDeploymentId, ...all.map((d) => d.id)].filter(Boolean));
    for (const id of ids) await ghDeploymentStatus(token, p.repo, id as number, "inactive", p).catch(() => {});
    await upsertComment(token, p.repo, p.number, commentBody(p, reason));
  } catch (e) {
    log("removal comment failed", (e as Error).message);
  }
  return "removed";
}

// ---------- background checks ----------
async function urlResponds(host: string): Promise<boolean> {
  try {
    const res = await fetch(`https://${host}/`, { redirect: "manual", signal: AbortSignal.timeout(8000) });
    // Any answer from the app counts (even its own 404); gateway errors mean it isn't up yet.
    return ![502, 503, 504].includes(res.status);
  } catch {
    return false;
  }
}

export async function checkBuilding() {
  for (const p of listPreviews(["building"])) {
    if (!p.deploymentId) continue;
    try {
      const d = await orchard("GET", `/deployments/${p.deploymentId}`);
      const token = await serviceToken(p.installationId);
      const timedOut = now() - p.buildRequestedAt > config.buildTimeoutMinutes * 60;
      if (d.buildStatus === "failed" || timedOut) {
        p.status = "failed";
        p.detail = timedOut ? `The build didn't finish within ${config.buildTimeoutMinutes} minutes.` : `The build failed${d.buildError ? `: \`${String(d.buildError).slice(0, 200).replace(/`/g, "'")}\`` : "."}`;
        savePreview(p);
        await ghDeploymentStatus(token, p.repo, p.ghDeploymentId, "failure", p);
        await upsertComment(token, p.repo, p.number, commentBody(p));
        audit("preview failed", p.key, p.detail);
        continue;
      }
      const startedAfterRequest = d.buildStepTimestamps?.__start ? d.buildStepTimestamps.__start / 1000 >= p.buildRequestedAt - 30 : true;
      const built = d.buildStatus === "succeeded" && startedAfterRequest && d.status === "running";
      if (built && (await urlResponds(p.host))) {
        p.status = "ready";
        p.detail = null;
        savePreview(p);
        await ghDeploymentStatus(token, p.repo, p.ghDeploymentId, "success", p);
        await upsertComment(token, p.repo, p.number, commentBody(p));
        audit("preview ready", p.key, p.headSha.slice(0, 7));
      }
    } catch (e) {
      log("check failed", p.key, (e as Error).message);
    }
  }
}

// Remove previews whose PR closed while we weren't listening, and previews
// with no push for PREVIEW_TTL_DAYS.
export async function reconcileClosed() {
  for (const p of listPreviews(["building", "ready", "failed", "sleeping", "waking"])) {
    if (p.deploymentId && now() - p.buildRequestedAt > config.previewTtlDays * 86400) {
      await removePreview(p.repo, p.number, `This preview was removed after ${config.previewTtlDays} days without a push. Push to the PR to bring it back.`);
      continue;
    }
    try {
      const token = await serviceToken(p.installationId);
      const pr = await gh(token, "GET", `/repos/${p.repo}/pulls/${p.number}`);
      if (pr.state === "open" && p.status === "failed" && p.detail === NOT_CONNECTED && currentToken()) {
        await upsertPreview(p.repo, p.installationId, pr, "reopened");
        continue;
      }
      if (pr.state === "closed") await removePreview(p.repo, p.number, pr.merged_at ? "This PR was merged, so its preview was taken down." : "This PR was closed, so its preview was taken down.");
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) await removePreview(p.repo, p.number, "The PR is gone, so its preview was taken down.");
      else log("reconcile failed", p.key, (e as Error).message);
    }
  }
}

export async function handlePullRequest(payload: any): Promise<string> {
  const repo: string = payload.repository.full_name;
  const inst: number = payload.installation.id;
  const pr = payload.pull_request;
  switch (payload.action) {
    case "opened":
    case "reopened":
    case "synchronize":
    case "ready_for_review":
      if (pr.state !== "open") return "not open";
      return upsertPreview(repo, inst, pr, payload.action);
    case "closed":
      return removePreview(repo, pr.number, pr.merged ? "This PR was merged, so its preview was taken down." : "This PR was closed, so its preview was taken down.");
    default:
      return "ignored action";
  }
}

// ---------- sleeping and waking ----------
// Any request in the window (Traefik's request rate for the preview) counts as use.
async function recentlyUsed(deploymentId: string, sinceMs: number): Promise<boolean> {
  try {
    const m = await orchard<{ requestRate?: { x: number; y: number }[] }>("GET", `/observe/deployments/${deploymentId}/http-metrics`);
    return (m.requestRate ?? []).some((pt) => pt.x >= sinceMs && pt.y > 0);
  } catch {
    return true; // can't tell: leave it running
  }
}

export async function sleepIdle() {
  const cutoff = now() - config.sleepAfterMinutes * 60;
  for (const p of listPreviews(["ready"])) {
    if (!p.deploymentId || lastActive(p.key) > cutoff) continue;
    if (await recentlyUsed(p.deploymentId, cutoff * 1000)) {
      touch(p.key);
      continue;
    }
    try {
      await orchard("POST", `/deployments/${p.deploymentId}/stop`);
      p.status = "sleeping";
      savePreview(p);
      audit("preview sleeping", p.key);
      const token = await serviceToken(p.installationId);
      await upsertComment(token, p.repo, p.number, commentBody(p));
    } catch (e) {
      log("sleep failed", p.key, (e as Error).message);
    }
  }
}

// Called when someone opens the preview link. Returns where to send them.
export async function wake(host: string): Promise<{ state: "ready" | "waking" | "gone" | "building" | "failed"; url: string }> {
  const { getPreviewByHost } = await import("./db.ts");
  const p = getPreviewByHost(host);
  const url = `https://${host}`;
  if (!p || p.status === "removed" || !p.deploymentId) return { state: "gone", url };
  touch(p.key);
  if (p.status === "ready") return { state: "ready", url };
  if (p.status === "building" || p.status === "failed") return { state: p.status, url };
  if (p.status === "sleeping") {
    await orchard("POST", `/deployments/${p.deploymentId}/start`);
    p.status = "waking";
    savePreview(p);
    audit("preview waking", p.key);
  }
  // waking: ready once the app answers
  const d = await orchard("GET", `/deployments/${p.deploymentId}`).catch(() => null);
  if (d?.status === "running" && (await urlResponds(host))) {
    p.status = "ready";
    savePreview(p);
    const token = await serviceToken(p.installationId).catch(() => null);
    if (token) await upsertComment(token, p.repo, p.number, commentBody(p)).catch(() => {});
    return { state: "ready", url };
  }
  return { state: "waking", url };
}
