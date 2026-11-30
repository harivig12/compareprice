# Troubleshooting

Common problems on a home server, and what to do. Every site error starts with the site's name and a kind (`blocked`, `session`, `unserviceable`, `timeout`, `parse`, `not_found`, `browser`). The full list of messages is in [OPERATIONS.md](../OPERATIONS.md#troubleshooting).

## Where the logs are

| Installed with | See the log |
|---|---|
| Docker Compose | `docker compose logs -f jhola` (in the `jhola` folder) |
| Portainer | **Containers → jhola → Logs** |
| `scripts/deploy.sh` / `docker run` | `docker logs -f --tail 100 jhola` |

The log keeps at most 3 files of 10 MB, so old lines roll off. One line per finished run is kept for good in `<data>/results/runs.jsonl`, with each site's outcome and error kind.

Quick health check: `curl -s localhost:7777/health` should print `{"ok":true,…}`.

## It won't start

| What you see | What to do |
|---|---|
| `The container name "/jhola" is already in use` | An older Jhola container exists (from `scripts/deploy.sh`, `docker run`, or another stack). `docker rm -f jhola` removes the container only; the data folder stays. See [Moving to a Portainer stack](../install/portainer.md#moving-from-scriptsdeploysh-or-docker-run-to-a-portainer-stack). |
| `port is already allocated` or `address already in use` | Another program holds the port. `docker ps --filter publish=7777` shows which container. Remove it (if it is an old Jhola, including the pre-1.3 `basket`), or set `JHOLA_PORT` to a free port. |
| `required variable JHOLA_DATA is missing a value` | Set `JHOLA_DATA` in `.env` or the Portainer stack. |
| `EACCES: permission denied` on `/data`, or it keeps restarting | The data folder must be writable by uid 1000: `sudo chown -R 1000:1000 <data folder>`, then start it again. |
| The page opens on the server but not on a phone | `JHOLA_BIND` is `127.0.0.1` (the default). Set `JHOLA_BIND=0.0.0.0` and recreate the container. The phone must be on the same Wi-Fi. A firewall on the server (for example `ufw`) may also need the port opened. |

## The computer is slow or the fan is loud

The **background price sweep** checks a few catalogue products every 5 to 20 minutes, all day. One run can use 4 to 6 cores for under a minute. Tame it in **Settings → Background price sweep**:
- **When to run:** set hours, for example `23:00-07:00`, so it runs only at night.
- **Sites searched at once:** `1` is lightest. A run takes longer.
- **Max runs per day:** 30 to 40 is a light day. Or lengthen the **Pause between runs**.
- **Skip while the PC is busy:** a lower value, such as `0.4`, makes it wait sooner while you use the computer.
- **Leave out the heavy parts:** untick *Include sites that need a visible browser* and *Also search extra accounts*.

Or untick **Sweep on**, and press **Save**. A saved change applies from the sweep's next check, with no restart. The container is also capped at `JHOLA_CPUS` cores and `JHOLA_MEMORY` (4 and 4 GB by default); lower them in `.env` or the stack and recreate. Details: [OPERATIONS.md › Catalogue sweep](../OPERATIONS.md#catalogue-sweep).

## The disk is full

Jhola keeps running when the disk fills up. Saving a result fails with a log line such as `could not save results/runs.jsonl: ENOSPC`, and the sweep pauses (`sweep: not now, low disk (… GB free)`) until 3 GB are free again. Free some space; nothing needs a restart. Runs that finished meanwhile are missing from `results/`.

Common space users:
- **Old Jhola builds:** `docker image prune -f --filter label=org.opencontainers.image.title=jhola` removes only Jhola's untagged leftovers.
- **Everything Docker holds:** `docker system df` shows images, containers and build cache.
- **Your own backups:** if they are on the same disk, move them.

## BigBasket: "Access Denied" (bot wall)

`bigbasket: blocked … bot protection page "Access Denied"` means BigBasket's protection flagged this connection. It usually clears within hours. Jhola retries once and then stops, so the block doesn't get longer.

After two walls in a row, BigBasket's own Chrome switches to **headed** mode, a real browser window on a virtual screen inside the container. That passes the check more often but costs more CPU. It stays headed until you switch it back. To do that, open `<data>/browser-mode.json` in a text editor, change `"mode"` to `"headless"`, and save. The next BigBasket search uses it.

Don't hammer it with repeated **Get fresh prices**: bursts make the block longer.

## Instamart: "rate limited" (429)

`instamart: blocked … rate limited (statusCode 429…)` means Instamart wants fewer requests. Jhola rests the site for a while by itself. Wait a few minutes before searching again.

The sweep also leaves a site that blocks it out of its runs (*Pause a site after it blocks or rate-limits the sweep*, on by default): 2 hours the first time, then 4, 8, 16, up to 24. **Settings → Background price sweep** lists paused sites, each with a **Resume** button. Manual and scheduled runs are not affected. Leaving *Also search extra accounts* unticked means less Instamart traffic.

## Sign-in problems

- **The OTP doesn't come:** wait 30 seconds and use *Resend OTP*. At most 3 requests per site per hour.
- **"asks you to sign in" or "sign in (main account) to search":** the site's session expired. Press **Sign in** and sign in again. Sessions live in the browser profiles in the data folder. Keep them in your backups, and never copy them between accounts.
- **Amazon shows a puzzle (CAPTCHA):** sign in once at amazon.in in a normal browser on the same network, wait a while, then try again.
- **The popup stays on "Asking … to send an OTP":** a cold Chrome can take up to 30 seconds to open the site. If it ends in an error, the message names the step that failed.

## Still stuck?

- [OPERATIONS.md](../OPERATIONS.md): the full troubleshooting table, the data folder, schedules, the sweep
- [ENGINE.md](../ENGINE.md): how each site is searched and what each error kind means
- [Portainer troubleshooting](../install/portainer.md#troubleshooting-portainer)
