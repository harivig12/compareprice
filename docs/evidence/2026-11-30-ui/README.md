# Settings › Background price sweep (2026-11-30)

| File | Size | `noHorizontalScroll` |
|---|---|---|
| `sweep-settings-390.png` | 390×844, light | `true` (scrollWidth 390) |
| `sweep-settings-1280.png` | 1280×900, light | `true` (scrollWidth 1265, the scrollbar) |
| `sweep-paused-390.png` | 390×844, light | `true` (scrollWidth 390) |

Both show the top of the panel: the hint, the live status line with "Run a sweep now", "When to run", and the number fields. The sweep shows **Off** because the throwaway copy had `"sweep": { "enabled": false }`.

## How they were made

Against a throwaway service, never the live one:

```bash
mkdir /tmp/sweepui
node -e "new (require('node:sqlite').DatabaseSync)('/home/a/basket-data/basket.db',{readOnly:true}).exec(\"VACUUM INTO '/tmp/sweepui/basket.db'\")"
# config.json copied with "schedules": [], "sweep": {"enabled": false}, and also "deals.times": [] (no offer check)
env BASKET_HOME=/tmp/sweepui BASKET_PORT=7798 BASKET_HOST=127.0.0.1 node src/cli.js serve &
SHOT_PROFILE=/tmp/sweepui-shot \
SHOT_JS='localStorage.setItem("basket-theme","light"); document.documentElement.dataset.theme="light"; document.getElementById("s-sweep").scrollIntoView({block:"start"})' \
  node scripts/ui-screenshot.js http://127.0.0.1:7798/settings docs/evidence/2026-11-30-ui/sweep-settings-390.png 390 844 2500
# … and 1280 900 for the desktop shot; then the service was stopped and /tmp/sweepui* deleted.
```

"Run a sweep now" was not pressed.

## Also checked on that service (not kept as images)

- The lower half at 390 px (sites as 44 px rows, the two account / visible-browser boxes, "No site uses a visible browser right now"): no horizontal scroll.
- "Only at these hours" shows two ranges of `<input type=time>` (24-hour, "A range may cross midnight").
- A cleared "Skip while the PC is busy" box: saved as `''`, the server answers `400 sweep.busyLoad`, the message shows under the box, the box turns red and gets focus.
- "Only at these hours" with no range: the page says "Set at least one range of hours, or choose Any time." and sends nothing.
- `PUT /api/config` with `windows: ["23:00-07:00"], maxRunsPerDay: 50` → 200, and `GET /api/sweep` then says `windows ["23:00-07:00"]`, `inWindowNow false`, `maxRunsPerDay 50`, `runsToday 82` (today's sweep jobs in the copied database). `"07:00-07:00"`, `busyLoad: ""` and `maxRunsPerDay: 5000` → 400 with `sweep.windows`, `sweep.busyLoad`, `sweep.maxRunsPerDay`.

## A paused site (`sweep-paused-390.png`)

"Sites to sweep" with Instamart paused by the sweep: the line "Instamart: paused by the sweep until Tue 00:27 (rate limited, 2nd time)" with its **Resume** button, the "paused until Tue 00:27" note under Instamart's box (the box itself unticked, as configured), and below, "Pause a site after it blocks or rate-limits the sweep" with "for [2] hours, doubled each time it happens again, up to [24] hours".

Made against a throwaway service: `/tmp/pauseui/basket.db` was a `VACUUM INTO` copy of the live database (opened read-only), with a pause put in through the store (`setMeta('sweep_paused', …)`: Instamart, `until` 3 hours on, `strikes: 2`, reason `instamart: rate limited (statusCode 429 in body)`); `config.json` was copied with `"schedules": []`, `"deals.times": []` and `"sweep": { "enabled": false }`; the service ran on port 7796 (`BASKET_HOME=/tmp/pauseui`). Its start log said `sweep: instamart is still paused until Tue 00:27 (429 rate limited; 2nd time)`. SHOT_JS set the light theme and scrolled the paused line into view. The first shot showed Instamart's note pushing its row lower than BigBasket's; each site box now keeps a 44 px first row with the note under the name, and the time never breaks in two. Also checked on that page (not kept as images): at 1280 px the line, note and the pause sentence each fit on one line, no horizontal scroll; every input in the panel has a label; Resume is a 44 px `<button>` named "Resume Instamart in the sweep" and takes focus. "Run a sweep now" and Resume were not pressed. The service was then stopped and `/tmp/pauseui*` deleted.

# Activity log and the Compare page's Activity card (2026-11-30)

| File | Size | `noHorizontalScroll` |
|---|---|---|
| `compare-activity-card-390.png` | 390×844, auto (light) | `true` (scrollWidth 390) |
| `compare-activity-card-1280.png` | 1280×900, auto (light) | `true` (scrollWidth 1265, the scrollbar) |
| `activity-390-light.png` | 390×844 | `true` (scrollWidth 390; the filter chips scroll inside their own row) |
| `activity-390-open-785.png` | 390×844, `?open=785` | `true` |
| `activity-1280-light.png` | 1280×900 | `true` |
| `activity-1280-dark.png` | 1280×900, dark | `true` |

What they show: the card under Deals with "Nothing running", the last three runs of 30 Nov (18:05 AI Done, 18:00 Offers Partly, 17:57 Sweep Partly) and "See all"; the header's Activity dot is red because 5 runs failed that day. The Activity page shows "Today · Mon 30 Nov", 88 runs, 927 prices saved, 9 done / 74 partly / 5 failed, and each run with its kind, time taken, result and outcome. "Next: nothing scheduled" is because the throwaway config turned the sweep, schedules and offer times off; the live service shows its real next run.

Made against a throwaway service, never the live one: `/tmp/actui/basket.db` a `VACUUM INTO` copy of the live database (opened read-only), `results/`, `basket.txt` and `last-result.json` copied, `config.json` copied with the sweep off, every schedule `enabled: false` and `deals.times: []`; no browser profiles or secrets were copied. Service: `env BASKET_HOME=/tmp/actui BASKET_PORT=7795 BASKET_HOST=127.0.0.1 node src/cli.js serve`. The card shot scrolled `#actcard` into view 2.5 s after load (`SHOT_JS`). No run was started. The service was then stopped and `/tmp/actui` deleted.
