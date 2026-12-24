// The "Run crypto benchmark" debug command (plan §3.6, §6.6): runs
// `@privatesync/crypto`'s benchmark on this device and shows which Argon2 backend
// unlocking uses, so the Argon2id cost can be checked on a real phone. See
// docs/mobile-testing.md.

import { type App, Modal, Notice, Platform, type Plugin } from "obsidian";
import {
  DEFAULT_KDF_COST,
  detectArgon2Backend,
  runBenchmark,
} from "@privatesync/crypto";

export function registerBenchmarkCommand(plugin: Plugin): void {
  plugin.addCommand({
    id: "run-crypto-benchmark",
    name: "Run crypto benchmark (debug)",
    callback: () =>
      new BenchmarkModal(plugin.app, plugin.manifest.version).open(),
  });
}

function platformName(): string {
  if (Platform.isIosApp) return Platform.isTablet ? "iPadOS" : "iOS";
  if (Platform.isAndroidApp)
    return Platform.isTablet ? "Android tablet" : "Android";
  if (Platform.isMacOS) return "macOS";
  if (Platform.isWin) return "Windows";
  if (Platform.isLinux) return "Linux";
  return "unknown";
}

const BACKEND_NAMES = {
  wasm: "wasm (hash-wasm)",
  js: "js (@noble/hashes; WebAssembly is unavailable or blocked)",
} as const;

export class BenchmarkModal extends Modal {
  private output!: HTMLElement;
  private lines: string[] = [];
  private running = false;
  private closed = false;

  constructor(
    app: App,
    private readonly version: string,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle("Crypto benchmark");
    contentEl.createEl("p", {
      text:
        "Times Argon2id (the passphrase unlock) and 4 MiB chunk encryption on this device. " +
        "It takes up to a minute on a phone; keep the app in the foreground. " +
        "Copy the results into the test checklist (docs/mobile-testing.md).",
    });
    this.output = contentEl.createEl("pre", { cls: "privatesync-benchmark" });
    const buttons = contentEl.createDiv({ cls: "modal-button-container" });
    const again = buttons.createEl("button", { text: "Run again" });
    again.addEventListener("click", () => void this.run());
    const copy = buttons.createEl("button", {
      text: "Copy results",
      cls: "mod-cta",
    });
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(this.lines.join("\n")).then(
        () => new Notice("Benchmark results copied."),
        () => new Notice("Could not copy; select the text instead."),
      );
    });
    void this.run();
  }

  override onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private log(line: string): void {
    this.lines.push(line);
    if (!this.closed) this.output.setText(this.lines.join("\n"));
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.lines = [];
    const t0 = performance.now();
    try {
      const { m, t, p } = DEFAULT_KDF_COST;
      this.log(`PrivateSync ${this.version} crypto benchmark`);
      this.log(`Platform: ${platformName()}`);
      this.log(`User agent: ${navigator.userAgent}`);
      const backend = await detectArgon2Backend();
      this.log(`Argon2 backend for unlock: ${BACKEND_NAMES[backend]}`);
      this.log(
        `Default cost: m=${m / 1024} MiB, t=${t}, p=${p}. Target: unlock in 1–2 s.`,
      );
      this.log("");
      // Let the modal paint before the first heavy step.
      await new Promise((r) => window.setTimeout(r, 50));
      await runBenchmark({
        // The backend unlocking uses first (3 runs), then the other once:
        // the JS fallback is slow, and a blocked wasm fails at once.
        argon2Backends: ["auto", backend === "wasm" ? "js" : "wasm"],
        argon2Runs: { wasm: 3, js: 1 },
        chunkRuns: 3,
        log: (line) => this.log(line),
      });
      this.log("");
      this.log(
        `Finished in ${((performance.now() - t0) / 1000).toFixed(1)} s.`,
      );
    } catch (e) {
      this.log(
        `Benchmark failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      this.running = false;
    }
  }
}
