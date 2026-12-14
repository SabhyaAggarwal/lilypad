import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

export type AppCredentials = {
  appId: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  pem: string;
  webhookSecret: string;
  ownerLogin: string;
};

export type PreviewStatus = "building" | "ready" | "failed" | "removed" | "sleeping" | "waking";

export type Preview = {
  key: string; // owner/repo#number (lowercase repo)
  repo: string;
  number: number;
  installationId: number;
  branch: string;
  headSha: string;
  host: string;
  deploymentId: string | null;
  ingressId: string | null;
  ghDeploymentId: number | null;
  status: PreviewStatus;
  detail: string | null;
  buildRequestedAt: number;
  createdAt: number;
  updatedAt: number;
};

mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const file = join(config.dataDir, "lilypad.db");
export const db = new DatabaseSync(file);
try {
  chmodSync(file, 0o600);
} catch {}

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS previews (
    key TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, installation_id INTEGER NOT NULL,
    branch TEXT NOT NULL, head_sha TEXT NOT NULL, host TEXT NOT NULL,
    deployment_id TEXT, ingress_id TEXT, gh_deployment_id INTEGER,
    status TEXT NOT NULL, detail TEXT, build_requested_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS activity (key TEXT PRIMARY KEY, last_active INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (at INTEGER NOT NULL, action TEXT NOT NULL, subject TEXT, detail TEXT);
`);

export const now = () => Math.floor(Date.now() / 1000);

export function kvGet(key: string): string | null {
  const r = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}
export function kvSet(key: string, value: string) {
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}
export function kvDelete(key: string) {
  db.prepare("DELETE FROM kv WHERE key = ?").run(key);
}

export function getCredentials(): AppCredentials | null {
  const raw = kvGet("app_credentials");
  return raw ? (JSON.parse(raw) as AppCredentials) : null;
}
export function saveCredentials(c: AppCredentials) {
  kvSet("app_credentials", JSON.stringify(c));
}

export function claimDelivery(id: string): boolean {
  const r = db.prepare("INSERT OR IGNORE INTO deliveries (id, received_at) VALUES (?, ?)").run(id, now());
  db.prepare("DELETE FROM deliveries WHERE received_at < ?").run(now() - 7 * 86400);
  return r.changes === 1;
}

export function audit(action: string, subject: string | null, detail?: string) {
  db.prepare("INSERT INTO audit (at, action, subject, detail) VALUES (?, ?, ?, ?)").run(now(), action, subject, detail ?? null);
  db.prepare("DELETE FROM audit WHERE at < ?").run(now() - 90 * 86400);
  console.log(new Date().toISOString(), action, subject ?? "", detail ?? "");
}

const row = (r: any): Preview => ({
  key: r.key,
  repo: r.repo,
  number: r.number,
  installationId: r.installation_id,
  branch: r.branch,
  headSha: r.head_sha,
  host: r.host,
  deploymentId: r.deployment_id,
  ingressId: r.ingress_id,
  ghDeploymentId: r.gh_deployment_id,
  status: r.status,
  detail: r.detail,
  buildRequestedAt: r.build_requested_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const previewKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

export function getPreview(repo: string, number: number): Preview | null {
  const r = db.prepare("SELECT * FROM previews WHERE key = ?").get(previewKey(repo, number));
  return r ? row(r) : null;
}

export function savePreview(p: Preview) {
  db.prepare(
    `INSERT INTO previews (key, repo, number, installation_id, branch, head_sha, host, deployment_id, ingress_id, gh_deployment_id, status, detail, build_requested_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET installation_id=excluded.installation_id, branch=excluded.branch, head_sha=excluded.head_sha,
       host=excluded.host, deployment_id=excluded.deployment_id, ingress_id=excluded.ingress_id, gh_deployment_id=excluded.gh_deployment_id,
       status=excluded.status, detail=excluded.detail, build_requested_at=excluded.build_requested_at, updated_at=excluded.updated_at`,
  ).run(
    p.key, p.repo, p.number, p.installationId, p.branch, p.headSha, p.host, p.deploymentId, p.ingressId, p.ghDeploymentId,
    p.status, p.detail, p.buildRequestedAt, p.createdAt, now(),
  );
}

// Last time a preview was visited through Lilypad, built, or woken.
export function touch(key: string, at = now()) {
  db.prepare("INSERT INTO activity (key, last_active) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET last_active = MAX(last_active, excluded.last_active)").run(key, at);
}
export function lastActive(key: string): number {
  const r = db.prepare("SELECT last_active FROM activity WHERE key = ?").get(key) as { last_active: number } | undefined;
  return r?.last_active ?? 0;
}

export function getPreviewByHost(host: string): Preview | null {
  const r = db.prepare("SELECT * FROM previews WHERE host = ? ORDER BY updated_at DESC LIMIT 1").get(host.toLowerCase());
  return r ? row(r) : null;
}

export function listPreviews(statuses?: PreviewStatus[]): Preview[] {
  const rows = db.prepare("SELECT * FROM previews ORDER BY updated_at DESC").all().map(row);
  return statuses ? rows.filter((p) => statuses.includes(p.status)) : rows;
}
