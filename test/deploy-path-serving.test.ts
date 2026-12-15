import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer, createServer } from "../src/api/server.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { viewerIdentityKey } from "../src/deploy/access-token.ts";
import { proxyToApp } from "../plugins/portal/src/proxy.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { companyTest } from "./support/app-handle.ts";
import { testCore } from "./support/build-app.ts";

const auditLog = { record() {}, events: async () => [], tail: async () => [] };
const { viewerOf } = (await import(new URL("../apps-seed/calendar/server.mjs", import.meta.url).href)) as {
  viewerOf: (header: unknown, key: string) => string | null;
};

function httpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function fixture(
  deps: Partial<Parameters<typeof createInsecureTestServer>[1]>,
  upstreamContentType = "text/html; charset=utf-8",
  upstreamHeaders: Record<string, string> = {},
) {
  const seen: IncomingHttpHeaders[] = [];
  const upstream = createHttpServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": upstreamContentType, ...upstreamHeaders });
    res.end("UPSTREAM OK");
  });
  upstream.listen(0);
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const backings = testDeployBackings();
  const deployStore = createDeployStore(backings);
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: upstreamPort }),
      destroy: async () => {},
    },
    auditLog,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "path-serving-")),
  });
  const app = createApp({
    deploy,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  const published = await app.deploy({
    ownerScopeId: scopeId("personal", "alice@example.com"),
    createdBy: "alice@example.com",
    entrypoint: "x",
    files: [],
    name: "mysite",
  });
  const options = { ...testCore(), ...deps };
  const server = deps.signingSecret
    ? createServer(app, { ...options, replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()) })
    : createInsecureTestServer(app, options);
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const close = async () => {
    await new Promise<void>((r) => (server as unknown as Server).close(() => r()));
    await new Promise<void>((r) => upstream.close(() => r()));
  };
  return { port, close, app, published, seen };
}

async function framedThroughPortal(corePort: number, signingSecret: string) {
  const portal = createHttpServer((req, res) => {
    res.setHeader("x-frame-options", "DENY");
    proxyToApp(req, res, {
      coreBase: `http://localhost:${corePort}`,
      id: "mysite",
      subPath: "/",
      search: "",
      principal: "alice@example.com",
      signingSecret,
    });
  });
  await new Promise<void>((r) => portal.listen(0, r));
  try {
    return await httpGet((portal.address() as AddressInfo).port, "/d/mysite/", { "sec-fetch-dest": "iframe" });
  } finally {
    portal.close();
  }
}

test("/d/ path serving allows apps to use browser storage on the portal origin", async () => {
  const f = await fixture({});
  try {
    const page = await httpGet(f.port, "/d/mysite/", { "x-as-principal": "alice@example.com" });
    assert.equal(page.status, 200);
    assert.equal(page.headers["content-security-policy"], undefined);
  } finally {
    await f.close();
  }
});

