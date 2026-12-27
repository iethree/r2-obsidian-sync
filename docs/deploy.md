# Deploy the Worker

The sync server is one Cloudflare Worker (`apps/worker`) with two Durable
Objects and one R2 bucket. You deploy it once, to your own Cloudflare account.
Then you install the plugin on each device (see [install.md](install.md)).

The Worker holds only ciphertext and opaque IDs. Your passphrase and keys never
leave your devices.

## What you need

- A Cloudflare account. The Workers Free plan supports SQLite-backed Durable
  Objects. R2 must be turned on for the account (R2 in the dashboard). R2 asks
  for a payment method even when your usage stays inside the free tier.
- The zone `infopanel.org` in the same account. `wrangler.jsonc` serves the
  Worker at the custom domain `privatesync.infopanel.org`, and Cloudflare can
  only create a custom domain in a zone the account holds (see
  [step 4](#4-the-worker-url) to use another domain).
- [Bun](https://bun.com) and a clone of this repository.

Wrangler is a dev dependency of `apps/worker`, so you do not install it
globally. Run every command below from `apps/worker` with `bunx wrangler`.

```bash
bun install          # from the repository root
cd apps/worker
bunx wrangler login  # opens a browser to authorise Wrangler
```

## 1. Create the R2 bucket

`wrangler.jsonc` binds the bucket `privatesync` as `BUCKET`. Create it:

```bash
bunx wrangler r2 bucket create privatesync
```

To use another bucket name, create that bucket and change `bucket_name` in
`wrangler.jsonc` to match. Keep the binding name `BUCKET`. Do not give the
bucket public access or a public domain. The Worker is the only client.

## 2. Choose the admin secret

`ADMIN_SECRET` lets the first device enrol (see
[install.md](install.md#first-device)). It also authorises garbage collection.
Anyone who has it can enrol a device. That device can read the ciphertext and
add commits, but it cannot decrypt anything without your passphrase.

Generate a long random value and save it in your password manager:

```bash
openssl rand -base64 32
```

## 3. Deploy

`wrangler.jsonc` declares `ADMIN_SECRET` as a required secret. Upload the secret
with the first deploy. Put it in a file outside the repository, deploy, then
delete the file:

```bash
printf 'ADMIN_SECRET=%s\n' '<your admin secret>' > ~/privatesync-secrets.env
bunx wrangler deploy --secrets-file ~/privatesync-secrets.env
rm ~/privatesync-secrets.env
```

`bun run deploy` runs `wrangler deploy` with no options. Use it for later
deploys: the secret stays set between deploys. Or let GitHub Actions deploy on
each push to `main` (see
[Deploy from GitHub Actions](#deploy-from-github-actions)).

The first deploy creates the Worker `privatesync`. It also attaches the custom
domain `privatesync.infopanel.org`: Cloudflare adds the DNS record and the
certificate, which can take a few minutes to become active. If the hostname
already has a DNS record, the deploy fails; delete that record and deploy again.

The first deploy also runs the Durable Object migration `v1`, which creates the
SQLite-backed classes `AccountDO` and `VaultDO`. Do not edit or remove that
migration after the first deploy.

To change the secret later:

```bash
bunx wrangler secret put ADMIN_SECRET   # prompts for the new value
```

A new admin secret does not revoke devices that are already enrolled. Each
device keeps its own device token.

To check the config without deploying, run `bunx wrangler deploy --dry-run`. It
lists the bindings `ACCOUNT`, `VAULT` and `BUCKET`.

## 4. The Worker URL

The Worker answers at:

```text
https://privatesync.infopanel.org
```

The plugin asks for this URL during setup. `wrangler.jsonc` sets
`workers_dev` to `false`, so there is no `workers.dev` URL.

To check that the Worker answers, send a request without a token. A `401`
response with `missing bearer device token` means the Worker is running:

```bash
curl -i https://privatesync.infopanel.org/v1/vaults
```

To use another domain, change `pattern` in the `routes` entry of
`wrangler.jsonc` to a hostname in a zone of your account, and deploy again. To
use the `workers.dev` URL instead, remove `routes` and set `workers_dev` to
`true`; the URL is then `https://privatesync.<your-subdomain>.workers.dev`.

## Deploy from GitHub Actions

The workflow `.github/workflows/release.yml` runs on every push to `main`, and
from the Actions tab (Run workflow). It runs `bun run check`, then
`wrangler deploy` from `apps/worker`, then publishes a plugin release if
`apps/plugin/manifest.json` has a new version (see
[install.md](install.md#with-brat)). Runs go one at a time, so an older commit
never deploys over a newer one.

Before the first run:

1. Do the first deploy by hand ([step 3](#3-deploy)), so that the bucket
   exists and `ADMIN_SECRET` is set. The workflow does not set the secret, and
   `wrangler deploy` fails while a required secret is missing.
2. Create a Cloudflare API token from the "Edit Cloudflare Workers" template
   (My Profile > API Tokens > Create Token). Limit it to your account and to
   the zone `infopanel.org`.
3. In the GitHub repository, open Settings > Secrets and variables > Actions
   and add two repository secrets:
   - `CLOUDFLARE_API_TOKEN`: the token.
   - `CLOUDFLARE_ACCOUNT_ID`: the account ID, shown on the account's Workers
     & Pages overview page.

## Local development

To run the Worker on your machine instead (for example, to try the plugin
against it):

```bash
cd apps/worker
cp .dev.vars.example .dev.vars   # then set ADMIN_SECRET
bun run dev                      # wrangler dev, on http://localhost:8787
```

`wrangler dev` keeps local R2 and Durable Object data in `.wrangler/`. Both
`.dev.vars` and `.wrangler/` are git-ignored.

## Storage growth and cleanup

By default the plugin keeps every version of every file, so the bucket only
grows. To limit history, open the plugin's settings, find **History and
cleanup**, and set **Keep history** to a number of days (**Days of history**).
Then run **Clean up now**, or the **Clean up old versions** command.

- Cleanup first shows a dry run: what it would prune and how many chunks it
  would delete. It then asks for the admin secret. The secret is used only for
  that run and is never stored. The Worker's `POST /v1/vaults/:v/gc` route
  requires it as well as a device token.
- It keeps every version from the last N days, plus each file as it was at the
  cutoff. Older history is folded into a checkpoint at the cutoff. The server can
  only prune the start of the log, so finer thinning (such as one version a day)
  isn't available.
- Other devices can keep syncing during cleanup. Each push lists the chunks
  its commit uses (the Worker already sees chunk IDs as R2 keys, so this
  reveals nothing new). The vault's Durable Object keeps a registry of stored
  chunks. It refuses a commit that lists a chunk cleanup is deleting or has
  deleted, and the device then uploads that chunk again. Cleanup also keeps
  chunks that a commit made after it read the log uses.
- The registry is filled as chunks are uploaded. Chunks stored before it
  existed are checked in R2 once, the first time a device asks about them, and
  then recorded. It does not notice objects deleted from R2 another way (in the
  dashboard, or by a lifecycle rule). Don't delete chunk objects by hand: use
  cleanup.
- Cleanup and the missing-chunk check send chunk IDs in batches of at most 1000.
  The Worker makes at most one R2 call per ID, and only for chunks the registry
  doesn't know yet. At most 990 per request, so with its few Durable Object
  calls it stays within the Workers limit of 1000 subrequests per request.
  Commits are checked against the registry with no R2 calls.
