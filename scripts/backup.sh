#!/usr/bin/env bash
# Back up Jhola's data folder: a template you can run by hand or from cron.
#
#   scripts/backup.sh /mnt/usb/jhola-backups           one backup now
#   KEEP=14 scripts/backup.sh /mnt/usb/jhola-backups   ...and keep only the newest 14
#
# Cron example (every day at 03:30; crontab -e as the user that owns the data):
#   30 3 * * * /path/to/jhola/scripts/backup.sh /mnt/usb/jhola-backups >>/var/log/jhola-backup.log 2>&1
#
# What it makes, in the destination folder:
#   jhola-<date>.tar.gz   the whole data folder, with basket.db replaced by a
#                         consistent copy (see below). Restore: unpack it into an
#                         empty data folder (docs/administration/backup-and-restore.md).
#
# How basket.db is copied: the service keeps writing to it, so copying the file
# could catch it half-written. While the container runs, the copy is made inside
# it with node:sqlite ("VACUUM INTO"; the image has no sqlite3 command) and
# written to <data>/backups/basket-<date>.db. When the container is stopped,
# nothing writes to the database, so basket.db and its -wal/-shm files are
# copied as they are.
#
# KEEPS IT PRIVATE: secrets.json holds the AI API key, and chrome-profile/ and
# profiles/ hold your signed-in sessions on the shopping sites. Anyone with the
# backup can use them. Keep backups on a disk or service only you can read, and
# encrypt them if they leave the house.
#
# It never deletes, changes or moves anything else in the data folder. Pruning is
# off unless KEEP is set, and then removes only this script's own files: older
# jhola-*.tar.gz in the destination and older basket-*.db in <data>/backups.
#
# Settings (environment variables):
#   CONTAINER   the container name (default jhola)
#   JHOLA_DATA  the data folder on the host; default: read from the container's
#               /data mount, else BASKET_DATA, else ~/basket-data
#   KEEP        keep only the newest N backups (default: keep all)
set -euo pipefail

say() { printf '[backup] %s\n' "$*"; }
die() { say "$*"; exit 1; }

DEST=${1:-}
[ -n "$DEST" ] || die "usage: scripts/backup.sh <destination folder>   (KEEP=N to keep only the newest N)"
NAME=${CONTAINER:-jhola}
KEEP=${KEEP:-}
[ -z "$KEEP" ] || [[ $KEEP =~ ^[1-9][0-9]*$ ]] || die "KEEP=$KEEP is not a whole number of backups (e.g. 14)"

running=false
if docker container inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null | grep -qx true; then running=true; fi

# The data folder: the host side of the container's /data mount, if there is one.
DATA=${JHOLA_DATA:-}
if [ -z "$DATA" ]; then
  DATA=$(docker container inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$NAME" 2>/dev/null || true)
fi
DATA=${DATA:-${BASKET_DATA:-$HOME/basket-data}}
[ -f "$DATA/config.json" ] || [ -f "$DATA/basket.db" ] || die "$DATA does not look like a Jhola data folder; set JHOLA_DATA"
case "$(realpath -m "$DEST")/" in "$(realpath -m "$DATA")/"*) die "the destination is inside the data folder; pick a folder elsewhere" ;; esac

mkdir -p "$DEST"
umask 077 # the backup holds sessions and an API key: owner-only
stamp=$(date +%Y-%m-%d-%H%M%S)
out="$DEST/jhola-$stamp.tar.gz"
snap="basket-$stamp.db"

# 1. A consistent copy of basket.db.
db_args=()
if $running; then
  say "copying basket.db inside $NAME (VACUUM INTO /data/backups/$snap)"
  docker exec "$NAME" node --no-warnings -e "
    const { mkdirSync } = require('node:fs');
    const { DatabaseSync } = require('node:sqlite');
    mkdirSync('/data/backups', { recursive: true });
    const db = new DatabaseSync('/data/basket.db');
    db.exec(\"VACUUM INTO '/data/backups/$snap'\");
    db.close();
  "
  [ -s "$DATA/backups/$snap" ] || die "the database copy $DATA/backups/$snap was not written"
  # Stored in the archive as basket.db, so a restore needs no renaming.
  db_args=(--transform "s|^backups/$snap\$|basket.db|" "backups/$snap")
else
  say "$NAME is not running: copying basket.db as it is (nothing is writing to it)"
  for f in basket.db basket.db-wal basket.db-shm; do [ -e "$DATA/$f" ] && db_args+=("$f"); done
fi

# 2. Everything else in the data folder, plus the database copy.
#    Left out: the live database files (the copy replaces them), earlier copies
#    in backups/, Chrome's caches (rebuilt on their own) and its lock files.
say "writing $out"
set +e
tar -czf "$out" -C "$DATA" \
  --exclude='./basket.db' --exclude='./basket.db-wal' --exclude='./basket.db-shm' \
  --exclude='./backups' \
  --exclude='Cache' --exclude='Code Cache' --exclude='GPUCache' \
  --exclude='Singleton*' --exclude='*.lock' \
  --warning=no-file-changed --warning=no-file-removed --ignore-failed-read \
  . "${db_args[@]}"
rc=$?
set -e
# GNU tar exits 1 when a file changed while it was read (Chrome writes to its
# profile while it runs). The archive is still complete; anything else is an error.
[ "$rc" -le 1 ] || die "tar failed (exit $rc); $out is incomplete"
tar -tzf "$out" basket.db >/dev/null 2>&1 || die "$out has no basket.db"
say "done: $out ($(du -h "$out" | cut -f1))"

# 3. Optional pruning of this script's own files only.
if [ -n "$KEEP" ]; then
  prune() { # folder, pattern
    local old
    old=$(find "$1" -maxdepth 1 -type f -name "$2" -printf '%f\n' 2>/dev/null | sort -r | tail -n +"$((KEEP + 1))")
    [ -z "$old" ] || while IFS= read -r f; do say "removing old backup $1/$f"; rm -f -- "$1/$f"; done <<<"$old"
  }
  prune "$DEST" 'jhola-*.tar.gz'
  prune "$DATA/backups" 'basket-*.db'
fi
