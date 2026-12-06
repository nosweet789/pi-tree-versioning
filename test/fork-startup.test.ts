import assert from "node:assert/strict";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { fixture } from "./harness.ts";
import { responseStream, useModel } from "./agent-fixture.ts";
import { beforeInheritancePublication } from "./fault-fixture.ts";
import { loadRuntime } from "./runtime-fixture.ts";

async function receiptIn(directory: string) {
  const name = (await readdir(directory)).find(name => name.startsWith("transfer-") && name.endsWith(".json"));
  assert.ok(name, "The native copy must have a durable receipt");
  return join(directory, name);
}

async function writeLegacyReceipt(path: string, cwd: string, source: SessionManager, child: SessionManager, selected: string,
  sourceFile = source.getSessionFile()) {
  const sessionId = source.getSessionId();
  await writeFile(path, JSON.stringify({
    source: { sessionId, cwd, sessionFile: sourceFile, leafId: source.getLeafId(), entries: source.getEntries() },
    intent: { sessionId, entryId: selected, position: "at" }, targetSessionFile: child.getSessionFile(),
  }));
}

for (const persistent of [true, false]) for (const operation of ["fork", "clone"] as const) {
  test(`${persistent ? "persisted" : "ephemeral"} ${operation} inherits only the copied history when an earlier startup hook appends a custom entry`, async () => {
    const workspace = await fixture();
    const notes = join(workspace.cwd, "notes.txt");
    const addon = join(workspace.root, "startup-state.ts");
    await writeFile(addon, `export default pi => pi.on("session_start", event => {
      if (event.reason === "fork" || event.reason === "reload") pi.appendEntry("startup-state", { reason: event.reason });
    });`);
    const host = await loadRuntime(workspace, persistent ? undefined : SessionManager.inMemory(workspace.cwd), { leadingExtensions: [addon] });
    try {
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await writeFile(notes, "first checkpoint\n");
      await host.app.session.prompt("Save the shared state.");
      const source = (await host.app.checkpoints()).details as any;
      const shared = source.checkpoints[0];
      await writeFile(notes, "abandoned checkpoint\n");
      await host.app.session.prompt("Save the abandoned branch.");
      // The shared node is copied, but its checkpoint card belongs to the branch we leave.
      await host.app.session.navigateTree(shared.nodeId, { summarize: false });
      const user = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
      await writeFile(notes, "manual edit\n");
      await host.runtime.fork(operation === "fork" ? user : shared.nodeId, { position: operation === "fork" ? "before" : "at" });
      const catalog = await host.app.checkpoints();
      assert.equal(catalog.isError, false, JSON.stringify(catalog.details));
      const child = catalog.details as any;
      assert.notEqual(child.sessionId, source.sessionId);
      assert.equal(child.baseline.id, source.baseline.id);
      assert.deepEqual(child.checkpoints.map((record: any) => record.id), [shared.id]);
      assert.equal(child.current.snapshot.id, shared.id);
      assert.equal(host.app.manager.getLeafEntry()?.type, "custom");
      assert.equal(await readFile(notes, "utf8"), operation === "fork" ? "first checkpoint\n" : "manual edit\n");
      await writeFile(notes, "after native copy\n");
      await host.app.session.reload();
      const reopened = (await host.app.checkpoints()).details as any;
      assert.deepEqual(reopened.checkpoints, child.checkpoints);
      assert.equal(reopened.baseline.id, source.baseline.id);
      assert.equal(reopened.current.snapshot.id, shared.id);
      assert.equal(await readFile(notes, "utf8"), "after native copy\n");
    } finally { await host.runtime.dispose(); }
  });
}

for (const operation of ["fork", "clone"] as const) test(`a usage entry appended during ${operation} startup preserves inherited history`, async () => {
  const workspace = await fixture();
  const notes = join(workspace.cwd, "notes.txt");
  const addon = join(workspace.root, "startup-usage.ts");
  await writeFile(addon, `export default pi => pi.on("session_start", event => {
    if (event.reason === "fork") pi.appendUsage({
      kind: "subagent", provider: "fixture", model: "fixture",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  });`);
  const host = await loadRuntime(workspace, undefined, { leadingExtensions: [addon] });
  try {
    await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await writeFile(notes, "saved checkpoint\n");
    await host.app.session.prompt("Save the shared state.");
    const source = (await host.app.checkpoints()).details as any;
    const user = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
    await writeFile(notes, "manual edit\n");
    await host.runtime.fork(user, { position: operation === "fork" ? "before" : "at" });
    const result = await host.app.checkpoints();
    assert.equal(result.isError, false, JSON.stringify(result.details));
    const child = result.details as any;
    assert.equal(child.baseline.id, source.baseline.id);
    assert.equal(child.current.snapshot.id, source.checkpoints[0].id);
    assert.equal(host.app.manager.getLeafEntry()?.type, "usage");
    assert.equal(await readFile(notes, "utf8"), operation === "fork" ? "saved checkpoint\n" : "manual edit\n");
    assert.deepEqual(host.app.errors, []);
  } finally { await host.runtime.dispose(); }
});

