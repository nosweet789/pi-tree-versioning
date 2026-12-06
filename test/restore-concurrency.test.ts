import assert from "node:assert/strict";
import { SessionManager, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { dispose, fixture, gate as createGate, load, type Fixture } from "./harness.ts";
import { assistant, responseStream, useModel } from "./agent-fixture.ts";
import { pauseGitScan } from "./git-gate.ts";
import { loadRuntime } from "./runtime-fixture.ts";

async function pausePreferenceWrites(workspace: Fixture) {
  const held = createGate(), locked = createGate();
  const finished = withFileMutationQueue(join(workspace.agentDir, "tree-versioning", "preferences.json"), async () => {
    locked.open();
    await held.promise;
  });
  await Promise.race([locked.promise, finished]);
  return { release: held.open, finished };
}

for (const action of ["rename", "usage", "reload", "new-round"] as const) {
  test(`a pending restore handles ${action} without overwriting newer work`, { timeout: 15000 }, async () => {
    const workspace = await fixture();
    const app = await load(workspace);
    let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined;
    let navigation: Promise<unknown> | undefined;
    try {
      await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await app.session.prompt("Record a target.");
      const target = ((await app.checkpoints()).details as any).checkpoints[0];
      await writeFile(join(workspace.cwd, "notes.txt"), "manual edit\n");
      gate = await pauseGitScan(workspace);
      navigation = app.session.navigateTree(target.nodeId, { summarize: false });
      await gate.wait();
      if (action === "rename") app.session.setSessionName("Renamed while restoring");
      else if (action === "usage") app.manager.appendUsage("subagent", "fixture", "fixture", assistant({ content: [] }).usage);
      else if (action === "reload") await app.session.reload();
      else {
        await writeFile(join(workspace.cwd, "notes.txt"), "newer round\n");
        await app.session.prompt("Continue at the navigation destination.");
      }
      const leaf = app.manager.getLeafId();
      await gate.release();
      await navigation;
      assert.equal(app.manager.getLeafId(), leaf);
      assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"),
        action === "rename" || action === "usage" ? "committed\n" : action === "reload" ? "manual edit\n" : "newer round\n");
      assert.deepEqual(app.errors, []);
    } finally {
      await gate?.release();
      await navigation;
      dispose(app.session);
    }
  });
}

test("a usage entry appended before the tree notification does not block restoration", async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "record-usage.ts");
  await writeFile(addon, `export default pi => pi.on("session_tree", () => pi.appendUsage({
    kind: "subagent", provider: "fixture", model: "fixture",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }));`);
  const app = await load(workspace, undefined, { leadingExtensions: [addon] });
  const notes = join(workspace.cwd, "notes.txt");
  try {
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await writeFile(notes, "saved target\n");
    await app.session.prompt("Save the target.");
    const target = ((await app.checkpoints()).details as any).checkpoints[0];
    await app.session.prompt("Continue the branch.");
    await writeFile(notes, "manual edit\n");
    await app.session.navigateTree(target.nodeId, { summarize: false });
    assert.equal(app.manager.getLeafEntry()?.type, "usage");
    assert.equal(await readFile(notes, "utf8"), "saved target\n");
    assert.deepEqual(app.errors, []);
  } finally { dispose(app.session); }
});

test("a pending restore cannot follow an existing usage entry onto a different branch", { timeout: 15000 }, async () => {
  const workspace = await fixture();
  const app = await load(workspace);
  let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined;
  let navigation: Promise<unknown> | undefined;
  const notes = join(workspace.cwd, "notes.txt");
  try {
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Save a target.");
    const target = ((await app.checkpoints()).details as any).checkpoints[0].nodeId;
    await app.session.prompt("Continue elsewhere.");
    const origin = app.manager.getLeafId()!;
    app.manager.branch(target);
    const existing = app.manager.appendUsage("subagent", "fixture", "fixture", assistant({ content: [] }).usage);
    app.manager.branch(origin);
    await writeFile(notes, "manual edit\n");
    gate = await pauseGitScan(workspace);
    navigation = app.session.navigateTree(target, { summarize: false });
    await gate.wait();
    app.manager.branch(existing.id);
    await gate.release();
    await navigation;
    assert.equal(await readFile(notes, "utf8"), "manual edit\n");
  } finally { await gate?.release(); await navigation; dispose(app.session); }
});

