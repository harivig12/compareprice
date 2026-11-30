/**
 * What a job cost the machine, for the Activity view: a light sampler that
 * runs only while a job is current (every 3 s by default).
 *
 *   CPU      /sys/fs/cgroup/cpu.stat usage_usec (the container's own cgroup v2),
 *            turned into cores used between two samples
 *   memory   /sys/fs/cgroup/memory.current
 *   Chromes  /proc/<pid>/cmdline: a browser process has "chrom" in its command
 *            line, no "--type=" (that is a renderer, GPU or utility child) and
 *            is not crashpad; its profile is --user-data-dir, and it is headed
 *            when there is no --headless
 *
 * Every reader is injectable (tests never see the real machine) and may answer
 * null: a figure that cannot be read is recorded as null and the page says
 * "not measured". Nothing here throws into the queue.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';

export const SAMPLE_MS = 3000;

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Container CPU time used so far, in microseconds, or null. */
export function cgroupCpuUsec(text = readText('/sys/fs/cgroup/cpu.stat')) {
  const m = /^usage_usec\s+(\d+)/m.exec(text ?? '');
  return m ? Number(m[1]) : null;
}

/** Container memory in use, in bytes, or null (no cgroup v2 memory controller here). */
export function cgroupMemoryBytes(text = readText('/sys/fs/cgroup/memory.current')) {
  const n = Number(String(text ?? '').trim());
  return text != null && Number.isFinite(n) && n > 0 ? n : null;
}

/** Cores the container may use: the cgroup's cpu.max quota when set, else the machine's. */
export function coresAvailable(text = readText('/sys/fs/cgroup/cpu.max')) {
  const m = /^(\d+)\s+(\d+)/.exec(String(text ?? '').trim());
  if (m && Number(m[2]) > 0) return Math.round((Number(m[1]) / Number(m[2])) * 10) / 10;
  try {
    return availableParallelism();
  } catch {
    return null;
  }
}

/**
 * Is this command line (argv) a browser's main process? "chrom" in it, no
 * "--type=" child, not crashpad. @returns {{ pid, profile, headed }|null}
 */
export function browserFromArgv(pid, argv) {
  const line = argv.join(' ');
  if (!/chrom/i.test(line) || argv.some((a) => a.startsWith('--type=')) || /crashpad/i.test(argv[0] ?? '')) return null;
  const dir = argv.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? null;
  return { pid: Number(pid), profile: dir ? basename(dir) : null, headed: !argv.some((a) => a.startsWith('--headless')) };
}

/** The browsers running now, from /proc, or null where /proc can't be read. */
export function procBrowsers(procDir = '/proc') {
  let entries;
  try {
    entries = readdirSync(procDir);
  } catch {
    return null;
  }
  const out = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    const raw = readText(`${procDir}/${pid}/cmdline`);
    if (!raw) continue;
    const b = browserFromArgv(pid, raw.split('\0').filter(Boolean));
    if (b) out.push(b);
  }
  return out;
}

export const DEFAULT_READERS = Object.freeze({
  cpuUsec: () => cgroupCpuUsec(),
  memoryBytes: () => cgroupMemoryBytes(),
  browsers: () => procBrowsers(),
  cores: () => coresAvailable(),
});

const safe = (fn) => {
  try {
    const v = fn?.();
    return v === undefined ? null : v;
  } catch {
    return null;
  }
};

/**
 * One job's sampler. start() takes the first reading and starts the timer;
 * stop() takes a last one and returns the figures.
 * @param {object} [opts]
 * @param {typeof DEFAULT_READERS} [opts.readers]
 * @param {number} [opts.intervalMs]
 * @param {() => number} [opts.clock]   ms (tests)
 * @param {Function} [opts.setTimer]    setInterval-compatible; null = no timer (tests call tick())
 * @param {Function} [opts.clearTimer]
 */
export function createSampler({ readers = DEFAULT_READERS, intervalMs = SAMPLE_MS, clock = Date.now, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  let timer = null;
  let last = null; // { at, usec }
  let startedAt = null;
  let lastAt = null;
  const st = { samples: 0, peakCores: null, cpuUsec: 0, cpuMs: 0, peakBytes: null, browserMs: 0, seen: new Map(), cpuMeasured: false, memMeasured: false, browsersMeasured: false };

  function tick() {
    const at = clock();
    const usec = safe(readers.cpuUsec);
    if (Number.isFinite(usec)) {
      st.cpuMeasured = true;
      if (last && at > last.at && usec >= last.usec) {
        const cores = (usec - last.usec) / 1000 / (at - last.at);
        st.peakCores = Math.max(st.peakCores ?? 0, cores);
        st.cpuUsec += usec - last.usec;
        st.cpuMs += at - last.at;
      }
      last = { at, usec };
    }
    const bytes = safe(readers.memoryBytes);
    if (Number.isFinite(bytes)) {
      st.memMeasured = true;
      st.peakBytes = Math.max(st.peakBytes ?? 0, bytes);
    }
    const list = safe(readers.browsers);
    if (Array.isArray(list)) {
      st.browsersMeasured = true;
      // Time since the previous sample counts as "a browser open" when one is open now.
      if (list.length && lastAt != null) st.browserMs += at - lastAt;
      for (const b of list) if (!st.seen.has(b.pid)) st.seen.set(b.pid, { profile: b.profile ?? null, headed: Boolean(b.headed) });
    }
    lastAt = at;
    st.samples += 1;
  }

  return {
    tick,
    start() {
      startedAt = clock();
      tick();
      if (setTimer) {
        timer = setTimer(tick, intervalMs);
        timer?.unref?.();
      }
    },
    /** @returns {object} the figures (null where not measured) */
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
      if (startedAt != null) tick();
      const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
      return {
        samples: st.samples,
        intervalMs,
        seconds: startedAt == null ? null : Math.round((clock() - startedAt) / 1000),
        cores: safe(readers.cores),
        peakCores: st.cpuMeasured ? round1(st.peakCores ?? 0) : null,
        avgCores: st.cpuMeasured && st.cpuMs > 0 ? round1(st.cpuUsec / 1000 / st.cpuMs) : null,
        peakMB: st.memMeasured ? Math.round(st.peakBytes / 1024 ** 2) : null,
        browsersOpened: st.browsersMeasured ? st.seen.size : null,
        browserSeconds: st.browsersMeasured ? Math.round(st.browserMs / 1000) : null,
        browsers: st.browsersMeasured ? [...st.seen.values()] : null,
      };
    },
  };
}
