/**
 * Build the node-server bundle and prove health reads the worker publication.
 * Does not arm a trial, set DESK_LIVE_UNLOCK, or send an exchange order.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { applyPendingMigrations } from "./apply-pending-migrations.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "48e527320f7b7698d384a22893396cd9c3ab2bf5";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function redactLog(text) {
  return text.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://redacted").replace(/[A-Za-z0-9+/=_-]{32,}/g, "[redacted]");
}

function encodeFrame(payload, first = 0x81) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (body.length < 126) return Buffer.concat([Buffer.from([first, body.length]), body]);
  const header = Buffer.alloc(4);
  header[0] = first;
  header[1] = 126;
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

function startSocket() {
  const clients = new Set();
  let accepting = true;
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  server.on("upgrade", (req, socket) => {
    if (!accepting) {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    clients.add(socket);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + length) return;
        let payload = buffer.subarray(offset + maskLen, offset + maskLen + length);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buffer = buffer.subarray(offset + maskLen + length);
        if (opcode === 0x8) socket.end();
        else if (opcode === 0x9) socket.write(encodeFrame(payload, 0x8a));
      }
    });
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => clients.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `ws://127.0.0.1:${port}/market`,
        send(text) {
          const frame = encodeFrame(text);
          for (const socket of clients) socket.write(frame);
        },
        hold() {
          accepting = false;
          for (const socket of clients) socket.destroy();
          clients.clear();
        },
        resume() {
          accepting = true;
        },
        close() {
          for (const socket of clients) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function ticker(atMs, mark = "100") {
  return JSON.stringify({
    type: "ticker",
    sy: "BTCUSD",
    ts: atMs * 1000,
    d: [{ s: "BTCUSD", m: mark, q: ["101", "1", "99", "1"] }],
  });
}

function startDesk(env) {
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  const take = (chunk) => {
    logs += chunk.toString();
    if (logs.length > 80_000) logs = logs.slice(-40_000);
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  return {
    log: () => redactLog(logs),
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode != null || child.signalCode != null) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
      }),
  };
}

async function health(port) {
  const response = await fetch(`http://127.0.0.1:${port}/api/health`, { cache: "no-store" });
  return response.json();
}

async function waitFor(port, predicate, label, log, timeoutMs = 25_000, onPoll) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    if (onPoll) onPoll();
    try {
      last = await health(port);
      if (predicate(last)) return last;
    } catch {
      last = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label}\n${JSON.stringify(last)}\n${log()}`);
}

test("built server publishes market status to health without enabling live entries", { timeout: 300_000 }, async () => {
  const build = spawn("npm", ["run", "build:vps"], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buildLog = "";
  build.stdout?.on("data", (chunk) => {
    buildLog += chunk.toString();
  });
  build.stderr?.on("data", (chunk) => {
    buildLog += chunk.toString();
  });
  const buildCode = await new Promise((resolve) => build.once("exit", resolve));
  assert.equal(buildCode, 0, redactLog(buildLog).slice(-4000));

  const worker = readFileSync(path.join(root, ".output/server/_chunks/worker.server.mjs"), "utf8");
  assert.match(worker, /market_reported_at/);
  assert.match(worker, /startIndiaMarketFeed/);
  const folded = walk(path.join(root, ".output/server/_ssr")).filter((file) =>
    readFileSync(file, "utf8").includes("Market socket has not been started."),
  );
  assert.deepEqual(folded, []);

  const dataDir = mkdtempSync(path.join(tmpdir(), "shortline-health-"));
  const db = new PGlite({ dataDir });
  await db.waitReady;
  await applyPendingMigrations(path.join(root, "migrations"), {
    query: (text, params) => db.query(text, params),
    transaction: async (fn) => {
      await db.exec("BEGIN");
      try {
        await fn({
          exec: (text) => db.exec(text),
          query: (text, params) => db.query(text, params),
        });
        await db.exec("COMMIT");
      } catch (error) {
        await db.exec("ROLLBACK");
        throw error;
      }
    },
  });
  await db.exec(`
    insert into live_trial (id, armed_at, expires_at, released_at, armed_available_inr, armed_total_inr)
    values ('current', '2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z', '2026-12-09T11:30:00Z', 1000, 1000)
  `);
  await db.close();

  const socket = await startSocket();
  const port = "18080";
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: port,
    NITRO_HOST: "127.0.0.1",
    NITRO_PORT: port,
    PGLITE_DATA_DIR: dataDir,
    SHORTLINE_COMMIT: SHA,
    SHORTLINE_MARKET_WS: socket.url,
    LIVE_TRADING_ENABLED: "false",
    DESK_CYCLE_MS: "60000",
  };
  let desk = startDesk(env);
  const assertPaper = (body) => {
    assert.equal(body.liveTradingEnabled, false);
    assert.equal(body.liveEntries, false);
    assert.equal(body.liveMode, "PAPER");
    assert.equal(body.trial, "released");
    assert.equal(body.lossGuard, "unknown");
    assert.equal(body.lossGuardEvaluation, "not_evaluated_paper_mode");
    assert.equal(body.liveEntryEligible, false);
    assert.equal(body.entriesBlocked, body.runtimeEntriesBlocked);
    assert.equal(body.commit, SHA);
    assert.equal(body.entryBlockReasons.length > 0, true);
  };
  try {
    await waitFor(port, (body) => body.service === "shortline" && body.marketData !== "live", "startup publication", desk.log);
    const live = await waitFor(
      port,
      (body) => body.marketData === "live" && body.marketFresh === true && typeof body.marketTickAt === "string",
      "fresh tick",
      desk.log,
      25_000,
      () => socket.send(ticker(Date.now())),
    );
    assertPaper(live);
    const stale = await waitFor(
      port,
      (body) => body.marketData === "stale" && body.marketFresh === false,
      "stale tick",
      desk.log,
      25_000,
      () => socket.send(ticker(Date.now() - 30_000)),
    );
    assertPaper(stale);
    assert.match(stale.entryBlockReasons.join(" "), /Market data is stale/);
    socket.hold();
    const dropped = await waitFor(
      port,
      (body) => body.marketData === "down" || body.marketData === "connecting",
      "disconnect",
      desk.log,
    );
    assertPaper(dropped);
    socket.resume();
    await waitFor(
      port,
      (body) => body.marketData === "live" && body.marketFresh === true,
      "tick after reconnect",
      desk.log,
      25_000,
      () => socket.send(ticker(Date.now(), "101")),
    );
    await desk.stop();
    desk = startDesk(env);
    const restarted = await waitFor(
      port,
      (body) => body.service === "shortline" && body.marketData !== "live",
      "restart does not keep a live publication",
      desk.log,
    );
    assertPaper(restarted);
    const again = await waitFor(
      port,
      (body) => body.marketData === "live" && body.marketFresh === true,
      "fresh tick after restart",
      desk.log,
      25_000,
      () => socket.send(ticker(Date.now(), "102")),
    );
    assertPaper(again);
  } finally {
    await desk.stop();
    await socket.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