for (const delayFirstEvent of [false, true]) for (const second of ["cancelled", "same landing"] as const) {
  test(`a ${second} second tree operation preserves the first restore (delayed notification: ${delayFirstEvent})`, { timeout: 15000 }, async () => {
    const workspace = await fixture();
    const addon = join(workspace.root, "hold-first-notification.ts");
    await writeFile(addon, `export default pi => pi.on("session_tree", async event => {
      if (event.newLeafId !== event.oldLeafId) await new Promise(resolve => pi.events.emit("test:landed", resolve));
    });`);
    const firstLanded = createGate(), secondEntered = createGate();
    const releaseFirst = createGate(), releaseSecond = createGate();
    let navigatingAgain = false;
    const app = await load(workspace, undefined, {
      leadingExtensions: delayFirstEvent ? [addon] : [],
      extensionFactories: [pi => {
        pi.events.on("test:landed", resume => { firstLanded.open(); void releaseFirst.promise.then(resume as () => void); });
        pi.on("session_before_tree", async () => {
          if (!navigatingAgain) return;
          secondEntered.open();
          if (delayFirstEvent) await releaseSecond.promise;
          return { cancel: second === "cancelled" };
        });
      }],
    });
    let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined;
    let first: Promise<unknown> | undefined, next: Promise<{ cancelled: boolean }> | undefined;
    try {
      const landing = app.manager.getLeafId();
      const user = app.manager.appendMessage({ role: "user", content: "Select this message", timestamp: Date.now() });
      app.manager.appendCustomEntry("child-state", {});
      const notes = join(workspace.cwd, "notes.txt");
      await writeFile(notes, "unsaved edit\n");
      gate = await pauseGitScan(workspace);
      first = app.session.navigateTree(user, { summarize: false });
      if (delayFirstEvent) await firstLanded.promise;
      else await gate.wait();
      assert.equal(app.manager.getLeafId(), landing);
      navigatingAgain = true;
      next = app.session.navigateTree(user, { summarize: false });
      await secondEntered.promise;
      releaseFirst.open();
      // Complete the second operation before the first restore's final write
      // check, whether that restore begins scanning or has already returned.
      if (delayFirstEvent) await Promise.race([first, gate.wait()]);
      releaseSecond.open();
      assert.equal((await next).cancelled, second === "cancelled");
      assert.equal(app.manager.getLeafId(), landing);
      await gate.release();
      await first;
      assert.equal(await readFile(notes, "utf8"), "committed\n");
    } finally {
      releaseFirst.open(); releaseSecond.open();
      await gate?.release(); await next; await first; dispose(app.session);
    }
  });
}

test("restoration is suspended while a switch command is waiting to persist", async () => {
  const workspace = await fixture();
  const app = await load(workspace);
  let gate: Awaited<ReturnType<typeof pausePreferenceWrites>> | undefined;
  let command: Promise<unknown> | undefined;
  try {
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Record a target.");
    const target = ((await app.checkpoints()).details as any).checkpoints[0];
    await app.session.prompt("/tree-versioning-restore on");
    await writeFile(join(workspace.cwd, "notes.txt"), "manual edit\n");
    gate = await pausePreferenceWrites(workspace);
    command = app.session.prompt("/tree-versioning-restore off");
    assert.deepEqual((await app.query("tree_versioning_status")).structuredContent, { restoreEnabled: false });
    await app.session.navigateTree(target.nodeId, { summarize: false });
    assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"), "manual edit\n");
    gate.release();
    await command;
    assert.deepEqual((await app.query("tree_versioning_status")).structuredContent, { restoreEnabled: false });
  } finally {
    gate?.release();
    await gate?.finished;
    await command;
    dispose(app.session);
  }
});

