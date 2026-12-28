#!/usr/bin/env node
/**
 * Acceptance test harness.
 *
 * Runs the full acceptance seam end to end:
 *   1. Builds the application (astro check + astro build), unless
 *      ACCEPTANCE_SKIP_BUILD=1 is set for local iteration on tests only.
 *   2. Provisions an isolated local D1 database in a temp directory and
 *      applies every migration.
 *   3. Boots the built Worker with `wrangler dev`, pointing better-auth at
 *      the local origin and enabling the credential auth seam for fixtures.
 *   4. Runs the Vitest suite in tests/acceptance against the live HTTP
 *      boundary.
 *   5. Tears the Worker down and deletes the temp database, deterministically,
 *      whatever the test outcome.
 *
 * Usage: pnpm run test:acceptance
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: "inherit",
      ...options,
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve(undefined);
      } else {
        reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
      }
    });
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForReady(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status === 200) {
        return;
      }
      lastError = new Error(`server responded with ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }
  throw new Error(`Server at ${url} did not become ready: ${lastError}`);
}

function signalServerGroup(child, signal) {
  // Negative PID signals the whole process group, so workerd children die too.
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

async function stopServer(child) {
  if (child.exitCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => child.once("exit", resolve));
  signalServerGroup(child, "SIGTERM");
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, 10_000, "timeout");
  });
  if ((await Promise.race([exited, timeout])) === "timeout") {
    signalServerGroup(child, "SIGKILL");
    await exited;
  }
  // The losing timer would otherwise keep the event loop (and CI job) alive
  // for the rest of the 10 seconds.
  clearTimeout(timer);
}

function startProviderStub() {
  // Match Open Library's default search response. It names the cover's edition
  // and no ISBN: those are only in the edition's own record.
  const dispossessed = {
    key: "/works/OL82586W",
    title: "The Dispossessed",
    author_name: ["Ursula K. Le Guin"],
    first_publish_year: 1974,
    cover_i: 8234156,
    cover_edition_key: "OL1M",
  };
  const leftHand = {
    key: "/works/OL2W",
    title: "The Left Hand of Darkness",
    author_name: ["Ursula K. Le Guin"],
    first_publish_year: 1969,
    cover_edition_key: "OL3M",
  };
  // Like the real records, some list only one form of the ISBN.
  const edition = (id, works, isbns) => [id, { key: `/books/${id}`, works: works.map((key) => ({ key })), ...isbns }];
  const editions = Object.fromEntries([
    edition("OL1M", ["/works/OL82586W"], { isbn_13: ["9780061054884"], isbn_10: ["0061054887"] }),
    edition("OL2M", ["/works/OL2W"], { isbn_10: ["0441478123"] }),
    edition("OL3M", ["/works/OL2W"], { isbn_13: ["9780441007318"] }),
    edition("OL4M", ["/works/OL4W"], { isbn_13: ["9780060512750"], isbn_10: ["0060125632"] }),
    edition("OL5M", ["/works/OL5W"], { isbn_10: ["0261102362"] }),
    edition("OL9M", ["/works/OL9W", "/works/OL10W"], { isbn_13: ["9780441172719"] }),
  ]);
  let ownWorks = 90_000;
  const byIsbn = { 9780061054884: "OL1M", 9780441478125: "OL2M" };

  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/search.json") {
        const query = url.searchParams.get("q") ?? "";
        if (query.includes("provider-outage")) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("unavailable");
          return;
        }
        if (query.includes("provider-malformed")) {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html>not json</html>");
          return;
        }
        // Never answers, so the Worker gives up after its own limit.
        if (query.includes("provider-timeout")) {
          return;
        }
        // A Work of its own for each search, so accepting it affects no other test.
        const own = () => ({ key: `/works/OL${++ownWorks}W`, title: `Suggested for ${query}` });
        const docs = query.includes("provider-empty") ? []
          : /provider-(slow|own)/.test(query) ? [own()]
          : [query.includes("441-47812") ? leftHand : dispossessed];
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ docs }));
        }, query.includes("provider-slow") ? 2_000 : 0);
        return;
      }
      const [, kind, id] = url.pathname.match(/^\/(books|isbn)\/(\w+)\.json$/) ?? [];
      const found = editions[kind === "isbn" ? byIsbn[id] : id];
      if (found) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(found));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
      });
    });
  });
}

const skipBuild = process.env.ACCEPTANCE_SKIP_BUILD === "1";
if (skipBuild) {
  console.log("[acceptance] ACCEPTANCE_SKIP_BUILD=1, reusing existing dist/");
} else {
  console.log("[acceptance] Building application (astro check + astro build)...");
  await run("pnpm", ["run", "build"]);
}

const persistDir = mkdtempSync(path.join(os.tmpdir(), "pageturn-acceptance-"));
let server;
let providerStub;
let torndown = false;

async function teardown() {
  if (torndown) {
    return;
  }
  torndown = true;
  if (server) {
    console.log("[acceptance] Stopping worker");
    await stopServer(server);
  }
  if (providerStub) {
    await new Promise((resolve) => providerStub.server.close(resolve));
  }
  rmSync(persistDir, { recursive: true, force: true });
  console.log("[acceptance] Cleaned up isolated database");
}

// try/finally does not run on signals; make Ctrl+C and CI cancellation clean
// up the worker process group and the temp database too.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    teardown().finally(() => process.exit(1));
  });
}

try {
  console.log(`[acceptance] Provisioning isolated D1 database in ${persistDir}`);
  await run("pnpm", [
    "exec",
    "wrangler",
    "d1",
    "migrations",
    "apply",
    "page-turn",
    "--local",
    "--persist-to",
    persistDir,
  ], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });

  const port = await findFreePort();
  const baseURL = `http://127.0.0.1:${port}`;
  const authSecret = randomBytes(32).toString("hex");
  providerStub = await startProviderStub();

  console.log(`[acceptance] Starting worker at ${baseURL}`);
  const vars = {
    BETTER_AUTH_URL: baseURL,
    AUTH_TRUSTED_ORIGINS: baseURL,
    ACCEPTANCE_TEST_AUTH: "true",
    BETTER_AUTH_SECRET: authSecret,
    OPEN_LIBRARY_BASE_URL: providerStub.url,
    // getAuth() requires OAuth credentials to exist; the suite never follows
    // a social login, so placeholder values are enough.
    GITHUB_CLIENT_ID: "acceptance-placeholder",
    GITHUB_CLIENT_SECRET: "acceptance-placeholder",
    GOOGLE_CLIENT_ID: "acceptance-placeholder",
    GOOGLE_CLIENT_SECRET: "acceptance-placeholder",
  };
  const varArgs = Object.entries(vars).flatMap(([key, value]) => ["--var", `${key}:${value}`]);
  server = spawn(
    "pnpm",
    [
      "exec",
      "wrangler",
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      persistDir,
      ...varArgs,
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
      detached: true,
      env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
    }
  );
  server.on("error", (error) => {
    console.error("[acceptance] Failed to start wrangler dev:", error);
  });

  await waitForReady(`${baseURL}/login`, 90_000);
  // First unauthenticated GET /works can wait out local D1's 30s busy timeout
  // while Astro loads the catalog page module. Prime those routes here so the
  // 30s testTimeout in the suite is not spent on that cold hit.
  await fetch(`${baseURL}/works`, { redirect: "manual" });
  await fetch(`${baseURL}/works/new`, { redirect: "manual" });
  console.log("[acceptance] Worker is ready, running acceptance suite");

  await run("pnpm", ["exec", "vitest", "run", "--project", "acceptance", ...process.argv.slice(2)], {
    env: {
      ...process.env,
      ACCEPTANCE_BASE_URL: baseURL,
      ACCEPTANCE_PERSIST_DIR: persistDir,
    },
  });
  console.log("[acceptance] Acceptance suite passed");
} finally {
  await teardown();
}
