// The existing device's side of pairing (plan §3.2): show a one-time code,
// wait for the new device to enrol with it, then wrap MK to the new device's
// key. The new device's side is in setup-modal.ts.

import { type App, Modal, Notice, Setting } from "obsidian";
import {
  completePairing,
  createPairingOffer,
  PAIRING_POLL_MS,
  PAIRING_WAIT_MS,
  type PairedDevice,
  type PairingOffer,
  poll,
} from "../devices.ts";
import type PrivateSyncPlugin from "../main.ts";
import { describeProblem } from "../status.ts";

export class PairingModal extends Modal {
  private closed = false;

  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
    private readonly onPaired: () => void = () => {},
  ) {
    super(app);
  }

  override onOpen(): void {
    this.closed = false;
    this.setTitle("Pair a new device");
    void this.start();
  }

  override onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async start(): Promise<void> {
    const el = this.contentEl;
    el.empty();
    const status = el.createEl("p", { text: "Getting a pairing code…" });
    const error = el.createDiv({ cls: "privatesync-error" });
    const mk = this.plugin.masterKey();
    if (!mk) {
      status.setText("Unlock sync on this device first.");
      return;
    }
    const client = this.plugin.accountClient();
    let offer: PairingOffer | null = null;
    try {
      offer = await createPairingOffer(client);
      if (this.closed) return;
      this.showCode(offer, status);
      // Local deadline: the server's expiry is in its own clock.
      const deadline = Date.now() + PAIRING_WAIT_MS;
      const paired = await poll(
        () =>
          completePairing(
            client,
            offer!,
            this.plugin.settings.deviceId,
            mk,
            this.plugin.registryTracker,
          ),
        {
          intervalMs: PAIRING_POLL_MS,
          deadline,
          cancelled: () => this.closed,
        },
      );
      if (this.closed) return;
      if (paired) this.showPaired(paired);
      else this.showExpired();
    } catch (e) {
      if (this.closed) return;
      error.setText(describeProblem(e).message);
      new Setting(el).addButton((b) =>
        b.setButtonText("Try again").onClick(() => void this.start()),
      );
    } finally {
      mk.fill(0);
      offer?.key.fill(0);
    }
  }

  private showCode(offer: PairingOffer, status: HTMLElement): void {
    const el = this.contentEl;
    status.setText(
      `On the new device: install this plugin, open its setup, enter the server URL ${this.plugin.settings.serverUrl}, choose "Pairing code" and type this code. It works once, for about 10 minutes.`,
    );
    el.createEl("pre", { text: offer.code, cls: "privatesync-recovery-key" });
    el.createEl("p", {
      text: "Waiting for the new device… Keep this window open.",
      cls: "setting-item-description",
    });
    new Setting(el).addButton((b) =>
      b.setButtonText("Cancel").onClick(() => this.close()),
    );
  }

  private showPaired(paired: PairedDevice): void {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", {
      text: `Paired device ${paired.deviceId}. It can now unlock without your passphrase. Check that it shows the same fingerprint:`,
    });
    el.createEl("pre", {
      text: paired.fingerprint,
      cls: "privatesync-recovery-key",
    });
    el.createEl("p", {
      text: "If the fingerprints differ, revoke the device in Settings > Devices.",
      cls: "setting-item-description",
    });
    new Notice(`Paired device ${paired.deviceId}.`);
    this.onPaired();
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Done")
        .setCta()
        .onClick(() => this.close()),
    );
  }

  private showExpired(): void {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", { text: "No device used the code before it expired." });
    new Setting(el)
      .addButton((b) =>
        b
          .setButtonText("New code")
          .setCta()
          .onClick(() => void this.start()),
      )
      .addButton((b) => b.setButtonText("Close").onClick(() => this.close()));
  }
}
