# Install the plugin

The plugin (`apps/plugin`, ID `privatesync`, named "PrivateSync") runs on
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

1. Create the folder `<vault>/.obsidian/plugins/privatesync/`. The folder name
   must match the plugin ID.
2. Copy `manifest.json`, `main.js` and `styles.css` into it.
3. In Obsidian, open Settings > Community plugins. Turn on community plugins if
   they are off, then turn on "PrivateSync". If it is not in the list,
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

The workflow `.github/workflows/release.yml` publishes the releases, so you only
push to `main`. After the checks pass and the Worker is deployed (see
[deploy.md](deploy.md#deploy-from-github-actions)), it builds the plugin and
compares it with the files of the last release:

- If they differ, it publishes a release with the next patch version, such as
  `0.1.1` after `0.1.0`. This includes changes in the shared packages and
  dependencies, and changes that an earlier run failed to release.
- If they are the same, it publishes nothing. Changes only to docs, tests or the
  Worker don't make a release.

The tag is exactly the version (no `v` prefix), and the assets are `main.js`,
`manifest.json` and `styles.css`. The new version is written only into the
released `manifest.json`, which is the one BRAT reads. The copy in the
repository keeps a lower version, and that is fine.

To choose the version yourself, set `version` in `apps/plugin/manifest.json`
higher than every release, and push. That version is then released, even if
nothing else changed:

- `0.2.0` starts a new minor version. The next change becomes `0.2.1`.
- `0.2.0-beta.1` starts a pre-release, which BRAT installs too. The next changes
  become `0.2.0-beta.2` and so on, until you set `0.2.0`.

To see what the next push would release, or to publish by hand if the workflow
can't, use the [GitHub CLI](https://cli.github.com) with an up-to-date `main`:

```bash
cd apps/plugin
bun run release             # only reports; changes nothing on GitHub
bun run release --publish   # publishes; needs the tip of main, without changes
```

Then, in each vault:

1. In Settings > Community plugins > Browse, install and turn on "BRAT".
2. In BRAT's settings, click "Add beta plugin".
3. Enter the repository as `owner/repo` and choose the latest version.
4. Turn on "PrivateSync" under Community plugins.

If the repository is private, first create a GitHub personal access token that
can read it, and add the token in BRAT's settings. BRAT checks for new releases
when Obsidian starts and when you run its update command.

## 3. Set up the first device

Open setup in any of these ways: click "Sync: set up" in the status bar, click
"Set up" in the plugin's settings tab, or run the command "Set up or change the
synced vault". The status bar is desktop-only, so on a phone use the settings
tab or the command palette.

Setup asks for these, in order:

1. **Server.** Enter your Worker's URL, such as `https://sync.example.com` (see
   [deploy.md](deploy.md#5-the-worker-url)). Leave "Sign in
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
vault too and run setup there. Pair it like a new device (see the next
section) and create a second remote vault. One account holds many vaults.

## 4. Pair more devices

A new device enrols with a pairing code from a device that is already set up
and unlocked. The admin secret also works, but a pairing code keeps the admin
secret off your other devices, and a paired device can unlock without your
passphrase.

1. On a device that is set up, open Settings > PrivateSync > Devices and
   click **Pair**. (Unlock sync first if the button is greyed out.) The plugin
   shows a code like `ABCDE-FGHJK-MNPQR-STVWX`. It works once, for about 10
   minutes. Keep this window open.
2. On the new device, install the plugin and open setup. Enter the Worker URL,
   set "Sign in with" to "Pairing code (another device)", type the code, and
   click Connect. Case, spaces and dashes do not matter. Only the first half
   of the code goes to the server; the second half never leaves your devices.
3. The new device shows a fingerprint and waits. The existing device notices
   the new one, wraps the master key to its key, and shows a fingerprint too.
   **Check that the two fingerprints match.** If they differ, someone (the
   server, for example) swapped in another key: revoke the device (below) and
   pair again. The new device also refuses a key that the existing device did
   not wrap, and stops with an error.
4. Choose the existing remote vault and click Connect. If the Obsidian vault
   already has files, they are merged with the remote vault. A file that
   differs on both sides keeps this device's version and gets a conflict copy
   of the other.

If pairing does not finish, click "Use the passphrase instead" on the new
device and unlock with your passphrase (or your recovery key, see
[below](#the-recovery-key-and-your-passphrase)).

Edits then reach the other devices within seconds while they are open (they
get a WebSocket notification), or within 60 seconds otherwise.

The Devices section lists every enrolled device: when it was added, whether
with the admin secret or a pairing code (and from which device), and whether
it unlocks without the passphrase. Devices are shown by the first 8
characters of their ID. The settings tab on each device shows its full ID
("Server …, device …").

### Your list of authorised devices

Your devices keep their own encrypted list of the devices allowed to unlock
your account, stored next to the keyring. Only a device that holds the master
key can change it, so the server cannot add a device of its own. Pairing
adds the new device to the list, and revoking removes it. Rotation wraps the
new master key only to the devices on the list. If the server lists a device
that is not on it, the plugin says the server may be compromised and does not
rotate. Devices shows such a device with a warning: revoke it unless you know
why it is there. Each device also remembers how new a list it has seen, and
refuses an older one from the server.

Pairing, revoking, rotating and storing keys need the master key, not only the
device's token. So they work only while sync is unlocked, and someone who
copies a device's `data.json` (which holds its token) cannot use them.

### Revoke a device

In Settings > PrivateSync > Devices, click **Revoke** next to the lost
device and confirm. (Unlock sync first if the button is greyed out.) This
removes the device from your list of authorised devices, then deletes its
token and its wrapped key from the server at once, so it can no longer reach
the Worker or unlock from the server. The device you are using has no Revoke
button: revoke it from another device.

Revoking does not change any keys. A revoked device that kept a copy of the
master key could still open vault keys it gets hold of, so the plugin goes
straight on to rotate the master key (next section).

### Rotate the master key

Rotation makes a new master key and rewraps every vault key, every remaining
device on your list of authorised devices, your passphrase and your recovery
key under it, in one request. Files are not re-encrypted: the vault keys stay
the same. A device that was revoked before the rotation cannot open anything
wrapped under the new key.

Rotation opens by itself after a revocation. You can also start it from
Devices > **Rotate master key** > Rotate. It asks for:

- **Your passphrase.** Rotation needs it. If you have forgotten it, unlock
  with the recovery key first, which sets a new one.
- **The recovery key.** Choose one:
  - "Make a new recovery key" (the default). The plugin shows the new key
    once. Save it, turn on "I have saved my new recovery key", and click
    Rotate. The old recovery key stops working.
  - "Keep my current recovery key". Type in the current key; the plugin checks
    it before anything is sent.

Other devices pick up the new key the next time they unlock. Their stored
device keys still work, because their wraps were rewrapped too.

If you revoke a device and the rotation does not finish (you cancel it, or a
request fails), Devices on the device you revoked from shows **Master key
rotation pending** with a **Rotate now** button until a rotation succeeds.

## 5. Unlock and lock

When Obsidian starts, the plugin needs your passphrase to unlock the keys. With
"Remember unlock on this device" on (the default) and Obsidian 1.11.4 or later,
the plugin keeps this device's own key in Obsidian's secret storage, and the
server holds the master key wrapped to that key. The plugin then unlocks
without asking. On older versions it asks on every launch.

The "Lock" command, or Lock in the settings tab, forgets the keys until you
unlock again. Keys are never written to `data.json`.

### Disconnect a device

**Disconnect** in the settings tab stops syncing and forgets the server and this
device's token. Your files stay as they are. It also deletes the plugin's local
database, which holds an unencrypted, compressed copy of the text of your synced
notes (the plugin uses it to merge edits). The database is in Obsidian's app
data, not in the vault folder, and uninstalling the plugin does not delete it. So
disconnect before you uninstall.

Disconnecting does not remove the device from the server. To do that, revoke it
from another device.

## 6. Update

Always update the Worker first (see [deploy.md](deploy.md)), then the plugin on
every device. BRAT updates the plugin when Obsidian starts or when you run its
update command. By hand, copy the three files again (see
[Manually](#manually)). Restart Obsidian afterwards.

### Update from 0.1.0

Version 0.1.0 kept old versions of your files on the server. Later versions keep
only the latest one. **The first cleanup permanently deletes all older versions
and all deleted files from the server.** It can start within about two minutes of
the first sync on an updated device, and it does not ask first. So follow this
order:

1. **Save what you want to keep.** While you still have 0.1.0, restore any old
   version you need: open the file's menu, choose "Show sync history", then
   "Restore this version". For deleted files, run the command "Restore a deleted
   file". Then make a copy of the vault folder.
2. **Sync every device with the old plugin.** Open Obsidian on each one, run
   "Sync now", and wait until it is done: a desktop shows "Sync: synced"; for a
   phone, check that its latest edits are on another device. This way no device
   still has edits that start from a version the cleanup deletes. A device you
   miss loses nothing, but edits it made offline may become conflict copies
   instead of being merged. **Don't push to `main` before this is done:** a push
   also releases the plugin, and BRAT may update a device right away.
3. **Push to `main`.** This deploys the Worker, then publishes the plugin (see
   [With BRAT](#with-brat)). If you set things up by hand, run `bun run deploy`
   in `apps/worker`, then [build](#1-build) the plugin. The old plugin keeps
   syncing with the new Worker.
4. **Update the plugin on every device**, ideally on the same day, and restart
   Obsidian on each.

**You can't go back to 0.1.0 afterwards.** The updated plugin upgrades its local
database on the device, and an older plugin can't open it.

### Update from a build before 0.1.0

The steps above apply here too. In addition, the new Worker refuses pairing,
revoking, rotation and key changes from these builds, with a message asking you
to update. The first time you unlock an updated plugin, it lists the devices that
can unlock without the passphrase and asks you to confirm them. Turn off any you
do not recognise: they are revoked, and you are then asked to rotate the master
key. If you choose "Not now", pairing, revoking and rotating stay off until you
confirm your devices in Settings > PrivateSync > Devices.

## Deleted and overwritten files

**A deleted or overwritten file can't be recovered from the server.** The server
keeps only the latest version of each file. The plugin removes older versions
from it for good, in the background, usually within a day. There is no setting
or button for this, and no way to get an older version back.

A device that was offline for a long time catches up from the latest versions
and keeps its own changes that were not synced yet.

Before it deletes anything, the plugin checks that the server has a complete and
readable copy of the latest version of every file. If something is wrong, it
deletes nothing and shows a notice that starts with "Old versions were not
cleaned up". Syncing goes on, and the plugin tries again a day later, or soon
after you restart Obsidian or unlock. What the notice can say:

- **The server has lost part of the content of a file.** The copy on your
  device is not affected. Edit the note, even by one character, so that its
  content is uploaded again. If it is a file you can't edit, such as an image,
  put it in a zip file in the vault and delete the original. An unchanged copy
  under another name doesn't help: the server believes it has that content.
- **The list of files stored on the server is not the one this device made.**
  Someone may be using the access of one of your devices. Check Settings >
  Devices and revoke any device you don't know or no longer have.
- **The server's log is damaged, changes are missing from it, it disagrees with
  this device, or the server reports fewer changes than this device has seen.**
  Don't delete your local files: they may be the only good copy. Back up the
  vault folder first.

A notice that starts with "Old versions could not be cleaned up on the server"
means that this device's clock is wrong by more than 5 minutes. Set the date and
time. The plugin then tries again by itself.

A deletion or an overwrite also syncs to your other devices. The only fallback
is what Obsidian itself keeps on each device:

- **Trash.** Obsidian moves deleted files to the trash chosen in its "Deleted
  files" setting (Settings > Files and links). The plugin follows that setting
  when it applies a deletion from another device. If it is set to delete
  permanently, there is no copy.
- **File recovery.** This core plugin keeps recent snapshots of your notes on the
  device. Check that it is on under Settings > Core plugins. It does not cover
  attachments such as images and PDFs.

If you need more than that, back up the vault folder separately.

## The recovery key and your passphrase

**If you lose your passphrase, your recovery key and every set-up device, your
synced data cannot be recovered.** The server and Cloudflare cannot decrypt it.
Nobody can reset the passphrase for you.

- Store the recovery key offline: print it, or put it in a password manager
  that is not inside a synced vault. Do not store it in the vault itself. The
  plugin does not keep a copy, and you cannot show it again. Rotating the
  master key with "Make a new recovery key" replaces it.
- Use a passphrase you will remember, and save it in your password manager.
- A device that is set up keeps its own copy of your files. While you have one,
  you can still read your notes even if you lose the passphrase.

### If you forget your passphrase

Unlock with the recovery key. It works in the unlock window and in setup's
account step. If no set-up device is left, install the plugin on a device,
open setup, connect with the admin secret, and use the recovery key at the
account step.

1. Under the passphrase field, click **Use recovery key instead**.
2. Type the recovery key, then click Continue. Case, spaces and hyphens do not
   matter. If you mistype a character, the plugin says the key has a typo (its
   built-in checksum does not match); check each group against your copy. If
   the key is well formed but is not this account's (an old key replaced by a
   rotation, for example), the plugin says so.
3. Choose a new passphrase (at least 12 characters) and confirm it. This step
   is required: the plugin does not unlock until the new passphrase is saved
   on the server. It replaces the forgotten passphrase on every device. The
   recovery key stays the same and keeps working.
4. The plugin unlocks. In setup, choose the remote vault as usual.

If another device rotates the master key while you do this, the plugin stops
and asks you to unlock again. Nothing is changed.
