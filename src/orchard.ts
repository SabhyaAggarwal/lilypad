import { config } from "./config.ts";
import { createHash } from "node:crypto";
import { kvGet, kvSet } from "./db.ts";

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

// Project-limited tokens can't use Orchard's account routes (token API, repo
// detection), so the token can't rotate itself. Track when we first saw it and
// warn before Orchard's 90-day limit runs out.
const TOKEN_DAYS = 90;
export function tokenDaysLeft(): number | null {
  const token = currentToken();
  if (!token) return null;
  const fp = createHash("sha256").update(token).digest("hex").slice(0, 16);
  const key = `token_first_seen:${fp}`;
  let first = kvGet(key);
  if (!first) kvSet(key, (first = String(Date.now())));
  return Math.floor((Number(first) + TOKEN_DAYS * 86400e3 - Date.now()) / 86400e3);
}

export const RENEW_COMMAND = `orchard auth token create --name lilypad-previews --project ${config.previewProjectId} --scope read --scope deploy --expires-in 90d -o json | jq -er '"ORCHARD_TOKEN=" + .token' | orchard deploy env set ${process.env.LILYPAD_DEPLOYMENT_ID ?? "<lilypad deployment id>"} --secret --file /dev/stdin --yes`;
