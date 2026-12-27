# privatesync

Syncs Obsidian vaults to a Cloudflare R2 bucket with end-to-end, post-quantum
encryption. See [spec.md](spec.md) for the requirements and
[docs/technical-plan.md](docs/technical-plan.md) for the design.

## Getting started

1. [Deploy the Worker](docs/deploy.md): create the R2 bucket, set
   `ADMIN_SECRET`, run `wrangler deploy` and find the Worker URL. After that,
   `.github/workflows/release.yml` deploys on each push to `main`.
2. [Install the plugin](docs/install.md): build it, install it by hand or with
   BRAT on desktop and mobile, set up the first device, and pair the others.
   The same workflow publishes a release for BRAT when the plugin's
   `manifest.json` version changes.
3. [Test on phones](docs/mobile-testing.md): a manual checklist for iOS and
   Android, including the crypto benchmark command.

## Layout

A [Bun workspaces](https://bun.com/docs/pm/workspaces) monorepo:

| Path                 | Package                 | Runs in                        |
| -------------------- | ----------------------- | ------------------------------ |
| `packages/crypto/`   | `@privatesync/crypto`   | Obsidian (desktop and mobile)  |
| `packages/protocol/` | `@privatesync/protocol` | Obsidian and the Worker        |
| `apps/worker/`       | `@privatesync/worker`   | Cloudflare Workers             |
| `apps/plugin/`       | `@privatesync/plugin`   | Obsidian (desktop and mobile)  |
| `tests/e2e/`         | `@privatesync/e2e`      | `bun test` (plugin + Worker)   |
| `docs/`              |                         | Design, deploy and format docs |

Each package has its code in `src/` and its tests next to it as `*.test.ts`.

### TypeScript configs

- `tsconfig.base.json`: the shared strict compiler options.
- `tsconfig.browser.json`: `packages/*` and `apps/plugin` extend it. It has the
  `ESNext` and `DOM` libs and no Bun or Node types, because this code runs in
  Obsidian's browser environment, including mobile.
- `apps/worker/tsconfig.json` uses `@cloudflare/workers-types` instead.
- `tsconfig.test.json`: each package's `tsconfig.test.json` extends it for its
  `*.test.ts` files, which run under `bun test` and so get Bun's types.
- `tests/e2e/tsconfig.json` extends `tsconfig.test.json` and adds the Workers
  types, because the end-to-end tests import both apps.
- `tsconfig.json`: has no files of its own. It references every project above,
  and `bun check` checks each one with its own options.

## Commands

Run these from the repository root.

```bash
bun install         # install dependencies for every workspace
bun test            # run the tests of every workspace
bun run typecheck   # type check every project
bun run fmt         # format the code
bun run check       # check formatting, then type check, then test
```

### Worker

`apps/worker/wrangler.jsonc` declares the R2 bucket `BUCKET`, the
SQLite-backed Durable Objects `AccountDO` and `VaultDO`, and the secret
`ADMIN_SECRET`. Wrangler is for local runs and deploys only; the tests use
`bun test` with `bun:sqlite` in place of Durable Object storage.

```bash
cd apps/worker
cp .dev.vars.example .dev.vars   # then set ADMIN_SECRET
bun run dev                      # wrangler dev
```
