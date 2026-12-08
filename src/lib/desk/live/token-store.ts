import { spawn, type ChildProcess } from "node:child_process";
import { constants, existsSync, statfsSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseManagementToken, type ManagementToken } from "./token.ts";

const NFS = 0x6969;
const LOCK_NAME = "management-token.lock";
const TOKEN_NAME = "management-token.json";

type HeldLock = {
  dir: string;
  dev: bigint;
  ino: bigint;
  child: ChildProcess;
  revoked: boolean;
};

let held: HeldLock | null = null;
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
  let info;
  try {
    info = await lstat(dir);
  } catch {
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700);
    info = await lstat(dir);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("State directory is not a real directory.");
  if (info.uid !== process.getuid?.()) throw new Error("State directory is not owned by this process.");
  if ((info.mode & 0o777) !== 0o700) throw new Error("State directory mode must be 0700.");
  const fsInfo = statfsSync(dir);
  if (Number(fsInfo.type) === NFS) throw new Error("State directory is on NFS.");
}

async function prepareLockFile(dir: string): Promise<string> {
  const lockPath = path.join(dir, LOCK_NAME);
  const info = await lstat(lockPath).catch(() => null);
  if (info?.isSymbolicLink()) throw new Error("Lock file is a symlink.");
  if (!info) {
    const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    await handle.close();
  }
  await chmod(lockPath, 0o600);
  return lockPath;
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
  try {
    await assertDirectory(dir);
    const lockPath = await prepareLockFile(dir);
    const child = spawn(helperPath(), [lockPath], { stdio: ["pipe", "pipe", "pipe"] });
    const line = await new Promise<string>((resolve, reject) => {
      let buf = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error("Lock helper timed out."));
      }, 2000);
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      child.once("exit", (code) => fail(new Error(`Lock helper exited ${code ?? "unknown"}.`)));
      child.once("error", (error) => fail(error));
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        buf += chunk.toString("utf8");
        const end = buf.indexOf("\n");
        if (end < 0) return;
        settled = true;
        clearTimeout(timer);
        child.removeAllListeners("exit");
        resolve(buf.slice(0, end));
      });
    });
    const parts = line.trim().split(" ");
    if (parts[0] !== "HELD" || parts.length < 4) {
      child.kill();
      return { ok: false, reason: "Lock helper returned an unexpected status." };
    }
    const dev = BigInt(parts[1] ?? "0");
    const ino = BigInt(parts[2] ?? "0");
    if (Number(parts[3]) === NFS) {
      child.kill();
      return { ok: false, reason: "Lock file is on NFS." };
    }
    const current = await lstat(lockPath);
    if (BigInt(current.dev) !== dev || BigInt(current.ino) !== ino || current.isSymbolicLink()) {
      child.kill();
      return { ok: false, reason: "Lock inode did not match the path." };
    }
    held = { dir, dev, ino, child, revoked: false };
    child.on("exit", () => {
      if (held?.child === child) revokeManagementAuthority();
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "Lock was not acquired." };
  }
}

export async function managementIntegrityOk(): Promise<boolean> {
  if (!held || held.revoked) return false;
  try {
    const info = await lstat(path.join(held.dir, LOCK_NAME));
    const directory = await lstat(held.dir);
    if (directory.isSymbolicLink() || !directory.isDirectory() || directory.uid !== process.getuid?.()) {
      revokeManagementAuthority();
      return false;
    }
    if ((directory.mode & 0o777) !== 0o700) {
      revokeManagementAuthority();
      return false;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      revokeManagementAuthority();
      return false;
    }
    if (BigInt(info.dev) !== held.dev || BigInt(info.ino) !== held.ino) {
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
  if (!current) return;
  current.child.stdin?.end();
  await new Promise<void>((resolve) => {
    if (current.child.exitCode != null) resolve();
    else current.child.once("exit", () => resolve());
    setTimeout(() => {
      current.child.kill();
      resolve();
    }, 500);
  });
}

export async function readManagementToken(dir: string): Promise<ManagementToken | null> {
  if (!(await managementIntegrityOk()) || held?.dir !== dir) return null;
  try {
    const raw = await readFile(path.join(dir, TOKEN_NAME), "utf8");
    return parseManagementToken(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export async function writeManagementToken(dir: string, token: ManagementToken): Promise<boolean> {
  if (!(await managementIntegrityOk()) || held?.dir !== dir) return false;
  const tmp = `${TOKEN_NAME}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  const tmpPath = path.join(dir, tmp);
  try {
    const handle = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(`${JSON.stringify(token)}\n`);
    await handle.sync();
    await handle.close();
    await rename(tmpPath, path.join(dir, TOKEN_NAME));
    const directoryFlag = "O_DIRECTORY" in constants ? constants.O_DIRECTORY : 0;
    const dirHandle = await open(dir, constants.O_RDONLY | directoryFlag);
    await dirHandle.sync();
    await dirHandle.close();
    return true;
  } catch {
    await unlink(tmpPath).catch(() => undefined);
    return false;
  }
}

export function localLeaseOwner(): string {
  return `${hostname()}-${process.pid}`;
}
