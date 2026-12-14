# Lilypad 🪷

PR preview deployments on [Orchard](https://orchard.sabhya.me). Each pull request gets its own live URL:

```
https://<pr>-<owner>-<repo>.preview.sabhya.me
```

The preview is rebuilt on every push and **deleted when the PR is closed or merged**.

## What happens

| PR event | Lilypad |
|---|---|
| opened / reopened | Creates an Orchard deployment of the PR's branch in the `previews` project, adds the `*.preview.sabhya.me` route, and posts one comment (🔨 Building). |
| new push | Rebuilds the same deployment for the new commit. Lilypad starts the builds itself; Orchard's own auto-deploy is turned off for previews. |
| build done | Updates the comment to ✅ Ready with the link, and sets a GitHub deployment so the PR gets a **View deployment** button. |
| build failed | Updates the comment to ❌ Failed with the error. |
| closed / merged | Deletes the Orchard deployment, marks the GitHub deployment inactive, and updates the comment to 🧹 Removed. |

A sweep every 10 minutes also removes previews whose PR closed while the service was down.

## Build settings

Lilypad uses Orchard's repo detection (framework, port, build type). To override it, commit `.github/preview.json`:

```json
{
  "buildType": "dockerfile",
  "dockerfilePath": "Dockerfile",
  "port": 3000,
  "rootDirectory": "apps/web",
  "env": { "NEXT_PUBLIC_API_URL": "https://staging.example.com" },
  "disabled": false
}
```

`env` values are public repo content, so never put secrets there. Previews get no production secrets.

## Security

- **Only branches in the same repo get a preview.** Fork PRs are skipped, so code from strangers never runs on the server.
- **Who it serves:** `ALLOWED_ACCOUNTS` (or `*` for everyone, the Marketplace setting), minus `BLOCKED_ACCOUNTS`.
- **Per-account cap:** at most `MAX_PREVIEWS_PER_ACCOUNT` (3) live previews per user or org. Previews with no push for `PREVIEW_TTL_DAYS` (7) are removed.
- The Orchard `previews` project has a hard CPU, memory and pod quota, so previews can never starve other apps.
- **The Orchard token reaches only the `previews` project**, with `read` and `deploy` scopes, so it cannot touch production apps. Orchard caps tokens at 90 days, and project-limited tokens cannot mint new ones, so Lilypad tracks the token's age and, during the last 14 days, adds a warning with the one-line renew command to its PR comments.
- **The GitHub App can read code and write only PR comments and deployments.** Its credentials came from the manifest flow and are stored in the service's private volume.
- **Webhooks** are HMAC-verified and de-duplicated.
- **Resources:** a preview only uses resources while it runs, starting at 100m CPU and 256 MiB (`PREVIEW_CPU_MILLI`, `PREVIEW_MEMORY_MIB`). Orchard makes the reservation its hard limit too, so memory covers a Next.js server's real ~170 MiB. After `SLEEP_AFTER_MINUTES` (30) with no traffic, a preview is **stopped**, using no CPU or memory. The PR link goes through `lilypad.sabhya.me/p/<host>`, which wakes it in a few seconds. **Autoscaling:** every 2 minutes Lilypad compares each running preview's CPU and memory (from Orchard metrics) with its size:
  - **Up, immediately:** memory peaking above 80% of its size → 1.5× the peak; an OOM kill → double the memory; any 30 s CPU sample at 75%+ of its limit, or a 50%+ average over the last 5 minutes (page renders are bursty and averages hide the bursts) → double the CPU.
  - **Down, carefully:** after 30 calm minutes (and 30 minutes since the last resize), memory peaking under 40% → 1.6× the peak, CPU peaking under 30% → 2× the peak.
  - Bounds: 50–500m CPU, 128–1024 MiB (`SCALE_*` env vars). Samples from before a resize are ignored. A resize restarts the preview. If the project quota is full, the preview keeps its current size.
  At most `MAX_PREVIEWS` exist at once. Builds time out after 40 minutes.

## Running

| Env | Meaning |
|---|---|
| `PUBLIC_URL` | Public origin of this service (the webhook target) |
| `OWNER_LOGIN` | GitHub account that creates the app |
| `ALLOWED_ACCOUNTS` | Comma-separated users/orgs it serves |
| `PREVIEW_PROJECT_ID` | Orchard project that holds the previews |
| `PREVIEW_DOMAIN` | Defaults to `preview.sabhya.me` (needs wildcard DNS to the cluster) |
| `ORCHARD_TOKEN` | Bootstrap Orchard token (secret). After the first rotation the live token is kept in the database. |
| `DATA_DIR` | Persistent volume for SQLite |

`npm test` runs the lifecycle tests.