for (const copy of ["ephemeral", "persisted", "legacy"] as const) for (const cleared of [false, true]) {
  test(`${copy} clone binds only the native label when startup repeats a ${cleared ? "cleared" : "copied"} source label`, async t => {
    // Label timestamps have only millisecond resolution; the copy must not
    // depend on distinct wall-clock readings for otherwise identical labels.
    if (copy === "persisted") t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const workspace = await fixture();
    const addon = join(workspace.root, "label-round.ts");
    await writeFile(addon, `export default pi => {
      pi.on("turn_end", (_, ctx) => pi.setLabel(ctx.sessionManager.getLeafId(), "saved round"));
      pi.on("session_start", (event, ctx) => {
        if (event.reason !== "fork") return;
        const message = ctx.sessionManager.getEntries().find(entry => entry.type === "message" && entry.message.role === "assistant");
        pi.setLabel(message.id, "saved round");
      });
    };`);
    let source!: SessionManager;
    let selected!: string;
    const host = await loadRuntime(workspace, copy === "ephemeral" ? SessionManager.inMemory(workspace.cwd) : undefined,
      { leadingExtensions: [addon] }, { beforeLoad: async child => {
        if (copy !== "legacy") return;
        const storage = join(workspace.agentDir, "tree-versioning");
        await writeLegacyReceipt(await receiptIn(storage), workspace.cwd, source, child, selected);
      } });
    try {
      source = host.app.manager;
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      const notes = join(workspace.cwd, "notes.txt");
      await writeFile(notes, "labeled checkpoint\n");
      await host.app.session.prompt("Label the settled round.");
      const checkpoint = ((await host.app.checkpoints()).details as any).checkpoints[0];
      selected = checkpoint.nodeId;
      const label = host.app.manager.getEntry(selected);
      assert.ok(label?.type === "label");
      if (cleared) host.app.manager.appendLabelChange(label.targetId, undefined);
      await host.runtime.fork(checkpoint.nodeId, { position: "at" });
      const nativeLanding = host.app.startupLeaf!;
      assert.equal(host.app.manager.getEntry(nativeLanding)?.type, cleared ? "message" : "label");
      assert.equal(host.app.manager.getLeafEntry()?.parentId, nativeLanding);
      await writeFile(notes, "child edit\n");
      await host.app.session.navigateTree(nativeLanding, { summarize: false });
      const catalog = (await host.app.checkpoints()).details as any;
      if (cleared) {
        assert.deepEqual(catalog.checkpoints, [], "A startup label cannot stand in for one omitted by the native copy");
        assert.equal(catalog.current.snapshot.kind, "baseline");
      } else {
        assert.equal(catalog.current.snapshot.id, checkpoint.id);
        assert.equal(catalog.current.snapshot.nodeId, nativeLanding);
      }
      assert.equal(await readFile(notes, "utf8"), cleared ? "committed\n" : "labeled checkpoint\n");
    } finally { await host.runtime.dispose(); }
  });
}

for (const tiedClock of [false, true]) {
  test(`a label added to an ephemeral child before extension loading cannot acquire an omitted checkpoint (tied clock: ${tiedClock})`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const workspace = await fixture();
    const host = await loadRuntime(workspace, SessionManager.inMemory(workspace.cwd), { extensionFactories: [pi => {
      pi.on("turn_end", (_, ctx) => pi.setLabel(ctx.sessionManager.getLeafId()!, "saved round"));
    }] }, { beforeLoad: async child => {
      if (!tiedClock) t.mock.timers.tick(1);
      child.appendLabelChange(child.getLeafId()!, "saved round");
    } });
    try {
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await host.app.session.prompt("Record a labeled checkpoint.");
      const record = ((await host.app.checkpoints()).details as any).checkpoints[0];
      const label = host.app.manager.getEntry(record.nodeId);
      assert.ok(label?.type === "label");
      host.app.manager.appendLabelChange(label.targetId, undefined);
      await host.runtime.fork(label.id, { position: "at" });
      const child = await host.app.checkpoints();
      if (tiedClock) assert.equal((child.details as any).code, "snapshot_unavailable");
      else {
        assert.equal(child.isError, false, JSON.stringify(child.details));
        assert.deepEqual((child.details as any).checkpoints, []);
      }
    } finally { await host.runtime.dispose(); }
  });
}

