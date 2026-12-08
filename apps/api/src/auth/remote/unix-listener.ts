import { chmodSync, chownSync, lstatSync, realpathSync } from "node:fs";
import type { Server } from "node:http";
import { dirname } from "node:path";
import type { PublicRemoteAuthConfig } from "./config.js";

type UnixTransport = PublicRemoteAuthConfig["transport"];

function checkDirectory({ socketPath, groupId }: UnixTransport): void {
  if (process.platform !== "linux") throw new Error("public remote Unix transport requires Linux");
  const directory = dirname(socketPath);
  if (realpathSync(directory) !== directory) throw new Error("public remote socket directory must not traverse symlinks");
  const uid = process.getuid!();
  const entry = lstatSync(directory);
  if (!entry.isDirectory() || entry.uid !== uid || entry.gid !== groupId || (entry.mode & 0o7777) !== 0o750) {
    throw new Error("public remote socket directory must be Plane-owned, with the configured group and mode 0750");
  }
  // The gateway must also be unable to move or replace any ancestor of this directory.
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    const ancestor = lstatSync(parent);
    if ((ancestor.uid !== 0 && ancestor.uid !== uid) || ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) {
      throw new Error("public remote socket directory has an untrusted ancestor");
    }
    if (dirname(parent) === parent) break;
  }
}

export function listenUnix(server: Server, transport: UnixTransport): Promise<void> {
  checkDirectory(transport);
  const { socketPath, groupId } = transport;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // Never unlink an existing pathname. A live listener, stale socket or other file blocks bind.
    server.listen(socketPath, () => {
      server.off("error", reject);
      try {
        const uid = process.getuid!();
        chownSync(socketPath, uid, groupId);
        chmodSync(socketPath, 0o660);
        const entry = lstatSync(socketPath);
        if (!entry.isSocket() || entry.uid !== uid || entry.gid !== groupId || (entry.mode & 0o7777) !== 0o660) {
          throw new Error("public remote socket permissions could not be established");
        }
        resolve();
      } catch (err) {
        server.close(() => reject(err));
      }
    });
  });
}
