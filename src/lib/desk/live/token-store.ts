import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statfsSync } from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseManagementToken, type ManagementToken } from "./token.ts";

const NFS = 0x6969;
const LOCK_NAME = "management-token.lock";
const TOKEN_NAME = "management-token.json";

/**
 * Node has no openat. The helper opens the directory once and does every later
 * token read and write with openat/renameat on that fd. This process lstats the
 * path afterwards and refuses the lock if the directory inode does not match.
 * A later path swap is not followed: the fd still names the original directory,
 * and the next integrity check revokes instead of using the replacement.
 */

type HeldLock = {
  dir: string;
  dev: bigint;
  ino: bigint;
  dirDev: bigint;
  dirIno: bigint;
  child: ChildProcess;
  reader: LineReader;
  io: Promise<void>;
  revoked: boolean;
};

class LineReader {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private dead: Error | null = null;
  private waiters: Array<{
    kind: "line" | "bytes";
    n: number;
    resolve: (value: Buffer) => void;
    reject: (error: Error) => void;
  }> = [];

  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.drain();
  }

  fail(error: Error): void {
    if (!this.dead) this.dead = error;
    this.drain();
  }

  line(): Promise<string> {
    return this.take("line", 0).then((value) => value.toString("utf8"));
  }

  bytes(n: number): Promise<Buffer> {
    return this.take("bytes", n);
  }

  private take(kind: "line" | "bytes", n: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ kind, n, resolve, reject });
      this.drain();
    });
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0];
      if (!waiter) return;
      if (waiter.kind === "line") {
        const end = this.buf.indexOf(0x0a);
        if (end < 0) {
          if (!this.dead) return;
          this.waiters.shift();
          waiter.reject(this.dead);
          continue;
        }
        const line = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end + 1);
        this.waiters.shift();
        waiter.resolve(line);
        continue;
      }
      if (this.buf.length < waiter.n) {
        if (!this.dead) return;
        this.waiters.shift();
        waiter.reject(this.dead);
        continue;
      }
      const chunk = this.buf.subarray(0, waiter.n);
      this.buf = this.buf.subarray(waiter.n);
      this.waiters.shift();
      waiter.resolve(Buffer.from(chunk));
    }
  }
}

let held: HeldLock | null = null;
let tracked: ChildProcess | null = null;
let lifetimeRevoked = false;

export function managementLockHeld(): boolean {
  return held != null && !held.revoked && !lifetimeRevoked;
}

export function managementAuthorityRevoked(): boolean {
  return lifetimeRevoked;
}

export function stateDirFromEnv(): string | null {
  const value = process.env.SHORTLINE_STATE_DIR?.trim();
  return value ? value : null;
}

function helperPath(): string {
  const fromEnv = process.env.SHORTLINE_FLOCK_BIN?.trim();
  const bundled = fileURLToPath(new URL("./native/shortline-flock", import.meta.url));
  const fromCwd = path.join(process.cwd(), "src/lib/desk/live/native/shortline-flock");
  if (fromEnv) return fromEnv;
  if (existsSync(bundled)) return bundled;
  return fromCwd;
}

async function assertDirectory(dir: string): Promise<void> {
  let info = await lstat(dir).catch(() => null);
  if (!info) {
    await mkdir(dir, { mode: 0o700 });
    info = await lstat(dir);
    if (info.isDirectory() && !info.isSymbolicLink() && modeBits(info.mode) !== 0o700) {
      await chmod(dir, 0o700);
      info = await lstat(dir);
    }
  }
  if (!info || !info.isDirectory() || info.isSymbolicLink()) throw new Error("State directory is not a real directory.");
  if (info.uid !== process.getuid?.()) throw new Error("State directory is not owned by this process.");
  if (modeBits(info.mode) !== 0o700) throw new Error("State directory mode must be 0700.");
  const fsInfo = statfsSync(dir);
  if (Number(fsInfo.type) === NFS) throw new Error("State directory is on NFS.");
}

function waitExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode != null || child.signalCode != null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
    setTimeout(() => {
      child.kill();
      resolve();
    }, 500);
  });
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  if (!held) return Promise.reject(new Error("Management lock is not held."));
  const run = held.io.then(task, task);
  held.io = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function writeStdin(child: ChildProcess, data: Buffer | string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.stdin) {
      reject(new Error("Lock helper stdin is closed."));
      return;
    }
    child.stdin.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