test("an unverified last-millisecond label change in an ephemeral fork never falls back to restoring the baseline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const workspace = await fixture();
  const host = await loadRuntime(workspace, SessionManager.inMemory(workspace.cwd), { extensionFactories: [pi => {
    pi.on("turn_end", (_, ctx) => pi.setLabel(ctx.sessionManager.getLeafId()!, "saved"));
    pi.on("session_shutdown", (event, ctx) => {
      if (event.reason !== "fork") return;
      const label = ctx.sessionManager.getEntries().find(entry => entry.type === "label")!;
      t.mock.timers.tick(1);
      pi.setLabel(label.targetId, label.label);
    });
  }] });
  try {
    const notes = join(workspace.cwd, "notes.txt");
    await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await writeFile(notes, "checkpoint\n");
    await host.app.session.prompt("Record a labeled checkpoint.");
    const checkpoint = ((await host.app.checkpoints()).details as any).checkpoints[0];
    host.app.manager.branch(checkpoint.nodeId);
    const selected = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
    await writeFile(notes, "keep manual edits\n");
    await host.runtime.fork(selected);
    const catalog = await host.app.checkpoints();
    assert.equal((catalog.details as any).code, "snapshot_unavailable");
    assert.equal(await readFile(notes, "utf8"), "keep manual edits\n");
  } finally { await host.runtime.dispose(); }
});

for (const change of ["cleared", "new"] as const) {
  test(`a ${change} label during source shutdown cannot change a persisted clone's copied checkpoint`, async () => {
    const workspace = await fixture();
    const addon = join(workspace.root, "shutdown-labels.ts");
    await writeFile(addon, `export default pi => {
      pi.on("turn_end", (_, ctx) => pi.setLabel(ctx.sessionManager.getLeafId(), "saved round"));
      pi.on("session_shutdown", (event, ctx) => {
        if (event.reason !== "fork") return;
        const saved = ctx.sessionManager.getEntries().find(entry => entry.type === "label");
        if (${JSON.stringify(change)} === "cleared") { pi.setLabel(saved.targetId, undefined); return; }
        const other = ctx.sessionManager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
        pi.setLabel(other.id, "not copied");
      });
    };`);
    const host = await loadRuntime(workspace, undefined, { leadingExtensions: [addon] });
    try {
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await host.app.session.prompt("Record the labeled checkpoint.");
      const checkpoint = ((await host.app.checkpoints()).details as any).checkpoints[0];
      await host.runtime.fork(checkpoint.nodeId, { position: "at" });
      const child = await host.app.checkpoints();
      assert.equal(child.isError, false, JSON.stringify(child.details));
      assert.equal((child.details as any).current.snapshot.id, checkpoint.id);
      assert.equal((child.details as any).current.snapshot.nodeId, host.app.startupLeaf);
    } finally { await host.runtime.dispose(); }
  });
}

