import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { atomicWriteCredential, credentialPath, readCredential, rotateCredential, type CredentialSecret } from "../src/auth/credential-file.js";
import { mintBootstrapToken } from "../src/auth/bootstrap-token.js";

let home:string,config:ResolvedConfig,db:Db,built:BuiltServer; let clock=new Date("2026-09-03T12:00:00.000Z");
beforeEach(()=>{home=mkdtempSync(join(tmpdir(),"acp-auth-"));config=loadConfig({AGENT_PLANE_HOME:home});db=openDb(config.dbPath);const errorCanary=readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;built=buildServer({config,db,now:()=>clock,registerExtraRoutes:app=>{app.get("/api/test-error",{config:{auth:{require:"tasks.read"}}},()=>{throw new Error(`handler failed with ${errorCanary}`);});app.get("/internal/backstop",{config:{auth:{require:"tasks.read"}}},()=>({ran:true}));}});built.registry.init();});
afterEach(async()=>{await built.app.close();db.close();rmSync(home,{recursive:true,force:true});});
const secret=()=>readCredential(credentialPath(config.dir)).secrets.at(-1)!;
const bearer=(s:CredentialSecret=secret())=>({authorization:`Bearer ${s.secret}`});
function setCaps(capabilities:string[]){const file=readCredential(credentialPath(config.dir));const next={kid:`k_${randomBytes(4).toString("hex")}`,secret:randomBytes(32).toString("base64url"),capabilities,createdAt:clock.toISOString(),notAfter:null};file.secrets.push(next);atomicWriteCredential(credentialPath(config.dir),file);return next;}
const token=(s=secret(),override:Record<string,unknown>={})=>mintBootstrapToken(s,{aud:`http://${config.api.host}:${config.api.port}`,lo:"http://127.0.0.1:9999",cap:s.capabilities,exp:Math.floor(clock.getTime()/1000)+10,...override});
const bootstrap=(t:string,origin="http://127.0.0.1:9999")=>built.app.inject({method:"POST",url:"/api/auth/bootstrap",headers:{origin,"content-type":"application/x-www-form-urlencoded"},payload:new URLSearchParams({token:t}).toString()});

