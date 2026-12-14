// Runtime configuration. The GitHub App's credentials come from the manifest
// flow and live in the database; the Orchard token is bootstrapped from env and
// then rotated by the service itself.
const env = (name: string, fallback?: string) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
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
  rotateDaysBefore: Number(process.env.ROTATE_DAYS_BEFORE ?? 30),
};
