import { createServer } from "node:net";

const LOW = 20_000, HIGH = 32_000;

/**
 * `n` distinct ports nothing listens on. They lie below the range the system hands out for port 0 (32768 and
 * up on Linux): a port from that range, closed again here, can go to a parallel test's server before the
 * caller listens on it.
 */
export async function freePorts(n: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < n) {
    const port = LOW + Math.floor(Math.random() * (HIGH - LOW));
    const probe = createServer();
    const free = await new Promise<boolean>((done) => { probe.once("error", () => done(false)); probe.listen(port, "127.0.0.1", () => done(true)); });
    if (free) { await new Promise((closed) => probe.close(closed)); ports.add(port); }
  }
  return [...ports];
}

export const freePort = async (): Promise<number> => (await freePorts(1))[0]!;
