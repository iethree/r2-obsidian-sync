// `bun run deploy`: runs `wrangler deploy`, serving the Worker at the custom
// domain in WORKER_DOMAIN. This variable is the one place to set your domain:
// in the environment, in apps/worker/.env (git-ignored; Bun loads it), or as
// the GitHub Actions repository variable WORKER_DOMAIN (docs/deploy.md).
//
// With WORKER_DOMAIN unset the Worker is served at its workers.dev URL. Before
// such a deploy, if Cloudflare credentials are in the environment (as in CI),
// this script fails if the Worker already has a custom domain, so a missing
// setting never quietly moves a live Worker to workers.dev. Wrangler leaves a
// custom domain attached when a deploy does not name it, but it turns
// workers.dev on, and the domain then no longer matches the config.
//
// Other arguments go to `wrangler deploy` unchanged, for example
// `bun run deploy --dry-run` or `bun run deploy --secrets-file <file>`.

/** Checks WORKER_DOMAIN and returns the hostname, or undefined when unset. */
export function parseWorkerDomain(
  value: string | undefined,
): string | undefined {
  const domain = value?.trim();
  if (!domain) return undefined;
  // A hostname of two or more labels: no scheme, port, path or wildcard.
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => label.test(l))) {
    throw new Error(
      `WORKER_DOMAIN must be a bare hostname such as sync.example.com, not "${domain}"`,
    );
  }
  return domain.toLowerCase();
}

/** The `wrangler deploy` arguments for a domain (or none) and extra args. */
export function wranglerDeployArgs(
  domain: string | undefined,
  extra: readonly string[],
): string[] {
  return ["deploy", ...(domain ? ["--domain", domain] : []), ...extra];
}

/** The hostnames of the custom domains attached to a Worker. */
async function fetchCustomDomains(
  accountId: string,
  apiToken: string,
  workerName: string,
): Promise<string[]> {
  const url = new URL(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains`,
  );
  url.searchParams.set("service", workerName);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${apiToken}` },
  });
  const body = (await response.json()) as {
    success?: boolean;
    errors?: { message?: string }[];
    result?: { hostname: string; service: string }[];
  };
  if (!response.ok || !body.success) {
    const reason = body.errors?.map((e) => e.message).join("; ");
    throw new Error(
      `listing custom domains failed: HTTP ${response.status} ${reason ?? ""}`,
    );
  }
  return (body.result ?? [])
    .filter((d) => d.service === workerName)
    .map((d) => d.hostname);
}

async function main(): Promise<number> {
  const extra = process.argv.slice(2);
  let domain: string | undefined;
  try {
    domain = parseWorkerDomain(process.env.WORKER_DOMAIN);
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!domain && !extra.includes("--dry-run") && accountId && apiToken) {
    const { default: config } = await import("../wrangler.jsonc");
    const workerName = (config as { name: string }).name;
    let attached: string[];
    try {
      attached = await fetchCustomDomains(accountId, apiToken, workerName);
    } catch (error) {
      console.error(
        `WORKER_DOMAIN is not set, and checking whether "${workerName}" has a custom domain failed (${(error as Error).message}). Set WORKER_DOMAIN, or give the API token permission to read Workers.`,
      );
      return 1;
    }
    if (attached.length > 0) {
      console.error(
        [
          `WORKER_DOMAIN is not set, but the Worker "${workerName}" is served at ${attached.join(", ")}.`,
          `Set WORKER_DOMAIN=${attached[0]} (in GitHub: Settings > Secrets and variables > Actions > Variables)`,
          `and deploy again. To move the Worker to workers.dev, first remove the custom domain in the`,
          `Cloudflare dashboard. See docs/deploy.md.`,
        ].join("\n"),
      );
      return 1;
    }
  }

  console.log(
    domain
      ? `Deploying to the custom domain ${domain}.`
      : "WORKER_DOMAIN is not set: deploying to workers.dev.",
  );
  const args = wranglerDeployArgs(domain, extra);
  const proc = Bun.spawn([process.execPath, "x", "wrangler", ...args], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  return await proc.exited;
}

if (import.meta.main) process.exit(await main());
