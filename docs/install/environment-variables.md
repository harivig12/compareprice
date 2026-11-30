# Environment variables

> **A changed variable needs the container recreated, not just restarted.** A restart keeps the old values.
> - Docker Compose: run `docker compose up -d` in the `jhola` folder.
> - Portainer: **Stacks → jhola → Edit stack settings**, tick **Redeploy**, **Save settings** (or **Pull and redeploy**).
> - `scripts/deploy.sh`: run it again with the new value.

## Docker Compose and Portainer (`.env`)

Set these in `.env` (copied from [`example.env`](../../example.env)) or in the Portainer stack's environment variables. They fill in `docker-compose.yml`. They are **not** passed into the container, except `TZ`.

| Variable | Meaning | Default | Where |
|---|---|---|---|
| `JHOLA_DATA` | The host folder for Jhola's data, mounted as `/data`. Full path starting with `/`; `~` does not work in Portainer. Local disk only. Writable by uid 1000. | none: required | `.env` |
| `JHOLA_BIND` | Which host address the port opens on. `127.0.0.1` = this computer only. `0.0.0.0` = every device on your network (there is no login). | `127.0.0.1` | `.env` |
| `JHOLA_PORT` | The port on the host: open `http://<host>:<port>`. Inside the container the service always listens on 7777. | `7777` | `.env` |
| `TZ` | Time zone for schedules, sweep hours and log times, for example `Asia/Kolkata` or `Europe/London`. | `Asia/Kolkata` | `.env`, passed to the container |
| `JHOLA_CPUS` | The most CPU cores the container may use. Not more than the machine has. | `4` | `.env` |
| `JHOLA_MEMORY` | The most memory the container may use, for example `4g` or `3500m`. If it is reached, a Chrome is stopped and its searches fail with a `browser` error. | `4g` | `.env` |

## Inside the container

The image sets these (in the `Dockerfile`). You normally leave them alone. Changing them needs your own `environment:` lines, and most of them break the container if changed.

| Variable | Meaning | Value in the image | Where |
|---|---|---|---|
| `JHOLA_HOME` | The data folder inside the container. Use `JHOLA_DATA` to choose the host folder instead. | `/data` | container |
| `JHOLA_PORT` | The port the service listens on inside the container. Not the same as the `.env` one: to change the host port, use `JHOLA_PORT` in `.env`. | `7777` | container |
| `JHOLA_HOST` | The address the service listens on inside the container. | `0.0.0.0` | container |
| `JHOLA_CHROME_NO_SANDBOX` | Run Chrome without its sandbox. Needed in Docker, which blocks what the sandbox uses. | `1` | container |
| `CHROME_PATH` | The Chrome or Chromium program. | `/usr/bin/chromium` | container |
| `TZ` | Time zone (set from `.env`). | `Asia/Kolkata` | container |
| `NODE_ENV` | Node.js mode. | `production` | container |
| `NO_COLOR` | Set to anything to turn off coloured output of the `jhola` command. | not set | container, or your shell |
| `JHOLA_BACKEND` | The search engine. Leave unset (`engine`). `webcmd` and `cdp` are old ways, kept for testing. | not set | container or shell |
| `CDP_ENDPOINT` | Use a Chrome that is already running at this address instead of starting one. For testing only. | not set | container or shell |

## The MCP server and the command line

These are for the AI-assistant connection (MCP) and for `jhola` commands that talk to a running service. They are set where that program runs, not in the container.

| Variable | Meaning | Default | Where |
|---|---|---|---|
| `JHOLA_URL` | Where the service runs, for the MCP server and client commands. | `http://127.0.0.1:7777` | MCP config (`env`), or your shell |
| `JHOLA_PORT` | Port used to build that address when `JHOLA_URL` is not set. | `7777` | your shell |
| `JHOLA_HOME` | The data folder when you run Jhola without Docker. | `~/.jhola` (or `~/.basket` if that exists) | your shell |
| `JHOLA_HOST` | The address `jhola serve` listens on without Docker. | `127.0.0.1` | your shell |

## Scripts on the host

| Variable | Used by | Meaning | Default |
|---|---|---|---|
| `JHOLA_DATA` | `scripts/deploy.sh`, `scripts/backup.sh` | The data folder | deploy: `BASKET_DATA`, then `~/basket-data`. backup: the container's `/data` mount, then the same. |
| `JHOLA_BIND`, `JHOLA_PORT` | `scripts/deploy.sh` | Host address and port, as in `.env` | all interfaces, port `7777` |
| `BASKET_PORTS` | `scripts/deploy.sh` | A whole `docker -p` value; wins over the two above | `7777:7777` |
| `JHOLA_CPUS`, `JHOLA_MEMORY` | `scripts/deploy.sh` | Caps, as in `.env` | `4`, `4g` |
| `SKIP_TESTS` | `scripts/deploy.sh` | `1` skips `npm test` | not set |
| `HEALTH_WAIT` | `scripts/deploy.sh` | Seconds to wait for `/health` before rolling back | `60` |
| `CONTAINER` | `scripts/deploy.sh`, `scripts/backup.sh` | The container name | `jhola` |
| `KEEP` | `scripts/backup.sh` | Keep only the newest N backups | keep all |

`scripts/deploy.sh` does not read `.env`. Set its variables in the shell, for example `JHOLA_DATA=/home/a/basket-data scripts/deploy.sh`.

## Old names still work

Before the rename the project was called "basket", and every setting was `BASKET_*`. Each `JHOLA_*` setting is copied onto its `BASKET_*` name at start. If both are set, the `BASKET_*` value is used (only the MCP server prefers `JHOLA_URL` over `BASKET_URL`). So `BASKET_HOME`, `BASKET_PORT`, `BASKET_HOST`, `BASKET_URL`, `BASKET_BACKEND`, `BASKET_CHROME_NO_SANDBOX` and, for `scripts/deploy.sh`, `BASKET_DATA` keep working. Use the `JHOLA_*` names for anything new.

Settings that are not environment variables (location, sites, schedules, the sweep, limits) live in `<data>/config.json`. Change them on the **Settings** page. See [USAGE.md](../USAGE.md) and [OPERATIONS.md](../OPERATIONS.md).