describe("authenticated transport and command authorization",()=>{
  it("1 rejects every representative unauthenticated API request and advertises v2",async()=>{for(const [method,url] of [["GET","/api/meta"],["GET","/api/workspace"],["GET","/api/health"],["POST","/api/tasks"],["GET","/api/tasks/x/events/stream"]] as const)expect((await built.app.inject({method,url})).statusCode).toBe(401);const r=await built.app.inject({method:"GET",url:"/api/meta"});expect(r.headers["x-control-plane-api-version"]).toBe("2.34");expect(r.headers["www-authenticate"]).toBe("Bearer");});
  it("2 read-only reads and cannot write",async()=>{const s=setCaps(["tasks.read"]);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(s)})).statusCode).toBe(200);expect((await built.app.inject({method:"POST",url:"/api/tasks",headers:bearer(s),payload:{goal:"x"}})).statusCode).toBe(403);});
  it("3 write-only writes and cannot read",async()=>{const s=setCaps(["commands.write"]);expect((await built.app.inject({method:"POST",url:"/api/tasks",headers:bearer(s),payload:{goal:"x"}})).statusCode).toBe(201);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(s)})).statusCode).toBe(403);expect((await built.app.inject({method:"POST",url:"/api/tasks/missing/route",headers:bearer(s),payload:{}})).statusCode).not.toBe(403);});
  it("narrow route preview grant allows only route preview",async()=>{const route=setCaps(["tasks.route"]);expect((await built.app.inject({method:"POST",url:"/api/tasks/missing/route",headers:bearer(route),payload:{}})).statusCode).not.toBe(403);for(const [url,payload] of [["/api/tasks",{goal:"x"}],["/api/tasks/missing/start",{}],["/api/tasks/missing/cancel",undefined],["/api/tasks/missing/input",{kind:"approval",requestId:"FAKE-request-not-real",approved:true}]] as const){expect((await built.app.inject({method:"POST",url,headers:bearer(route),...(payload===undefined?{}:{payload})})).statusCode).toBe(403);}});
  it("narrow cancellation and approval grants do not imply each other or task start",async()=>{const cancel=setCaps(["tasks.cancel"]);const approve=setCaps(["approvals.respond"]);expect((await built.app.inject({method:"POST",url:"/api/tasks/missing/cancel",headers:bearer(cancel)})).statusCode).not.toBe(403);expect((await built.app.inject({method:"POST",url:"/api/tasks/missing/input",headers:bearer(approve),payload:{kind:"approval",requestId:"FAKE-request-not-real",approved:true}})).statusCode).not.toBe(403);for(const [s,url,payload] of [[cancel,"/api/tasks/missing/input",{kind:"approval",requestId:"FAKE-request-not-real",approved:true}],[approve,"/api/tasks/missing/cancel",undefined],[cancel,"/api/tasks/missing/start",{}],[approve,"/api/tasks/missing/start",{}]] as const){expect((await built.app.inject({method:"POST",url,headers:bearer(s),...(payload===undefined?{}:{payload})})).statusCode).toBe(403);}});
  it("4 full credential accesses both and meta omits workspace",async()=>{expect((await built.app.inject({method:"POST",url:"/api/tasks",headers:bearer(),payload:{goal:"x"}})).statusCode).toBe(201);const r=await built.app.inject({method:"GET",url:"/api/meta",headers:bearer()});expect(r.statusCode).toBe(200);expect(r.json()).not.toHaveProperty("workspace");});
  it("5 exchanges a one-time token for the hardened cookie",async()=>{const r=await bootstrap(token());expect(r.statusCode).toBe(303);expect(r.headers.location).toBe("http://127.0.0.1:4176/");expect(r.headers["set-cookie"]).toMatch(/^__Host-acp_session=.*HttpOnly; Secure; SameSite=Strict; Path=\//);expect(r.headers["set-cookie"]).not.toContain("Domain");expect(r.headers["referrer-policy"]).toBe("no-referrer");expect(r.headers["cache-control"]).toBe("no-store");});
  it("6 rejects replay, including concurrent and restarted servers",async()=>{const t=token();expect((await bootstrap(t)).statusCode).toBe(303);expect((await bootstrap(t)).statusCode).toBe(401);const t2=token();const rs=await Promise.all([bootstrap(t2),bootstrap(t2)]);expect(rs.map(r=>r.statusCode).sort()).toEqual([303,401]);await built.app.close();built=buildServer({config,db,now:()=>clock});expect((await bootstrap(t)).statusCode).toBe(401);});
  it("7 rejects expiry",async()=>expect((await bootstrap(token(secret(),{exp:Math.floor(clock.getTime()/1000)-1}))).statusCode).toBe(401));
  it("8 rejects wrong audience, signature, origin, absent origin and absent token",async()=>{expect((await bootstrap(token(secret(),{aud:"http://bad"}))).statusCode).toBe(401);const t=token();const parts=t.split(".");const invalidSignature=Buffer.from(parts[2]!,"base64url");invalidSignature[0]=invalidSignature[0]!^1;expect((await bootstrap(`${parts[0]}.${parts[1]}.${invalidSignature.toString("base64url")}`)).statusCode).toBe(401);for(const origin of ["http://127.0.0.1:9998","http://127.0.0.1:4176",undefined])expect((await built.app.inject({method:"POST",url:"/api/auth/bootstrap",headers:{...(origin?{origin}:{}),"content-type":"application/x-www-form-urlencoded"},payload:new URLSearchParams({token:t}).toString()})).statusCode).toBe(403);expect((await built.app.inject({method:"POST",url:"/api/auth/bootstrap",headers:{"content-type":"application/x-www-form-urlencoded"},payload:""})).statusCode).toBe(400);});
  it("9 rejects cross-site cookie mutation",async()=>{const r=await bootstrap(token());const cookie=String(r.headers["set-cookie"]).split(";")[0]!;expect((await built.app.inject({method:"POST",url:"/api/tasks",headers:{cookie,origin:"https://evil.example","sec-fetch-site":"cross-site"},payload:{goal:"x"}})).statusCode).toBe(403);});
  it("9b authenticates unknown API paths before returning 404",async()=>{expect((await built.app.inject({method:"GET",url:"/api/does-not-exist"})).statusCode).toBe(401);expect((await built.app.inject({method:"GET",url:"/api/does-not-exist",headers:bearer()})).statusCode).toBe(404);});
  it("9c enforces natural read capabilities",async()=>{const s=setCaps(["sessions.read"]);expect((await built.app.inject({method:"GET",url:"/api/sessions?groupId=x",headers:bearer(s)})).statusCode).toBe(200);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(s)})).statusCode).toBe(403);expect((await built.app.inject({method:"GET",url:"/api/tasks/x/routing",headers:bearer(s)})).statusCode).toBe(403);});
  it("10 keeps an old bearer through grace then expires it",async()=>{const a=secret();const b=rotateCredential(credentialPath(config.dir),300,undefined,clock);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(b)})).statusCode).toBe(200);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(a)})).statusCode).toBe(200);clock=new Date(clock.getTime()+301000);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(a)})).statusCode).toBe(401);});
  it("11 expires browser sessions with their minting key",async()=>{const r=await bootstrap(token());const cookie=String(r.headers["set-cookie"]).split(";")[0]!;rotateCredential(credentialPath(config.dir),300,undefined,clock);clock=new Date(clock.getTime()+301000);expect((await built.app.inject({method:"GET",url:"/api/tasks",headers:{cookie,origin:"http://127.0.0.1:4176"}})).statusCode).toBe(401);});
  it("12 redacts exact credential literals before durable storage and responses",async()=>{const canary=secret().secret;const made=await built.app.inject({method:"POST",url:"/api/tasks",headers:bearer(),payload:{goal:`keep ${canary} secret`,constraints:[canary]}});expect(made.body).not.toContain(canary);expect(made.body).toContain("[REDACTED]");const rows=JSON.stringify(db.prepare("SELECT goal,envelope FROM tasks").all());expect(rows).not.toContain(canary);expect(rows).toContain("[REDACTED]");});
  it("12b redacts exact credential literals from SSE frames and uncaught error bodies", async () => {
    const canary = secret().secret;
    const made = await built.app.inject({ method: "POST", url: "/api/tasks", headers: bearer(), payload: { goal: "SSE canary" } });
    const taskId = made.json().taskId as string;
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const address = built.app.server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind TCP");
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/tasks/${taskId}/events/stream`, {
      headers: bearer(),
      signal: controller.signal,
    });
    built.bus.publish(taskId, {
      kind: "event",
      event: { runId: "run_canary" as never, seq: 1, ts: clock.toISOString(), type: "message", summary: canary, payload: { canary } },
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let frame = "";
    while (!frame.includes("[REDACTED]")) {
      const part = await reader.read();
      if (part.done) break;
      frame += decoder.decode(part.value, { stream: true });
    }
    controller.abort();
    expect(frame).toContain("data:");
    expect(frame).toContain("[REDACTED]");
    expect(frame).not.toContain(canary);

    const failed = await built.app.inject({ method: "GET", url: "/api/test-error", headers: bearer() });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).toContain("[REDACTED]");
    expect(failed.body).not.toContain(canary);
  });
  it("13 serves parallel authenticated requests without spurious failures during rotation",async()=>{const old=secret();const pending=Array.from({length:20},()=>built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(old)}));const next=rotateCredential(credentialPath(config.dir),300,undefined,clock);pending.push(...Array.from({length:20},()=>built.app.inject({method:"GET",url:"/api/tasks",headers:bearer(next)})));expect((await Promise.all(pending)).every(r=>r.statusCode===200)).toBe(true);});
  it("14 rejects a route without explicit auth metadata at startup",()=>{expect(()=>buildServer({config,db,registerExtraRoutes:app=>{app.get("/api/unsafe",()=>({}));}})).toThrow(/must declare config.auth/);});
});

describe("C1: encoded and non-canonical request targets on the local listener",()=>{
  // Each target the router matches to a real API route, written so a raw `startsWith("/api/")` misses it.
  const matched=["/%61pi/tasks","/ap%69/tasks","/a%70i/tasks?x=1","/%61%70%69/workspace","/%61pi/meta"];
  // Targets the router does not match but a lenient reader would treat as /api/: gated, then 404.
  const unmatched=["//api/tasks","/API/tasks","/Api/tasks","/%2561pi/tasks","/api%2Ftasks","/x/../api/tasks","/%2e%2e/api/tasks","/api/./tasks/../tasks"];
  it("15 every encoded variant is unauthenticated without a credential and answers normally with one",async()=>{
    for(const url of [...matched,...unmatched]){const r=await built.app.inject({method:"GET",url});expect(r.statusCode,`${url} -> ${r.body}`).toBe(401);expect(r.headers["www-authenticate"]).toBe("Bearer");}
    for(const url of matched)expect((await built.app.inject({method:"GET",url,headers:bearer()})).statusCode,url).toBe(200);
    for(const url of unmatched)expect([200,404],url).toContain((await built.app.inject({method:"GET",url,headers:bearer()})).statusCode);
  });
  it("16 an encoded write without a credential creates nothing and cancels nothing",async()=>{
    for(const url of ["/%61pi/tasks","/ap%69/tasks"])expect((await built.app.inject({method:"POST",url,payload:{goal:"x",idempotencyKey:"FAKE-key-not-real"}})).statusCode,url).toBe(401);
    expect((db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as {n:number}).n).toBe(0);
    const id=(await built.app.inject({method:"POST",url:"/api/tasks",headers:bearer(),payload:{goal:"keep me"}})).json().taskId as string;
    expect((await built.app.inject({method:"POST",url:`/%61pi/tasks/${id}/cancel`,payload:{}})).statusCode).toBe(401);
    expect((await built.app.inject({method:"POST",url:`/api/tasks/${encodeURIComponent(id)}/%63ancel`,payload:{}})).statusCode).toBe(401);
    expect((db.prepare("SELECT state FROM tasks WHERE id = ?").get(id) as {state:string}).state).not.toBe("CANCELLED");
  });
  it("17 an encoded remote-only route stays 404 on the local listener, even with a bearer",async()=>{
    for(const url of ["/%61pi/auth/login","/%61pi/auth/callback"])expect((await built.app.inject({method:"GET",url,headers:bearer()})).statusCode,url).toBe(404);
  });
  it("18 absolute-form and asterisk targets are refused before auth on a real socket",async()=>{
    await built.app.listen({host:"127.0.0.1",port:0}); const address=built.app.server.address(); if(!address||typeof address==="string") throw new Error("no TCP bind");
    const raw=(line:string)=>new Promise<string>((resolve,reject)=>{const c=connect(address.port,"127.0.0.1",()=>c.write(`${line}\r\nHost: 127.0.0.1:${address.port}\r\nConnection: close\r\n\r\n`));let d="";c.setEncoding("utf8");c.on("data",x=>{d+=x;});c.on("end",()=>resolve(d));c.on("error",reject);});
    for(const target of [`http://127.0.0.1:${address.port}/api/tasks`,"http://127.0.0.1/api/tasks","HTTP://127.0.0.1/%61pi/tasks"]){const r=await raw(`GET ${target} HTTP/1.1`);expect(r.split("\r\n")[0],target).toMatch(/^HTTP\/1\.1 400 /);expect(r).not.toContain("[]");}
    const star=await raw("OPTIONS * HTTP/1.1");expect(star.split("\r\n")[0]).toMatch(/^HTTP\/1\.1 (400|404) /);
    // Control: the same plane still answers an origin-form request.
    expect((await raw("GET /api/tasks HTTP/1.1")).split("\r\n")[0]).toMatch(/^HTTP\/1\.1 401 /);
  });
  it("19 fail-closed backstop: a route with an auth rule never runs without a credential, wherever it lives",async()=>{
    const r=await built.app.inject({method:"GET",url:"/internal/backstop"});expect(r.statusCode).toBe(401);expect(r.body).not.toContain("ran");
    expect((await built.app.inject({method:"GET",url:"/internal/backstop",headers:bearer()})).statusCode).toBe(401); // not under /api/: no gate ever authenticates it
  });
});
