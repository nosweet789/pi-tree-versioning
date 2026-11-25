import { isUtf8 } from "node:buffer";
import { basename, dirname, join, sep } from "node:path";

// A normalized relative path never has a "." component. Reserve ./bytes:<hex>
// for one complete non-UTF-8 component; even a literal "bytes:ff" is unchanged.
const tag = "./bytes:";
const componentBytes = sep === "\\" ? /[^/\\]+/g : /[^/]+/g;
const taggedComponent = sep === "\\" ? /(^|[/\\])\.\/bytes:([^/\\]*)/g : /(^|\/)\.\/bytes:([^/]*)/g;

export function pathFromBytes(bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString();
  return bytes.toString("latin1").replace(componentBytes, name => {
    const component = Buffer.from(name, "latin1");
    return isUtf8(component) ? component.toString() : tag + component.toString("hex");
  });
}

// Opaque, single-component keys for node:path operations. NUL is impossible
// in a filename. Keys never go to disk, Git, snapshots, or public interfaces.
export function pathKey(path: string): string {
  if (path.includes("\0") || /[\ud800-\udfff]/u.test(path)) throw new Error("Invalid pathname");
  if (!path.includes(tag)) return path;
  return path.replace(taggedComponent, (_, prefix: string, hex: string) => {
    const bytes = Buffer.from(hex, "hex");
    if (bytes.toString("hex") !== hex || isUtf8(bytes) || bytes.includes(0) || bytes.includes(47) ||
        sep === "\\" && bytes.includes(92)) throw new Error("Invalid byte pathname component");
    return prefix + "\0" + hex;
  });
}

const fromKey = (key: string) => key.replaceAll("\0", tag);
export const joinPath = (...paths: string[]) => fromKey(join(...paths.map(pathKey)));
export const parentPath = (path: string) => fromKey(dirname(pathKey(path)));
export const leafPath = (path: string) => fromKey(basename(pathKey(path)));
export const pathComponents = (path: string) => pathKey(path).split("/").map(fromKey);

/** Use a Buffer only where a string cannot name the entry without loss. */
export function nativePath(path: string): string | Buffer {
  const key = pathKey(path);
  if (!key.includes("\0")) return path;
  const parts: Buffer[] = [];
  let start = 0;
  for (const match of key.matchAll(/\0([0-9a-f]+)/g)) {
    parts.push(Buffer.from(key.slice(start, match.index)), Buffer.from(match[1], "hex"));
    start = match.index! + match[0].length;
  }
  parts.push(Buffer.from(key.slice(start)));
  return Buffer.concat(parts);
}
