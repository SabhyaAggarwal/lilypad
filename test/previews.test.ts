import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "lilypad-test-"));
process.env.PREVIEW_PROJECT_ID = "proj-previews";
process.env.ORCHARD_TOKEN = "orch_test";
process.env.MAX_PREVIEWS = "2";

const db = await import("../src/db.ts");
const pv = await import("../src/previews.ts");

type Call = { method: string; url: string; body: any };
let calls: Call[] = [];
let deploymentState: Record<string, any> = {};
let nextDep = 1;
let comments: { id: number; body: string; user: { login: string } }[] = [];

before(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  db.saveCredentials({ appId: 1, slug: "lilypad", clientId: "c", clientSecret: "s", pem: privateKey as unknown as string, webhookSecret: "w", ownerLogin: "owner" });
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s });
    let m: RegExpMatchArray | null;
    // Orchard
    if (url.includes("/detect")) return json({ buildType: "railpack", ports: [3000], env: [{ key: "PORT", value: "3000" }] });
    if (url.endsWith("/deployments/from-github")) {
      const id = `dep-${nextDep++}`;
      deploymentState[id] = { buildStatus: "building", status: "pending", buildStepTimestamps: { __start: Date.now() } };
      return json({ id }, 201);
    }
    if (url.match(/\/auto-deploy\/disable$/)) return json({});
    if (url.match(/\/deployments\/[^/]+\/ingresses$/)) return json({ id: "ing-1" }, 201);
    if (url.match(/\/deployments\/[^/]+\/rebuild$/)) return json({ build: { started: true } });
    if ((m = url.match(/\/apiv1\/deployments\/([^/]+)$/))) {
      if (method === "DELETE") {
        delete deploymentState[m[1]];
        return json({});
      }
      return json(deploymentState[m[1]] ?? {}, deploymentState[m[1]] ? 200 : 404);
    }
    // GitHub
    if (url.endsWith("/access_tokens")) return json({ token: "ghs", expires_at: new Date(Date.now() + 3600e3).toISOString() }, 201);
    if (url.includes("/contents/.github/preview.json")) return json({ message: "Not Found" }, 404);
    if ((m = url.match(/\/issues\/(\d+)\/comments/))) {
      if (method === "POST") {
        comments.push({ id: comments.length + 1, body: body.body, user: { login: "lilypad[bot]" } });
        return json({}, 201);
      }
      return json(comments);
    }
    if ((m = url.match(/\/issues\/comments\/(\d+)$/)) && method === "PATCH") {
      comments.find((c) => c.id === Number(m![1]))!.body = body.body;
      return json({});
    }
    if (url.match(/\/deployments$/) && url.includes("api.github.com")) return json({ id: 99 }, 201);
    if (url.match(/\/deployments\/\d+\/statuses$/)) return json({}, 201);
    // the preview URL itself
    if (url.startsWith("https://") && url.includes(".preview.")) return new Response("ok", { status: 200 });
    return json({ message: "unmocked " + url }, 404);
  }) as typeof fetch;
});

const pr = (n: number, over: any = {}) => ({
  number: n,
  state: "open",
  head: { ref: "feature", sha: "a".repeat(40), repo: { full_name: "Owner/App" } },
  ...over,
});
const payload = (action: string, p: any, extra: any = {}) => ({ action, repository: { full_name: "Owner/App" }, installation: { id: 5 }, pull_request: p, ...extra });

test("preview host is {pr}-{owner}-{repo} under the preview domain, always one DNS label", () => {
  assert.equal(pv.previewHost("Nexora-WebTech/website", 5), "5-nexora-webtech-website.preview.sabhya.me");
  assert.equal(pv.previewHost("me/My_Cool.Repo", 12), "12-me-my-cool-repo.preview.sabhya.me");
  const long = pv.previewHost("an-extremely-long-organisation-name/an-even-longer-repository-name-here", 1234);
  const label = long.split(".")[0];
  assert.ok(label.length <= 63, label);
  assert.match(label, /^[a-z0-9-]+$/);
  assert.ok(pv.deploymentName("Owner/App", 3).length <= 47);
});