for (const pendingScan of [false, true]) test(`a cancelled source navigation after a settled round cannot revoke an otherwise current fork (older scan pending: ${pendingScan})`, async () => {
  const workspace = await fixture();
  let cancelAttempt = false;
  let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined, first: Promise<unknown> | undefined;
  let navigate!: () => Promise<void>;
  const host = await loadRuntime(workspace, undefined, { extensionFactories: [pi => {
    pi.on("session_before_fork", async () => { cancelAttempt = true; await navigate(); });
    pi.on("session_before_tree", () => cancelAttempt ? { cancel: true } : undefined);
  }] });
  try {
    const app = host.app;
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Record an earlier target.");
    const earlier = ((await app.checkpoints()).details as any).checkpoints[0];
    if (pendingScan) gate = await pauseGitScan(workspace);
    first = app.session.navigateTree(earlier.nodeId, { summarize: false });
    if (gate) await gate.wait(); else await first;
    navigate = async () => { assert.ok((await app.session.navigateTree(earlier.nodeId, { summarize: false })).cancelled); };
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "latest checkpoint\n");
    await app.session.prompt("Record a newer target.");
    const selected = app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
    await writeFile(notes, "manual edit\n");
    await host.runtime.fork(selected);
    assert.equal(await readFile(notes, "utf8"), "latest checkpoint\n");
  } finally { await gate?.release(); await first; await host.runtime.dispose(); }
});

test("enabling restoration in an earlier child startup hook does not authorize the fork retroactively", async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "startup-choice.ts");
  await writeFile(addon, `export default pi => pi.on("session_start", async event => {
    if (event.reason !== "fork") return;
    pi.appendEntry("startup-choice", {});
    await new Promise((resolve, reject) => pi.events.emit("test:enable", { resolve, reject }));
  });`);
  let enable!: () => Promise<void>;
  const host = await loadRuntime(workspace, undefined, { leadingExtensions: [addon], extensionFactories: [pi => {
    pi.events.on("test:enable", (reply: any) => { void enable().then(reply.resolve, reply.reject); });
  }] }, { beforeBind: session => { enable = () => session.prompt("/tree-versioning-restore on"); } });
  try {
    await host.app.session.prompt("/tree-versioning-restore off");
    const source = (await host.app.checkpoints()).details as any;
    const user = host.app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "manual edit\n");
    await host.runtime.fork(user);
    assert.equal(((await host.app.checkpoints()).details as any).baseline.id, source.baseline.id);
    assert.deepEqual((await host.app.query("tree_versioning_status")).structuredContent, { restoreEnabled: true });
    assert.equal(await readFile(notes, "utf8"), "manual edit\n");
  } finally { await host.runtime.dispose(); }
});

for (const persistent of [true, false]) for (const laterFork of ["none", "cancelled", "invalid"] as const) {
  test(`${persistent ? "persisted" : "ephemeral"} fork cannot regain a restore revoked after the source hands off (later fork: ${laterFork})`, async () => {
    const workspace = await fixture();
    let switchTwice!: () => Promise<void>;
    let handedOff = false;
    const host = await loadRuntime(workspace, persistent ? undefined : SessionManager.inMemory(workspace.cwd), {
      extensionFactories: [pi => {
        pi.on("session_before_fork", () => handedOff && laterFork === "cancelled" ? { cancel: true } : undefined);
        pi.on("session_shutdown", async event => { if (event.reason === "fork") { handedOff = true; await switchTwice(); } });
      }],
    });
    try {
      const app = host.app;
      switchTwice = async () => {
        if (laterFork === "invalid") await assert.rejects(host.runtime.fork("no-such-entry"), /Invalid entry/);
        if (laterFork === "cancelled") assert.ok((await host.runtime.fork(user)).cancelled);
        await app.session.prompt("/tree-versioning-restore off");
        assert.deepEqual((await app.query("tree_versioning_status")).structuredContent, { restoreEnabled: false });
        await app.session.prompt("/tree-versioning-restore on");
      };
      const source = (await app.checkpoints()).details as any;
      const user = app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
      const notes = join(workspace.cwd, "notes.txt");
      await writeFile(notes, "preserve across switches\n");
      await host.runtime.fork(user);
      assert.deepEqual((await host.app.query("tree_versioning_status")).structuredContent, { restoreEnabled: true });
      assert.equal(((await host.app.checkpoints()).details as any).baseline.id, source.baseline.id);
      assert.equal(await readFile(notes, "utf8"), "preserve across switches\n");
    } finally { await host.runtime.dispose(); }
  });
}

