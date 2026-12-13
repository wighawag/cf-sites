# cf-sites

Declare a repo's static sites in a `sites.json`, one domain each, and sync them to Cloudflare Pages with one command. Every site builds the same branch (`main`) with its own `MODE`, taken from the subdomain: `demo.etherplay.io` builds with `MODE=demo`. Cloudflare's Git integration then rebuilds every site on each push, with no CI workflow in the repo.

```json
{ "sites": ["demo.etherplay.io", "beta.etherplay.io", "etherplay.io"] }
```

```sh
cf-sites plan   # what would change (read-only)
cf-sites sync   # create/update the projects, attach the domains, set DNS
```

## One-time setup

1. In the Cloudflare dashboard, go to Workers & Pages > Create > Pages > Connect to Git, and install the Cloudflare Pages app on your GitHub account or org. The API cannot do this step; without it, creating a project fails.
2. Create an API token with **Account > Cloudflare Pages > Edit**, plus **Zone > Zone > Read** and **Zone > DNS > Edit** if cf-sites should create the DNS records.
3. Put it where cf-sites finds it, for example `~/.config/cf-sites/.env.local`:
   ```sh
   CF_API_TOKEN=...
   CF_ACCOUNT_ID=...   # optional when the token sees a single account
   ```
   First match wins: `CF_API_TOKEN` / `CF_ACCOUNT_ID` in the environment, then the first file found among `--env-file <file>`, `$CF_SITES_ENV_FILE` and `~/.config/cf-sites/.env.local`, and only then `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` from the environment (usually wrangler's, maybe for another account, hence last). cf-sites prints where the credentials came from, never the token or any secret (the account id does appear in dashboard links).
4. Install: `npm i -g cf-sites`, or run it without installing: `npx cf-sites <command>`. Node 22 or later.

## Commands

| command | does |
| --- | --- |
| `cf-sites list` | the resolved sites, no API calls |
| `cf-sites plan [domain...]` | what `sync` would change, read-only |
| `cf-sites sync [domain...]` | create or update each project, attach its domain, create its DNS record, and start the first build of a new project |
| `cf-sites add <domain> [--mode m]` | add the domain to `sites.json` (created if missing), then sync it (`--no-sync` to skip) |
| `cf-sites deploy [domain...]` | build the branch now, without a push |
| `cf-sites status [domain...]` | the latest build's stage, the live deployment and the domain status |
| `cf-sites logs [domain]` | the latest build's log |
| `cf-sites versions [domain...] [-n 10]` | the kept builds, newest first: date, branch@commit, state, the build's own URL, its dated URL for a release, and which one is live |
| `cf-sites release [domain...] [--once] [--name n] [--ref rev]` | push a dated release branch, wait for its builds, print each dated URL (see Releases) |
| `cf-sites deploy --wait` | as `deploy`, then wait and print each build's own URL |
| `cf-sites wait [domain...] [--ref rev]` | after `git push`: wait for the build of `origin/<branch>` (or `rev`) and print its own URL, e.g. `git push && cf-sites wait` |

`sync` is idempotent: run it again after any edit. It never deletes a project, a domain or an env var; env vars on a project that `sites.json` does not list are reported and left alone.

Options: `--push-secrets` (re-push secrets that are already set), `--no-deploy` (do not start the first build), `--force-dns` (replace existing A/AAAA/CNAME records of the domain, for example one still pointing at Vercel), `-c <file>` (another config path).

## sites.json

`sites.json` lives at the repo root. A site is a domain string, or an object whose fields override `defaults`.

```json
{
  "defaults": {
    "build": "pnpm build",
    "output": "web/build",
    "env": { "PUBLIC_SITE_URL": "https://{domain}" }
  },
  "sites": [
    "demo.etherplay.io",
    { "domain": "etherplay.io", "mode": "production" },
    { "domain": "beta.etherplay.io", "mode": "staging", "secretsFrom": "web/.env.{mode}.local" }
  ]
}
```

| field | default | meaning |
| --- | --- | --- |
| `domain` | (required) | the custom domain |
| `mode` | from the domain | `demo.x.io` gives `demo`; an apex or `www.` domain gives `production` |
| `modeVar` | `MODE` | the env var that carries the mode (`null` to not set one) |
| `project` | `demo-x-io` | the Pages project name, and so `<project>.pages.dev` |
| `repo` | the `origin` remote | `owner/name`, `gitlab:group/name` or a remote URL |
| `branch` | `main` | the branch that deploys |
| `root` | `""` (repo root) | the directory the build runs in |
| `install` | from the lockfile | `pnpm install --frozen-lockfile`, `npm ci`, `yarn install --immutable` or `bun install --frozen-lockfile`; `""` lets Cloudflare install |
| `build` | `pnpm build` | the build command |
| `output` | `web/build` | the static output, relative to `root` |
| `env` | `{}` | extra plain env vars (defaults and site entries merge) |
| `node` | the major of `engines.node` | sets `NODE_VERSION` (`>=24` gives `24`); skipped when `.nvmrc` / `.node-version` exists, since Cloudflare reads those itself |
| `secretsFrom` | (none) | a dotenv file whose entries are pushed as encrypted secrets; only their count is printed |
| `previews` | `false` | build preview deployments for other branches and PRs |
| `prComments` | `false` | let Cloudflare comment on PRs |
| `releases` | `false` | build `<releasePrefix>*` branches too, each at its own dated URL (see Releases) |
| `releasePrefix` | `release/` | the release branches' prefix |
| `watch` | (none) | `{ "include": [...], "exclude": [...] }`: build watch paths, to skip builds when nothing relevant changed |
| `dns` | `true` | create the CNAME when the domain's zone is in this account |

`{mode}`, `{domain}` and `{project}` expand in string fields.

What is detected from the checkout: the repo (from `origin`), the install command (from the lockfile) `PNPM_VERSION` / `YARN_VERSION` (from `packageManager` in `package.json`) and `NODE_VERSION` (from `engines.node`, Cloudflare's default Node being older). With an install command, the build command becomes `<install> && <build>` and `SKIP_DEPENDENCY_INSTALL=1` turns off Cloudflare's own install, so your exact install runs.

## Versions and releases

Every build Cloudflare makes has its own URL, `https://<id>.<project>.pages.dev`, which keeps serving that exact build after the domain has moved on. `cf-sites versions` lists them with their date, branch and commit, so any build can be handed to someone.

For a version with a readable, dated URL, set `"releases": true` on the site and run `cf-sites sync`, then:

```sh
cf-sites release          # pushes HEAD as release/2026-12-13 (release/2026-12-13-2 if taken)
```

It pushes the branch, waits for every site with `releases` to build it, and prints for each:

```
demo.conquest.game  release/2026-12-13
  dated    https://release-2026-12-13.demo-conquest-game.pages.dev
  build    https://4f1c2a9b.demo-conquest-game.pages.dev
```

For a one-off without changing `sites.json`, pass `--once`: `cf-sites release --once` (every site) or `cf-sites release demo.conquest.game --once`. For a site without `releases`, it opens the project to build exactly that branch (writing the site's env vars and secrets to its preview environment), pushes, and closes it again in two steps: as soon as Cloudflare has queued the build, the preview branch settings go back as they were (so no other branch builds); once the build is over, the env vars it added are removed and plain values it replaced come back. Both also run on a failure or Ctrl-C. Cloudflare never returns a secret's value, so a preview secret it replaced keeps the site's value (it says how many). If closing fails, it says so: `cf-sites sync` then sets the preview branch settings to what `sites.json` says, but leftover preview env vars have to be removed in the dashboard.

The domain keeps serving `main`; a release never replaces it. A release branch is never moved (`release` refuses a name that already exists), so its dated URL keeps showing the same build. Release builds use the production env vars and secrets (they are previews to Cloudflare, so cf-sites copies them to the preview environment). Only release branches build as previews, so other branches do not use the build quota. Promoting a release is merging it into `main`.

Retention: Cloudflare keeps a project's 100 most recent builds, plus any from the last 30 days. Builds of `main` count too, so a release survives as long as the project has had fewer than 100 builds since.

## What your build has to do

Read `MODE`. With Vite or SvelteKit, for example:

```json
"build": "vite build --mode ${MODE:-production}"
```

which picks up `.env.demo` for `demo.etherplay.io`. Commit the `.env.<mode>` files that hold no secrets; put real secrets in a `*.local` file named by `secretsFrom` (gitignored) and let `sync` push them.

## Limits worth knowing

- Cloudflare Pages: 100 projects per account (not routinely raised), 500 builds per month on the free plan, one build at a time. Every site connected to a repo builds on each push to its branch, so several sites per repo use builds fast: keep `previews` off and use `watch` when sites share a repo with unrelated code.
- An apex domain (`etherplay.io`) must be a zone in the same Cloudflare account as the project. A subdomain only needs a CNAME to `<project>.pages.dev`, wherever its DNS is.
- A project created through the Git integration cannot be switched to Direct Upload, and cf-sites refuses to adopt a Direct Upload project or one built from another repo.

## License

AGPL-3.0-only
