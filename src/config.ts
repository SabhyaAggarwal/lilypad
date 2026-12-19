// Runtime configuration. The GitHub App's credentials come from the manifest
// flow and live in the database; the Orchard token is bootstrapped from env and
// then rotated by the service itself.
const env = (name: string, fallback?: string) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
};

export const accountAllowed = (account: string) => {
  const a = account.toLowerCase();
  if (config.blockedAccounts.includes(a)) return false;
  return config.allowedAccounts.includes("*") || config.allowedAccounts.includes(a);
};

export const config = {
  port: Number(process.env.PORT ?? 8080),
  publicUrl: env("PUBLIC_URL", "http://localhost:8080").replace(/\/$/, ""),
  dataDir: env("DATA_DIR", "./data"),
  ownerLogin: env("OWNER_LOGIN", "SabhyaAggarwal"),
  allowedAccounts: env("ALLOWED_ACCOUNTS", "SabhyaAggarwal")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean),
  // Accounts that can never get previews (abuse), even when ALLOWED_ACCOUNTS is "*".
  blockedAccounts: (process.env.BLOCKED_ACCOUNTS ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean),
  maxPreviewsPerAccount: Number(process.env.MAX_PREVIEWS_PER_ACCOUNT ?? 3),
  // Previews with no push for this many days are removed.
  previewTtlDays: Number(process.env.PREVIEW_TTL_DAYS ?? 7),
  // Running previews with no traffic for this long are stopped (0 CPU/memory).
  sleepAfterMinutes: Number(process.env.SLEEP_AFTER_MINUTES ?? 30),
  // What a running preview reserves. Orchard makes this its hard limit too, so
  // memory must cover real usage (a Next.js server idles at ~170 MiB).
  previewCpuMilli: Number(process.env.PREVIEW_CPU_MILLI ?? 100),
  previewMemoryMiB: Number(process.env.PREVIEW_MEMORY_MIB ?? 256),
  appName: process.env.APP_NAME ?? "Lilypad",
  // Name registered on GitHub ("Lilypad" itself is reserved by an existing account).
  githubAppName: process.env.GITHUB_APP_NAME ?? "Lilypad Previews",
  orchardApi: env("ORCHARD_API", "https://orchard.sabhya.me/apiv1").replace(/\/$/, ""),
  orchardDashboard: env("ORCHARD_DASHBOARD", "https://orchard.sabhya.me"),
  previewProjectId: process.env.PREVIEW_PROJECT_ID ?? "",
  previewDomain: env("PREVIEW_DOMAIN", "preview.sabhya.me"),
  maxPreviews: Number(process.env.MAX_PREVIEWS ?? 25),
  buildTimeoutMinutes: Number(process.env.BUILD_TIMEOUT_MINUTES ?? 40),
  // Rotate the Orchard token when it has fewer days than this left.
  // Read+exec token for production projects: previews copy that repo's production env.
  prodOrchardToken: process.env.PROD_ORCHARD_TOKEN ?? "",
  // {"owner/repo": {"KEY": "value"}} applied over the production env, e.g. a preview DATABASE_URL.
  previewEnvOverrides: (() => {
    try {
      const raw = JSON.parse(process.env.PREVIEW_ENV_OVERRIDES ?? "{}");
      return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v])) as Record<string, Record<string, string>>;
    } catch {
      return {} as Record<string, Record<string, string>>;
    }
  })(),
  rotateDaysBefore: Number(process.env.ROTATE_DAYS_BEFORE ?? 30),
};
