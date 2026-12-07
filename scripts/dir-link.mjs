import { symlinkSync } from "node:fs";
import { platform } from "node:os";

/**
 * Link a directory without requiring Windows administrator rights.
 *
 * A directory symlink on Windows fails with EPERM unless the process is
 * elevated or Developer Mode is on. A junction does not, and `realpath`
 * resolves it, which is what the CLI entry check compares. POSIX keeps a
 * directory symlink so the same assertions still run.
 */
export function linkDirectory(target, path) {
  symlinkSync(target, path, platform() === "win32" ? "junction" : "dir");
}