for (const change of ["unchanged", "restated", "cleared", "cleared before copy", "ambiguous"] as const) {
  test(`conversation-free clone with ${change} source label and no flushed child session file`, async t => {
    if (change !== "cleared") t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const workspace = await fixture();
    const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
    manager.appendThinkingLevelChange("off");
    const target = manager.appendCustomEntry("bookmark-target", {});
    manager.appendMessage({ role: "user", content: "Conversation on another branch", timestamp: Date.now() });
    manager.branch(target);
    let anchor!: string;
    let copiedAnchor!: string;
    const addon = join(workspace.root, "bookmark-hooks.ts");
    await writeFile(addon, `export default pi => {
      pi.on("session_shutdown", event => {
        if (event.reason === "fork" && ["cleared", "ambiguous"].includes(${JSON.stringify(change)})) pi.setLabel(${JSON.stringify(target)}, undefined);
      });
      pi.on("session_start", event => { if (event.reason === "fork") pi.setLabel(${JSON.stringify(target)}, "anchor"); });
    };`);
    const host = await loadRuntime(workspace, manager, { leadingExtensions: [addon], beforeBind: () => {
      anchor = manager.appendLabelChange(target, "anchor");
    }, extensionFactories: [pi => {
      pi.on("session_before_fork", () => {
        if (change === "restated") { t.mock.timers.tick(1); pi.setLabel(target, "anchor"); }
      });
    }] }, { beforeBind: undefined, beforeLoad: async child => {
      copiedAnchor = child.getLeafId()!;
      if (change === "cleared before copy") {
        assert.equal(child.getEntries().some(entry => entry.type === "label"), false);
        child.appendLabelChange(target, "anchor");
      } else assert.equal(child.getEntry(copiedAnchor)?.type, "label");
      await assert.rejects(readFile(child.getSessionFile()!), { code: "ENOENT" });
    } });
    try {
      const source = (await host.app.checkpoints()).details as any;
      assert.equal(source.baseline.anchorId, anchor);
      if (change === "cleared before copy") manager.appendLabelChange(target, undefined);
      await host.runtime.fork(anchor, { position: "at" });
      const catalog = await host.app.checkpoints();
      if (change === "ambiguous") {
        assert.equal(catalog.isError, true, "A tied label timestamp is not proof of native copying");
        assert.ok(host.app.notices.some(notice => notice.type === "error"));
      } else {
        assert.equal(catalog.isError, false, JSON.stringify(catalog.details));
        const child = catalog.details as any;
        assert.equal(child.baseline.id, source.baseline.id);
        if (change === "cleared before copy") assert.equal(child.current.snapshot, null);
        else assert.equal(child.baseline.anchorId, copiedAnchor);
        assert.notEqual(host.app.manager.getLeafId(), copiedAnchor);
      }
    } finally { await host.runtime.dispose(); }
  });
}

test("a label cleared again by ephemeral child startup does not hide the copied checkpoint", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const workspace = await fixture();
  let target!: string;
  const host = await loadRuntime(workspace, SessionManager.inMemory(workspace.cwd), {}, { beforeLoad: async child => {
    child.appendLabelChange(target, undefined);
  } });
  try {
    await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await host.app.session.prompt("Save a checkpoint.");
    const record = ((await host.app.checkpoints()).details as any).checkpoints[0];
    target = record.nodeId;
    host.app.manager.appendLabelChange(target, "bookmark");
    const cleared = host.app.manager.appendLabelChange(target, undefined);
    await host.runtime.fork(cleared, { position: "at" });
    const child = await host.app.checkpoints();
    assert.equal(child.isError, false, JSON.stringify(child.details));
    assert.equal((child.details as any).current.snapshot.id, record.id);
  } finally { await host.runtime.dispose(); }
});

test("a clone outside a late baseline inherits it without binding irrelevant pre-activation labels", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const workspace = await fixture();
  const manager = SessionManager.inMemory(workspace.cwd);
  const target = manager.appendMessage({ role: "user", content: "Before activation", timestamp: Date.now() });
  const label = manager.appendLabelChange(target, "old");
  manager.appendMessage({ role: "user", content: "Baseline starts later", timestamp: Date.now() });
  const host = await loadRuntime(workspace, manager, { extensionFactories: [pi => {
    pi.on("session_shutdown", event => {
      if (event.reason === "fork") { t.mock.timers.tick(1); pi.setLabel(target, "old"); }
    });
  }] });
  try {
    const source = (await host.app.checkpoints()).details as any;
    assert.ok(source.baseline.anchorId !== null && source.baseline.anchorId !== label, JSON.stringify(source.baseline));
    await host.runtime.fork(label, { position: "at" });
    const catalog = await host.app.checkpoints();
    assert.equal(catalog.isError, false, JSON.stringify(host.app.notices));
    assert.equal((catalog.details as any).baseline.id, source.baseline.id);
    assert.equal((catalog.details as any).current.snapshot, null);
  } finally { await host.runtime.dispose(); }
});