for (const releaseAt of ["before source shutdown", "after source shutdown", "enable after landing"] as const) test(`a delayed tree notification cannot acquire or revoke permission retroactively: ${releaseAt}`, async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "delayed-tree.ts");
  await writeFile(addon, `export default pi => {
    pi.on("session_tree", () => new Promise(resume => pi.events.emit("test:hold-tree", resume)));
    pi.on("session_shutdown", event => {
      if (event.reason === "fork" && ${JSON.stringify(releaseAt)} === "before source shutdown") {
        return new Promise(resume => pi.events.emit("test:release-before", resume));
      }
    });
  };`);
  const landed = createGate(), release = createGate();
  let first: Promise<unknown> | undefined;
  const host = await loadRuntime(workspace, undefined, { leadingExtensions: [addon], extensionFactories: [pi => {
    pi.events.on("test:hold-tree", resume => { landed.open(); void release.promise.then(resume as () => void); });
    pi.events.on("test:release-before", resume => { release.open(); void first!.then(resume as () => void); });
    pi.on("session_shutdown", async event => {
      if (event.reason === "fork" && releaseAt === "after source shutdown") { release.open(); await first; }
    });
  }] });
  try {
    const app = host.app, notes = join(workspace.cwd, "notes.txt");
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Save the earlier round.");
    const earlier = ((await app.checkpoints()).details as any).checkpoints[0];
    await writeFile(notes, "fork target\n");
    await app.session.prompt("Save the fork target.");
    const user = app.manager.appendMessage({ role: "user", content: "Fork here", timestamp: Date.now() });
    if (releaseAt === "enable after landing") await app.session.prompt("/tree-versioning-restore off");
    first = app.session.navigateTree(earlier.nodeId, { summarize: false });
    await landed.promise;
    await writeFile(notes, "manual edit\n");
    if (releaseAt === "enable after landing") {
      await app.session.prompt("/tree-versioning-restore on");
      release.open(); await first;
      assert.equal(await readFile(notes, "utf8"), "manual edit\n");
    } else {
      await host.runtime.fork(user);
      assert.equal(await readFile(notes, "utf8"), "fork target\n");
    }
  } finally { release.open(); await first; await host.runtime.dispose(); }
});

test("a pending restore cannot treat navigation to an old label as freshly appended metadata", async () => {
  const workspace = await fixture();
  const manager = SessionManager.create(workspace.cwd, join(workspace.root, "sessions"));
  manager.appendMessage({ role: "user", content: "Old history", timestamp: Date.now() });
  const anchor = manager.appendThinkingLevelChange("off");
  const label = manager.appendLabelChange(anchor, "already here");
  manager.branch(anchor);
  const addon = join(workspace.root, "hold-label.ts");
  await writeFile(addon, `export default pi => pi.on("session_tree", event => {
    if (event.newLeafId === ${JSON.stringify(label)}) return new Promise(resume => pi.events.emit("test:hold-label", resume));
  });`);
  const held = createGate(), release = createGate();
  const app = await load(workspace, manager, { leadingExtensions: [addon], extensionFactories: [pi => {
    pi.events.on("test:hold-label", resume => { held.open(); void release.promise.then(resume as () => void); });
  }] });
  let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined, first: Promise<unknown> | undefined, next: Promise<unknown> | undefined;
  try {
    assert.equal(((await app.checkpoints()).details as any).baseline.anchorId, anchor);
    gate = await pauseGitScan(workspace);
    first = app.session.navigateTree(anchor, { summarize: false });
    await gate.wait();
    next = app.session.navigateTree(label, { summarize: false });
    await held.promise;
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "uncovered edit\n");
    await gate.release(); await first;
    assert.equal(await readFile(notes, "utf8"), "uncovered edit\n");
    release.open(); await next;
    assert.match(app.notices.at(-1)!.message, /No usable file history/);
  } finally { await gate?.release(); release.open(); await first; await next; dispose(app.session); }
});

