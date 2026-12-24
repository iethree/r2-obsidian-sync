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
- A `workers.dev` subdomain for the account. The dashboard asks you to choose
  one the first time you open Workers & Pages.
- [Bun](https://bun.com) and a clone of this repository.

Wrangler is a dev dependency of `apps/worker`, so you do not install it
globally. Run every command below from `apps/worker` with `bunx wrangler`.

```bash
bun install          # from the repository root
cd apps/worker
bunx wrangler login  # opens a browser to authorise Wrangler
```

## 1. Create the R2 bucket

`wrangler.jsonc` binds the bucket `r2-obsidian-sync` as `BUCKET`. Create it:

```bash
bunx wrangler r2 bucket create r2-obsidian-sync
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
printf 'ADMIN_SECRET=%s\n' '<your admin secret>' > ~/r2os-secrets.env
bunx wrangler deploy --secrets-file ~/r2os-secrets.env
rm ~/r2os-secrets.env
```

`bun run deploy` runs `wrangler deploy` with no options. Use it for later
deploys: the secret stays set between deploys.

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

## 4. Find the Worker URL

`wrangler deploy` prints the URL when it finishes:

```text
https://r2-obsidian-sync.<your-subdomain>.workers.dev
```

You can also find it in the dashboard, under Workers & Pages >
`r2-obsidian-sync` > Settings > Domains & Routes. The plugin asks for this URL
during setup.

To check that the Worker answers, send a request without a token. A `401`
response with `missing bearer device token` means the Worker is running:

```bash
curl -i https://r2-obsidian-sync.<your-subdomain>.workers.dev/v1/vaults
```

To use your own domain, add a custom domain to the Worker in the dashboard. Then
use that URL in the plugin instead.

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

## Coming later

Client-driven garbage collection and retention (plan §4.4, card #11) are not in
the plugin yet. The Worker already has `POST /v1/vaults/:v/gc`, which needs the
admin secret as well as a device token. Until card #11 lands, the plugin never
deletes anything from the bucket, so the bucket only grows.
