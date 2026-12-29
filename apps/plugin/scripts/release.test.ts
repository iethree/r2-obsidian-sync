import { describe, expect, test } from "bun:test";
import {
  ASSET_NAMES,
  type Assets,
  changedFiles,
  type GitHub,
  nextVersion,
  type Release,
  release,
  WORKFLOW_AUTHOR,
} from "./release";

const encode = (text: string) => new TextEncoder().encode(text);

/** A build with the given code, from a repository at the given version. */
function build(code: string, version = "0.1.0", manifest = {}): Assets {
  return {
    "main.js": encode(code),
    "manifest.json": encode(
      JSON.stringify({ id: "privatesync", version, ...manifest }, null, 2),
    ),
    "styles.css": encode("body {}"),
  };
}

/** GitHub in memory, with failures on demand. */
class FakeGitHub implements GitHub {
  stored: (Release & { files: Partial<Assets> })[] = [];
  extraTags: string[] = [];
  main = "tip";
  failAt?: "upload" | "publish" | "download";
  writes = 0;

  add(
    tag: string,
    files: Partial<Assets>,
    options: { draft?: boolean; author?: string } = {},
  ) {
    this.stored.push({
      id: this.stored.length + 1,
      tag_name: tag,
      draft: options.draft ?? false,
      author: { login: options.author ?? WORKFLOW_AUTHOR },
      assets: Object.keys(files).map((name) => ({ name, state: "uploaded" })),
      files,
    });
  }
  published() {
    return this.stored.filter((r) => !r.draft).map((r) => r.tag_name);
  }

  mainSha = async () => this.main;
  releases = async () => this.stored.map((r) => ({ ...r }));
  tags = async () => [...this.published(), ...this.extraTags];
  async download(tag: string) {
    if (this.failAt === "download") throw new Error("download failed");
    return this.stored.find((r) => r.tag_name === tag)!.files as Assets;
  }
  async createDraft(version: string, _sha: string, assets: Assets) {
    this.writes++;
    if (this.failAt === "upload") {
      this.add(version, { "main.js": assets["main.js"] }, { draft: true });
      throw new Error("upload failed");
    }
    this.add(version, assets, { draft: true });
  }
  async publishDraft(version: string) {
    this.writes++;
    if (this.failAt === "publish") throw new Error("publish failed");
    const draft = this.stored.find((r) => r.tag_name === version && r.draft);
    draft!.draft = false;
  }
  async deleteDraft(id: number) {
    this.writes++;
    this.stored = this.stored.filter((r) => r.id !== id);
  }
}

const run = (
  github: GitHub,
  built: Assets,
  options: { sha?: string; publish?: boolean } = {},
) =>
  release({
    github,
    built,
    sha: options.sha ?? "tip",
    publish: options.publish ?? true,
    log: () => {},
  });

describe("nextVersion", () => {
  test("raises the patch of the highest version, by semver order", () => {
    expect(nextVersion("0.1.0", ["0.1.0"])).toBe("0.1.1");
    expect(nextVersion("0.1.0", ["0.1.10", "0.1.9", "0.1.2"])).toBe("0.1.11");
    expect(nextVersion("0.1.0", ["1.0.0", "0.9.9"])).toBe("1.0.1");
  });

  test("uses the repository's version if it is higher, or the first", () => {
    expect(nextVersion("0.1.0", [])).toBe("0.1.0");
    expect(nextVersion("0.2.0", ["0.1.7"])).toBe("0.2.0");
    expect(nextVersion("0.2.0-beta.1", ["0.1.7"])).toBe("0.2.0-beta.1");
  });

  test("stays on a pre-release until the repository's version leaves it", () => {
    expect(nextVersion("0.2.0-beta.1", ["0.2.0-beta.1"])).toBe("0.2.0-beta.2");
    expect(nextVersion("0.1.0", ["0.2.0-beta.9", "0.2.0-beta.10"])).toBe(
      "0.2.0-beta.11",
    );
    expect(nextVersion("0.2.0-beta", ["0.2.0-beta"])).toBe("0.2.0-beta.1");
    expect(nextVersion("0.2.0", ["0.2.0-beta.2"])).toBe("0.2.0");
    expect(nextVersion("0.2.0", ["0.2.0-beta.2", "0.2.0"])).toBe("0.2.1");
  });

  test("the result is always higher than every tag", () => {
    for (const highest of ["0.1.9", "0.2.0-beta", "1.0.0-rc2", "1.0.0-a-b.9"]) {
      const next = nextVersion("0.1.0", ["0.1.0", highest]);
      expect(Bun.semver.order(next, highest)).toBe(1);
    }
  });

  test("counts v0.2.0 and ignores tags that aren't versions", () => {
    expect(nextVersion("0.1.0", ["v0.2.0", "nightly", "9.9"])).toBe("0.2.1");
  });

  test("rejects a version that isn't x.y.z or x.y.z-pre", () => {
    for (const bad of ["1.0", "v1.0.0", "1.0.0+1", "01.0.0", "1.0.0-", ""]) {
      expect(() => nextVersion(bad, [])).toThrow("is not x.y.z");
    }
  });
});