for (const scenario of ["cancelled attempt", "later movement", "later notification delayed", "no movement"] as const) test(`a delayed tree notification cannot consume a different request's authorization: ${scenario}`, async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "hold-one-tree.ts");
  await writeFile(addon, `export default pi => {
    let count = 0;
    pi.on("session_tree", () => {
      count++;
      if (count === 1) return new Promise(resume => pi.events.emit("test:tree", resume));
      if (count === 3 && ${JSON.stringify(scenario)} === "later notification delayed") {
        return new Promise(resume => pi.events.emit("test:later", resume));
      }
    });
  };`);
  const held = createGate(), release = createGate(), heldLater = createGate(), releaseLater = createGate();
  let first: Promise<unknown> | undefined, later: Promise<unknown> | undefined, cancel = false, releaseNoop = false;
  const app = await load(workspace, undefined, { leadingExtensions: [addon], extensionFactories: [pi => {
    pi.events.on("test:tree", resume => { held.open(); void release.promise.then(resume as () => void); });
    pi.events.on("test:later", resume => { heldLater.open(); void releaseLater.promise.then(resume as () => void); });
    pi.on("session_before_tree", async () => {
      if (releaseNoop) { release.open(); await first; }
      if (cancel) return { cancel: true };
    });
  }] });
  try {
    const destination = app.manager.getLeafId()!;
    const origin = app.manager.appendLabelChange(destination, "origin");
    const user = app.manager.appendMessage({ role: "user", content: "No movement", timestamp: Date.now() });
    app.manager.branch(origin);
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "manual edit\n");
    if (scenario !== "no movement") {
      await app.session.prompt("/tree-versioning-restore off");
      first = app.session.navigateTree(destination, { summarize: false });
      await held.promise;
      await app.session.navigateTree(origin, { summarize: false });
      await app.session.prompt("/tree-versioning-restore on");
      cancel = true;
      assert.ok((await app.session.navigateTree(destination, { summarize: false })).cancelled);
      if (scenario === "later movement" || scenario === "later notification delayed") {
        cancel = false;
        app.session.setSessionName("A new origin");
        later = app.session.navigateTree(destination, { summarize: false });
        if (scenario === "later notification delayed") {
          await heldLater.promise;
          release.open(); await first;
          assert.equal(await readFile(notes, "utf8"), "manual edit\n", "Only the later move may restore");
        }
        releaseLater.open(); await later;
        assert.equal(await readFile(notes, "utf8"), "committed\n");
        await writeFile(notes, "manual edit\n");
      }
    } else {
      first = app.session.navigateTree(user, { summarize: false });
      await held.promise;
      releaseNoop = true;
      await app.session.navigateTree(destination, { summarize: false });
    }
    release.open();
    await first;
    assert.equal(await readFile(notes, "utf8"), scenario === "no movement" ? "committed\n" : "manual edit\n");
  } finally { release.open(); releaseLater.open(); await first; await later; dispose(app.session); }
});

for (const when of ["preparation", "notification"] as const) test(`summary navigation restores across a session rename during ${when}`, async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "rename-tree.ts");
  await writeFile(addon, `export default pi => {
    pi.on("session_before_tree", () => {
      if (${JSON.stringify(when)} === "preparation") pi.setSessionName("New name");
      return { summary: { summary: "Abandoned branch" } };
    });
    pi.on("session_tree", () => { if (${JSON.stringify(when)} === "notification") pi.setSessionName("New name"); });
  };`);
  const app = await load(workspace, undefined, { leadingExtensions: [addon] });
  try {
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Save the target.");
    const target = ((await app.checkpoints()).details as any).checkpoints[0].nodeId;
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "abandoned edit\n");
    await app.session.prompt("Save the branch to abandon.");
    await app.session.navigateTree(target, { summarize: true });
    assert.equal(await readFile(notes, "utf8"), "committed\n");
  } finally { dispose(app.session); }
});

test("a superseded direct notification cannot consume the request for a new summary at the same target", async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "hold-direct-and-summary.ts");
  await writeFile(addon, `export default pi => {
    let moves = 0;
    pi.on("session_before_tree", () => ({ summary: { summary: "Review changes" } }));
    pi.on("session_tree", () => {
      const number = ++moves;
      if (number !== 2) return new Promise(resume => pi.events.emit("test:move", { number, resume }));
    });
  };`);
  const direct = createGate(), summary = createGate(), releaseDirect = createGate(), releaseSummary = createGate();
  const app = await load(workspace, undefined, { leadingExtensions: [addon], extensionFactories: [pi => {
    pi.events.on("test:move", ({ number, resume }: any) => {
      const [started, release] = number === 1 ? [direct, releaseDirect] : [summary, releaseSummary];
      started.open(); void release.promise.then(resume);
    });
  }] });
  let first: Promise<unknown> | undefined, last: Promise<unknown> | undefined;
  try {
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    const target = app.manager.getLeafId()!;
    await app.session.prompt("Make a branch.");
    const origin = app.manager.getLeafId()!;
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "manual edit\n");
    await app.session.prompt("/tree-versioning-restore off");
    first = app.session.navigateTree(target, { summarize: false }); await direct.promise;
    await app.session.navigateTree(origin, { summarize: false });
    await app.session.prompt("/tree-versioning-restore on");
    last = app.session.navigateTree(target, { summarize: true }); await summary.promise;
    releaseDirect.open(); await first;
    assert.equal(await readFile(notes, "utf8"), "manual edit\n");
    releaseSummary.open(); await last;
    assert.equal(await readFile(notes, "utf8"), "committed\n");
  } finally { releaseDirect.open(); releaseSummary.open(); await first; await last; dispose(app.session); }
});