test("fork PRs are never built", async () => {
  calls = [];
  const r = await pv.handlePullRequest(payload("opened", pr(1, { head: { ref: "main", sha: "b".repeat(40), repo: { full_name: "evil/App" } } })));
  assert.equal(r, "fork: skipped");
  assert.ok(!calls.some((c) => c.url.includes("from-github")));
});

test("opening a PR creates a deployment, an ingress, a GitHub deployment and one comment", async () => {
  calls = [];
  comments = [];
  assert.equal(await pv.handlePullRequest(payload("opened", pr(2))), "building");
  const create = calls.find((c) => c.url.endsWith("/projects/proj-previews/deployments/from-github"))!;
  assert.equal(create.body.githubRepo, "Owner/App");
  assert.equal(create.body.branch, "feature");
  assert.equal(create.body.port, 3000);
  assert.ok(calls.some((c) => c.url.endsWith("/auto-deploy/disable")), "Orchard auto-deploy is turned off");
  const ing = calls.find((c) => c.url.match(/\/deployments\/dep-\d+\/ingresses$/))!;
  assert.equal(ing.body.host, "2-owner-app.preview.sabhya.me");
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Building/);
  assert.equal(db.getPreview("Owner/App", 2)!.status, "building");
});

test("a finished build marks the preview ready and updates the same comment", async () => {
  const p = db.getPreview("Owner/App", 2)!;
  deploymentState[p.deploymentId!] = { buildStatus: "succeeded", status: "running", buildStepTimestamps: { __start: Date.now() } };
  await pv.checkBuilding();
  assert.equal(db.getPreview("Owner/App", 2)!.status, "ready");
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Ready/);
  assert.match(comments[0].body, /\/p\/2-owner-app\.preview\.sabhya\.me/);
  assert.ok(calls.some((c) => c.url.endsWith("/deployments/99/statuses") && c.body.state === "success"));
});

test("a push rebuilds the same deployment instead of creating another", async () => {
  calls = [];
  const r = await pv.handlePullRequest(payload("synchronize", pr(2, { head: { ref: "feature", sha: "c".repeat(40), repo: { full_name: "Owner/App" } } })));
  assert.equal(r, "building");
  assert.ok(calls.some((c) => c.url.endsWith("/rebuild")));
  assert.ok(!calls.some((c) => c.url.includes("from-github")));
  // the same commit again is a no-op
  assert.equal(await pv.handlePullRequest(payload("synchronize", pr(2, { head: { ref: "feature", sha: "c".repeat(40), repo: { full_name: "Owner/App" } } }))), "already building/built this commit");
});

test("a failed build is reported", async () => {
  const p = db.getPreview("Owner/App", 2)!;
  deploymentState[p.deploymentId!] = { buildStatus: "failed", status: "running", buildError: "pnpm build exited 1" };
  await pv.checkBuilding();
  assert.equal(db.getPreview("Owner/App", 2)!.status, "failed");
  assert.match(comments[0].body, /Failed/);
  assert.match(comments[0].body, /pnpm build exited 1/);
});

test("closing or merging the PR deletes the deployment", async () => {
  calls = [];
  const p = db.getPreview("Owner/App", 2)!;
  assert.equal(await pv.handlePullRequest(payload("closed", { ...pr(2), state: "closed", merged: true })), "removed");
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith(`/deployments/${p.deploymentId}`)));
  assert.equal(db.getPreview("Owner/App", 2)!.status, "removed");
  assert.match(comments[0].body, /merged/);
  assert.ok(calls.some((c) => c.url.endsWith("/statuses") && c.body.state === "inactive"));
  assert.equal(await pv.handlePullRequest(payload("closed", { ...pr(2), state: "closed" })), "nothing to remove");
});

test("reopening brings a removed preview back with a fresh deployment", async () => {
  calls = [];
  assert.equal(await pv.handlePullRequest(payload("reopened", pr(2))), "building");
  assert.ok(calls.some((c) => c.url.includes("from-github")));
});

