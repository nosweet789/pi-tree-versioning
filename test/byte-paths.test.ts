import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, readlink, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { dispose, fixture, git, load } from "./harness.ts";
import { responseStream, useModel } from "./agent-fixture.ts";
import { nestedRepository, setDepth } from "./nested-fixture.ts";
import { loadRuntime } from "./runtime-fixture.ts";
import { renderedHistoryCards } from "./view-fixture.ts";

function indexFile(cwd: string, path: Buffer) {
  const blob = git(cwd, "rev-parse", "HEAD:notes.txt").trim();
  execFileSync("git", ["-C", cwd, "update-index", "-z", "--index-info"], {
    input: Buffer.concat([Buffer.from(`100644 ${blob}\t`), path, Buffer.from([0])]),
  });
}

test("an absent byte path in the real Git index does not hide changes or claim a replacement-character file", async () => {
  const workspace = await fixture();
  indexFile(workspace.cwd, Buffer.from([0xff]));
  indexFile(workspace.cwd, Buffer.from([0xfe, 47, 0xfd]));
  await writeFile(join(workspace.cwd, ".gitignore"), "�\n");
  const replacement = join(workspace.cwd, "�");
  await writeFile(replacement, "ignored before\n");
  // ':' is a regular POSIX filename byte, but a stream separator on Windows.
  const literal = sep === "/" ? join(workspace.cwd, "bytes:ff") : undefined;
  if (literal) await writeFile(literal, "literal before\n");
  const app = await load(workspace);
  try {
    await writeFile(replacement, "ignored after\n");
    if (literal) await writeFile(literal, "literal after\n");
    await writeFile(join(workspace.cwd, "notes.txt"), "managed change\n");
    const diff = await app.diff();
    assert.equal(diff.isError, false, JSON.stringify(diff.details));
    assert.deepEqual((diff.details as any).files.map((file: any) => file.path), literal ? ["bytes:ff", "notes.txt"] : ["notes.txt"]);
    const absent = await app.diff({ files: ["./bytes:ff", "./bytes:fe/./bytes:fd"] });
    assert.equal(absent.isError, false);
    assert.deepEqual((absent.details as any).files, []);
    for (const path of ["./bytes:", "./bytes:f", "./bytes:FF", "./bytes:c3a9", "a/./bytes:ff00", "./bytes:ff2f", "\ud800"]) {
      const invalid = await app.diff({ files: [path] });
      assert.equal((invalid.details as any).code, "invalid_request", JSON.stringify(path));
    }
  } finally { dispose(app.session); }
});

function child(directory: string | Buffer, name: string | Buffer) {
  return Buffer.concat([Buffer.from(directory), Buffer.from(sep), Buffer.from(name)]);
}