test("a no-movement tree selection followed by a bookmark still permits explicit here", async () => {
  const workspace = await fixture();
  const app = await load(workspace, undefined, { confirm: async () => true });
  try {
    const origin = app.manager.getLeafId()!;
    const user = app.manager.appendMessage({ role: "user", content: "No movement", timestamp: Date.now() });
    app.manager.branch(origin);
    await app.session.navigateTree(user, { summarize: false });
    app.manager.appendLabelChange(user, "bookmark");
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "edit after bookmark\n");
    await app.session.prompt("/tree-versioning-restore here");
    assert.equal(await readFile(notes, "utf8"), "committed\n");
  } finally { dispose(app.session); }
});

test("here uses fresh consent when an earlier off navigation has landed but not notified", async () => {
  const workspace = await fixture();
  const addon = join(workspace.root, "pause-tree.ts");
  await writeFile(addon, `export default pi => pi.on("session_tree", () => new Promise(resume => pi.events.emit("test:pause", resume)));`);
  const held = createGate(), release = createGate();
  let confirmations = 0, moving: Promise<unknown> | undefined;
  const app = await load(workspace, undefined, { leadingExtensions: [addon], confirm: async () => { confirmations++; return true; },
    extensionFactories: [pi => { pi.events.on("test:pause", resume => { held.open(); void release.promise.then(resume as () => void); }); }],
  });
  try {
    const target = app.manager.getLeafId()!;
    app.manager.appendCustomEntry("branch-state", {});
    await app.session.prompt("/tree-versioning-restore off");
    const notes = join(workspace.cwd, "notes.txt");
    await writeFile(notes, "manual edit\n");
    moving = app.session.navigateTree(target, { summarize: false });
    await held.promise;
    await app.session.prompt("/tree-versioning-restore on");
    await app.session.prompt("/tree-versioning-restore here");
    assert.equal(confirmations, 1);
    assert.equal(await readFile(notes, "utf8"), "committed\n");
    await writeFile(notes, "keep after confirmation\n");
    release.open(); await moving;
    assert.equal(await readFile(notes, "utf8"), "keep after confirmation\n");
  } finally { release.open(); await moving; dispose(app.session); }
});

for (const sameTarget of [true, false]) test(`a cancelled fork before handoff cannot reauthorize or replace the first request (same target: ${sameTarget})`, async () => {
  const workspace = await fixture();
  let interleave!: () => Promise<void>;
  let nested = false;
  const host = await loadRuntime(workspace, undefined, { extensionFactories: [pi => {
    pi.on("session_before_fork", async () => {
      if (nested) return { cancel: true };
      nested = true;
      await interleave();
    });
  }] });
  try {
    const app = host.app, notes = join(workspace.cwd, "notes.txt");
    await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
    await app.session.prompt("Make a first checkpoint.");
    await app.session.prompt("Make a second checkpoint.");
    const catalog = (await app.checkpoints()).details as any;
    const user = app.manager.appendMessage({ role: "user", content: "Actual fork", timestamp: Date.now() });
    const earlier = app.manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user")!.id;
    interleave = async () => {
      await app.session.prompt("/tree-versioning-restore off");
      await app.session.prompt("/tree-versioning-restore on");
      assert.ok((await host.runtime.fork(sameTarget ? user : earlier)).cancelled);
    };
    await writeFile(notes, "keep after revocation\n");
    await host.runtime.fork(user);
    const child = await host.app.checkpoints();
    assert.equal(child.isError, false, JSON.stringify(child.details));
    assert.equal((child.details as any).current.snapshot.id, catalog.checkpoints[1].id);
    assert.equal(await readFile(notes, "utf8"), "keep after revocation\n");
  } finally { await host.runtime.dispose(); }
});

