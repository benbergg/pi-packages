import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

export function entryLockPath(cacheDir, key) {
  const hash = crypto.createHash("sha1").update(String(key || "")).digest("hex").slice(0, 16);
  return path.join(cacheDir, "locks", `${hash}.lock`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user; ESRCH means dead
    return err?.code === "EPERM";
  }
}

function canReclaimStaleLock(lockPath, staleMs) {
  const st = fs.statSync(lockPath);
  const ageMs = Date.now() - st.mtimeMs;
  if (ageMs <= staleMs) return false;
  // Hard ceiling: always reclaim locks older than 4x staleMs
  if (ageMs > staleMs * 4) return true;
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (info && Number.isInteger(info.pid) && isPidAlive(info.pid)) {
      return false;
    }
  } catch {
    // Malformed/empty lock file older than staleMs -> safe to reclaim
  }
  return true;
}

/**
 * Synchronous zero-dependency O_EXCL file lock with PID-aware stale lock recovery.
 */
export function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;

      // Recover stale lock left behind by a crashed process
      try {
        if (canReclaimStaleLock(lockPath, staleMs)) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was removed concurrently; retry immediately
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock '${path.basename(lockPath)}' after ${timeoutMs}ms.`);
      }
      sleepSyncMs(8 + Math.floor(Math.random() * 14));
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Ensure a newly written file has a strictly greater integer millisecond mtime
 * than `previousMtimeMs` so optimistic locking works even within the same millisecond.
 */
export function ensureMonotonicMtime(absPath, previousMtimeMs) {
  let st = fs.statSync(absPath);
  const current = Math.trunc(st.mtimeMs);
  if (previousMtimeMs !== undefined && previousMtimeMs !== null && current <= Math.trunc(previousMtimeMs)) {
    const nextMs = Math.trunc(previousMtimeMs) + 2;
    const nextDate = new Date(nextMs);
    try {
      fs.utimesSync(absPath, nextDate, nextDate);
      st = fs.statSync(absPath);
      return Math.trunc(st.mtimeMs);
    } catch {
      return nextMs;
    }
  }
  return current;
}
