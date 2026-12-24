// Which vault paths the plugin never syncs (plan §6.4). Pure, so it is tested
// without Obsidian.

export interface ExclusionOptions {
  /** The vault's config folder, usually `.obsidian`. */
  configDir: string;
  /** This plugin's folder, for example `.obsidian/plugins/privatesync`. */
  pluginDir: string;
  /** Sync the config folder (opt-in). */
  syncConfig: boolean;
  /** User glob patterns, one per entry. Blank entries and `#` comments are ignored. */
  patterns: readonly string[];
}

/**
 * Builds the `isExcluded` filter for the sync engine:
 *
 * - This plugin's folder, always: its `data.json` holds the device token.
 * - The config folder, unless config sync is on. Even then
 *   `workspace*.json` at its top level stays local (window layout).
 * - Paths matching a user pattern, or inside a folder that matches one.
 */
export function exclusionFilter(
  options: ExclusionOptions,
): (path: string) => boolean {
  const configDir = trimSlashes(options.configDir);
  const pluginDir = trimSlashes(options.pluginDir);
  const globs = parsePatterns(options.patterns).map(globToRegExp);
  return (path) => {
    if (isWithin(path, pluginDir)) return true;
    if (isWithin(path, configDir)) {
      if (!options.syncConfig) return true;
      const rest = path.slice(configDir.length + 1);
      if (/^workspace[^/]*\.json$/.test(rest)) return true;
    }
    if (globs.length === 0) return false;
    // A pattern that matches a folder excludes everything inside it.
    const segments = path.split("/");
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join("/");
      if (globs.some((re) => re.test(prefix))) return true;
    }
    return false;
  };
}

/** True if `path` is `dir` or inside it. */
export function isWithin(path: string, dir: string): boolean {
  return dir !== "" && (path === dir || path.startsWith(`${dir}/`));
}

/** Patterns from a settings text area: one per line, `#` starts a comment. */
export function parsePatterns(lines: readonly string[]): string[] {
  return lines
    .flatMap((l) => l.split("\n"))
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/**
 * Compiles a gitignore-like glob. `*` matches within one path segment, `**`
 * matches any number of segments, `?` matches one character other than `/`.
 * A pattern with no `/` (like `*.pdf`) matches a name at any depth. A
 * trailing `/` (like `Archive/`) is the same as without it, since a matched
 * folder excludes its contents anyway. A leading `/` anchors to the vault root.
 */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim().replace(/\/+$/, "");
  const anchored = p.startsWith("/");
  p = p.replace(/^\/+/, "");
  if (!anchored && !p.includes("/")) p = `**/${p}`;
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*") {
      if (p[i + 1] === "*") {
        const slashAfter = p[i + 2] === "/";
        // `**/` matches zero or more whole segments; a bare `**` anything.
        re += slashAfter ? "(?:[^/]*/)*" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

function trimSlashes(s: string): string {
  return s.replace(/^\/+|\/+$/g, "");
}
