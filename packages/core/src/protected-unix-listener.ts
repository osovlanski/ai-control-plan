import { execFile } from "node:child_process";
import {
  chmodSync, chownSync, closeSync, constants, linkSync, lstatSync, mkdtempSync, openSync, rmSync, unlinkSync,
} from "node:fs";
import type { Server } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const setAcl = promisify(execFile);

/** The caller validates the parent directory and its ancestors before binding. */
export async function listenProtectedUnix(server: Server, path: string, uid: number, gid: number, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  const stage = mkdtempSync(join(dirname(path), ".bind-"));
  let fd: number | undefined;
  let published: { dev: number; ino: number } | undefined;
  const cleanup = () => {
    try {
      if (published) {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry?.dev === published.dev && entry.ino === published.ino) unlinkSync(path);
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(stage, { recursive: true, force: true });
    }
  };
  try {
    chmodSync(stage, 0o700);
    // Linux applies this default ACL at bind instead of the process-wide umask.
    // Replace inherited defaults so the socket starts with owner-only access.
    await setAcl("setfacl", ["--default", "--set", "u::rw-,g::---,o::---", "--", stage], { signal, timeout: 5000 });
    signal?.throwIfAborted();
    fd = openSync(stage, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    // Keep the bind name within sun_path even when the published path uses its full length.
    const stagedPath = `/proc/self/fd/${fd}/socket`;
    await new Promise<void>((resolve, reject) => {
      const onListening = () => { server.off("error", onError); resolve(); };
      const onError = (error: unknown) => {
        server.off("error", onError);
        server.off("listening", onListening);
        reject(error);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      try {
        server.listen({ path: stagedPath, exclusive: true });
      } catch (error) {
        onError(error);
      }
    });

    signal?.throwIfAborted();
    const initial = lstatSync(stagedPath);
    if (!initial.isSocket() || initial.uid !== uid || (initial.mode & 0o7777) !== 0o600) {
      throw new Error("Unix socket was not created owner-only");
    }
    chownSync(stagedPath, uid, gid);
    chmodSync(stagedPath, 0o660);
    const entry = lstatSync(stagedPath);
    if (!entry.isSocket() || entry.uid !== uid || entry.gid !== gid || (entry.mode & 0o7777) !== 0o660) {
      throw new Error("Unix socket permissions could not be established");
    }
    try {
      // A hard link publishes the validated inode atomically without replacing any entry.
      linkSync(stagedPath, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Unix socket path is occupied (EADDRINUSE)", { cause: error });
      throw error;
    }
    published = entry;
    return cleanup;
  } catch (error) {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    cleanup();
    throw error;
  }
}
