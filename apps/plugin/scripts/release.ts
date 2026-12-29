// `bun run release`: builds the plugin and says whether it needs a new GitHub
// release, and with which version. Only `bun run release --publish` creates
// one; .github/workflows/release.yml runs that on every push to main.
//
// The plugin needs a release if its built files differ from the assets of the
// last release. The build gives the same bytes every time and in any folder,
// so this covers the shared packages and dependencies, and ignores docs, tests
// and the Worker. It also catches changes that an earlier run failed to
// release. The version is written only into the released manifest.json; the one
// in the repository is a minimum (docs/install.md, "With BRAT").

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";

export const ASSET_NAMES = ["main.js", "manifest.json", "styles.css"] as const;
export type Assets = Record<(typeof ASSET_NAMES)[number], Uint8Array>;

/** Releases made by the workflow's token have this author. */
export const WORKFLOW_AUTHOR = "github-actions[bot]";

/** The fields used from GitHub's release objects. */
export interface Release {
  id: number;
  tag_name: string;
  draft: boolean;
  author: { login: string } | null;
  assets: { name: string; state: string }[];
}

export interface GitHub {
  /** The commit at the tip of main. */
  mainSha(): Promise<string>;
  /** Every release, including pre-releases and drafts. */
  releases(): Promise<Release[]>;
  tags(): Promise<string[]>;
  download(tag: string): Promise<Assets>;
  /** Creates a draft for the commit, with all assets uploaded. */
  createDraft(version: string, sha: string, assets: Assets): Promise<void>;
  publishDraft(version: string): Promise<void>;
  deleteDraft(id: number): Promise<void>;
}

const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

/** The version in a tag (0.1.0 or v0.1.0), or undefined for other tags. */
function tagVersion(tag: string): string | undefined {
  const version = tag.replace(/^v/, "");
  return VERSION.test(version) ? version : undefined;
}

/** The highest version among tags, by semver order. */
function highestVersion(tags: readonly string[]): string | undefined {
  return tags
    .map(tagVersion)
    .filter((v) => v !== undefined)
    .sort(Bun.semver.order)
    .at(-1);
}

/** The version that follows: 0.1.0 > 0.1.1, 0.2.0-beta.1 > 0.2.0-beta.2. */
function increment(version: string): string {
  const dash = version.indexOf("-");
  if (dash === -1) {
    const [major, minor, patch] = version.split(".");
    return `${major}.${minor}.${Number(patch) + 1}`;
  }
  // Stay on the pre-release. Leaving it (0.2.0) is a decision, made by raising
  // the version in the repository.
  const parts = version.slice(dash + 1).split(".");
  const last = parts.at(-1)!;
  if (/^\d+$/.test(last)) parts[parts.length - 1] = String(Number(last) + 1);
  else parts.push("1");
  return `${version.slice(0, dash)}-${parts.join(".")}`;
}

/**
 * The version to release next: the repository's version if it is higher than
 * every tag, otherwise the one after the highest tag.
 */
export function nextVersion(
  repositoryVersion: string,
  tags: readonly string[],
): string {
  if (!VERSION.test(repositoryVersion)) {
    throw new Error(
      `version "${repositoryVersion}" in apps/plugin/manifest.json is not x.y.z or x.y.z-pre`,
    );
  }
  const highest = highestVersion(tags);
  return !highest || Bun.semver.order(repositoryVersion, highest) > 0
    ? repositoryVersion
    : increment(highest);
}

type Manifest = Record<string, unknown> & { version: string };