for (const operation of ["fork", "reload"] as const) {
  test(`a pending off command remains effective across ${operation} runtime replacement`, { timeout: 15000 }, async () => {
    const workspace = await fixture();
    let gate: Awaited<ReturnType<typeof pausePreferenceWrites>> | undefined;
    let command: Promise<unknown> | undefined;
    const host = await loadRuntime(workspace, undefined, { extensionFactories: [pi => {
      pi.on("session_start", async event => {
        if (event.reason !== "startup") { gate?.release(); await command; }
      });
    }] });
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await host.app.session.prompt("/tree-versioning-restore on");
      const target = host.app.manager.appendMessage({ role: "user", content: "Fork here.", timestamp: Date.now() });
      await writeFile(join(workspace.cwd, "notes.txt"), "manual edit\n");
      gate = await pausePreferenceWrites(workspace);
      command = host.app.session.prompt("/tree-versioning-restore off");
      // Release after replacement loads stale settings, or after it correctly waits for the save.
      releaseTimer = setTimeout(gate.release, 1000);
      if (operation === "fork") await host.runtime.fork(target);
      else await host.app.session.reload();
      await command;
      assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"), "manual edit\n");
      assert.deepEqual((await host.app.query("tree_versioning_status")).structuredContent, { restoreEnabled: false });
      assert.deepEqual(host.app.errors, []);
    } finally {
      clearTimeout(releaseTimer);
      gate?.release();
      await gate?.finished;
      await command;
      await host.runtime.dispose();
    }
  });
}

for (const reenable of [false, true]) {
  test(`disabling restoration invalidates a pending restore${reenable ? " even after re-enabling" : ""}`, { timeout: 15000 }, async () => {
    const workspace = await fixture();
    const app = await load(workspace);
    let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined;
    let navigation: Promise<unknown> | undefined;
    try {
      await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await app.session.prompt("Record a target.");
      const target = ((await app.checkpoints()).details as any).checkpoints[0];
      await writeFile(join(workspace.cwd, "notes.txt"), "manual edit\n");
      gate = await pauseGitScan(workspace);
      navigation = app.session.navigateTree(target.nodeId, { summarize: false });
      await gate.wait();
      await app.session.prompt("/tree-versioning-restore off");
      if (reenable) await app.session.prompt("/tree-versioning-restore on");
      await gate.release();
      await navigation;
      assert.equal(app.manager.getLeafId(), target.nodeId);
      assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"), "manual edit\n");
      assert.match(app.notices.at(-1)!.message, /superseded/);
      assert.deepEqual(app.errors, []);
    } finally {
      await gate?.release();
      await navigation;
      dispose(app.session);
    }
  });
}

for (const navigateAgain of [false, true]) {
  test(`a delayed restore ${navigateAgain ? "superseded by another navigation" : "without another navigation"} cannot overwrite a newer destination`, { timeout: 15000 }, async () => {
    const workspace = await fixture();
    const app = await load(workspace);
    let gate: Awaited<ReturnType<typeof pauseGitScan>> | undefined;
    let navigation: Promise<unknown> | undefined;
    try {
      await useModel(app, () => responseStream({ content: [{ type: "text", text: "Done." }] }));
      await writeFile(join(workspace.cwd, "notes.txt"), "first saved state\n");
      await app.session.prompt("First round.");
      await writeFile(join(workspace.cwd, "notes.txt"), "second saved state\n");
      await app.session.prompt("Second round.");
      const [first, second] = ((await app.checkpoints()).details as any).checkpoints;
      gate = await pauseGitScan(workspace);
      navigation = app.session.navigateTree(first.nodeId, { summarize: false });
      await gate.wait();
      if (navigateAgain) {
        await app.session.navigateTree(second.nodeId, { summarize: false });
        assert.equal(app.manager.getLeafId(), second.nodeId);
        assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"), "second saved state\n");
        assert.ok(app.notices.at(-1)!.message.includes(second.id));
      }
      await gate.release();
      await navigation;
      assert.equal(app.manager.getLeafId(), navigateAgain ? second.nodeId : first.nodeId);
      assert.equal(await readFile(join(workspace.cwd, "notes.txt"), "utf8"), navigateAgain ? "second saved state\n" : "first saved state\n");
      if (navigateAgain) assert.match(app.notices.at(-1)!.message, /superseded/);
      else assert.match(app.notices.at(-1)!.message, /Restored checkpoint/);
    } finally {
      await gate?.release();
      await navigation;
      dispose(app.session);
    }
  });
}
