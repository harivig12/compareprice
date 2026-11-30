# Install with Portainer

[Portainer](https://www.portainer.io/) is a web page for running Docker. This guide sets up Jhola as a Portainer **stack** that Portainer builds straight from the Git repository. Check the [requirements](requirements.md) first.

There is no ready-made Jhola image to download yet. Portainer builds it from the code, so use the **Repository** method below. The web editor does not work for Jhola (see [B](#b-web-editor-or-upload-does-not-work)).

Already running Jhola with `scripts/deploy.sh` or `docker run`? Read [Moving to a Portainer stack](#moving-from-scriptsdeploysh-or-docker-run-to-a-portainer-stack) first. Both use the container name `jhola`, so the old container must go before the stack can start.

Written against the Portainer documentation for the current release and for 2.39 LTS (links at the end). Button names can differ a little between versions.

## Before you start

You need a terminal on the server once, to create the data folder. Portainer can't give it the right owner.

```bash
sudo mkdir -p /home/a/basket-data
sudo chown 1000:1000 /home/a/basket-data
```

Use your own path. `/home/a/basket-data` is the folder this home server already uses. Keep it on a local disk, never on a network share. The container runs as user id 1000 and must be able to write here.

In Portainer, pick the **local** environment: the one that manages the Docker on this same machine. Portainer can't build an image on a remote (Agent or Edge) environment.

## A. Stacks → Add stack → Repository (recommended)

1. In the left menu, open **Stacks**, then press **+ Add stack**.
2. **Name:** `jhola`
   Use lowercase. You should see the build method choices below the name.
3. **Build method:** select **Repository**. (Portainer's documentation calls it *Git Repository*.)
4. Enter the repository. What the form shows depends on your Portainer version:

   **If the form shows a Repository URL box** (Portainer 2.39 LTS and similar):

   | Field | Value |
   |---|---|
   | Authentication | Off |
   | Repository URL | `https://github.com/harivig12/compareprice` |
   | Skip TLS verification | Off |
   | Repository reference | `refs/heads/main` |
   | Compose path | `docker-compose.yml` |
   | Additional paths | none |
   | GitOps updates | Off for now (see [Updates](#updates)) |

   **If the form shows a Source drop-down** (newer releases keep Git details in reusable *Sources*):

   1. Select **Create new source**. Fill in:

      | Field | Value |
      |---|---|
      | Source Name | `jhola` |
      | Repository URL | `https://github.com/harivig12/compareprice` |
      | Skip TLS Verification | Off |
      | Authentication | Off |
      | Enable polling | Off for now (see [Updates](#updates)) |

   2. Wait until the form reports a working connection at the bottom, then press **Continue**.
   3. Access: **Administrators**. Press **Create**.
   4. Back on the stack form, select the source `jhola`. Then set **Repository reference** to `refs/heads/main`, **Compose path** to `docker-compose.yml`, and leave **Additional paths** empty and **GitOps updates** off.

   The repository is public, so no sign-in is needed. Authentication is only for a **private** copy (a fork you made private):
   - Turn **Authentication** on.
   - **Username:** your GitHub user name.
   - **Personal Access Token:** a GitHub token that can read the repository. A fine-grained token with *Contents: Read-only* on that one repository is enough.
   - If an **Authorization type** is asked for, pick **Basic**. Portainer's docs say GitHub expects Basic even when you use a token.
   - Use the `https://` URL. Portainer documents only username plus token or password. It documents no SSH key option for stacks, so `git@github.com:…` URLs are not covered.

5. **Environment variables.** Press **+ Add an environment variable** once for each line:

   | Name | Value | Why |
   |---|---|---|
   | `JHOLA_DATA` | `/home/a/basket-data` | Required. The data folder you created. Full path; `~` does not work here. |
   | `JHOLA_BIND` | `0.0.0.0` | Lets phones and other devices on your home network open it. Leave it out to keep it to this computer only. |
   | `TZ` | `Asia/Kolkata` | Your time zone, for schedules and log times. |

   Optional: `JHOLA_PORT` (default `7777`), `JHOLA_CPUS` (default `4`), `JHOLA_MEMORY` (default `4g`). All of them are explained in [environment variables](environment-variables.md).

   Instead of typing them, you can press **Load variables from .env file** and pick a copy of [`example.env`](../../example.env) that you have edited.

   Why `~` doesn't work: Portainer runs Docker Compose inside its own container. There `~` means that container's home folder, not yours. Docker would then create an empty folder owned by `root` somewhere else, and Jhola would start with no data or fail with "permission denied".

6. Press **Deploy the stack**.

   The first deploy builds the image. It downloads Chromium and takes several minutes (often 3 to 10, depending on your connection). The button stays busy all that time. Don't press it again. When it is done, `jhola` appears in the **Stacks** list.

7. **Check that it works.**
   - On the stack page you should see one container, `jhola`. In **Containers** its state goes from *starting* to **healthy** within about a minute.
   - Open the container's **Logs** (the page icon in the *Quick actions* column). Near the top you should see:

     ```text
     Jhola service on http://localhost:7777 (bind 0.0.0.0); data /data; tz Asia/Kolkata
     ```

     That address is seen from inside the container. Use the server's address from outside.
   - In a browser, open `http://<server-ip>:7777`. On the server, `hostname -I` prints its IP address. With `JHOLA_BIND` left out, only `http://localhost:7777` on the server itself works.

   You should see the Jhola page. Then do the first steps: **Settings → Delivery location**, **Sign in** where a site needs it, then **Get fresh prices** ([details](docker-compose.md#6-first-steps)).

### Updates

**By hand (recommended).** When there is new code on `main`:

1. Back up first: [backup and restore](../administration/backup-and-restore.md).
2. **Stacks → jhola → Pull and redeploy.**
3. Leave **Re-pull image and redeploy** off. There is no published image to pull; the image is built here.
4. Press **Update**. Portainer fetches the latest code and builds the image again. Unchanged parts come from the build cache, so this is usually much faster than the first build.

The compose file asks for a fresh build on every deploy (`pull_policy: build`). Portainer staff say that line is what makes Pull and redeploy rebuild ([issue #6288](https://github.com/portainer/portainer/issues/6288)). Some users still report the old image being reused ([issue #12508](https://github.com/portainer/portainer/issues/12508), open). To check, compare the image's build time before and after (**Images → jhola:latest**, or on the server):

```bash
docker image inspect jhola:latest --format '{{.Created}}'
```

If the time did not change, untag the image (the running container keeps working, and the old build stays as `jhola:previous`), then press **Pull and redeploy** again. With no `jhola:latest` left, Portainer has to build:

```bash
docker tag jhola:latest jhola:previous
docker rmi jhola:latest
```

Each rebuild leaves the old image behind, untagged (about 1.4 GB each). Remove only Jhola's leftovers now and then:

```bash
docker image prune -f --filter label=org.opencontainers.image.title=jhola
```

**Changing a setting.** **Stacks → jhola → Edit stack settings** (or the **Environment variables** section of the stack), change the value, tick **Redeploy**, and press **Save settings**. A changed variable needs this redeploy. Restarting the container keeps the old values.

**Automatic (GitOps updates).** Portainer can check the repository and redeploy by itself:
- **Polling:** turn on **GitOps updates** (on the stack) or **Enable polling** (on a Source), and set a **Fetch interval**, for example `24h`. Portainer redeploys when `main` has a new commit.
- **Webhook:** Portainer shows a URL that something else calls to start an update. GitHub can only call it if your Portainer is reachable from the internet, which a home server normally is not. Portainer's webhook page also lists stack webhooks as a Business Edition feature. Use polling.
- Leave **Re-pull image** off (the image is built here) and **Force redeployment** off.

An automatic update restarts Jhola whenever it happens. A search that is running at that moment is cut off, and a scheduled run due then may be missed. That is why updating by hand is recommended.

## B. Web editor or Upload: does not work

Pasting `docker-compose.yml` into the **Web editor**, or uploading it, gives Portainer only that one file. The file says `build: .`, which needs the `Dockerfile` and the `src/` folder next to it, and there is no ready-made image to download instead. So the deploy fails. Use the Repository method above.

## Moving from scripts/deploy.sh or docker run to a Portainer stack

The old container and the stack both use the name `jhola` and port 7777. Remove the old container first. This removes only the container: the data folder and the built images stay.

1. Open a terminal on the server:

   ```bash
   docker rm -f jhola
   docker rm -f basket 2>/dev/null || true   # the pre-1.3 name, if it is still there
   ```

   Jhola is offline from now until the stack is up.
2. Follow [A](#a-stacks--add-stack--repository-recommended) with `JHOLA_DATA` set to the **same** folder as before (`/home/a/basket-data` on this server). `scripts/deploy.sh` published the port to the whole home network, so set `JHOLA_BIND=0.0.0.0` to keep phones working.
3. Open the page. Your saved prices, settings, schedules and sign-ins are all there, because they live in the data folder.

**To go back to `scripts/deploy.sh`:** in Portainer, **Stacks → jhola → Stop this stack** (or **Delete this stack**). That removes the container; the data folder is not touched. Then run `scripts/deploy.sh` from the repository folder as before.

## Troubleshooting Portainer

| What you see | What to do |
|---|---|
| `Conflict. The container name "/jhola" is already in use` | An older Jhola container is still there. Remove it: [Moving to a Portainer stack](#moving-from-scriptsdeploysh-or-docker-run-to-a-portainer-stack), step 1. |
| `Bind for 0.0.0.0:7777 failed: port is already allocated` (or `address already in use`) | Something else uses port 7777, often the old Jhola container. Remove that, or set `JHOLA_PORT` to a free port, such as `7778`, and open that port instead. `docker ps --filter publish=7777` shows who holds it. |
| `required variable JHOLA_DATA is missing a value` | Add the `JHOLA_DATA` environment variable to the stack (step 5). |
| Jhola starts with no data, or a folder appeared under `/root` | `JHOLA_DATA` used `~` or a relative path. Use the full path, for example `/home/a/basket-data`, and redeploy. Leave the stray empty folder alone or remove it by hand. |
| Log says `EACCES: permission denied` on `/data/…`, or the container keeps restarting | The data folder is not writable by user id 1000. On the server: `sudo chown -R 1000:1000 /home/a/basket-data`, then redeploy. |
| Deploy fails with `no space left on device` | The build needs a few GB free for a while. Free space, then try again. `docker system df` shows what Docker uses. `docker image prune -f --filter label=org.opencontainers.image.title=jhola` removes old Jhola builds only. |
| Deploy fails with `Unable to upgrade to tcp, received 200` | The stack targets a remote (Agent or Edge) environment. Portainer can't build there. Deploy on the local environment. |
| The container is **unhealthy** | Open its **Logs**. The service did not answer `/health`. See [troubleshooting](../administration/troubleshooting.md). |

More: [troubleshooting](../administration/troubleshooting.md) and [OPERATIONS.md](../OPERATIONS.md).

## Sources

The Portainer steps above follow Portainer's own documentation:
- [Add a new stack](https://docs.portainer.io/user/docker/stacks/add) (current release) and [the 2.39 LTS version](https://docs.portainer.io/portainer-documentation/2.39-lts/user/docker/stacks/add): the Git repository fields, authentication, GitOps updates, Re-pull image, Force redeployment, Load variables from .env file
- [Add a new Git Repository source](https://docs.portainer.io/user/app-delivery/sources/git): the Source fields, polling, access levels
- [Inspect or edit a stack](https://docs.portainer.io/user/docker/stacks/edit): Edit stack settings, Pull and redeploy, Re-pull image and redeploy
- [Webhooks](https://docs.portainer.io/user/docker/stacks/webhooks): Business Edition only
- [Docker Compose files including build steps fail](https://docs.portainer.io/faqs/known-issues/docker-compose-files-including-build-steps-fail): no builds on remote environments