describe("changedFiles", () => {
  test("ignores the version and formatting of manifest.json", () => {
    expect(changedFiles(build("a", "0.1.7"), build("a"))).toEqual([]);
  });

  test("notices every other difference", () => {
    const old = build("a");
    expect(changedFiles(old, build("b"))).toEqual(["main.js"]);
    expect(
      changedFiles(old, build("a", "0.1.0", { minAppVersion: "1.7.0" })),
    ).toEqual(["manifest.json"]);
    expect(changedFiles(old, { ...old, "styles.css": encode("p {}") })).toEqual(
      ["styles.css"],
    );
    expect(changedFiles({ ...old, "manifest.json": encode("") }, old)).toEqual([
      "manifest.json",
    ]);
  });
});

describe("release", () => {
  test("releases a change once, with the version in manifest.json", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", build("a"));
    expect(await run(github, build("b"))).toBe("0.1.1");
    const files = github.stored.at(-1)!.files as Assets;
    expect(Object.keys(files).sort()).toEqual([...ASSET_NAMES]);
    expect(
      JSON.parse(new TextDecoder().decode(files["manifest.json"])),
    ).toEqual({ id: "privatesync", version: "0.1.1" });
    // A repeated run finds nothing to do, and the next change gets 0.1.2.
    expect(await run(github, build("b"))).toBeUndefined();
    expect(await run(github, build("c"))).toBe("0.1.2");
    expect(github.published()).toEqual(["0.1.0", "0.1.1", "0.1.2"]);
  });

  test("compares with the highest release, not the newest in the list", async () => {
    const github = new FakeGitHub();
    github.add("0.1.10", build("b"));
    github.add("0.1.9", build("a"));
    expect(await run(github, build("b"))).toBeUndefined();
    expect(await run(github, build("a"))).toBe("0.1.11");
  });

  test("the first release uses the repository's version", async () => {
    const github = new FakeGitHub();
    expect(await run(github, build("a"))).toBe("0.1.0");
  });

  test("raising the version releases even if the code is the same", async () => {
    const github = new FakeGitHub();
    github.add("0.2.0-beta.2", build("a"));
    expect(await run(github, build("a", "0.2.0"))).toBe("0.2.0");
    expect(await run(github, build("a", "0.2.0"))).toBeUndefined();
  });

  test("a commit that isn't the tip of main releases nothing", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", build("a"));
    expect(await run(github, build("old"), { sha: "older" })).toBeUndefined();
    expect(github.writes).toBe(0);
  });

  test.each(["upload", "publish"] as const)(
    "a failed %s publishes nothing, and the next run repairs it",
    async (failAt) => {
      const github = new FakeGitHub();
      github.add("0.1.0", build("a"));
      github.failAt = failAt;
      await expect(run(github, build("b"))).rejects.toThrow(`${failAt} failed`);
      expect(github.published()).toEqual(["0.1.0"]);

      github.failAt = undefined;
      expect(await run(github, build("b"))).toBe("0.1.1");
      expect(github.stored.map((r) => [r.tag_name, r.draft])).toEqual([
        ["0.1.0", false],
        ["0.1.1", false],
      ]);
      expect(Object.keys(github.stored[1]!.files).length).toBe(3);
    },
  );

  test("a failed download fails the run instead of guessing", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", build("a"));
    github.failAt = "download";
    await expect(run(github, build("a"))).rejects.toThrow("download failed");
    expect(github.writes).toBe(0);
  });

  test("replaces a published release that lacks an asset", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", { "main.js": encode("a") });
    expect(await run(github, build("a"))).toBe("0.1.1");
  });

  test("never reuses the version of a deleted release", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", build("a"));
    github.extraTags = ["0.1.1"];
    expect(await run(github, build("b"))).toBe("0.1.2");
  });

  test("keeps a person's draft, and its version", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", build("a"));
    github.add("0.1.1", {}, { draft: true, author: "someone" });
    expect(await run(github, build("b"))).toBe("0.1.2");
    expect(github.stored.length).toBe(3);
  });

  test("without --publish it only reports", async () => {
    const github = new FakeGitHub();
    github.add("0.1.0", build("a"));
    const options = { publish: false, sha: "local" };
    expect(await run(github, build("b"), options)).toBe("0.1.1");
    expect(github.writes).toBe(0);
  });
});
