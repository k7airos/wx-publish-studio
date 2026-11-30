import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { SlidingWindowRateLimiter, rateLimitMiddleware, resetAuthRateLimits, setAuthRateLimitDisabled } from "../src/server/auth/rate-limit";
import { discoverOidcEndpoints, parseTrustedUrl } from "../src/server/auth/oidc";
import { DocumentImages, assertPublicHostname, isPrivateOrReservedIp } from "../src/server/services/document-images";
import { createJob } from "../src/server/services/job-create";
import { PipelineClient } from "../src/server/services/pipeline-client";
import { createApp } from "../src/server/app";
import { OWNER_ID, type Database } from "../src/server/db/schema";
import type { AppConfig } from "../src/server/config";

test("sliding-window rate limiter enforces per-IP and global quotas with Retry-After, reset and disable", async () => {
  let now = 1_000_000;
  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxPerKey: 2, maxGlobal: 3 });

  expect(limiter.check("1.2.3.4", now)).toEqual({ allowed: true });
  expect(limiter.check("1.2.3.4", now + 1000)).toEqual({ allowed: true });
  const blockedIp = limiter.check("1.2.3.4", now + 2000);
  expect(blockedIp.allowed).toBe(false);
  if (!blockedIp.allowed) expect(blockedIp.retryAfterSeconds).toBe(58);

  // Different IP allowed until global cap is reached.
  expect(limiter.check("5.6.7.8", now + 2000)).toEqual({ allowed: true });
  const blockedGlobal = limiter.check("9.10.11.12", now + 3000);
  expect(blockedGlobal.allowed).toBe(false);
  if (!blockedGlobal.allowed) expect(blockedGlobal.retryAfterSeconds).toBe(57);

  // Window slides forward.
  expect(limiter.check("1.2.3.4", now + 61_000)).toEqual({ allowed: true });

  // Middleware returns 429 + Retry-After and supports reset / global disable.
  const app = new Hono();
  const routeLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxPerKey: 1, maxGlobal: 10 });
  app.post("/login", rateLimitMiddleware(routeLimiter, { now: () => now }), c => c.json({ ok: true }));

  const first = await app.request("http://127.0.0.1/login", { method: "POST", headers: { "x-forwarded-for": "198.51.100.1" } });
  expect(first.status).toBe(200);
  const second = await app.request("http://127.0.0.1/login", { method: "POST", headers: { "x-forwarded-for": "198.51.100.1" } });
  expect(second.status).toBe(429);
  expect(Number(second.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

  resetAuthRateLimits();
  const afterReset = await app.request("http://127.0.0.1/login", { method: "POST", headers: { "x-forwarded-for": "198.51.100.1" } });
  expect(afterReset.status).toBe(200);

  setAuthRateLimitDisabled(true);
  try {
    const whileDisabled = await app.request("http://127.0.0.1/login", { method: "POST", headers: { "x-forwarded-for": "198.51.100.1" } });
    expect(whileDisabled.status).toBe(200);
  } finally {
    setAuthRateLimitDisabled(false);
    resetAuthRateLimits();
  }
});

