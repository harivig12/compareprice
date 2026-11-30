# Upgrading

## Before you upgrade

1. **Back up.** Run [`scripts/backup.sh`](../administration/backup-and-restore.md) or copy the data folder. An upgrade can tidy saved data on its first start (it re-keys or marks rows; it never deletes saved prices), and a backup is the only way to undo that.
2. **Read the [changelog](../../CHANGELOG.md)** for anything marked as a change in behaviour.
3. **Pick a quiet moment.** A running search is cut off by the restart. `scripts/deploy.sh` waits for it; Docker Compose and Portainer do not. `curl -s localhost:7777/health` says `"busy":false,"queued":0` when nothing is running.

## What is kept

Everything in the data folder: settings, the default list, schedules, price history (`basket.db`), results, sign-ins and browser profiles, accounts and the AI key. An upgrade replaces only the image, the program itself. Your settings in `.env` or in the Portainer stack stay as they are.

## Portainer

1. **Stacks → jhola → Pull and redeploy.**
2. Leave **Re-pull image and redeploy** off and press **Update**.
3. Check that a new image was built and the container is healthy. If the old image was reused, follow the two commands under [Updates](portainer.md#updates).

**Roll back:** Portainer deploys a branch or a tag, not a single commit.
- Once releases are tagged: **Stacks → jhola → Edit stack settings**, set **Repository reference** to the older tag (for example `refs/tags/v1.3.0`), tick **Redeploy**, and press **Save settings**.
- Until then, or in a hurry: if you kept `jhola:previous` (see [Updates](portainer.md#updates)), stop the stack and run the previous build by hand, as in [scripts/deploy.sh](#scriptsdeploysh) below. Start the stack again when the fix is on `main`.

## Docker Compose

Run in the `jhola` folder:

```bash
git pull
docker compose up -d --build
```

You should see `✔ Container jhola  Started`, and after a minute `docker compose ps` says `(healthy)`.

**Roll back** to the code you had before:

```bash
git log --oneline -5            # find the commit you were on
git checkout <commit>
docker compose up -d --build
```

Go back to the latest code with `git checkout main`, then `docker compose up -d --build`.

## scripts/deploy.sh

Run from the repository folder, after `git pull`:

```bash
JHOLA_DATA=/home/a/basket-data scripts/deploy.sh      # SKIP_TESTS=1 skips npm test
```

The script runs the tests, waits for a running search, keeps the running image as `jhola:previous`, builds, and restarts. If the new build doesn't answer `/health` within 60 seconds, it starts `jhola:previous` again by itself. More in [OPERATIONS.md](../OPERATIONS.md#deploying-a-change).

**Roll back by hand** to the previous build (the same settings the script uses):

```bash
docker rm -f jhola
docker run -d --name jhola --restart unless-stopped -p 7777:7777 \
  -v /home/a/basket-data:/data -e TZ=Asia/Kolkata --shm-size=1g \
  --cpus=4 --memory=4g \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 jhola:previous
```

## Going back to an older version

An older version usually reads a data folder that a newer one has used, but this is not tested. If it misbehaves, stop it and [restore](../administration/backup-and-restore.md#restore) the backup you made before upgrading.

## Upgrading from before the rename (1.1 → 1.2 and later)

The container used to be called `basket` and the image `compareprice`. Remove the old container once, because it holds port 7777:

```bash
docker rm -f basket
```

Then upgrade as above. The data folder (`~/basket-data` in Docker, `~/.basket` without Docker) keeps being used. Every `BASKET_*` setting still works ([environment variables](environment-variables.md#old-names-still-work)).