test("folding an activation label onto an already excluded node cannot extend baseline coverage", async () => {
  const workspace = await fixture();
  const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
  const target = manager.appendMessage({ role: "user", content: "Old history", timestamp: Date.now() });
  manager.appendThinkingLevelChange("off");
  const anchor = manager.appendLabelChange(target, "activate here");
  const excluded = manager.appendCustomEntry("older-work", {});
  const user = manager.appendMessage({ role: "user", content: "Fork from older work", timestamp: Date.now() });
  manager.branch(anchor);
  const host = await loadRuntime(workspace, manager);
  try {
    const source = (await host.app.checkpoints()).details as any;
    assert.equal(source.baseline.anchorId, anchor);
    manager.appendLabelChange(target, undefined);
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "uncovered edit\n");
    await host.runtime.fork(user);
    const child = (await host.app.checkpoints()).details as any;
    assert.equal(child.baseline.id, source.baseline.id);
    assert.equal(child.current.nodeId, excluded);
    assert.equal(await readFile(notes, "utf8"), "uncovered edit\n");
    assert.equal(child.current.snapshot, null);
  } finally { await host.runtime.dispose(); }
});

test("recreated label order determines the earliest excluded node in a copied branch", async () => {
  const workspace = await fixture();
  const manager = SessionManager.inMemory(workspace.cwd);
  const user = manager.appendMessage({ role: "user", content: "First target", timestamp: Date.now() });
  const target = manager.appendThinkingLevelChange("off");
  manager.appendLabelChange(target, "second");
  const anchor = manager.appendCustomEntry("activate", {});
  manager.appendLabelChange(user, "first");
  const last = manager.appendLabelChange(target, "second");
  manager.branch(anchor);
  const host = await loadRuntime(workspace, manager);
  try {
    const source = (await host.app.checkpoints()).details as any;
    assert.equal(source.baseline.anchorId, anchor);
    await host.runtime.fork(last, { position: "at" });
    const labels = host.app.manager.getEntries().filter(entry => entry.type === "label");
    assert.deepEqual(labels.map(entry => entry.label), ["second", "first"]);
    await host.app.session.navigateTree(labels[0].id, { summarize: false });
    assert.equal(((await host.app.checkpoints()).details as any).current.snapshot, null);
    await host.app.session.navigateTree(labels[1].id, { summarize: false });
    const forkPoint = host.app.manager.appendMessage({ role: "user", content: "Fork before this", timestamp: Date.now() });
    host.app.manager.appendLabelChange(labels[0].targetId, undefined);
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "not covered in the grandchild\n");
    await host.runtime.fork(forkPoint);
    assert.equal(await readFile(notes, "utf8"), "not covered in the grandchild\n");
    assert.equal(((await host.app.checkpoints()).details as any).current.snapshot, null);
  } finally { await host.runtime.dispose(); }
});

test("when successive source labels have the same text, the recreated node represents the resolved label", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const workspace = await fixture();
  const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
  const target = manager.appendMessage({ role: "user", content: "Before activation", timestamp: Date.now() });
  manager.appendThinkingLevelChange("off");
  manager.appendLabelChange(target, "bookmark");
  t.mock.timers.tick(1);
  const anchor = manager.appendLabelChange(target, "bookmark");
  const host = await loadRuntime(workspace, manager);
  try {
    const source = (await host.app.checkpoints()).details as any;
    assert.equal(source.baseline.anchorId, anchor);
    await host.runtime.fork(anchor, { position: "at" });
    const child = await host.app.checkpoints();
    assert.equal(child.isError, false, JSON.stringify(child.details));
    assert.equal((child.details as any).current.snapshot.id, source.baseline.id);
    assert.equal((child.details as any).baseline.anchorId, host.app.manager.getLeafId());
  } finally { await host.runtime.dispose(); }
});

test("a recreated activation label remains covered when Pi moves an excluded label before it", async () => {
  const workspace = await fixture();
  const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
  const user = manager.appendMessage({ role: "user", content: "Old history", timestamp: Date.now() });
  const target = manager.appendThinkingLevelChange("off");
  manager.appendLabelChange(target, "second");
  const anchor = manager.appendLabelChange(user, "activate");
  const excluded = manager.appendLabelChange(target, "second");
  manager.branch(anchor);
  const host = await loadRuntime(workspace, manager, { confirm: async () => true });
  try {
    await host.runtime.fork(excluded, { position: "at" });
    const labels = host.app.manager.getEntries().filter(entry => entry.type === "label");
    assert.deepEqual(labels.map(entry => entry.label), ["second", "activate"]);
    await host.app.session.navigateTree(labels[0].id, { summarize: false });
    assert.equal(((await host.app.checkpoints()).details as any).current.snapshot, null);
    await host.app.session.navigateTree(labels[1].id, { summarize: false });
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "manual edit\n");
    await host.app.session.prompt("/tree-versioning-restore here");
    assert.equal(await readFile(notes, "utf8"), "committed\n");
  } finally { await host.runtime.dispose(); }
});

