# Backup and restore

Follow the 3-2-1 rule: keep **3** copies of your data, on **2** different kinds of storage (for example the server's disk and a USB drive), with **1** copy somewhere else (another house, or an encrypted cloud folder).

Jhola has no built-in backup. [`scripts/backup.sh`](../../scripts/backup.sh) makes one, by hand or from cron. You still need to copy its output to the other places yourself.

## What to back up, and why

Back up the **whole data folder** (`JHOLA_DATA`, `/home/a/basket-data` on this server), with `basket.db` copied safely. Keep the two together: one without the other cannot be restored to the same state.

| Part | What it holds | If it is lost |
|---|---|---|
| `basket.db` | Price history, hidden rows, jobs, schedule bookkeeping | All saved prices and lows are gone. |
| `config.json`, `basket.txt` | Location, sites, schedules, sweep settings, the default list | You set everything up again. |
| `accounts.json`, `profiles/`, `chrome-profile/` | Site sign-ins, accounts and the delivery address chosen on each site | You sign in to every site again, with OTPs. |
| `secrets.json`, `ai.md` | The AI labels API key and its settings | You enter the key again. |
| `results/`, `master/`, `cache/` | Past run results, the master list run, Milkbasket's catalogue | Reports and past results are gone. The cache rebuilds itself. |

**Keep backups private.** `secrets.json` holds an API key, and the browser profiles hold live sessions on your shopping accounts. Anyone with a copy can use them. Store backups where only you can read them, and encrypt any copy that leaves your home.

## Why not just copy the folder?

You can, while Jhola is **stopped**. While it runs, it keeps writing to `basket.db`, and a plain copy can catch it half-written. `scripts/backup.sh` avoids that. It asks the running container to write a consistent copy of the database (SQLite's `VACUUM INTO`) to `<data>/backups/basket-<date>.db`. Then it packs that copy and the rest of the folder into one file.

## Make a backup

Run on the server, from the repository folder, as a user that can run `docker` and read the data folder (the data folder's owner, uid 1000, or `root`):

```bash
scripts/backup.sh /mnt/usb/jhola-backups
```

You should see:

```text
[backup] copying basket.db inside jhola (VACUUM INTO /data/backups/basket-2026-11-30-033000.db)
[backup] writing /mnt/usb/jhola-backups/jhola-2026-11-30-033000.tar.gz
[backup] done: /mnt/usb/jhola-backups/jhola-2026-11-30-033000.tar.gz (…M)
```

- **Where:** pick a folder on another disk, not inside the data folder (the script refuses that).
- **What it finds:** the script reads the data folder from the `jhola` container's `/data` mount. Set `JHOLA_DATA=/path` if the container is gone, and `CONTAINER=name` if yours has another name.
- **What it leaves out:** Chrome's caches and lock files, which Chrome rebuilds by itself.
- **What it never does:** delete, change or move anything else in the data folder.
- **Old backups** are kept unless you ask: `KEEP=14 scripts/backup.sh /mnt/usb/jhola-backups` keeps the newest 14. That removes only the script's own files: older `jhola-*.tar.gz` in the destination, and older `basket-*.db` in `<data>/backups`.

The database copies in `<data>/backups` are small (a few MB each). Without `KEEP` they pile up slowly. Remove old ones by hand now and then, or use `KEEP`.

## Every night, with cron

```bash
crontab -e
```

Add this line (every day at 03:30). Use your real repository path and destination:

```cron
30 3 * * * /home/a/Downloads/git/jhola/scripts/backup.sh /mnt/usb/jhola-backups >>/home/a/jhola-backup.log 2>&1
```

Add `KEEP=14 ` at the start of the command to keep two weeks. Check the log the next morning: the last line should start with `[backup] done:`.

Then copy the destination folder off the machine regularly, to complete 3-2-1.

## Restore

The same steps work for a broken disk, a new server, or going back to an earlier day.

1. **Stop Jhola.**
   - Compose: `docker compose stop` (in the `jhola` folder)
   - Portainer: **Stacks → jhola → Stop this stack**
   - `deploy.sh` / `docker run`: `docker stop jhola`
2. **Pick an empty data folder.** Don't unpack over the old one: keep it as it is, in case you need something from it.

   ```bash
   sudo mkdir -p /home/a/jhola-restored
   ```

3. **Unpack the backup** into it, and give it to uid 1000:

   ```bash
   sudo tar -xzf /mnt/usb/jhola-backups/jhola-2026-11-30-033000.tar.gz -C /home/a/jhola-restored
   sudo chown -R 1000:1000 /home/a/jhola-restored
   ```

   You should now see `basket.db`, `config.json`, `chrome-profile/` and the rest in `/home/a/jhola-restored`.
4. **Point Jhola at it.** Set `JHOLA_DATA=/home/a/jhola-restored`:
   - Compose: in `.env`, then `docker compose up -d`
   - Portainer: in the stack's environment variables, then **Update the stack** / **Save settings** with **Redeploy**
   - `deploy.sh`: `JHOLA_DATA=/home/a/jhola-restored scripts/deploy.sh`
5. **Check.** Open the page: your list, settings and saved prices should be back. **Get fresh prices** shows whether the sign-ins still work. A site that signed you out since the backup asks you to sign in again.

Want to keep the old path instead? Rename the old folder out of the way (`sudo mv /home/a/basket-data /home/a/basket-data.old`), then rename the restored one to `/home/a/basket-data`. Nothing needs to change in your settings.
