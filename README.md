# Vault Drive Sync

An Obsidian plugin (desktop and phone) that keeps a vault in step with a Google Drive folder. It is built so that deleted files stay deleted, and so that nothing is lost by accident.

## Install

With the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin, on each device: **Settings → BRAT → Add beta plugin**, enter `AbewAbew/googlesaves`, choose the latest version, and turn on *Vault Drive Sync* under Community plugins. Needs Obsidian 1.8.7 or newer.

## Set up

**1. Create a Google client (once, free).** In [Google Cloud Console](https://console.cloud.google.com/):

1. Create a project and enable the **Google Drive API**.
2. Open **Google Auth Platform** (OAuth consent screen), choose **External**, and fill in the app name and e-mail.
3. Under **Audience**, press **Publish app** so that it says *In production*. In *Testing*, Google signs you out every 7 days.
4. Under **Clients**, create a client of type **Desktop app**. Copy its ID and secret.

**2. Computer.** Turn off Remotely Save. In this plugin's settings paste the ID and secret, press **Sign in with Google**, then choose **Use this device's files**.

**3. Phone.** Turn off Remotely Save. Install and turn on this plugin. On the computer press **Show code** and scan it with the phone's camera. Choose **Use the files on Drive**. Check the preview: it lists every file the phone will lose. Press **Start**.

## How it decides

| Situation | Result |
| --- | --- |
| Edited on one device | The edit is copied to the other |
| Deleted on one device, untouched on the other | Deleted everywhere |
| Deleted on one device, edited on the other | The edit is kept |
| Edited on both | The newest stays, the older goes to recovery |
| More than 20 files deleted at once | Waits for your OK (moves and renames do not count) |
| Drive folder missing, offline, or a partial answer from Google | Nothing is changed |

Changes are detected by content (SHA-256), not by file time.

**Getting files back.** Files removed or replaced on a device are kept for 30 days in `.vault-drive-sync-recovery` (use *Recover files*). Files deleted on Drive are in the Drive trash.

## Limits

- `.obsidian` (settings, plugins, themes) and other hidden files are not synced.
- Empty folders are not synced.
- Files you add to the Drive folder by hand are not seen. The plugin only has access to files it created.
- Notes are not encrypted on Drive, beyond what Google does.
- iOS only lets it sync while Obsidian is open.
- The Google sign-in is stored in this plugin's `data.json`, inside the vault's `.obsidian` folder.

## Development

```bash
npm install
npm run build                                        # type-check, test, bundle
OBSIDIAN_VAULT=/path/to/vault npm run install-vault  # build and copy into a vault
```

`src/engine.ts` holds the rules and has no Obsidian or network code. The tests run it, with the real Drive client, against a fake Google Drive and simulated devices that interrupt each other.
