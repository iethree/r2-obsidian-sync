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
- Optional: a domain whose zone is in the same account, to serve the Worker at
  a hostname such as `sync.example.com`. Cloudflare can only create a custom
  domain in a zone the account holds. Without one, the Worker is served at its
  `workers.dev` URL (see [step 3](#3-choose-the-worker-url)).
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
[install.md](install.md#3-set-up-the-first-device)). It is used for nothing else.
Anyone who has it can enrol a device. That device can read the ciphertext and
add commits, but without your passphrase it cannot decrypt or delete anything.

Generate a long random value and save it in your password manager:

```bash
openssl rand -base64 32
```

## 3. Choose the Worker URL

The domain is set in one place, the variable `WORKER_DOMAIN`. Nothing in the
repository names a domain. Choose one of these:

- **A custom domain.** Set `WORKER_DOMAIN` to a bare hostname in a zone of your
  account, such as `sync.example.com` (no `https://`, no path). For deploys
  from your machine, put it in `apps/worker/.env`, which is git-ignored:

  ```bash
  echo 'WORKER_DOMAIN=sync.example.com' > .env   # in apps/worker
  ```

  For deploys from GitHub Actions, set the repository variable `WORKER_DOMAIN`
  too (see [Deploy from GitHub Actions](#deploy-from-github-actions)). The
  Worker is then served only at `https://sync.example.com`; `workers.dev`
  stays off.

- **workers.dev.** Leave `WORKER_DOMAIN` unset. The Worker is served at
  `https://privatesync.<your-subdomain>.workers.dev`.

`bun run deploy` (in `apps/worker`) runs `scripts/deploy.ts`, which reads
`WORKER_DOMAIN` and runs `wrangler deploy --domain <hostname>`, or plain
`wrangler deploy` when it is unset. Other options go to `wrangler deploy`
unchanged.

To move a Worker from one custom domain to another, change `WORKER_DOMAIN` and
deploy: the deploy replaces the Worker's custom domains with the new one. A
deploy with `WORKER_DOMAIN` unset does not remove a custom domain the Worker
already has. With Cloudflare credentials in the environment (as in GitHub
Actions), `bun run deploy` fails in that case and names the domain to set, so
a missing variable never quietly moves a live Worker to `workers.dev`. To move
to `workers.dev`, first remove the custom domain in the dashboard (Workers &
Pages > privatesync > Settings > Domains & Routes).

## 4. Deploy

`wrangler.jsonc` declares `ADMIN_SECRET` as a required secret. Upload the secret
with the first deploy. Put it in a file outside the repository, deploy, then
delete the file:

```bash
printf 'ADMIN_SECRET=%s\n' '<your admin secret>' > ~/privatesync-secrets.env
bun run deploy --secrets-file ~/privatesync-secrets.env
rm ~/privatesync-secrets.env
```

Use `bun run deploy` with no options for later deploys: the secret stays set
between deploys. Or let GitHub Actions deploy on each push to `main` (see
[Deploy from GitHub Actions](#deploy-from-github-actions)).

The first deploy creates the Worker `privatesync`. With `WORKER_DOMAIN` set, it
also attaches the custom domain: Cloudflare adds the DNS record and the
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

To check the config without deploying, run `bun run deploy --dry-run`. It
lists the bindings `ACCOUNT`, `VAULT` and `BUCKET`.

## 5. The Worker URL

The Worker answers at `https://<WORKER_DOMAIN>`, or at
`https://privatesync.<your-subdomain>.workers.dev` when `WORKER_DOMAIN` is
unset. The deploy prints the URL. The plugin asks for it during setup.

To check that the Worker answers, send a request without a token. A `401`
response with `missing bearer device token` means the Worker is running:

```bash
curl -i https://sync.example.com/v1/vaults   # your Worker URL
```

## Deploy from GitHub Actions

The workflow `.github/workflows/release.yml` runs on every push to `main`, and
from the Actions tab (Run workflow). It runs `bun run check`, then
`bun run deploy` from `apps/worker`, then publishes a plugin release if the
plugin has changed since the last one (see [install.md](install.md#with-brat)).
If a step fails, the later ones don't run. Runs go one at a time, in push order.
Don't rerun an old run: it deploys that commit's Worker again, though it never
releases that commit's plugin. The workflow never pushes to `main`.

Before the first run:

1. Do the first deploy by hand ([step 4](#4-deploy)), so that the bucket
   exists and `ADMIN_SECRET` is set. The workflow does not set the secret, and
   `wrangler deploy` fails while a required secret is missing.
2. Create a Cloudflare API token from the "Edit Cloudflare Workers" template
   (My Profile > API Tokens > Create Token). Limit it to your account and,
   for a custom domain, to its zone.
3. In the GitHub repository, open Settings > Secrets and variables > Actions
   and add two repository secrets:
   - `CLOUDFLARE_API_TOKEN`: the token.
   - `CLOUDFLARE_ACCOUNT_ID`: the account ID, shown on the account's Workers
     & Pages overview page.
4. For a custom domain, open the Variables tab on the same page and add the
   repository variable `WORKER_DOMAIN`, for example `sync.example.com`. Leave
   it unset to deploy to `workers.dev`. If the Worker already has a custom
   domain and the variable is unset, the deploy fails and names the domain to
   set.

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

## Requests

The Workers Free plan allows
[100,000 requests a day](https://developers.cloudflare.com/workers/platform/limits/).
When a device pulls, small files share requests: up to 48 files or 2 MiB in
each, so 300 notes take about 8 requests. Chunks over about 230 KB take one
request each. Every chunk is one R2 read (a Class B operation) either way.

This needs the plugin and the Worker to both be up to date. An older plugin
works with a newer Worker, and a newer plugin with an older Worker, with one
request per chunk. After you update the Worker, restart Obsidian so that the
plugin notices.

## Storage growth and cleanup

The bucket holds the latest version of each file and nothing older, apart from
what has been replaced since the last cleanup. The plugin cleans up by itself,
in the background after a sync. There is nothing to configure or run, and it does
not use `ADMIN_SECRET`.

**When it runs.** The Worker counts the changes since the last cleanup, so this
holds for the whole vault, however many devices it has:

| Since the last cleanup             | Next cleanup                                   |
| ---------------------------------- | ---------------------------------------------- |
| 200 changes or more                | After at least 1 hour                          |
| 1 to 199 changes                   | After 24 hours                                 |
| None                               | After 7 days, to remove leftovers              |
| It stopped partway, or hit a limit | After 6 hours, by any device, where it stopped |

A device looks at this 10 to 120 seconds after its first sync, then every 22 to
38 minutes. The times are random, so that your devices don't all start at once.
So a small vault that is edited all day is cleaned up a few times a day, and one
that is hardly used within about a day of a change, once a device is open. A
device that has not finished syncing leaves cleanup to a later time.

**What it does.** Each step is checked before anything is deleted:

1. The plugin works out the current files from the server's log and compares
   them with its own records.
2. It uploads them as an encrypted checkpoint, reads that back, decrypts it and
   compares it.
3. It checks that the server stores every chunk the checkpoint lists.
4. The Worker deletes the commits before the checkpoint, and the older
   checkpoints.
5. The Worker deletes the chunks that neither the checkpoint nor a later commit
   uses. This includes chunks from uploads that were never committed, once they
   are 3 days old.

If a check fails, nothing is deleted and the plugin says so (see
[install.md](install.md#deleted-and-overwritten-files)). If it is interrupted,
the next cleanup carries on. Other devices can keep syncing meanwhile.

**The first cleanup** of a vault that version 0.1.0 synced deletes its whole
history: every older version and every deleted file, for good. It can start
within about two minutes of the first sync on an updated device.
One cleanup deletes at most 5,000 commits and 3,000 chunks, and an unfinished
one goes on after 6 hours, so a large history takes several days. These limits
keep it well within the 100,000 rows that the
[Free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/)
lets Durable Objects write per day; past that, syncing stops until midnight UTC.

## Update

Update the Worker first, then the plugin on every device. To update from 0.1.0,
follow the steps in [install.md](install.md#update-from-010): sync every device
before you start, because the first cleanup deletes old versions for good. An
older plugin can't open the local database of a device that has been updated, so
there is no way back.

To update the Worker, get the new code, run `bun install` in the repository root,
then `bun run deploy` in `apps/worker`. Or push to `main` (see
[Deploy from GitHub Actions](#deploy-from-github-actions)). A push also releases
the plugin if it changed, and BRAT may install it right away. So while updating
from 0.1.0, don't push until every device has synced.

While old and new versions are mixed:

- A new plugin with an old Worker syncs, but does not clean up. Restart Obsidian
  after you update the Worker, so that the plugin notices.
- Version 0.1.0 keeps syncing with the new Worker. Its "Clean up old versions"
  command does not work: the Worker refuses it, also with the right admin
  secret, and asks you to update the plugin. If the old plugin is downloading a
  version just as it is replaced, that sync fails, and the next one works.
- Builds from before 0.1.0 that don't list the chunks of their commits can't push
  once a cleanup has deleted chunks. They get `chunk_list_required` until they
  are updated.

## The bucket and the API

Things to know if you look at them:

- `POST /v1/vaults/:v/gc` needs a management proof, made with a key derived from
  your master key, as well as a device token. A stolen device token can't delete
  anything. See the [threat model](technical-plan.md#2-threat-model).
- The vault's Durable Object keeps a registry of stored chunks. It refuses a
  commit that lists a chunk that is being deleted or is gone, and the device then
  uploads that chunk again.
- The registry does not notice objects deleted from R2 another way (in the
  dashboard, or by a lifecycle rule), and there is no older version to fall back
  on. Don't delete objects by hand, and don't set lifecycle rules on the bucket.
- Each cleanup request deletes at most 1,000 commits or 500 chunks, which keeps it
  within the Free plan's
  [limits per request](https://developers.cloudflare.com/workers/platform/limits/).
