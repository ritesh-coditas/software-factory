import fs from "node:fs";

/**
 * A cross-process mutex on one path (`<target>.lock`, created exclusively). Several runners of different work orders of one
 * repository share its cache clone and golden environments; `refreshRepoCache` checks out / resets the cache's default
 * branch and an environment build creates a worktree, so they must never interleave. Synchronous on purpose (callers are
 * synchronous); waits in short sleeps. A lock older than `staleMs` is from a crashed process and is taken over.
 */
export function withPathLock<T>(target: string, fn: () => T, opts: { timeoutMs?: number; staleMs?: number; pollMs?: number } = {}): T {
  const lock = `${target}.lock`;
  const timeout = opts.timeoutMs ?? 15 * 60_000;
  const stale = opts.staleMs ?? 20 * 60_000;
  const poll = opts.pollMs ?? 250;
  const started = Date.now();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > stale) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // released between open and stat
      }
      if (Date.now() - started > timeout) throw new Error(`timed out after ${Math.round(timeout / 1000)}s waiting for ${lock} (held by another factory runner)`);
      Atomics.wait(sleeper, 0, 0, poll);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
    fs.rmSync(lock, { force: true });
  }
}
