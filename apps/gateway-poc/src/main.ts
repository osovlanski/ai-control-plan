import { createGateway } from "./gateway.js";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name}`);
  return value;
};

const apiPort = Number(required("AOS_POC_GATEWAY_PORT"));
const appOrigin = required("AOS_POC_APP_ORIGIN");
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const repos = JSON.parse(process.env.AOS_POC_REPOSITORIES ?? "{}") as Record<string, string>;
const { app, oidc } = createGateway({
  appOrigin,
  apiOrigin,
  upstreamOrigin: required("AOS_POC_PLANE_ORIGIN"),
  upstreamToken: required("AOS_POC_PLANE_TOKEN"),
  upstreamCapabilities: required("AOS_POC_PLANE_CAPABILITIES").split(",").map((value) => value.trim()).filter(Boolean),
  repositories: repos,
  owner: { issuer: required("AOS_POC_OIDC_ISSUER"), subject: required("AOS_POC_OWNER_SUBJECT") },
  oidc: { issuer: required("AOS_POC_OIDC_ISSUER"), clientId: required("AOS_POC_OIDC_CLIENT_ID"), clientSecret: required("AOS_POC_OIDC_CLIENT_SECRET") },
  allowLocalPrototype: process.env.AOS_GATEWAY_POC === "true",
  audit: (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`),
});

await oidc.ready();
await app.listen({ host: "127.0.0.1", port: apiPort });
process.stdout.write(`gateway-poc listening on 127.0.0.1:${apiPort}\n`);