async function helperCall(
  kind: "PING" | "READ" | "WRITE",
  body?: Buffer,
): Promise<{ ok: true; absent?: boolean; data?: string } | { ok: false }> {
  return enqueue(async () => {
    const current = held;
    if (!current || current.revoked || lifetimeRevoked) return { ok: false };
    try {
      if (kind === "READ") await writeStdin(current.child, "READ\n");
      else if (kind === "PING") await writeStdin(current.child, "PING\n");
      else {
        const payload = body ?? Buffer.alloc(0);
        await writeStdin(current.child, `WRITE ${payload.length}\n`);
        if (payload.length > 0) await writeStdin(current.child, payload);
      }
      const line = await current.reader.line();
      if (line === "BAD") return { ok: false };
      if (kind === "READ" && line === "ABSENT") return { ok: true, absent: true };
      if ((kind === "PING" || kind === "WRITE") && line === "OK") return { ok: true };
      if (kind === "READ" && line.startsWith("DATA ")) {
        const n = Number(line.slice(5));
        if (!Number.isInteger(n) || n < 0 || n > 1024 * 1024) return { ok: false };
        const data = n === 0 ? "" : (await current.reader.bytes(n)).toString("utf8");
        return { ok: true, data };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  });
}

function modeBits(mode: number | bigint): number {
  return Number(mode) & 0o777;
}

function fileShape(info: Awaited<ReturnType<typeof lstat>>, mode: number): boolean {
  return info.isFile() && !info.isSymbolicLink() && info.uid === process.getuid?.() && modeBits(info.mode) === mode && info.nlink === 1;
}

export async function acquireManagementAuthority(dir: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (lifetimeRevoked) {
    return { ok: false, reason: "Management authority was revoked. It is not repaired in this process." };
  }
  if (held && !held.revoked && held.dir === dir) {
    if (await managementIntegrityOk()) return { ok: true };
    return { ok: false, reason: "Management authority was revoked. It is not repaired in this process." };
  }
  if (held) await releaseManagementAuthority();
  let child: ChildProcess | null = null;
  try {
    await assertDirectory(dir);
    const reader = new LineReader();
    child = spawn(helperPath(), [dir], { stdio: ["pipe", "pipe", "ignore"] });
    const helper = child;
    helper.stdout?.on("data", (chunk: Buffer) => reader.push(chunk));
    helper.once("error", (error) => reader.fail(error));
    let accepted = false;
    helper.once("exit", (code) => {
      reader.fail(new Error(`Lock helper exited ${code ?? "unknown"}.`));
      if (accepted && held?.child === helper) revokeManagementAuthority();
    });
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Lock helper timed out.")), 2000);
      reader.line().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error("Lock helper failed."));
        },
      );
    });
    const parts = line.trim().split(" ");
    if (parts[0] !== "HELD" || parts.length !== 6) {
      helper.kill();
      await waitExit(helper);
      return { ok: false, reason: "Lock helper returned an unexpected status." };
    }
    const dev = BigInt(parts[1] ?? "0");
    const ino = BigInt(parts[2] ?? "0");
    const dirDev = BigInt(parts[4] ?? "0");
    const dirIno = BigInt(parts[5] ?? "0");
    if (Number(parts[3]) === NFS) {
      helper.kill();
      await waitExit(helper);
      return { ok: false, reason: "Lock file is on NFS." };
    }
    const directory = await lstat(dir);
    const lockInfo = await lstat(path.join(dir, LOCK_NAME));
    const directoryOk =
      directory.isDirectory() &&
      !directory.isSymbolicLink() &&
      directory.uid === process.getuid?.() &&
      modeBits(directory.mode) === 0o700 &&
      BigInt(directory.dev) === dirDev &&
      BigInt(directory.ino) === dirIno;
    const lockOk = fileShape(lockInfo, 0o600) && BigInt(lockInfo.dev) === dev && BigInt(lockInfo.ino) === ino;
    if (!directoryOk || !lockOk) {
      helper.kill();
      await waitExit(helper);
      return { ok: false, reason: "Lock inode did not match the directory handle." };
    }
    accepted = true;
    tracked = helper;
    held = {
      dir,
      dev,
      ino,
      dirDev,
      dirIno,
      child: helper,
      reader,
      io: Promise.resolve(),
      revoked: false,
    };
    return { ok: true };
  } catch (error) {
    if (child) {
      child.kill();
      await waitExit(child);
    }
    return { ok: false, reason: error instanceof Error ? error.message : "Lock was not acquired." };
  }
}

export async function managementIntegrityOk(): Promise<boolean> {
  if (!held || held.revoked || lifetimeRevoked) return false;
  try {
    const directory = await lstat(held.dir);
    const lockInfo = await lstat(path.join(held.dir, LOCK_NAME));
    const tokenInfo = await lstat(path.join(held.dir, TOKEN_NAME)).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    const directoryOk =
      directory.isDirectory() &&
      !directory.isSymbolicLink() &&
      directory.uid === process.getuid?.() &&
      modeBits(directory.mode) === 0o700 &&
      BigInt(directory.dev) === held.dirDev &&
      BigInt(directory.ino) === held.dirIno;
    const lockOk = fileShape(lockInfo, 0o600) && BigInt(lockInfo.dev) === held.dev && BigInt(lockInfo.ino) === held.ino;
    const tokenOk = tokenInfo == null || fileShape(tokenInfo, 0o600);
    if (!directoryOk || !lockOk || !tokenOk) {
      revokeManagementAuthority();
      return false;
    }
    const ping = await helperCall("PING");
    if (!ping.ok) {
      revokeManagementAuthority();
      return false;
    }
    return true;
  } catch {
    revokeManagementAuthority();
    return false;
  }
}

export function revokeManagementAuthority(): void {
  lifetimeRevoked = true;
  const current = held;
  held = null;
  if (!current) return;
  current.revoked = true;
  current.child.kill();
}

export async function releaseManagementAuthority(): Promise<void> {
  const current = held;
  held = null;
  const child = current?.child ?? tracked;
  if (current) {
    await current.io.catch(() => undefined);
    current.child.stdin?.end();
  }
  tracked = null;
  if (child) await waitExit(child);
}

export async function readManagementToken(dir: string): Promise<ManagementToken | null> {
  if (!(await managementIntegrityOk()) || held?.dir !== dir) return null;
  const result = await helperCall("READ");
  if (!result.ok) {
    revokeManagementAuthority();
    return null;
  }
  if (result.absent) return null;
  try {
    return parseManagementToken(JSON.parse(result.data ?? "") as unknown);
  } catch {
    return null;
  }
}

export async function writeManagementToken(dir: string, token: ManagementToken): Promise<boolean> {
  if (!(await managementIntegrityOk()) || held?.dir !== dir) return false;
  const payload = Buffer.from(`${JSON.stringify(token)}\n`);
  const result = await helperCall("WRITE", payload);
  if (!result.ok) {
    revokeManagementAuthority();
    return false;
  }
  return true;
}

export function localLeaseOwner(): string {
  return `${hostname()}-${process.pid}`;
}
