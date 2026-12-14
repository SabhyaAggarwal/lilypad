import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { accountAllowed, config } from "./config.ts";
import { audit, claimDelivery, getCredentials, kvGet, kvSet, listPreviews, saveCredentials } from "./db.ts";
import { verifySignature } from "./github.ts";
import { checkBuilding, handlePullRequest, reconcileClosed, sleepIdle, wake } from "./previews.ts";
import { tokenDaysLeft } from "./orchard.ts";
import { autoscale } from "./autoscale.ts";
import { redeliverFailed } from "./redeliver.ts";

const app = new Hono();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "same-origin");
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'");
  if (config.publicUrl.startsWith("https://")) c.header("Strict-Transport-Security", "max-age=31536000");
});

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font:15px/1.6 system-ui,sans-serif;background:#f6faf7;color:#13241a;display:grid;place-items:center;min-height:100vh}@media(prefers-color-scheme:dark){body{background:#0e1511;color:#e3eee6}}
main{max-width:560px;padding:32px;text-align:center}h1{font-size:28px;margin:8px 0}.muted{opacity:.7}button,.btn{background:#2f8f57;color:#fff;border:0;border-radius:8px;padding:10px 18px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}</style></head>
<body><main><div style="font-size:48px">🪷</div>${body}</main></body></html>`;

app.get("/healthz", (c) => c.text("ok"));

app.get("/", (c) => {
  if (!getCredentials()) return c.redirect("/setup");
  const active = listPreviews(["building", "ready"]).length;
  return c.html(page(config.appName, `<h1>${esc(config.appName)}</h1><p class="muted">Every pull request gets its own preview at <code>&lt;pr&gt;-&lt;owner&gt;-&lt;repo&gt;.${esc(config.previewDomain)}</code>, rebuilt on each push and removed when the PR closes.</p><p>${active} preview${active === 1 ? "" : "s"} running.</p>`));
});

// ---------- wake-up links ----------
app.get("/p/:host", async (c) => {
  const host = c.req.param("host").toLowerCase();
  if (!/^[a-z0-9-]{1,63}\./.test(host) || !host.endsWith(`.${config.previewDomain}`)) return c.text("not a preview", 404);
  const r = await wake(host).catch(() => ({ state: "failed" as const, url: `https://${host}` }));
  if (r.state === "ready") return c.redirect(r.url);
  const msg = {
    waking: "Waking the preview up. This page refreshes by itself; it usually takes a few seconds.",
    building: "This preview is still building. This page refreshes by itself.",
    failed: "This preview's last build failed. Check the comment on the pull request.",
    gone: "This preview doesn't exist anymore (its pull request was closed).",
  }[r.state];
  const refresh = r.state === "waking" || r.state === "building" ? `<meta http-equiv="refresh" content="4">` : "";
  c.header("Cache-Control", "no-store");
  return c.html(page(`${config.appName} preview`, `${refresh}<h1>${esc(host.split(".")[0])}</h1><p class="muted">${esc(msg)}</p>`));
});

// ---------- Marketplace plan events ----------
// Both plans are free and nothing depends on them, so these are only logged.
app.post("/marketplace-webhook", bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
  try {
    const p = (await c.req.json()) as any;
    console.log(new Date().toISOString(), "marketplace", p?.action ?? "?", p?.marketplace_purchase?.account?.login ?? "", p?.marketplace_purchase?.plan?.name ?? "");
  } catch {}
  return c.text("ok", 200);
});

