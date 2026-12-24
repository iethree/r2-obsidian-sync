# Install the plugin

The plugin (`apps/plugin`, ID `r2os-sync`, named "R2 Encrypted Sync") runs on
Obsidian desktop, iOS and Android. It needs Obsidian 1.6.6 or later. "Remember
unlock" needs 1.11.4 or later.

Deploy the Worker first (see [deploy.md](deploy.md)). You need its URL and the
admin secret.

## 1. Build

```bash
bun install          # from the repository root
cd apps/plugin
bun run build        # writes main.js
```

You install three files: `manifest.json`, `main.js` and `styles.css`, all from
`apps/plugin/`. `main.js` is a build output and is git-ignored.

## 2. Install

Each Obsidian vault has its own copy of the plugin and its own settings. Install
the plugin in every vault you want to sync, on every device.

### Manually

1. Create the folder `<vault>/.obsidian/plugins/r2os-sync/`. The folder name
   must match the plugin ID.
2. Copy `manifest.json`, `main.js` and `styles.css` into it.
3. In Obsidian, open Settings > Community plugins. Turn on community plugins if
   they are off, then turn on "R2 Encrypted Sync". If it is not in the list,
   click the reload button next to "Installed plugins".

On a desktop, use your file manager. `.obsidian` is a hidden folder: on macOS,
press Cmd+Shift+. in Finder to show it.

On a phone or tablet:

- **iOS and iPadOS:** a local vault is in the Files app under On My iPhone (or
  iPad) > Obsidian > `<vault>`. The Files app hides `.obsidian`, so copying by
  hand is awkward. Use BRAT instead.
- **Android:** a vault is a normal folder in device storage, the one you chose
  when you created the vault. Copy the files over USB, or with a file manager
  app that shows hidden folders.

When you rebuild, copy `main.js` again (and `manifest.json` and `styles.css`
if they changed), then turn the plugin off and on, or restart Obsidian.

### With BRAT

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installs and updates
plugins from the releases of a GitHub repository. It works the same on desktop
and mobile, so it is the easier way to install on a phone.

This repository has no release workflow. Publish a release yourself, from the
GitHub repository that hosts your copy of this code:

1. Set `version` in `apps/plugin/manifest.json`. Each new release needs a
   higher version.
2. Build, then create a release whose tag is exactly that version (no `v`
   prefix) and that has the three files as assets:

   ```bash
   cd apps/plugin
   bun run build
   gh release create 0.1.0 main.js manifest.json styles.css --title 0.1.0
   ```

Then, in each vault:

1. In Settings > Community plugins > Browse, install and turn on "BRAT".
2. In BRAT's settings, click "Add beta plugin".
3. Enter the repository as `owner/repo` and choose the latest version.
4. Turn on "R2 Encrypted Sync" under Community plugins.

If the repository is private, first create a GitHub personal access token that
can read it, and add the token in BRAT's settings. BRAT checks for new releases
when Obsidian starts and when you run its update command.

## 3. Set up the first device

Open setup in any of these ways: click "Sync: set up" in the status bar, click
"Set up" in the plugin's settings tab, or run the command "Set up or change the
synced vault". The status bar is desktop-only, so on a phone use the settings
tab or the command palette.

Setup asks for these, in order:

1. **Server.** Enter the Worker URL, for example
   `https://r2-obsidian-sync.<your-subdomain>.workers.dev`. Leave "Sign in
   with" on "Admin secret (first device)", enter the admin secret, and click
   Connect. The Worker returns a device token, which the plugin saves.
2. **Account.** The server has no account yet, so the plugin asks you to create
   one. Choose a passphrase of at least 12 characters. A few random words work
   well. Creating the account takes a few seconds, because the passphrase goes
   through Argon2id.
