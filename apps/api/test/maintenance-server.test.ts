import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { buildServer } from "../src/server.js";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";

test("maintenance allows authenticated evidence but blocks manual provider entry", async () => {
  const home = mkdtempSync(join(tmpdir(), "plane-maintenance-"));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  const db = openDb(config.dbPath);
  const built = buildServer({ config, db, maintenance: true });
  const { app } = built;
  try {
    built.holdBoot();
    built.registry.init();
    const headers = { authorization: "Bearer " + readCredential(credentialPath(config.dir)).secrets[0]!.secret };
    expect((await app.inject("/api/health")).statusCode).toBe(401);
    for (const url of ["/api/meta", "/api/health"]) {
      const result = await app.inject({ url, headers });
      expect(result.statusCode).toBe(200);
      expect(result.headers["x-aos-maintenance"]).toBe("1");
    }
    for (const url of ["/api/tasks/example/start", "/api/tasks/example/resume", "/api/assistants/personal-codex/test"]) {
      expect((await app.inject({ method: "POST", url, headers })).statusCode).toBe(503);
    }
  } finally {
    await app.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
