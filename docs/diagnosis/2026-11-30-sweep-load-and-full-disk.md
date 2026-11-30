# Sweep load, Instamart 429s and the full-disk crashes (2026-11-30)

## Measured (before the fix)
- **Sweep frequency:** 321 sweep jobs in 89 h, one every ~14 min, about 18 h a day (`trigger = 'sweep'` in the jobs table). A copy of `basket.db` taken that evening still counted 82 sweep jobs for the day.
- **One run (job 777):** 4–6 of the 8 cores for ~50 s, then 2–3 cores; 2.6 GB of RAM.
- **Why so heavy:** `runSearch` (`src/engine/run.js`) searched every site of the job at once (`Promise.all`), across up to three Chromes: the shared one, BigBasket's own (headed under Xvfb since 2026-11-27, `browser-mode.json`), and Instamart's second account (`searchExtraAccounts` in `src/compare.js`).
- **Instamart:** 132 answers of `429 rate limited` since 2026-11-26, set off by the second account searching right after the main one.
- **Two crashes** (2026-11-28 and 11-29) while another program had filled the disk.

## Root causes
- **Crash:** `JobQueue` emits `done` from an async function nobody awaits (`src/jobs.js` `#next`). A listener that throws turns into an unhandled rejection, which ends Node. The listeners wrote files with no guard: `saveLatest` (`writeFileSync` of `last-result.json`, `src/server.js` `onDone` → `src/service.js`) and `pruneResults`, so `ENOSPC` ended the service.
- **Disk use by Chrome:** `chromeArgs` always passed `--disable-dev-shm-usage`, which moves Chrome's shared memory from `/dev/shm` (1 GB in the container, `--shm-size=1g`) to `/tmp`, which is disk inside the container.

## Decision (user, 2026-11-30): "A: all day, but lighter"
Every option is in Settings › Background price sweep. Defaults: any time (`windows: []`), at most 100 runs a day, skip while the load per core is above 0.6 or below 3 GB free, 2 sites at a time, main accounts only, headed sites included. Details: docs/OPERATIONS.md#catalogue-sweep.

