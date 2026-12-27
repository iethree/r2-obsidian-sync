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
- Keeps every version of every file by default. You can view, diff and restore
  old versions, and bring back deleted files.
- Merges edits to the same text file from two devices. If it can't merge them,
  it keeps both versions.
- Leaves `.obsidian/` alone unless you turn on config sync.

## Encryption

Files are encrypted with XChaCha20-Poly1305. The master key is wrapped with your
passphrase (through Argon2id), with a recovery key, and with each device's
X-Wing key. X-Wing combines ML-KEM-768 and X25519, and is where the
post-quantum part comes in.

The server can still see object counts, approximate sizes, edit times and which
device made each change. It can also delete or withhold data. The
[threat model](docs/technical-plan.md#2-threat-model) covers the rest.

**If you lose your passphrase, your recovery key and every set-up device, your
synced data is gone.** Nobody can reset it for you.

## Setup

You need [Bun](https://bun.com), Obsidian 1.6.6 or later, and a Cloudflare
account with R2 turned on.

1. [Deploy the Worker](docs/deploy.md). `apps/worker/wrangler.jsonc` is set to
   my domain, `privatesync.infopanel.org`, so
   [change it to yours](docs/deploy.md#4-the-worker-url) first.
2. [Install the plugin](docs/install.md) on each device, then set up the first
   device and pair the others with it.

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

Pushing to `main` deploys the Worker, and publishes a plugin release if the
version in `apps/plugin/manifest.json` is new. See
[Deploy from GitHub Actions](docs/deploy.md#deploy-from-github-actions).

The design is in [docs/technical-plan.md](docs/technical-plan.md). The automated
tests don't cover real phones; use the
[mobile checklist](docs/mobile-testing.md) for those.