3. **Recovery key.** The plugin shows the recovery key once. Save it (see the
   [warning](#the-recovery-key-and-your-passphrase) below), turn on "I have
   saved my recovery key", and click Continue.
4. **Vault.** Create a new remote vault. Its name defaults to the Obsidian
   vault's name and is encrypted before upload. Click "Create and connect".

The plugin then uploads the vault. The status bar shows "Sync: syncing", then
"Sync: synced".

To sync another Obsidian vault on the same device, install the plugin in that
vault too and run setup there. Use a pairing code (see the next section), unlock
with the same passphrase, and create a second remote vault. One account holds
many vaults.

## 4. Pair more devices

A new device enrols with a pairing code from a device that is already set up.
The admin secret also works, but a pairing code keeps the admin secret off your
other devices.

The plugin has no button for pairing codes yet. A Devices section in settings,
to make pairing codes and revoke devices, is coming (card #10). Until then, make
a code with the API:

1. On a device that is set up, open
   `<vault>/.obsidian/plugins/r2os-sync/data.json` and copy the `deviceToken`
   value. This file is never synced. Keep the token secret: it is the device's
   password for the Worker.
2. Request a pairing code with that token:

   ```bash
   curl -X POST \
     -H "Authorization: Bearer <deviceToken>" \
     https://r2-obsidian-sync.<your-subdomain>.workers.dev/v1/pairing-codes
   ```

   The response is `201` with
   `{"pairingCode":"XXXXX-XXXXX","expiresAt":<ms since epoch>}`. The code works
   once, for 10 minutes.

3. On the new device, install the plugin and open setup. Enter the Worker URL,
   set "Sign in with" to "Pairing code (another device)", enter the code, and
   click Connect. Case, spaces and the dash do not matter.
4. The server already has an account, so the plugin asks for your passphrase.
   Enter it to unlock.
5. Choose the existing remote vault and click Connect. If the Obsidian vault
   already has files, they are merged with the remote vault. A file that
   differs on both sides keeps this device's version and gets a conflict copy
   of the other.

Edits then reach the other devices within seconds while they are open (they
get a WebSocket notification), or within 60 seconds otherwise.

### Revoke a device

Until the Devices section lands, revoke a lost device with the API. The device
ID is shown in the plugin's settings tab on that device ("Server …, device
…") and is `deviceId` in its `data.json`. Write each device's ID down when you
set it up, because you cannot look it up once the device is gone. Use any other
device's token:

```bash
curl -X DELETE \
  -H "Authorization: Bearer <deviceToken of a device you still have>" \
  https://r2-obsidian-sync.<your-subdomain>.workers.dev/v1/devices/<deviceId>
```

This deletes the device's token, so it can no longer reach the Worker. It does
not change any keys. The lost device can still decrypt any data it already
holds.

## 5. Unlock and lock

When Obsidian starts, the plugin needs your passphrase to unlock the keys. With
"Remember unlock on this device" on (the default) and Obsidian 1.11.4 or later,
the plugin stores the key in Obsidian's secret storage and unlocks without
asking. On older versions it asks on every launch.

The "Lock" command, or Lock in the settings tab, forgets the key until you
unlock again. Keys are never written to `data.json`.

## The recovery key and your passphrase

**If you lose your passphrase, your recovery key and every set-up device, your
synced data cannot be recovered.** The server and Cloudflare cannot decrypt it.
Nobody can reset the passphrase for you.

- Store the recovery key offline: print it, or put it in a password manager
  that is not inside a synced vault. Do not store it in the vault itself. The
  plugin does not keep a copy, and you cannot show it again.
- Use a passphrase you will remember, and save it in your password manager.
- The plugin cannot unlock with the recovery key yet. The account stores a copy
  of the master key wrapped under the recovery key, so a later version can use
  it. Until then, keep the passphrase safe: new devices can only unlock with
  it.
- A device that is set up keeps its own copy of your files. While you have one,
  you can still read your notes even if you lose the passphrase.

## Coming later

- **Devices settings** (card #10): pairing codes and revocation from the
  settings tab.
- **Garbage collection and retention** (card #11): the plugin keeps every
  version for now.