async function supportsByteNames(directory: string) {
  const probe = Buffer.from([0x80]);
  const path = child(directory, probe);
  try { await mkdir(path); }
  catch (error) {
    if (["EILSEQ", "EINVAL", "ENOTSUP", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  try { return (await readdir(directory, { encoding: "buffer" })).some(entry => entry.equals(probe)); }
  finally { await rmdir(path); }
}

test("a session launched in a byte-named working directory uses its physical repository, not a UTF-8 namesake", async t => {
  const workspace = await fixture();
  if (!await supportsByteNames(workspace.root)) return t.skip("This volume does not preserve non-UTF-8 pathname bytes");
  const raw = child(workspace.root, Buffer.from([0xff]));
  const namesake = join(workspace.root, "�");
  await rename(workspace.cwd, raw);
  await mkdir(child(raw, "subdir"));
  await mkdir(join(namesake, "subdir"), { recursive: true });
  git(namesake, "init", "-q");
  const shadowNotes = join(namesake, "notes.txt");
  await writeFile(shadowNotes, "other repository\n");
  const launch = join(workspace.root, "launch");
  await symlink(child(raw, "subdir"), launch);
  const previous = process.cwd();
  try {
    process.chdir(launch);
    const cwd = process.cwd();
    assert.equal(cwd, join(namesake, "subdir"), "The host spelling must collide with the UTF-8 path");
    const host = await loadRuntime({ ...workspace, cwd });
    try {
      const source = await host.app.checkpoints();
      assert.equal(source.isError, false, JSON.stringify(source.details));
      assert.equal((source.details as any).workspaceRoot, workspace.root + "/./bytes:ff");
      const notes = child(raw, "notes.txt");
      await writeFile(notes, "actual edit\n");
      assert.match(((await host.app.diff()).details as any).files[0].patch, /\+actual edit/);
      const selected = host.app.manager.appendMessage({ role: "user", content: "Fork here.", timestamp: Date.now() });
      await host.runtime.fork(selected);
      assert.equal(((await host.app.checkpoints()).details as any).baseline.id, (source.details as any).baseline.id);
      assert.equal(await readFile(notes, "utf8"), "committed\n");
      assert.equal(await readFile(shadowNotes, "utf8"), "other repository\n");
    } finally { await host.runtime.dispose(); }
    // A caller can explicitly open a different cwd even while this process
    // is in the byte-named directory. Its real U+FFFD is not a decoding error.
    const other = await load({ ...workspace, cwd: namesake });
    try { assert.equal(((await other.checkpoints()).details as any).workspaceRoot, namesake); }
    finally { dispose(other.session); }
  } finally { process.chdir(previous); }
});

test("byte paths round-trip through exact tool filters, checkpoints, and file/directory restoration", async t => {
  const workspace = await fixture();
  const { cwd } = workspace;
  if (!await supportsByteNames(cwd)) return t.skip("This volume does not preserve non-UTF-8 pathname bytes");
  const directory = child(cwd, Buffer.from([0xfe]));
  const raw = child(directory, Buffer.from([0xff]));
  const ignored = child(cwd, Buffer.from([0xfb]));
  const transition = child(cwd, Buffer.from([0xfc]));
  const newChild = child(transition, Buffer.from([0xfd]));
  const literal = join(cwd, "bytes:fe", "bytes:ff"), replacement = join(cwd, "�", "�");
  await mkdir(directory);
  await mkdir(join(cwd, "bytes:fe"));
  await mkdir(join(cwd, "�"));
  await writeFile(join(cwd, ".gitignore"), Buffer.from([0xfe, 47, 0xff, 10, 0xfb, 10]));
  indexFile(cwd, Buffer.from([0xfe, 47, 0xff]));
  for (const [path, value] of [[raw, "tracked"], [literal, "literal"], [replacement, "replacement"], [transition, "file"], [ignored, "ignored"]] as const) {
    await writeFile(path, value + " before\n");
  }
  const app = await load(workspace);
  try {
    const baseline = app.manager.getLeafId()!;
    await writeFile(raw, "tracked after\n");
    await writeFile(literal, "literal after\n");
    await writeFile(replacement, "replacement after\n");
    await writeFile(ignored, "ignored after\n");
    await unlink(transition);
    await mkdir(transition);
    await symlink("new-target", newChild);
    const diff = await app.diff();
    assert.equal(diff.isError, false, JSON.stringify(diff.details));
    const changes = (diff.details as any).files;
    assert.deepEqual(changes.map((file: any) => [file.path, file.status]), [
      ["./bytes:fc", "deleted"], ["./bytes:fc/./bytes:fd", "added"], ["./bytes:fe/./bytes:ff", "modified"],
      ["bytes:fe/bytes:ff", "modified"], ["�/�", "modified"],
    ]);
    for (const change of changes) assert.deepEqual(((await app.diff({ files: [change.path] })).details as any).files, [change]);
    assert.match(changes[2].patch, /\+tracked after/);
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Record the byte paths.");
    await app.session.reload();
    assert.deepEqual(((await app.diff({ scope: "session" })).details as any).files, changes);
    initTheme("dark", false);
    const card = renderedHistoryCards(app).at(-1)!;
    for (const path of ["./bytes:fe/./bytes:ff", "bytes:fe/bytes:ff", "�/�"]) assert.ok(card.includes(path), path);
    const checkpoint = ((await app.checkpoints()).details as any).checkpoints[0];
    await app.session.navigateTree(baseline, { summarize: false });
    assert.equal(await readFile(raw, "utf8"), "tracked before\n");
    assert.equal(await readFile(literal, "utf8"), "literal before\n");
    assert.equal(await readFile(replacement, "utf8"), "replacement before\n");
    assert.equal(await readFile(transition, "utf8"), "file before\n");
    assert.equal(await readFile(ignored, "utf8"), "ignored after\n");
    await app.session.navigateTree(checkpoint.nodeId, { summarize: false });
    assert.equal(await readlink(newChild), "new-target");
    assert.equal(await readFile(raw, "utf8"), "tracked after\n");
    assert.deepEqual(((await app.diff()).details as any).files, []);
  } finally { dispose(app.session); }
});

test("frozen coverage and restore ignore checks use the actual nested repository bytes", async t => {
  const workspace = await fixture();
  if (!await supportsByteNames(workspace.cwd)) return t.skip("This volume does not preserve non-UTF-8 pathname bytes");
  await setDepth(workspace, 2);
  const parent = child(workspace.cwd, Buffer.from([0xfe]));
  const repository = child(parent, Buffer.from([0xff, 10]));
  const ordinary = await nestedRepository(workspace, "temporary");
  await writeFile(child(ordinary, Buffer.from([0xfa])), "saved untracked\n");
  await mkdir(parent);
  await rename(ordinary, repository);
  await writeFile(join(workspace.cwd, ".gitignore"), Buffer.from([47, 0xfe, 47, 10]));
  const app = await load(workspace, undefined, { confirm: async () => true });
  try {
    const encoded = "./bytes:fe/./bytes:ff0a";
    const catalog = await app.checkpoints();
    assert.equal(catalog.isError, false, JSON.stringify(catalog.details));
    assert.deepEqual((catalog.details as any).coverage, { searchDepth: 2, repositories: [".", encoded] });
    const rawFile = child(repository, Buffer.from([0xfa]));
    const outer = join(workspace.cwd, "notes.txt");
    await writeFile(outer, "keep outer edit\n");
    await writeFile(rawFile, "changed nested file\n");
    const filtered = await app.diff({ files: [encoded + "/./bytes:fa"] });
    assert.deepEqual((filtered.details as any).files.map((file: any) => file.path), [encoded + "/./bytes:fa"]);
    const rules = child(repository, ".gitignore");
    await writeFile(rules, Buffer.from([0xfa, 10]));
    await app.session.prompt("/tree-versioning-restore here");
    assert.equal(app.notices.at(-1)?.type, "error");
    assert.equal(await readFile(outer, "utf8"), "keep outer edit\n");
    assert.equal(await readFile(rawFile, "utf8"), "changed nested file\n");
    await unlink(rules);
    await app.session.prompt("/tree-versioning-restore here");
    assert.equal(await readFile(rawFile, "utf8"), "saved untracked\n");
    assert.equal(await readFile(outer, "utf8"), "committed\n");
    await rename(repository, join(workspace.root, "displaced"));
    await writeFile(outer, "keep after repository loss\n");
    assert.equal((await app.diff()).isError, true);
    await app.session.prompt("/tree-versioning-restore here");
    assert.equal(app.notices.at(-1)?.type, "error");
    assert.equal(await readFile(outer, "utf8"), "keep after repository loss\n");
  } finally { dispose(app.session); }
});
