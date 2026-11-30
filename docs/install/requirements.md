# Requirements

What you need before you install Jhola on a home server.

## Software

You need one of these:

- **Docker Engine with the Compose plugin.** Check with `docker compose version`. It must say `Docker Compose version v2…`. The old `docker-compose` (with a dash) is not enough: it does not understand the `name:` line in the compose file. Install Docker from [docs.docker.com/engine/install](https://docs.docker.com/engine/install/), not your distribution's older `docker.io` package.
- **Portainer**, managing the Docker on the same machine. See [Portainer](portainer.md). Portainer must build the image itself, and Portainer cannot do that on a *remote* environment (an Agent or Edge environment). Use the local environment, the one Portainer reaches through `/var/run/docker.sock`.

You also need `git` if you install with Docker Compose. Portainer fetches the code by itself.

## Machine

| | Needed |
|---|---|
| System | Linux on x86_64 (64-bit PC). This is what has been tested. Other systems may work but are not tested. |
| CPU | 2 cores or more. The container is capped at 4 cores by default (`JHOLA_CPUS`). |
| Memory | About 0.1 GB when idle (Chrome closes after 5 idle minutes). About 1 to 2.6 GB while Chrome searches the sites. The cap is 4 GB by default (`JHOLA_MEMORY`). |
| Disk | About 1.5 GB for the image, plus 0.3 to 1 GB for the data folder (price history, browser profiles, results). Building needs a few GB of free space for a while. |
| Network | Internet access, from a home connection in the delivery area you set. A free port on the host (7777 by default). |

## The data folder

- **Put it on a local disk** (ext4, btrfs, xfs, zfs and similar). Never on a network share (NFS, SMB/CIFS) or a FAT/exFAT/NTFS drive. The price history is an SQLite database, and the browser profiles use file locks. Both break or corrupt on network shares.
- **It must be writable by user id 1000.** That is the `node` user inside the container. On most single-user Linux machines, your own user already has id 1000 (`id -u` prints it).
- **Use a full path**, starting with `/`, for example `/home/you/jhola-data`.

## Network and security

- **Home network only.** The web page has no login. Anyone who can reach the port can run searches, change the settings and use the sites you signed in to. By default the port is open to this computer only (`127.0.0.1`). Set `JHOLA_BIND=0.0.0.0` to let phones on your home Wi-Fi in. Never forward the port to the internet.
- **HTTPS is not needed.** The page works over plain `http://<server-ip>:7777` on your home network.

Next: [install with Docker Compose](docker-compose.md) or [install with Portainer](portainer.md).
