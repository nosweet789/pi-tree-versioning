import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { joinPath, nativePath } from "./path-bytes.ts";
import { isWithin, realLocation } from "./paths.ts";

export async function exportOutput(text: string, workspaceRoot: string | undefined, filename: string): Promise<string> {
  if (!workspaceRoot) throw new Error("No validated workspace is available for safe output export");
  const temporaryRoot = await realLocation(tmpdir());
  if (isWithin(workspaceRoot, temporaryRoot)) throw new Error("Temporary output directory must be outside the workspace");
  const name = "pi-tree-versioning-output-" + randomUUID();
  const directory = joinPath(temporaryRoot, name);
  await mkdir(nativePath(directory), { mode: 0o700 });
  const path = joinPath(directory, filename);
  const native = nativePath(path);
  await writeFile(native, text, { mode: 0o600, flag: "wx" });
  // When TMPDIR resolves through a byte-named ancestor, return its usable text alias.
  return typeof native === "string" ? native : resolve(tmpdir(), name, filename);
}
