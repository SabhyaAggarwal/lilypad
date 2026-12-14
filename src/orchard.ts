import { config } from "./config.ts";
import { audit, kvGet, kvSet } from "./db.ts";

export class OrchardError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// The live token: the rotated one in the database, or the bootstrap one from env.
export const currentToken = () => kvGet("orchard_token") ?? process.env.ORCHARD_TOKEN ?? "";

export async function orchard<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const token = currentToken();
  if (!token) throw new OrchardError(0, "no Orchard token configured");
  const res = await fetch(config.orchardApi + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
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

export type Detected = {
  buildType?: "railpack" | "dockerfile";
  dockerfilePath?: string | null;
  rootDirectory?: string | null;
  buildCommand?: string | null;
  installCommand?: string | null;
  startCommand?: string | null;
  outputDirectory?: string | null;
  ports?: number[];
  env?: { key: string; value: string }[];
};

export const detect = (owner: string, repo: string) =>
  orchard<Detected>("GET", `/github/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/detect`);

// ---- Token rotation ----
// Orchard tokens live at most 90 days. Before ours runs out, mint a successor
// with the same scopes and project restriction, switch to it, and revoke the old.
type TokenInfo = { id: string; name: string; expiresAt: string | null; scopes: string[]; restrictedProjectIds: string[] };

function findTokenString(o: unknown): string | null {
  if (typeof o === "string") return o.startsWith("orch_") ? o : null;
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) {
      const t = findTokenString(v);
      if (t) return t;
    }
  }
  return null;
}

export async function rotateIfNeeded(force = false): Promise<string> {
  if (!currentToken()) return "no token";
  const list = await orchard<TokenInfo[] | { tokens: TokenInfo[] }>("GET", "/auth/tokens");
  const tokens = Array.isArray(list) ? list : list.tokens;
  const knownId = kvGet("orchard_token_id");
  const mine =
    tokens.find((t) => t.id === knownId) ??
    tokens.filter((t) => t.name.startsWith("lilypad")).sort((a, b) => Date.parse(b.expiresAt ?? "0") - Date.parse(a.expiresAt ?? "0"))[0];
  if (!mine) return "own token not found in list";
  if (!mine.expiresAt) return "token never expires";
  const daysLeft = (Date.parse(mine.expiresAt) - Date.now()) / 86400e3;
  kvSet("orchard_token_expires_at", mine.expiresAt);
  if (!force && daysLeft > config.rotateDaysBefore) return `ok, ${Math.floor(daysLeft)} days left`;

  const projectIds = mine.restrictedProjectIds.length ? mine.restrictedProjectIds : config.previewProjectId ? [config.previewProjectId] : [];
  const created = await orchard("POST", "/auth/tokens", {
    name: `lilypad-previews-${new Date().toISOString().slice(0, 10)}`,
    scopes: mine.scopes.filter((s) => s === "read" || s === "deploy"),
    projectIds,
    expiresInHours: 90 * 24,
  });
  const token = findTokenString(created);
  const id = (created as any)?.id ?? (created as any)?.token?.id ?? null;
  if (!token) throw new Error("token rotation: Orchard didn't return a token");
  kvSet("orchard_token", token);
  if (id) kvSet("orchard_token_id", String(id));
  // Prove the new token works before dropping the old one.
  await orchard("GET", "/auth/tokens");
  try {
    const old = process.env.ORCHARD_TOKEN;
    const res = await fetch(`${config.orchardApi}/auth/tokens/${mine.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}`, "User-Agent": "lilypad" } });
    if (!res.ok && old) await fetch(`${config.orchardApi}/auth/tokens/${mine.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${old}`, "User-Agent": "lilypad" } });
  } catch {}
  audit("orchard token rotated", null, `old ${mine.id} expired ${mine.expiresAt}; new ${id ?? "?"}`);
  return "rotated";
}