function parseManifest(bytes: Uint8Array): Manifest {
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** The files that differ, ignoring the version in manifest.json. */
export function changedFiles(released: Assets, built: Assets): string[] {
  return ASSET_NAMES.filter((name) => {
    if (Buffer.compare(released[name], built[name]) === 0) return false;
    if (name !== "manifest.json") return true;
    try {
      const withoutVersion = (bytes: Uint8Array) => ({
        ...parseManifest(bytes),
        version: "",
      });
      return !Bun.deepEquals(
        withoutVersion(released[name]),
        withoutVersion(built[name]),
        true,
      );
    } catch {
      return true; // Not JSON, so the release is broken.
    }
  });
}

/** Why the plugin needs a release, or undefined if it doesn't. */
async function releaseReason(
  github: GitHub,
  published: readonly Release[],
  version: string,
  built: Assets,
): Promise<string | undefined> {
  const lastVersion = highestVersion(published.map((r) => r.tag_name));
  const last = published.find((r) => tagVersion(r.tag_name) === lastVersion);
  if (!lastVersion || !last) return "there is no release yet";
  if (version === parseManifest(built["manifest.json"]).version) {
    return `the version in the repository was raised to ${version}`;
  }
  const missing = ASSET_NAMES.filter(
    (name) =>
      !last.assets.some((a) => a.name === name && a.state === "uploaded"),
  );
  if (missing.length > 0) {
    return `release ${last.tag_name} has no ${missing.join(", ")}`;
  }
  const changed = changedFiles(await github.download(last.tag_name), built);
  if (changed.length === 0) return undefined;
  return `${changed.join(", ")} changed since ${last.tag_name}`;
}

/** Releases the build if needed. Returns the version, or undefined if not. */
export async function release(options: {
  github: GitHub;
  /** The commit that was built. */
  sha: string;
  built: Assets;
  /** False only reports what would happen. */
  publish: boolean;
  log: (message: string) => void;
}): Promise<string | undefined> {
  const { github, sha, built, publish, log } = options;

  // Otherwise a rerun for an old commit would release old code as the newest
  // version. Nothing is lost: the newer commit has its own run.
  const mainSha = await github.mainSha();
  if (sha !== mainSha) {
    log(`Commit ${sha} is not the tip of main (${mainSha}).`);
    if (publish) {
      log("Not releasing: the run for the newest commit does that.");
      return undefined;
    }
  }

  const releases = await github.releases();
  // A run that stopped halfway leaves a draft. Nobody can have installed it, so
  // its version is free again. Drafts that people made keep theirs.
  const leftovers = releases.filter(
    (r) => r.draft && r.author?.login === WORKFLOW_AUTHOR,
  );
  // Tags count too: the version of a deleted release may be installed.
  const taken = [
    ...releases.filter((r) => !leftovers.includes(r)).map((r) => r.tag_name),
    ...(await github.tags()),
  ];
  const manifest = parseManifest(built["manifest.json"]);
  const version = nextVersion(manifest.version, taken);
  const reason = await releaseReason(
    github,
    releases.filter((r) => !r.draft),
    version,
    built,
  );
  if (!reason) {
    log("The plugin has not changed since the last release.");
    return undefined;
  }
  log(`${publish ? "Releasing" : "Would release"} ${version}: ${reason}.`);
  if (!publish) return version;

  for (const draft of leftovers) {
    log(`Deleting the unfinished draft ${draft.tag_name}.`);
    await github.deleteDraft(draft.id);
  }
  // Draft first, so that a release is never visible without its assets.
  await github.createDraft(version, sha, {
    ...built,
    "manifest.json": new TextEncoder().encode(
      `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
    ),
  });
  await github.publishDraft(version);
  log(`Released ${version}.`);
  return version;
}

async function readAssets(folder: string): Promise<Assets> {
  const read = (name: string) => Bun.file(join(folder, name)).bytes();
  return {
    "main.js": await read("main.js"),
    "manifest.json": await read("manifest.json"),
    "styles.css": await read("styles.css"),
  };
}

async function withTempFolder<T>(
  use: (folder: string) => Promise<T>,
): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "plugin-release-"));
  try {
    return await use(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** GitHub through the `gh` command, which reads GH_TOKEN. */
function ghCli(repo: string): GitHub {
  const list = async <T>(path: string): Promise<T[]> => {
    const url = `repos/${repo}/${path}?per_page=100`;
    const pages: T[][] = await $`gh api --paginate --slurp ${url}`
      .quiet()
      .json();
    return pages.flat();
  };
  return {
    async mainSha() {
      const ref = await $`gh api repos/${repo}/git/ref/heads/main`
        .quiet()
        .json();
      return ref.object.sha;
    },
    releases: () => list<Release>("releases"),
    tags: async () =>
      (await list<{ name: string }>("tags")).map((tag) => tag.name),
    download: (tag) =>
      withTempFolder(async (folder) => {
        const patterns = ASSET_NAMES.flatMap((name) => ["--pattern", name]);
        await $`gh release download ${tag} --repo ${repo} --dir ${folder} ${patterns}`.quiet();
        return await readAssets(folder);
      }),
    createDraft: (version, sha, assets) =>
      withTempFolder(async (folder) => {
        for (const name of ASSET_NAMES) {
          await Bun.write(join(folder, name), assets[name]);
        }
        const files = ASSET_NAMES.map((name) => join(folder, name));
        // A version with a suffix (0.2.0-beta.1) is a pre-release. BRAT
        // installs those too; Obsidian's own updater ignores them.
        const flags = version.includes("-") ? ["--prerelease"] : [];
        await $`gh release create ${version} ${files} --repo ${repo} --target ${sha} --title ${version} --generate-notes --draft ${flags}`.quiet();
      }),
    async publishDraft(version) {
      await $`gh release edit ${version} --repo ${repo} --draft=false`.quiet();
    },
    async deleteDraft(id) {
      await $`gh api --method DELETE repos/${repo}/releases/${id}`.quiet();
    },
  };
}

async function main(args: readonly string[]): Promise<number> {
  const publish = args.includes("--publish");
  if (args.some((arg) => arg !== "--publish")) {
    console.error("Usage: bun run release [--publish]");
    return 1;
  }
  const plugin = resolve(import.meta.dir, "..");
  try {
    if (publish && (await $`git status --porcelain`.cwd(plugin).text())) {
      console.error("There are uncommitted changes. Commit them first.");
      return 1;
    }
    const repo =
      process.env.GITHUB_REPOSITORY ??
      (await $`gh repo view --json nameWithOwner --jq .nameWithOwner`
        .cwd(plugin)
        .quiet()
        .text());
    const sha = await $`git rev-parse HEAD`.cwd(plugin).quiet().text();
    await $`bun run build`.cwd(plugin);
    await release({
      github: ghCli(repo.trim()),
      sha: sha.trim(),
      built: await readAssets(plugin),
      publish,
      log: console.log,
    });
    return 0;
  } catch (error) {
    if (error instanceof $.ShellError) console.error(error.stderr.toString());
    console.error(error instanceof Error ? error.message : error);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