test("overlapping clone candidates agree when one only adds a redundant pre-activation descendant", async () => {
  const workspace = await fixture();
  const manager = SessionManager.inMemory(workspace.cwd);
  manager.appendMessage({ role: "user", content: "Existing conversation", timestamp: Date.now() });
  manager.appendThinkingLevelChange("off");
  const anchor = manager.appendCustomEntry("activation", {});
  const excluded = manager.appendCustomEntry("existing-descendant", {});
  const label = manager.appendLabelChange(excluded, "old branch");
  manager.branch(anchor);
  let cancel = true;
  const host = await loadRuntime(workspace, manager, { extensionFactories: [pi => {
    pi.on("session_before_fork", () => cancel ? { cancel: true } : undefined);
  }] });
  try {
    const source = (await host.app.checkpoints()).details as any;
    assert.equal(source.baseline.anchorId, anchor);
    assert.ok((await host.runtime.fork(excluded, { position: "at" })).cancelled);
    cancel = false;
    await host.runtime.fork(label, { position: "at" });
    const catalog = await host.app.checkpoints();
    assert.equal(catalog.isError, false, JSON.stringify(catalog.details));
    assert.equal((catalog.details as any).baseline.id, source.baseline.id);
    assert.equal((catalog.details as any).current.snapshot, null);
    await host.app.session.navigateTree(anchor, { summarize: false });
    assert.equal(((await host.app.checkpoints()).details as any).current.snapshot.id, source.baseline.id);
  } finally { await host.runtime.dispose(); }
});

test("the durable fork handoff contains no conversation or custom entry bodies, even before child startup", async () => {
  const workspace = await fixture();
  const selected = "selected-message-only-in-session";
  const abandoned = "abandoned-message-only-in-session";
  const custom = "private-custom-payload-only-in-session";
  const patch = "+line present only in the saved patch";
  const seen = new Set<string>();
  const inspect = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await inspect(path);
      else if (entry.isFile()) {
        const data = await readFile(path);
        for (const body of [selected, abandoned, custom, patch]) if (data.includes(body)) seen.add(body);
      }
    }
  };
  const host = await loadRuntime(workspace, undefined, {}, { beforeLoad: async () => inspect(join(workspace.agentDir, "tree-versioning")) });
  try {
    await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await writeFile(join(workspace.cwd, "notes.txt"), patch.slice(1) + "\n");
    await host.app.session.prompt(selected);
    const first = host.app.manager.appendCustomEntry("private-entry", { body: custom });
    await host.app.session.prompt(abandoned);
    await host.runtime.fork(first, { position: "at" });
    assert.equal((await host.app.checkpoints()).isError, false);
    assert.deepEqual([...seen], [], "Session bodies belong in Pi's native copy, not in extension handoffs");
  } finally { await host.runtime.dispose(); }
});

for (const receipt of ["legacy", "damaged", "wrong-source", "wrong-prefix", "longer-copy"] as const) {
  test(`native copy with a ${receipt} receipt validates the source and exact copied prefix across reload`, async () => {
    const workspace = await fixture();
    const notes = join(workspace.cwd, "notes.txt");
    const storage = join(workspace.agentDir, "tree-versioning");
    let oldSource!: SessionManager;
    let expected: string;
    const host = await loadRuntime(workspace, undefined, {}, { beforeLoad: async child => {
      const path = await receiptIn(storage);
      if (receipt === "damaged") {
        // Corrupting a clone receipt must not turn it into a destructive fork.
        const data = JSON.parse(await readFile(path, "utf8"));
        await writeFile(path, JSON.stringify({ ...data, position: "before" }));
        return;
      }
      // Inject the previous release's durable format using the native source tree.
      await writeLegacyReceipt(path, workspace.cwd, oldSource, child, expected,
        receipt === "wrong-source" ? "another-session.jsonl" : oldSource.getSessionFile());
    } });
    try {
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await host.app.session.prompt("Save the common ancestor.");
      const catalog = (await host.app.checkpoints()).details as any;
      oldSource = host.app.manager;
      const shared = oldSource.getLeafId()!;
      const sibling = oldSource.appendCustomEntry("other-addon", { branch: "sibling" });
      oldSource.branch(shared);
      const copied = oldSource.appendCustomEntry("other-addon", { branch: "copied" });
      expected = receipt === "wrong-prefix" ? sibling : receipt === "longer-copy" ? shared : copied;
      await writeFile(notes, "keep manual edits\n");
      await host.runtime.fork(copied, { position: "at" });
      for (const reload of [false, true]) {
        if (reload) await host.app.session.reload();
        const child = await host.app.checkpoints();
        if (receipt === "legacy") {
          assert.equal(child.isError, false, JSON.stringify(child.details));
          assert.equal((child.details as any).baseline.id, catalog.baseline.id);
          assert.equal((child.details as any).current.snapshot.id, catalog.checkpoints[0].id);
        } else {
          assert.equal(child.isError, true, "A mismatched receipt must not become usable on reload");
        }
        assert.equal(await readFile(notes, "utf8"), "keep manual edits\n");
      }
    } finally { await host.runtime.dispose(); }
  });
}