test("the portal lets QM frame a /d/ app only when the app allows the QM origin, never over the app's own DENY", async () => {
  const signingSecret = "s".repeat(64);
  const qm = { signingSecret, publicWebUrl: "https://qm.example.com" };
  const open = await fixture(qm);
  const strict = await fixture(qm, undefined, { "x-frame-options": "DENY" });
  const cspStrict = await fixture(qm, undefined, { "content-security-policy": "frame-ancestors 'none'" });
  const unconfigured = await fixture({ signingSecret });
  const framing = async (f: typeof open) =>
    (await framedThroughPortal(f.port, signingSecret)).headers["x-frame-options"];
  try {
    await open.app.setAppEmbedAncestors(open.published.id, ["https://other.example.com"]);
    assert.equal(await framing(open), "DENY", "allowing another site does not let QM frame it");
    for (const f of [open, strict, cspStrict, unconfigured])
      await f.app.setAppEmbedAncestors(f.published.id, ["https://qm.example.com", "https://other.example.com"]);
    const pinned = await framedThroughPortal(open.port, signingSecret);
    assert.equal(pinned.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(pinned.headers["content-security-policy"], undefined, "other embedders never reach the QM origin");
    const identity = open.seen.at(-1)!["x-portal-identity"];
    assert.equal(viewerOf(identity, viewerIdentityKey(signingSecret, open.published.id)), "alice@example.com");
    assert.equal(await framing(strict), "DENY", "the app's own stricter header wins");
    assert.equal(await framing(cspStrict), "DENY", "the app's own frame-ancestors wins");
    assert.equal(await framing(unconfigured), "DENY", "without an https QM origin nothing is framable");
  } finally {
    await Promise.all([open, strict, cspStrict, unconfigured].map((f) => f.close()));
  }
});

test("/d/ path serving preserves an application-provided content security policy", async () => {
  const f = await fixture({}, "Text/HTML; charset=utf-8", { "content-security-policy": "default-src 'self'" });
  try {
    const data = await httpGet(f.port, "/d/mysite/api", { "x-as-principal": "alice@example.com" });
    assert.equal(data.status, 200);
    assert.equal(data.headers["content-security-policy"], "default-src 'self'");
  } finally {
    await f.close();
  }
});

test("/d/ path serving still denies viewers outside the deployment scope", async () => {
  const f = await fixture({});
  try {
    const page = await httpGet(f.port, "/d/mysite/", { "x-as-principal": "bob@example.com" });
    assert.equal(page.status, 403);
  } finally {
    await f.close();
  }
});

test("/d/ path serving strips clear-site-data so an app cannot log its viewers out of the portal", async () => {
  const f = await fixture({}, "text/html", { "clear-site-data": '"cookies", "storage"' });
  try {
    const page = await httpGet(f.port, "/d/mysite/", { "x-as-principal": "alice@example.com" });
    assert.equal(page.status, 200);
    assert.equal(page.headers["clear-site-data"], undefined);
  } finally {
    await f.close();
  }
});

test("subdomain serving stays unsandboxed — each app already has its own origin", async () => {
  const f = await fixture({
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    deployAppsSessionSecret: "portal-session-secret",
    deployAppsLoginUrl: "https://portal.example.com",
  });
  try {
    const page = await httpGet(f.port, "/", { Host: "mysite.apps.example.com", Accept: "text/html" });
    assert.equal(page.status, 302, "signed-out visitors bounce to sign-in, with no sandbox header");
    assert.equal(page.headers["content-security-policy"], undefined);
  } finally {
    await f.close();
  }
});

test("a company without an app handle keeps /d/ document navigations in place", async () => {
  const f = await fixture({
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    deployAppsSessionSecret: "portal-session-secret",
    deployAppsLoginUrl: "https://portal.example.com",
  });
  try {
    const nav = await httpGet(f.port, "/d/mysite/", {
      "x-as-principal": "alice@example.com",
      "sec-fetch-dest": "document",
      Accept: "text/html",
    });
    assert.equal(nav.status, 200);
    assert.equal(nav.body, "UPSTREAM OK");
  } finally {
    await f.close();
  }
});

companyTest("a /d/ document navigation upgrades to the app's subdomain once one is configured", async () => {
  const f = await fixture({
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    deployAppsSessionSecret: "portal-session-secret",
    deployAppsLoginUrl: "https://portal.example.com",
  });
  try {
    const nav = await httpGet(f.port, "/d/mysite/page?a=1", {
      "x-as-principal": "alice@example.com",
      "sec-fetch-dest": "document",
      Accept: "text/html",
    });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.location, "https://acme1-mysite.apps.example.com/page?a=1");

    const sub = await httpGet(f.port, "/d/mysite/app.js", { "x-as-principal": "alice@example.com" });
    assert.equal(sub.status, 200, "subresource fetches keep proxying so open tabs never break");
  } finally {
    await f.close();
  }
});

test("without a subdomain configuration /d/ document navigations proxy in place", async () => {
  const f = await fixture({});
  try {
    const nav = await httpGet(f.port, "/d/mysite/", {
      "x-as-principal": "alice@example.com",
      "sec-fetch-dest": "document",
      Accept: "text/html",
    });
    assert.equal(nav.status, 200);
    assert.equal(nav.body, "UPSTREAM OK");
  } finally {
    await f.close();
  }
});
