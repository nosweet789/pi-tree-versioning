import { realpathSync, type Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { joinPath, leafPath, nativePath, parentPath, pathFromBytes, pathKey } from "./path-bytes.ts";

export async function realLocation(native: string | Buffer): Promise<string> {
  return pathFromBytes(await realpath(native, { encoding: "buffer" }));
}

export function realLocationSync(native: string | Buffer): string {
  return pathFromBytes(realpathSync.native(native, { encoding: "buffer" }));
}

/** Convert Pi's OS path, not a serialized snapshot path. */
export function directoryFromHost(cwd: string): string {
  // process.cwd() decodes invalid POSIX bytes to U+FFFD. Resolve "." through
  // the kernel, never through a potentially different U+FFFD-named sibling.
  if (sep === "/" && cwd.includes("\uFFFD") && cwd === process.cwd()) return realLocationSync(".");
  // An explicit cwd is independent of the process. Resolve relative paths
  // and redundant dot components that could be mistaken for our byte tag.
  if (!isAbsolute(cwd) || cwd.includes("./bytes:")) return realLocationSync(cwd);
  return cwd;
}

const rejectsBytes = (code: string | undefined) => code === "EILSEQ" || code === "EINVAL";

export async function statIfPresent(path: string): Promise<Stats | undefined> {
  const native = nativePath(path);
  try { return await lstat(native); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    if (!Buffer.isBuffer(native) || !rejectsBytes(code)) throw error;
    // Some filesystems reject lookup of an index-only name instead of
    // returning ENOENT. Establish absence from actual directory entry bytes;
    // a present entry we cannot inspect is still a collection failure.
    const parent = parentPath(path);
    if (parent === path) throw error;
    if (!(await statIfPresent(parent))?.isDirectory()) return;
    const name = Buffer.from(nativePath(leafPath(path)));
    if ((await readdir(nativePath(parent), { encoding: "buffer" })).some(entry => entry.equals(name))) throw error;
  }
}

export async function canonicalLocation(path: string | Buffer): Promise<string> {
  try { return await realLocation(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const name = typeof path === "string" ? path : pathFromBytes(path);
    if (code !== "ENOENT" && code !== "ENOTDIR" &&
        !(Buffer.isBuffer(path) && rejectsBytes(code) && !(await statIfPresent(name)))) throw error;
    const parent = typeof path === "string" ? dirname(name) : parentPath(name);
    if (parent === name) throw error;
    return joinPath(await canonicalLocation(typeof path === "string" ? parent : nativePath(parent)),
      typeof path === "string" ? basename(name) : leafPath(name));
  }
}

export function isWithin(root: string, path: string): boolean {
  const location = relative(pathKey(root), pathKey(path));
  return location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location);
}
