# Manual test checklist: iOS and Android

The automated tests cover the sync engine, crypto and Worker, but not a real
phone: WKWebView on iOS, Android's WebView, the app being suspended in the
background, the memory a phone allows, and how fast Argon2id runs there.
This checklist covers those. Run it on at least one iPhone and one Android
phone, ideally a mid-range one (not a current flagship).

Setup takes about 30 minutes per phone, and the rest about an hour. You also
need a desktop with the plugin set up, called **Desktop** below.

Write the results in the [table at the end](#results) and post them on the
kanban board, along with anything that failed.

## Before you start

- Deploy the Worker ([deploy.md](deploy.md)) and build the plugin from the
  commit you are testing ([install.md §1](install.md#1-build)).
- Set up Desktop with a test vault holding at least 500 notes and 200 MB in
  total, including a few attachments of 50–150 MB (videos or PDFs). Do not use
  your real vault.
- Keep two files ready to add on the phone: one of about 100 MB, and one over
  300 MB if the phone has room.

## 1. Install

- [ ] Install the plugin on the phone with BRAT ([install.md §2](install.md#with-brat)),
      in a new empty vault.
- [ ] "R2 Encrypted Sync" turns on without an error notice.
- [ ] The command palette lists the plugin's commands, including "Run crypto
      benchmark (debug)".
- [ ] The settings tab opens and shows "Not set up".

## 2. Crypto benchmark

Run this before setup, so the numbers are not affected by a sync running in the
background.

- [ ] Run "Run crypto benchmark (debug)". Keep the app in the foreground until
      it says "Finished in … s" (up to a minute).
- [ ] "Argon2 backend for unlock" reads `wasm (hash-wasm)`.
- [ ] The `argon2id m=64MiB t=3 p=1 (auto: wasm)` line is between 300 ms and
      2,000 ms. Record it. Over 2,000 ms on a mid-range phone means the default
      cost is too high: report it.
- [ ] The `(js)` line has a time, not "failed". It will be several times
      slower. Record it.
- [ ] The encrypt and decrypt lines report MiB/s. Record the unpadded ones.
- [ ] "Copy results" copies the text. Paste it into your report.

## 3. Setup and unlock

- [ ] On Desktop, open Settings > R2 Encrypted Sync > Devices and click Pair
      next to "Pair a new device". It shows a pairing code.
- [ ] On the phone, open setup, enter the Worker URL, set "Sign in with" to
      "Pairing code (another device)", enter the code and click Connect. Both
      devices show the same key fingerprint, and the phone unlocks without
      the passphrase.
- [ ] Choose the test vault and connect.
- [ ] Time a passphrase unlock: run "Lock", then "Unlock", and enter the
      passphrase. Use a stopwatch, from tapping Unlock to the dialog closing.
      Record it. It should be close to the benchmark's Argon2id time plus a
      second of network time.
- [ ] Force-quit Obsidian and reopen it. With "Remember unlock on this device"
      on (Obsidian 1.11.4 or later), it unlocks without asking.

## 4. First sync and progress

Obsidian on phones has no status bar, so the plugin shows progress in a
notice.

- [ ] Within a few seconds, a notice appears that starts "Syncing…" and counts
      "Downloaded N files (… MiB)". It updates as the sync goes on.
- [ ] When the sync ends, the notice is replaced by "Sync finished." with the
      totals. The file count matches Desktop's vault.
- [ ] Open three notes and two attachments. Each matches Desktop.
- [ ] The app did not reload or crash during the sync.

## 5. Everyday sync

- [ ] Edit a note on the phone. It reaches Desktop within about 5 seconds.
- [ ] Edit a note on Desktop. It reaches the phone within about 5 seconds while
      the phone has Obsidian open (the WebSocket), or within 60 seconds.
- [ ] Rename a note and move a note to another folder on the phone. Desktop
      shows the same.
- [ ] Delete a note on the phone. It is gone on Desktop.
- [ ] Edit the same note on both sides while the phone is in airplane mode,
      then turn the network back on. Both edits survive: merged, or as a
      conflict copy with a notice.

## 6. Large files

These check that the plugin holds a large file plus one 4 MiB chunk per
upload slot in memory, and not much more.

- [ ] Add the 100 MB file to the vault on the phone (Files app on iOS, a file
      manager on Android, or Obsidian's attachment button).
- [ ] A "Syncing…" notice shows "Uploaded N of M chunks (… MiB)" with N rising,
      then "Sync finished.".
- [ ] The file reaches Desktop and opens there. Its size matches exactly.
- [ ] Add the 300 MB file, if there is room. The app does not reload or crash.
      If it does, record the file size and the phone's RAM.
- [ ] On Desktop, add a 150 MB file. The phone downloads it, and the app does
      not reload or crash.
- [ ] Desktop only: during a large upload, the status bar shows
      "Sync: ↑ N/M · … MiB".

## 7. Background and resume

A phone suspends Obsidian soon after you leave it. When the app goes to the
background, the plugin pushes pending edits at once. On return, it pulls and
pushes anything left over. It also does this when the network comes back.

- [ ] Edit a note and switch to another app within 2 seconds. Within a minute,
      the edit is on Desktop. (If it is not, return to Obsidian: it must arrive
      within a few seconds. Record which happened.)
- [ ] With Obsidian in the background for at least 5 minutes, edit a note on
      Desktop. Return to Obsidian. The edit appears within about 5 seconds.
- [ ] Put the phone in airplane mode and edit two notes. Turn airplane mode
      off, without touching Obsidian. Both edits reach Desktop within about 30
      seconds.
- [ ] Start the 100 MB upload again (add a copy of the file) and switch away
      as soon as the "Syncing…" notice appears. Wait a minute, then return. The
      upload resumes and finishes, and Desktop gets exactly one copy.
- [ ] Start a large upload and force-quit Obsidian (swipe it away). Reopen it.
      The upload finishes, and Desktop gets one copy, with no conflict copies.
- [ ] Lock the phone for 10 minutes with Obsidian open, then unlock it.
      Editing and syncing still work, with no error notice.

## 8. Version history (card #9)

- [ ] Edit a note three times on the phone, waiting a few seconds between
      edits. Run "Show file history". The list shows the versions with their
      times and devices.
- [ ] Select an older version. The preview and diff are readable on the phone
      screen.
- [ ] Restore it. The note changes, and the restore reaches Desktop as a new
      version.
- [ ] Delete a note, then run "Restore a deleted file". The note is listed.
      Restore it, and it comes back on both devices.

## 9. iOS Lockdown Mode (iPhone only)

Lockdown Mode blocks WebAssembly in apps' web views, so the plugin falls back
to the pure JavaScript Argon2id from `@noble/hashes`. It also turns off the
JavaScript JIT, so that fallback is much slower.

- [ ] Turn on Lockdown Mode: Settings > Privacy & Security > Lockdown Mode.
      The phone restarts. Make sure Obsidian is not excluded (Lockdown Mode >
      Configure Web Browsing).
- [ ] Run "Run crypto benchmark (debug)". "Argon2 backend for unlock" reads
      `js (@noble/hashes; WebAssembly is unavailable or blocked)`. The `(wasm)`
      line says "failed". Record the `(auto: js)` time.
- [ ] Run "Lock", then "Unlock" with the passphrase. Unlocking works. Record how
      long it takes.
- [ ] Edit a note; it syncs. Lockdown Mode affects only Argon2id; chunk
      encryption is plain JavaScript either way.
- [ ] Turn Lockdown Mode off again (or exclude Obsidian), and confirm the
      benchmark shows `wasm` again.

## Results

Copy this table into your report, one column per phone.

| Check                                            | iPhone | Android |
| ------------------------------------------------ | ------ | ------- |
| Model and OS version                             |        |         |
| Obsidian version                                 |        |         |
| Argon2 backend (benchmark)                       |        |         |
| argon2id 64 MiB t=3, auto (ms)                   |        |         |
| argon2id 64 MiB t=3, js (ms)                     |        |         |
| Encrypt / decrypt 4 MiB chunk (MiB/s)            |        |         |
| Unlock with passphrase, stopwatch (s)            |        |         |
| First sync: files, MiB, time (min)               |        |         |
| 100 MB upload: time, any crash                   |        |         |
| 300 MB upload: time, any crash                   |        |         |
| Edit pushed when switching away: yes / on return |        |         |
| Lockdown Mode: auto (js) ms, unlock (s)          |        | n/a     |
| Sections that failed                             |        |         |

The Argon2id cost (m = 64 MiB, t = 3, p = 1) is meant to unlock in 1–2 s on a
mid-range phone. If the phone you care about is well outside that, report it.
The cost is stored with each account's keyring, so a new default affects only
accounts created afterwards.
