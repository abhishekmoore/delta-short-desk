import { chmod, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  acquireManagementAuthority,
  managementAuthorityRevoked,
  managementIntegrityOk,
  readManagementToken,
  releaseManagementAuthority,
} from "../src/lib/desk/live/token-store.ts";

const [cmd, dir] = process.argv.slice(2);
if (!cmd || !dir) process.exit(2);

if (cmd === "hold" || cmd === "busy") {
  const result = await acquireManagementAuthority(dir);
  if (!result.ok) {
    console.log(result.reason);
    process.exit(cmd === "busy" ? 4 : 3);
  }
  console.log("HELD");
  if (cmd === "busy") process.exit(0);
  await new Promise(() => undefined);
}

if (cmd === "replace") {
  const result = await acquireManagementAuthority(dir);
  if (!result.ok) {
    console.log(result.reason);
    process.exit(3);
  }
  const lock = path.join(dir, "management-token.lock");
  await rename(lock, `${lock}.replaced`);
  await writeFile(lock, "");
  await chmod(lock, 0o600);
  const intact = await managementIntegrityOk();
  const again = await acquireManagementAuthority(dir);
  console.log(intact ? "STILL_OK" : "REVOKED");
  console.log(again.ok ? "REACQUIRED" : again.reason);
  process.exit(intact || again.ok ? 5 : 0);
}

if (cmd === "token-symlink") {
  const result = await acquireManagementAuthority(dir);
  if (!result.ok) {
    console.log(result.reason);
    process.exit(3);
  }
  await writeFile(path.join(dir, "outside.json"), "{}\n", { mode: 0o600 });
  await symlink("outside.json", path.join(dir, "management-token.json"));
  const read = await readManagementToken(dir);
  const again = await acquireManagementAuthority(dir);
  console.log(read ? "READ" : "UNREAD");
  console.log(managementAuthorityRevoked() ? "REVOKED" : "NOT_REVOKED");
  console.log(again.ok ? "REACQUIRED" : "STAYS_REVOKED");
  await releaseManagementAuthority();
  process.exit(read || !managementAuthorityRevoked() || again.ok ? 5 : 0);
}

process.exit(2);