test("OIDC discovery requires matching document.issuer and rejects http loopback endpoints for https issuer", async () => {
  expect(() => parseTrustedUrl("http://127.0.0.1:8080/auth", "endpoint", { allowLoopbackHttp: false })).toThrow("HTTPS");
  expect(parseTrustedUrl("http://127.0.0.1:8080/auth", "endpoint", { allowLoopbackHttp: true }).origin).toBe("http://127.0.0.1:8080");

  const originalFetch = globalThis.fetch;
  try {
    // Missing issuer in discovery document must fail.
    globalThis.fetch = (async () => Response.json({
      authorization_endpoint: "https://idp.example.com/auth",
      token_endpoint: "https://idp.example.com/token",
      userinfo_endpoint: "https://idp.example.com/userinfo",
    })) as unknown as typeof fetch;
    await expect(discoverOidcEndpoints("https://idp.example.com")).rejects.toThrow("missing issuer");

    // Mismatched issuer must fail.
    globalThis.fetch = (async () => Response.json({
      issuer: "https://other.example.com",
      authorization_endpoint: "https://idp.example.com/auth",
      token_endpoint: "https://idp.example.com/token",
      userinfo_endpoint: "https://idp.example.com/userinfo",
    })) as unknown as typeof fetch;
    await expect(discoverOidcEndpoints("https://idp.example.com")).rejects.toThrow("issuer mismatch");

    // HTTPS issuer must reject http://127.0.0.1 loopback endpoints in discovery document.
    globalThis.fetch = (async () => Response.json({
      issuer: "https://idp.example.com",
      authorization_endpoint: "https://idp.example.com/auth",
      token_endpoint: "http://127.0.0.1:18887/token",
      userinfo_endpoint: "https://idp.example.com/userinfo",
    })) as unknown as typeof fetch;
    await expect(discoverOidcEndpoints("https://idp.example.com")).rejects.toThrow("HTTPS");

    // HTTP loopback issuer allows http loopback endpoints.
    globalThis.fetch = (async () => Response.json({
      issuer: "http://127.0.0.1:9000/realms/dev",
      authorization_endpoint: "http://127.0.0.1:9000/auth",
      token_endpoint: "http://127.0.0.1:9000/token",
      userinfo_endpoint: "http://127.0.0.1:9000/userinfo",
    })) as unknown as typeof fetch;
    const devEndpoints = await discoverOidcEndpoints("http://127.0.0.1:9000/realms/dev");
    expect(devEndpoints.tokenEndpoint).toBe("http://127.0.0.1:9000/token");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SSRF IP validation blocks loopback, RFC1918, link-local, metadata, CGNAT, ULA and IPv4-mapped IPv6", async () => {
  const blocked = [
    "0.0.0.0",
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.254",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.5",
    "::ffff:7f00:1",
    "64:ff9b::10.0.0.1",
  ];
  for (const ip of blocked) {
    expect(isPrivateOrReservedIp(ip)).toBe(true);
  }

  const allowed = ["93.184.216.34", "1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:2800:220:1:248:1893:25c8:1946"];
  for (const ip of allowed) {
    expect(isPrivateOrReservedIp(ip)).toBe(false);
  }

  await expect(assertPublicHostname("rebind.example.com", async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "169.254.169.254", family: 4 },
  ])).rejects.toMatchObject({ code: "body_image_import_failed" });

  await expect(assertPublicHostname("public.example.com", async () => [
    { address: "93.184.216.34", family: 4 },
  ])).resolves.toBeUndefined();

  // DocumentImages.import refuses to fetch when DNS resolves to private IP.
  const id = randomUUID();
  const body = "![rebind](https://img.example.com/owner/a.png)";
  const sql = async (strings: TemplateStringsArray) => {
    const text = strings.join("");
    if (text.includes("product_memberships")) return [{ status: "active" }];
    if (text.includes("count(*)")) return [{ files: 0, bytes: 0 }];
    return [{ id, revision: 1, body }];
  };
  Object.assign(sql, { begin: (run: (tx: Database) => unknown) => run(sql as unknown as Database) });
  const config = { appOrigin: "http://127.0.0.1:18889", bodyImageSources: [{ origin: "https://img.example.com", pathPrefix: "/owner/" }] } as AppConfig;
  let fetchCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { fetchCalled = true; return new Response("ok"); }) as unknown as typeof fetch;
  try {
    const images = new DocumentImages(sql as unknown as Database, config, async () => [{ address: "127.0.0.1", family: 4 }]);
    await expect(images.import(OWNER_ID, id, 1)).rejects.toMatchObject({ code: "body_image_import_failed" });
    expect(fetchCalled).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createJob enforces preview-first for default OWNER_ID when body images exist", async () => {
  const docId = randomUUID();
  const sql = async (strings: TemplateStringsArray) => {
    const text = strings.join("");
    if (text.includes("FROM owners")) return [{ id: OWNER_ID }];
    if (text.includes("FROM product_memberships")) return [{ status: "active", access_until: null }];
    if (text.includes("FROM jobs")) return [];
    if (text.includes("FROM accounts")) return [{ id: "acc1", owner_id: OWNER_ID, app_id: "wx-test", active: true, binding_state: "bound", credential_revision: 1 }];
    if (text.includes("FROM account_bindings")) return [{ app_id: "wx-test", owner_id: OWNER_ID, account_id: "acc1" }];
    if (text.includes("FROM documents")) return [{ id: docId, owner_id: OWNER_ID, revision: 1, title: "图文章", body: "![img](https://example.com/a.png)" }];
    return [];
  };
  Object.assign(sql, { begin: (run: (tx: Database) => unknown) => run(sql as unknown as Database) });
  const config = { appOrigin: "http://127.0.0.1:18889", workerUrl: "http://127.0.0.1:1", workerToken: "t", credentialEncryptionKey: "ab".repeat(32) } as AppConfig;

  await expect(createJob(sql as unknown as Database, config, OWNER_ID, { documentId: docId, revision: 1, accountId: "acc1" }, false))
    .rejects.toMatchObject({ code: "body_image_requires_preview" });
});

test("PipelineClient.requireCapabilities coalesces multiple capability checks into a single /health request", async () => {
  let healthCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/health")) {
      healthCalls++;
      return Response.json({
        status: "ok",
        capabilities: {
          jobLookupByIdempotencyKey: true,
          articleSnapshotSchemaVersions: [1],
          previewConfirm: true,
          bodyAssetUpload: true,
          articleStyleSchemaVersions: [1, 2],
          coverSnapshotSchemaVersions: [2],
          previewDiscard: true,
        },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  try {
    const client = new PipelineClient({ workerUrl: "http://127.0.0.1:18887", workerToken: "token" } as AppConfig);
    const health = await client.requireCapabilities({ lookup: true, preview: true, articleStyleVersion: 2, coverVersion: 2, discard: true });
    expect(healthCalls).toBe(1);
    // Reusing preloaded health makes zero additional network calls.
    await client.requireCapabilities({ lookup: true, preview: true, articleStyleVersion: 2, coverVersion: 2 }, health);
    expect(healthCalls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createApp emits baseline CSP and conditional HSTS for https appOrigin", async () => {
  const sql = (async () => [{ "?column?": 1 }]) as unknown as Database;
  const httpApp = createApp({ databaseUrl: "", bootstrapSecret: "x".repeat(32), appOrigin: "http://127.0.0.1:18889", workerUrl: "http://127.0.0.1:1", workerToken: "t", credentialEncryptionKey: "ab".repeat(32) }, sql);
  const httpRes = await httpApp.request("http://127.0.0.1:18889/api/health");
  expect(httpRes.status).toBe(200);
  expect(httpRes.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  expect(httpRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(httpRes.headers.get("Strict-Transport-Security")).toBeNull();

  const httpsApp = createApp({ databaseUrl: "", bootstrapSecret: "x".repeat(32), appOrigin: "https://studio.example.com", workerUrl: "http://127.0.0.1:1", workerToken: "t", credentialEncryptionKey: "ab".repeat(32) }, sql);
  const httpsRes = await httpsApp.request("https://studio.example.com/api/health");
  expect(httpsRes.status).toBe(200);
  expect(httpsRes.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  expect(httpsRes.headers.get("Strict-Transport-Security")).toContain("max-age=");
});
