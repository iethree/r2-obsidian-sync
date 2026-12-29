# PrivateSync

An Obsidian plugin and a Cloudflare Worker that sync your vaults through your
own R2 bucket. File contents and names are encrypted on your device, so
Cloudflare stores only ciphertext.

This is a personal project for one user with several devices. It has no vault
sharing between users and no hosted service: you deploy the Worker to your own
Cloudflare account.

## What it does

- Syncs in both directions between desktop, iOS and Android, a few seconds
  after you stop typing. Obsidian has to be open.
- Handles several vaults under one account, each with its own key.
- Keeps only the latest version of each file. There is no version history: old
  versions are removed from the server automatically, and a deleted or
  overwritten file **can't be recovered from it**. Obsidian's own trash and its
  File recovery core plugin are the only fallback. See
  [Deleted and overwritten files](docs/install.md#deleted-and-overwritten-files).
- Merges edits to the same text file from two devices. If it can't merge them,
  it keeps both versions.
- Leaves `.obsidian/` alone unless you turn on config sync.

## Encryption

Files are encrypted with XChaCha20-Poly1305. The master key is wrapped with your
passphrase (through Argon2id), with a recovery key, and with each device's
X-Wing key. X-Wing combines ML-KEM-768 and X25519, and is where the
post-quantum part comes in.

On each device, the plugin keeps an unencrypted, compressed copy of the text of
your synced notes in its local database, so that it can merge edits.

The server can still see object counts, approximate sizes, edit times and which
device made each change. It can also delete or withhold data. The
[threat model](docs/technical-plan.md#2-threat-model) covers the rest.

**If you lose your passphrase, your recovery key and every set-up device, your
synced data is gone.** Nobody can reset it for you.

## Setup

You need [Bun](https://bun.com), Obsidian 1.6.6 or later, and a Cloudflare
account with R2 turned on.

1. [Deploy the Worker](docs/deploy.md). No domain is hard-coded: set
   `WORKER_DOMAIN` to your own hostname (for example `sync.example.com`) in
   `apps/worker/.env`, then run `bun run deploy` in `apps/worker`. Leave it unset
   to use `workers.dev`. See
   [Choose the Worker URL](docs/deploy.md#3-choose-the-worker-url).
2. [Install the plugin](docs/install.md) on each device. Enter your Worker URL
   during setup, then set up the first device and pair the others with it.

## Development

This is a Bun workspace. Run these from the repository root:

```bash
bun install
bun run check       # formatting, types and tests; CI runs this too
bun test            # tests only
bun run typecheck   # types only
bun run fmt         # format the code
```

To run the Worker locally, see
[Local development](docs/deploy.md#local-development).

| Path                                           | Contents                                               |
| ---------------------------------------------- | ------------------------------------------------------ |
| [`apps/plugin`](apps/plugin/README.md)         | The Obsidian plugin                                    |
| `apps/worker`                                  | The Worker, its Durable Objects and R2 access          |
| [`packages/crypto`](packages/crypto/README.md) | Keys, encryption and the encrypted formats             |
| `packages/protocol`                            | API and object schemas shared by plugin and Worker     |
| [`tests/e2e`](tests/e2e/README.md)             | Simulated devices syncing through the real Worker code |

Code in `apps/plugin` and `packages/` also runs on phones, so it can't use Node
or Bun APIs. The type check and tests enforce this.

Pushing to `main` deploys the Worker with `bun run deploy`, and publishes a
plugin release with the next version if the plugin's code has changed (see
[With BRAT](docs/install.md#with-brat)). For a custom domain, set the repository
variable `WORKER_DOMAIN` (Settings > Secrets and variables > Actions >
Variables) to the same hostname. If the Worker already has a custom domain and
the variable is missing, the deploy fails on purpose instead of moving the
Worker. See
[Deploy from GitHub Actions](docs/deploy.md#deploy-from-github-actions).

The design is in [docs/technical-plan.md](docs/technical-plan.md). The automated
tests don't cover real phones; use the
[mobile checklist](docs/mobile-testing.md) for those.