test("a child that already continued the conversation still owns the copied history without a late automatic restore", async () => {
  const workspace = await fixture();
  const notes = join(workspace.cwd, "notes.txt");
  const host = await loadRuntime(workspace, undefined, {}, { beforeLoad: async child => {
    child.appendMessage({ role: "user", content: "Continue here", timestamp: Date.now() });
  } });
  try {
    await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await host.app.session.prompt("Save shared history.");
    const source = (await host.app.checkpoints()).details as any;
    const selected = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
    await writeFile(notes, "work on the child\n");
    await host.runtime.fork(selected);
    const catalog = await host.app.checkpoints();
    assert.equal(catalog.isError, false, JSON.stringify(catalog.details));
    assert.equal((catalog.details as any).current.snapshot.id, source.checkpoints[0].id);
    assert.equal((catalog.details as any).baseline.id, source.baseline.id);
    assert.equal(await readFile(notes, "utf8"), "work on the child\n");
  } finally { await host.runtime.dispose(); }
});

for (const activity of ["new round", "navigation away and back", "appended message"] as const) {
  test(`a fork inherits history without restoring over ${activity} during the copy`, async t => {
    const workspace = await fixture();
    const notes = join(workspace.cwd, "notes.txt");
    let checkpoint: { id: string; nodeId: string };
    let finished = false;
    let session!: AgentSession;
    beforeInheritancePublication(t, workspace, async () => {
      const manager = session.sessionManager;
      if (activity === "new round") {
        await useModel({ session, modelRuntime: session.modelRuntime }, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
        await session.prompt("Continue on the child.");
        await session.waitForIdle();
      } else if (activity === "navigation away and back") {
        const landing = manager.getLeafId()!;
        assert.notEqual(landing, checkpoint.nodeId);
        await session.navigateTree(checkpoint.nodeId, { summarize: false });
        await session.navigateTree(landing, { summarize: false });
        assert.equal(manager.getLeafId(), landing);
      } else {
        manager.appendMessage({ role: "user", content: "New child message.", timestamp: Date.now() });
      }
      assert.equal(session.isIdle, true);
      await writeFile(notes, "keep the child's edit\n");
      finished = true;
    });
    const host = await loadRuntime(workspace, undefined, {}, { beforeBind: child => { session = child; } });
    try {
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await host.app.session.prompt("Save shared history.");
      const source = (await host.app.checkpoints()).details as any;
      checkpoint = source.checkpoints[0];
      const selected = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
      await host.runtime.fork(selected);
      assert.ok(finished, "The child must already be idle when inheritance resumes");
      const catalog = await host.app.checkpoints();
      assert.equal(catalog.isError, false, JSON.stringify(catalog.details));
      assert.equal((catalog.details as any).baseline.id, source.baseline.id);
      assert.deepEqual((catalog.details as any).checkpoints.map((record: any) => record.id), [checkpoint.id]);
      assert.equal(await readFile(notes, "utf8"), "keep the child's edit\n");
    } finally { await host.runtime.dispose(); }
  });
}

for (const restoredBeforeStart of [true, false]) test(`an inherited session keeps its baseline across source shutdown storage loss (restored before startup: ${restoredBeforeStart})`, async () => {
  const workspace = await fixture();
  const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
  const first = manager.appendMessage({ role: "user", content: "Before activation", timestamp: Date.now() });
  manager.appendThinkingLevelChange("off");
  const storage = join(workspace.agentDir, "tree-versioning"), offline = join(workspace.root, "offline");
  const addon = join(workspace.root, "offline-shutdown.ts");
  await writeFile(addon, `import { rename } from "node:fs/promises";
    export default pi => pi.on("session_shutdown", async (event, ctx) => {
      if (event.reason === "fork" && !ctx.sessionManager.getEntries().some(e => e.type === "custom" && e.customType === "tree-versioning.baseline")) {
        await rename(${JSON.stringify(storage)}, ${JSON.stringify(offline)});
      }
    });`);
  let secondCopy = false;
  const host = await loadRuntime(workspace, manager, { leadingExtensions: [addon] }, { beforeLoad: async () => {
    if (secondCopy && restoredBeforeStart) await rename(offline, storage);
  } });
  try {
    const source = (await host.app.checkpoints()).details as any;
    await host.runtime.fork(first, { position: "at" });
    assert.equal(((await host.app.checkpoints()).details as any).baseline.id, source.baseline.id);
    secondCopy = true;
    const parent = host.app;
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "not a new baseline\n");
    await host.runtime.fork(first, { position: "at" });
    if (!restoredBeforeStart) {
      assert.equal((await host.app.checkpoints()).isError, true);
      await rename(storage, join(workspace.root, "underlying-directory"));
      await rename(offline, storage);
      await host.app.session.reload();
    }
    assert.equal(parent.notices.some(notice => notice.type === "error" && /no files were restored/.test(notice.message)), false);
    const grandchild = await host.app.checkpoints();
    assert.equal(grandchild.isError, false, JSON.stringify(grandchild.details));
    assert.equal((grandchild.details as any).baseline.id, source.baseline.id);
    assert.equal((grandchild.details as any).current.snapshot, null);
    assert.equal(await readFile(notes, "utf8"), "not a new baseline\n");
  } finally { await host.runtime.dispose(); }
});

