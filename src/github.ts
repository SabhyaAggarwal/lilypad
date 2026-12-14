import { createPrivateKey, createHmac, timingSafeEqual } from "node:crypto";
import { SignJWT } from "jose";
import { getCredentials } from "./db.ts";

const API = "https://api.github.com";
const UA = "lilypad";

export class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function gh<T = any>(token: string, method: string, path: string, body?: unknown, scheme = "Bearer"): Promise<T> {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method,
    headers: {
      Authorization: `${scheme} ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": UA,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new GitHubError(res.status, `${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

// Short-lived JWT that authenticates as the app itself.
export async function appJwt(): Promise<string> {
  const c = getCredentials();
  if (!c) throw new Error("GitHub App not set up yet");
  const key = createPrivateKey(c.pem);
  const iat = Math.floor(Date.now() / 1000) - 30;
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(String(c.appId))
    .setIssuedAt(iat)
    .setExpirationTime(iat + 9 * 60)
    .sign(key);
}

// Installation token limited to the given repos and permissions.
export async function installationToken(
  installationId: number,
  opts: { repositories?: string[]; permissions?: Record<string, string> } = {},
): Promise<{ token: string; expires_at: string }> {
  const jwt = await appJwt();
  return gh(jwt, "POST", `/app/installations/${installationId}/access_tokens`, {
    ...(opts.repositories ? { repositories: opts.repositories } : {}),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
  });
}

// Cached broad token per installation for the service's own small API calls
// (reactions, permission checks, dispatching runs).
const cache = new Map<number, { token: string; exp: number }>();
export async function serviceToken(installationId: number): Promise<string> {
  const hit = cache.get(installationId);
  if (hit && hit.exp - Date.now() > 5 * 60_000) return hit.token;
  const t = await installationToken(installationId);
  cache.set(installationId, { token: t.token, exp: Date.parse(t.expires_at) });
  return t.token;
}

export function verifySignature(secret: string, body: string, header: string | undefined): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(body).digest("hex"));
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export type Permission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export async function repoPermission(token: string, repo: string, login: string): Promise<Permission> {
  try {
    const r = await gh<{ role_name?: string; permission: string }>(token, "GET", `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
    return (r.role_name ?? r.permission) as Permission;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return "none";
    throw e;
  }
}

export async function teamMember(token: string, team: string, login: string): Promise<boolean> {
  const [org, slug] = team.split("/");
  if (!org || !slug) return false;
  try {
    const m = await gh<{ state: string }>(token, "GET", `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/memberships/${encodeURIComponent(login)}`);
    return m.state === "active";
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) return false;
    throw e;
  }
}

export const canWrite = (p: Permission) => p === "admin" || p === "maintain" || p === "write";