// ---------- webhooks ----------
app.post("/webhook", bodyLimit({ maxSize: 10 * 1024 * 1024 }), async (c) => {
  const creds = getCredentials();
  if (!creds) return c.text("not set up", 503);
  const body = await c.req.text();
  if (!verifySignature(creds.webhookSecret, body, c.req.header("x-hub-signature-256"))) return c.text("bad signature", 401);
  const delivery = c.req.header("x-github-delivery") ?? "";
  if (!delivery || !claimDelivery(delivery)) return c.text("duplicate", 200);
  const event = c.req.header("x-github-event") ?? "";
  let payload: any;
  try {
    payload = JSON.parse(body);
  } catch {
    return c.text("bad json", 400);
  }
  const account = String(payload.repository?.owner?.login ?? payload.installation?.account?.login ?? "").toLowerCase();
  if (account && !accountAllowed(account)) {
    if (event === "installation") audit("install from account not on allowlist", account);
    return c.text("account not allowed", 200);
  }
  if (event === "pull_request") {
    handlePullRequest(payload)
      .then((r) => log("pull_request", payload.action, payload.repository.full_name, `#${payload.pull_request.number}`, "->", r))
      .catch((e) => log("pull_request failed", (e as Error).stack));
  } else if (event === "installation") {
    audit(`installation ${payload.action}`, account);
  }
  return c.text("accepted", 202);
});

// ---------- one-time GitHub App creation (manifest flow) ----------
const sign = (d: string) => {
  let s = kvGet("state_secret");
  if (!s) kvSet("state_secret", (s = randomBytes(32).toString("base64url")));
  return createHmac("sha256", s).update(d).digest("base64url");
};
function makeState() {
  const d = `${Math.floor(Date.now() / 1000)}.${randomBytes(8).toString("hex")}`;
  return `${d}.${sign(d)}`;
}
function checkState(state: string | undefined) {
  if (!state) return false;
  const i = state.lastIndexOf(".");
  const a = Buffer.from(state.slice(i + 1));
  const b = Buffer.from(sign(state.slice(0, i)));
  return a.length === b.length && timingSafeEqual(a, b) && Date.now() / 1000 - Number(state.split(".")[0]) < 900;
}

app.get("/setup", (c) => {
  if (getCredentials()) return c.redirect("/");
  const manifest = JSON.stringify({
    name: config.githubAppName,
    url: config.publicUrl,
    description: "Preview deployments for pull requests, hosted on Orchard. Each PR gets its own URL; it's removed when the PR closes.",
    hook_attributes: { url: `${config.publicUrl}/webhook`, active: true },
    redirect_url: `${config.publicUrl}/setup/callback`,
    public: true,
    default_permissions: { contents: "read", pull_requests: "write", deployments: "write", metadata: "read" },
    default_events: ["pull_request"],
  });
  return c.html(
    page(
      `Set up ${config.appName}`,
      `<h1>Create the ${esc(config.appName)} GitHub App</h1><p class="muted">GitHub creates it under <b>@${esc(config.ownerLogin)}</b> and sends its credentials straight to this server.</p>
       <form method="post" action="https://github.com/settings/apps/new?state=${encodeURIComponent(makeState())}"><input type="hidden" name="manifest" value="${esc(manifest)}"><button>Create GitHub App</button></form>`,
    ),
  );
});

app.get("/setup/callback", async (c) => {
  if (getCredentials()) return c.redirect("/");
  if (!checkState(c.req.query("state"))) return c.text("setup link expired", 400);
  const code = c.req.query("code") ?? "";
  if (!/^[\w-]+$/.test(code)) return c.text("bad code", 400);
  const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: { Accept: "application/vnd.github+json", "User-Agent": "lilypad" } });
  if (!res.ok) return c.text(`GitHub refused (${res.status})`, 502);
  const a = (await res.json()) as any;
  if (String(a.owner?.login).toLowerCase() !== config.ownerLogin.toLowerCase()) {
    audit("setup rejected: wrong owner", a.owner?.login);
    return c.text(`The app must be created by @${config.ownerLogin}.`, 403);
  }
  saveCredentials({ appId: a.id, slug: a.slug, clientId: a.client_id, clientSecret: a.client_secret, pem: a.pem, webhookSecret: a.webhook_secret, ownerLogin: a.owner.login });
  audit("github app created", a.slug, String(a.id));
  return c.redirect(`https://github.com/apps/${a.slug}/installations/new`);
});