test("the number of running previews is capped", async () => {
  assert.equal(await pv.handlePullRequest(payload("opened", pr(3))), "building");
  assert.equal(await pv.handlePullRequest(payload("opened", pr(4))), "limit reached");
});

test("each account gets at most MAX_PREVIEWS_PER_ACCOUNT live previews", async () => {
  const { config } = await import("../src/config.ts");
  const saved = config.maxPreviewsPerAccount;
  (config as any).maxPreviewsPerAccount = 1;
  (config as any).maxPreviews = 50;
  const other = { action: "opened", repository: { full_name: "Other/Thing" }, installation: { id: 5 }, pull_request: { number: 1, state: "open", head: { ref: "f", sha: "d".repeat(40), repo: { full_name: "Other/Thing" } } } };
  assert.equal(await pv.handlePullRequest(other), "building");
  const second = { ...other, pull_request: { ...other.pull_request, number: 2 } };
  assert.equal(await pv.handlePullRequest(second), "account limit reached");
  (config as any).maxPreviewsPerAccount = saved;
});

test("previews without a push for the TTL are removed", async () => {
  const p = db.getPreview("Other/Thing", 1)!;
  p.buildRequestedAt = Math.floor(Date.now() / 1000) - 8 * 86400;
  db.savePreview(p);
  await pv.reconcileClosed();
  assert.equal(db.getPreview("Other/Thing", 1)!.status, "removed");
});

test("blocked accounts are never allowed, '*' allows the rest", async () => {
  const { accountAllowed, config } = await import("../src/config.ts");
  (config as any).allowedAccounts = ["*"];
  (config as any).blockedAccounts = ["evil"];
  assert.equal(accountAllowed("anyone"), true);
  assert.equal(accountAllowed("Evil"), false);
});

test("idle previews go to sleep and wake up when the link is opened", async () => {
  const realFetch = globalThis.fetch;
  const prevFetch = globalThis.fetch;
  // reopen a fresh preview for this test
  calls = [];
  const repoP = { action: "opened", repository: { full_name: "Sleep/Repo" }, installation: { id: 5 }, pull_request: { number: 9, state: "open", head: { ref: "f", sha: "e".repeat(40), repo: { full_name: "Sleep/Repo" } } } };
  assert.equal(await pv.handlePullRequest(repoP), "building");
  const p = db.getPreview("Sleep/Repo", 9)!;
  deploymentState[p.deploymentId!] = { buildStatus: "succeeded", status: "running", buildStepTimestamps: { __start: Date.now() } };
  await pv.checkBuilding();
  assert.equal(db.getPreview("Sleep/Repo", 9)!.status, "ready");
  // no traffic, last active long ago
  db.touch(p.key, 0);
  db.db.prepare("UPDATE activity SET last_active = 0 WHERE key = ?").run(p.key);
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.includes("/http-metrics")) return new Response(JSON.stringify({ requestRate: [{ x: Date.now() - 3600e3, y: 0 }] }), { status: 200 });
    if (url.endsWith("/stop") || url.endsWith("/start")) { calls.push({ method: init.method ?? "GET", url, body: undefined }); return new Response("{}", { status: 200 }); }
    return prevFetch(input, init);
  }) as typeof fetch;
  await pv.sleepIdle();
  assert.equal(db.getPreview("Sleep/Repo", 9)!.status, "sleeping");
  assert.ok(calls.some((c) => c.url.endsWith(`/deployments/${p.deploymentId}/stop`)));
  const r = await pv.wake(p.host);
  assert.ok(calls.some((c) => c.url.endsWith(`/deployments/${p.deploymentId}/start`)));
  assert.equal(r.state, "ready"); // the mock deployment is "running" and the URL answers
  assert.equal(db.getPreview("Sleep/Repo", 9)!.status, "ready");
  assert.equal((await pv.wake("nope.preview.sabhya.me")).state, "gone");
  globalThis.fetch = realFetch === prevFetch ? prevFetch : prevFetch;
});