## Fix
- `src/sweep.js`: hours, daily cap (counted from `store.listJobs(300)`), load and disk checks (probes injected; the service passes the host's), `parallelSites` and `extraAccounts` through `compareBasket({ concurrency, extraAccounts })` for sweep jobs only, `headedSites`, plain-word skip reasons, re-plan on a saved config.
- `src/service.js` / `src/server.js`: every write in a `done` handler catches and logs one line (`could not save …: <code>`); files are written to a temp name, then renamed.
- `src/engine/chrome.js`: `--disable-dev-shm-usage` only when `/dev/shm` is missing or under 512 MB.
- `scripts/deploy.sh`, `docker-compose.yml`: 4 CPUs / 4 GB caps (`JHOLA_CPUS`, `JHOLA_MEMORY`), log rotation 10 MB × 3.

## Verification
- `test/service.test.js` "a write that fails (full disk) is one log line, never a crash": `results/` replaced by a file and `last-result.json` by a folder, then a job runs. With the old `src/service.js` and `src/server.js` the test fails with `ENOTDIR … scandir '…/results'` thrown out of the `done` handler; with the fix it logs `could not save results/runs.jsonl: ENOTDIR`, `could not save results/<file>.json: ENOTDIR` and `could not save last-result.json: EISDIR`, and the next job runs.
- `test/sweep.test.js`: hours (wrapping midnight, Asia/Kolkata), the daily cap and the next-day wait, busy PC, low disk (also for "Run a sweep now"), headed sites, re-planning after a saved change, defaults and validation.
- `test/engine-run.test.js`: `concurrency: 2` never runs more than 2 sites at once and keeps the site order; `test/engine-chrome.test.js`: the dev-shm flag for 1 GB, 512 MB, 64 MB and no `/dev/shm`.
- The Settings panel: docs/evidence/2026-11-30-ui/.

- `src/jobs.js`: every jobs-table write goes through one guarded helper (`#save`), and the queue's own step is started with a `.catch`, so a store that can't write (full disk) logs `jobs: could not record job N (ENOSPC)` and the next job still runs. `test/jobs.test.js` "a store that cannot write (full disk) never stops the queue or ends the process" uses a store whose writes all throw: both jobs run in order, end as failed (their prices weren't saved), and there is no unhandled rejection.

## Where the disk space went (not Jhola)
- On 2026-11-28 at 11:32 IST the whole disk was full: rsyslog also logged "No space left on device" for `/var/log/syslog`. On 2026-11-29 at 11:15 IST the kernel's OOM killer ended `antigravity-ide` two minutes before Jhola's disk-full crash.
- During sweep job 777 (2026-11-30 11:42 UTC), a monitor inside the container saw no deleted-but-open files held by Chrome and a 0.6 GB dip in free space, about the same as the idle drift before it.
- With Jhola idle, free space rose by 10.4 GB in 90 s (12:12–12:14 UTC), so another program was writing and deleting multi-GB files. The large files changed in the last 30 minutes were the `homefiles` Android build: the SDK system image (1.5 GB), the emulator's `userdata-qemu.img.qcow2` (444 MB) and Gradle caches (`~/.gradle-homefiles`, 2.5 GB in total).
- So the "temp cache" growth is outside Jhola; the sweep only crashed because the disk was already full. Not proven which program it was.

## After the deploy (2026-11-30, image 41d215ae4370, via scripts/deploy.sh)
- **Container:** capped at 4 CPUs and 4 GB, logs rotate at 10 MB × 3, `/dev/shm` 1 GB. `/health` answers on the LAN address.
- **Sweep settings:** any time, 2 sites at a time, main accounts only, skip above 0.6 load per core or below 3 GB free, at most 100 runs a day, auto-pause 2–24 h. The start log line says the same.
- **A lighter run not measured yet.** All 234 catalogue products had already been swept that day (82 runs), so the sweep reported "nothing to sweep" until the day changes at 00:00 IST. A monitor inside the container records the first run after the fix (cores, RAM, browsers, disk) into `docs/evidence/2026-11-30-sweep-after-fix-monitor.txt`; compare it with job 777 above (4–6 cores, 2.6 GB, 3 browsers).
- **Search box:** "onin" → onion ("did you mean onion?"), "arhar" → toor dal ("also called arhar"), "dahi" → curd, "mirchi" → red chilli powder, on live data. The suggestions now open over "Your list" (`docs/evidence/2026-11-30-ui/search-onin-390.png` was taken before that fix).

## Pausing a site that restricts the sweep
User ask (2026-11-30): "if there is restriction by a portal such as the case of instamart may uncheck from the retry list to avoid further issues". Why it kept happening: after a block the limiter rests Instamart for 10 minutes (`penalize` in `src/limits.js`), a sweep came every ~14 minutes, the sweep job itself retried the block once ("retry after blocked" in `src/engine/run.js`), and each product missing on Instamart was picked again as "missing". Now `src/sweep.js` reads the outcome of its own jobs (the queue's `done` event): a site with a `blocked` failure (429, bot wall, the limiter's "resting until …") is left out of the sweep for 2 h, doubled for each block in a row up to 24 h, and a clean sweep search resets the count. A paused site doesn't count as "missing"; with every sweep site paused the sweep waits for the first pause to end. Sweep jobs pass `retryBlocked: false`, so a block isn't retried (or sent to the DOM fallback) inside the job. Manual and scheduled runs, the offer check and the limiter's own rest are unchanged. The state is kept in meta `sweep_paused`, so a restart keeps it. Verified offline only (no live traffic): 12 tests in `test/sweep.test.js`, plus `test/engine-run.test.js`, `test/compare-engine.test.js` and `test/service.test.js` (a rate-limited sweep job through the real queue, store and API). Settings panel: `docs/evidence/2026-11-30-ui/sweep-paused-390.png` (`noHorizontalScroll: true`).
