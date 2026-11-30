# Install with Docker Compose

This is the command-line way. It works on any Linux machine with Docker. Check the [requirements](requirements.md) first. Prefer a web page? See [Portainer](portainer.md).

## 1. Get the code

```bash
git clone https://github.com/harivig12/compareprice.git jhola
cd jhola
```

You should now have a folder `jhola` with `docker-compose.yml`, `example.env` and `Dockerfile` in it.

## 2. Make your settings file

```bash
cp example.env .env
```

Open `.env` in a text editor (for example `nano .env`). Change one line:

```bash
JHOLA_DATA=/home/you/jhola-data
```

Use a full path that starts with `/`. Replace `you` with your user name. Leave the other lines as they are for now. All settings are explained in [environment variables](environment-variables.md).

Want to open Jhola from a phone on your home Wi-Fi? Also set `JHOLA_BIND=0.0.0.0`. There is no login, so do this only on a network you trust.

## 3. Create the data folder

```bash
mkdir -p /home/you/jhola-data
sudo chown 1000:1000 /home/you/jhola-data
```

Use the same path as in `.env`. The container runs as user id 1000 and must be able to write here. If `id -u` prints `1000`, the folder is already yours and the `chown` changes nothing.

Create the folder yourself. If it is missing, Docker creates it as `root`, and Jhola can't write to it.

## 4. Start it

```bash
docker compose up -d --build
```

The first run builds the image. It downloads Chromium and takes several minutes. At the end you should see:

```text
 ✔ Container jhola  Started
```

Check that it is healthy:

```bash
docker compose ps
```

After about 20 to 60 seconds, the `STATUS` column should say `Up … (healthy)`.

## 5. Open it

- On the same computer: <http://localhost:7777>
- From a phone or another computer (only with `JHOLA_BIND=0.0.0.0`): `http://<server-ip>:7777`. `hostname -I` prints the server's IP address. The first one is usually right.

You should see the Jhola page with a list box and a **Find the cheapest** button.

## 6. First steps

1. **Settings → Delivery location.** Open **Settings** (or go to `/settings`). Fill in **Place name**, **Address search text** (what you would type into a shopping site's address box), **Latitude**, **Longitude** and **Pincode**, then press **Save**. Every site searches at this address. A map app shows the latitude and longitude when you long-press your home.
2. **Sign in to sites (only where needed).** Most sites work as a guest. For the few that need an account, press **Sign in** on the main page, pick the site, enter your mobile number and type the OTP it sends.
3. **Get fresh prices.** Paste a list on the main page (one item per line) and press **Get fresh prices**. The first search takes longer, because Chrome starts and each site loads once.

After that, **Find the cheapest** answers at once from the saved prices. The in-app guide at `/guide` explains the page step by step. [USAGE.md](../USAGE.md) covers everything else.

## Logs and status

```bash
docker compose logs -f jhola     # live log; Ctrl+C to stop watching
docker compose ps                # running? healthy?
curl -s localhost:7777/health    # {"ok":true,...}
```

A good start looks like this in the log:

```text
Jhola service on http://localhost:7777 (bind 0.0.0.0); data /data; tz Asia/Kolkata
```

`bind 0.0.0.0` and `localhost:7777` are seen from inside the container. Who can reach it from outside is set by `JHOLA_BIND` and `JHOLA_PORT`.

## Everyday commands

Run these in the `jhola` folder.

| To | Run |
|---|---|
| Stop | `docker compose stop` |
| Start again | `docker compose start` |
| Apply a changed `.env` | `docker compose up -d` (a restart is not enough) |
| Update to the latest code | See [upgrading](upgrading.md) |
| Remove the container (data stays) | `docker compose down` |

The container starts again by itself after a reboot (`restart: unless-stopped`), unless you stopped it.

## Next

- [Back up your data](../administration/backup-and-restore.md)
- [Troubleshooting](../administration/troubleshooting.md)