test("an empty native copy does not acquire a fresh baseline if the source and the child both start the handoff without storage", async () => {
  const workspace = await fixture();
  const storage = join(workspace.agentDir, "tree-versioning");
  const offline = join(workspace.root, "offline");
  const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
  const first = manager.appendMessage({ role: "user", content: "Before activation", timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: "Activate here", timestamp: Date.now() });
  const host = await loadRuntime(workspace, manager);
  try {
    const source = (await host.app.checkpoints()).details as any;
    await writeFile(join(workspace.cwd, "notes.txt"), "not a baseline\n");
    await rename(storage, offline);
    await writeFile(storage, "mount obstruction");
    await host.runtime.fork(first);
    assert.equal((await host.app.checkpoints()).isError, true);
    await rm(storage);
    await rename(offline, storage);
    await host.app.session.reload();
    const child = await host.app.checkpoints();
    assert.ok(child.isError || (child.details as any).baseline.id === source.baseline.id);
    assert.equal((await host.app.diff()).isError, true);
    assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"), "not a baseline\n");
  } finally { await host.runtime.dispose(); }
});

for (const persistent of [true, false]) {
  test(`${persistent ? "persisted" : "ephemeral"} reload recovers temporarily unavailable source snapshots without restoring files`, async () => {
    const workspace = await fixture();
    const notes = join(workspace.cwd, "notes.txt");
    let sourceDir: string;
    const offline = join(workspace.root, "offline-source");
    const host = await loadRuntime(workspace, persistent ? undefined : SessionManager.inMemory(workspace.cwd), {}, {
      beforeLoad: async () => rename(sourceDir, offline),
    });
    try {
      await useModel(host.app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await writeFile(notes, "inherited\n");
      await host.app.session.prompt("Save a checkpoint.");
      const source = (await host.app.checkpoints()).details as any;
      sourceDir = join(workspace.agentDir, "tree-versioning", source.sessionId);
      const selected = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
      await writeFile(notes, "never restore on retry\n");
      await host.runtime.fork(selected);
      assert.equal((await host.app.checkpoints()).isError, true);
      assert.equal(await readFile(notes, "utf8"), "never restore on retry\n");
      await rename(offline, sourceDir);
      await host.app.session.reload();
      const recovered = await host.app.checkpoints();
      assert.equal(recovered.isError, false, JSON.stringify(recovered.details));
      assert.equal((recovered.details as any).baseline.id, source.baseline.id);
      assert.equal((recovered.details as any).current.snapshot.id, source.checkpoints[0].id);
      assert.equal(await readFile(notes, "utf8"), "never restore on retry\n");
    } finally { await host.runtime.dispose(); }
  });
}
