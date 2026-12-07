import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    let rel = specifier.slice(2);
    if (!path.extname(rel)) rel += ".ts";
    return nextResolve(pathToFileURL(path.join(root, "src", rel)).href, context);
  }
  return nextResolve(specifier, context);
}