const LEGAL = {
  privacy: ["Privacy policy", `<p class="muted">Last updated 14 December 2026.</p>
<p>${config.appName} is a GitHub App run by Sabhya Aggarwal (<a href="https://github.com/${config.ownerLogin}">@${config.ownerLogin}</a>). It receives <b>pull_request</b> webhook events for repositories you install it on (repository name, PR number, branch, commit, author). It stores a record per preview (repository, PR number, branch, commit, status, preview host) until the preview is removed, plus a 90-day audit log.</p>
<p>To build a preview it reads your repository's code at the PR's commit and runs it as a website on Orchard, publicly reachable at the preview URL until the PR closes or the preview expires. Don't put secrets in code or in <code>.github/preview.json</code>; previews get no secrets.</p>
<p>Nothing is sold, shared, used for ads or used to train models. Uninstalling stops all events; open an issue at <a href="https://github.com/${config.ownerLogin}/lilypad/issues">github.com/${config.ownerLogin}/lilypad</a> to have records deleted sooner.</p>`],
  terms: ["Terms of service", `<p class="muted">Last updated 14 December 2026.</p>
<p>${config.appName} is free, open-source (<a href="https://github.com/${config.ownerLogin}/lilypad">source</a>) and provided <b>as is, without warranty or uptime guarantees</b>. Previews are for reviewing pull requests: each account may have at most ${config.maxPreviewsPerAccount} live previews, they're removed when the PR closes or after ${config.previewTtlDays} days without a push, and resources are limited.</p>
<p>Don't use previews to host anything illegal, malicious or abusive (phishing, malware, spam, impersonation, cryptomining) or anything unrelated to reviewing your PR. Previews and accounts that do may be removed and blocked without notice. The service may change or end at any time.</p>`],
  support: ["Support", `<p>Questions, bugs or abuse reports: <a href="https://github.com/${config.ownerLogin}/lilypad/issues/new">open an issue on GitHub</a>.</p>
<p><b>How it works:</b> install the app, open a PR from a branch in the same repository, and a comment with the preview link appears on the PR, at <code>&lt;pr&gt;-&lt;owner&gt;-&lt;repo&gt;.${config.previewDomain}</code>. It's rebuilt on every push and removed when the PR closes or merges. Build settings are detected from your Dockerfile or package.json; override them with <code>.github/preview.json</code> (see the <a href="https://github.com/${config.ownerLogin}/lilypad#build-settings">README</a>).</p>`],
} as const;
for (const [path, [title, body]] of Object.entries(LEGAL)) {
  app.get(`/${path}`, (c) => c.html(page(title, `<h1>${title}</h1><div style="text-align:left">${body}</div>`)));
}

app.onError((e, c) => {
  log("error", c.req.path, e.stack);
  return c.text("internal error", 500);
});

// ---------- background loops ----------
const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
  let running = false;
  const tick = async () => {
    if (running || !getCredentials()) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      log(name, "failed", (e as Error).message);
    } finally {
      running = false;
    }
  };
  setInterval(tick, ms).unref();
  setTimeout(tick, 5000).unref();
};
every(15_000, "build check", checkBuilding);
every(2 * 60_000, "reconcile", reconcileClosed);
every(5 * 60_000, "sleep idle", sleepIdle);
every(2 * 60_000, "autoscale", autoscale);
every(12 * 3600_000, "token age", async () => log("orchard token days left (approx):", tokenDaysLeft()));
every(5 * 60_000, "redeliver", async () => {
  const n = await redeliverFailed();
  if (n) log("redelivered", n, "failed webhook(s)");
});

serve({ fetch: app.fetch, port: config.port }, () => log(`${config.appName} listening on :${config.port} (${config.publicUrl})`));
