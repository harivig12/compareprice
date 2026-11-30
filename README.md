<div align="center">

<img src="docs/assets/social-preview.png" alt="Jhola: the cheapest grocery basket across the top quick-commerce sites" width="860">

# Jhola

**Write your grocery list once. See where the whole basket, and each item, costs least.**

Checks the top quick-commerce sites at your delivery address. Self-hosted, no logins, with price history and daily schedules.

[![License: MIT](https://img.shields.io/badge/license-MIT-0E7A4B.svg)](LICENSE)
[![Node 22.13+](https://img.shields.io/badge/node-%E2%89%A5%2022.13-0E7A4B.svg)](package.json)
[![Docker ready](https://img.shields.io/badge/docker-ready-0E7A4B.svg)](Dockerfile)
[![Stars](https://img.shields.io/github/stars/harivig12/compareprice?style=flat&color=0E7A4B)](https://github.com/harivig12/compareprice/stargazers)
[![Last commit](https://img.shields.io/github/last-commit/harivig12/compareprice?color=0E7A4B)](https://github.com/harivig12/compareprice/commits)

[**Guide and landing page**](https://harivig12.github.io/jhola/) · [Quick start](#quick-start) · [Features](#features) · [Docs](#documentation) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

</div>

---

## What it does

You give it a grocery list. It checks the top quick-commerce sites at your address, normalizes pack sizes, and tells you:

- which site is cheapest for the **whole basket**,
- which site is cheapest for **each item**,
- the **lowest price each site has ever shown** for every item, with the date.

Searching is **history-first**: it answers at once from saved prices, each tagged `as of dd/mm/yy`, without contacting any site. Press **Get fresh prices** to check them live. Scheduled runs keep the saved prices current, so deals that some sites run at set times of day are caught.

<p align="center">
  <img src="docs/evidence/2026-11-24-jhola-ui/compare-result-1280.png" alt="The compare page: a verdict row and a table of prices per item and site" width="720">
</p>

## Features

| | |
|---|---|
| **Top quick-commerce sites, no logins** | Sites are used as a guest wherever they allow it. One warm headless Chrome keeps a tab per site with your location set. Each search is the site's own API, called from inside that tab. |
| **One product, many names** | A catalogue of about 230 products. `kismis`, `kishmish` and `dry grapes` are all `raisins`; `gud`, `vellam` and `jagrey` are all `jaggery`. They share one row and one price history. |
| **Brand-aware matching** | `moong dal` matches any brand, but never moong dal namkeen. `amul butter` only matches Amul. Weak matches are shown with a `?`, never silently totalled. |
| **Price history** | The lowest price per kg / L / piece for every item and site, with the date. Badges show new lows and how far a price is from its low. |
| **Schedules and a sweep** | Check your list at the times you choose. A background sweep fills in products nobody has searched yet, a few at a time at random gaps. |
| **Specific errors** | Every failure names its kind (`blocked`, `session`, `unserviceable`, `timeout`, `parse`, `not_found`, `browser`) with the site's own message, never just "offline". |
| **Website, phone, CLI, MCP** | A responsive web page, a command-line tool called `jhola`, and an MCP server for AI assistants. They all use the same engine, so they show the same numbers. |

<p align="center">
  <img src="docs/evidence/2026-11-24-jhola-ui/compare-result-390.png" alt="The same result on a phone: one card per item, sites sorted cheapest first" width="260">
</p>

## Quick start

Check the [requirements](docs/install/requirements.md) first: Docker with Compose (or Portainer), Linux x86_64, about 3 GB of memory and 3 GB of disk.

**Docker Compose** ([full guide](docs/install/docker-compose.md))

```bash
git clone https://github.com/harivig12/compareprice.git jhola && cd jhola
cp example.env .env                  # then set JHOLA_DATA to a full path, e.g. /home/you/jhola-data
mkdir -p /home/you/jhola-data        # the same path; it must be writable by uid 1000
docker compose up -d --build         # first build takes a few minutes; then open http://localhost:7777
```

**Portainer:** Stacks → Add stack → Repository, URL `https://github.com/harivig12/compareprice`, compose path `docker-compose.yml`, variable `JHOLA_DATA` = your data folder. Step by step: [Install with Portainer](docs/install/portainer.md).

**Without Docker** (Node 22.13 or newer, and Google Chrome or Chromium)

```bash
cd jhola
npm install
node src/cli.js serve               # http://localhost:7777
```

If Chrome isn't on your `PATH`, set `CHROME_PATH`.

Then open <http://localhost:7777>, set your delivery location in **Settings**, paste a list, and press **Get fresh prices**. The in-app guide at `/guide` covers the website and phone steps, including how to open it from a phone on your home Wi-Fi. The same page is published as the [landing page](https://harivig12.github.io/jhola/).

## Documentation

All pages: [docs/README.md](docs/README.md).

| Read | For |
|---|---|
| [Install](docs/install/requirements.md) | [Requirements](docs/install/requirements.md), [Docker Compose](docs/install/docker-compose.md), [Portainer](docs/install/portainer.md), [environment variables](docs/install/environment-variables.md), [upgrading](docs/install/upgrading.md) |
| [Administration](docs/administration/backup-and-restore.md) | [Backup and restore](docs/administration/backup-and-restore.md), [troubleshooting](docs/administration/troubleshooting.md) |
| [`docs/USAGE.md`](docs/USAGE.md) | Everything about using it: commands, web page, configuration, matching rules |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | Running the service, the data folder, schedules, sweep, phones, the full troubleshooting table |
| [`docs/ENGINE.md`](docs/ENGINE.md) | How sites are searched, the error kinds, and how to add or fix a site |
| [`docs/API.md`](docs/API.md) | The HTTP and SSE API |
| [`AGENTS.md`](AGENTS.md) | Rules for contributors and coding agents |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed in each release |

## Security

The web page and API have **no authentication**, because the service browses sites on your behalf. With Docker Compose or Portainer it is published on `127.0.0.1` only by default. If you open it to your home network (`JHOLA_BIND=0.0.0.0`) so a phone can reach it, only do that on a network you trust, and never forward the port to the internet. See [SECURITY.md](SECURITY.md).

## Contributing

Bug reports, site fixes and new sites are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the tests and what a good pull request looks like. Sites change their pages often, so a fix to one site module is the most useful kind of contribution.

## License

[MIT](LICENSE). Jhola is an independent project and is not affiliated with any of the sites it checks. Use it for your own shopping and respect each site's terms.
