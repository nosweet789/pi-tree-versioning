import assert from "node:assert/strict";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { dispose, fixture, load } from "./harness.ts";
import { interceptGit } from "./git-gate.ts";
import { en } from "../src/locales/en.ts";
import { zhCN } from "../src/locales/zh-CN.ts";

test("the existing terminal completion provider updates command help immediately after a language change", async () => {
  const testWorkspace = await fixture();
  const commands = [
    { name: "tree-versioning-language", initial: en.languageCommand, chinese: /语言/ },
    { name: "tree-versioning-diff", initial: en.diffCommand, chinese: /会话总差异/ },
    { name: "tree-versioning-restore", initial: en.restoreCommand, chinese: /here 恢复当前落点/ },
    { name: "tree-versioning-repository-depth", initial: en.repositoryDepthCommand, chinese: /仓库搜索深度/ },
  ];
  const cached = new CombinedAutocompleteProvider(commands.map(({ name, initial }) =>
    ({ name, description: "[extension] " + initial })), testWorkspace.cwd);
  const app = await load(testWorkspace, undefined, { autocomplete: cached });
  try {
    const existing = app.autocomplete!;
    const input = "/tree-versioning-";
    const checkDescriptions = async (locale: "en" | "zh-CN") => {
      const suggestions = await existing.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
      for (const { name, initial, chinese } of commands) {
        const registered = app.session.extensionRunner.getCommand(name)!.description!;
        if (locale === "en") assert.equal(registered, initial);
        else assert.match(registered, chinese);
        assert.equal(suggestions?.items.find(item => item.value === name)?.description, "[extension] " + registered, name);
      }
    };
    await checkDescriptions("en");
    await app.session.prompt("/tree-versioning-language zh-CN");
    assert.equal(app.autocomplete, existing);
    await checkDescriptions("zh-CN");
    await app.session.prompt("/tree-versioning-language en");
    await checkDescriptions("en");
  } finally { dispose(app.session); }
});

test("concurrent language commands leave descriptions in the last saved language", async () => {
  const app = await load(await fixture());
  try {
    await app.runLanguageCommand("en");
    await Promise.all([app.runLanguageCommand("zh-CN"), app.runLanguageCommand("en")]);
    await app.runLanguageCommand("help");
    assert.match(app.notices.at(-1)!.message, /Current language preference: en/);
    assert.equal(app.session.extensionRunner.getCommand("tree-versioning-diff")!.description, en.diffCommand);
  } finally { dispose(app.session); }
});

for (const mode of ["print", "json"] as const) {
  test(`${mode} reports unreadable preferences without blocking baseline initialization`, async () => {
    const testWorkspace = await fixture();
    const storage = join(testWorkspace.agentDir, "tree-versioning");
    await mkdir(storage);
    await writeFile(join(storage, "preferences.json"), "{invalid");
    const app = await load(testWorkspace, undefined, { mode, expectedStartupErrors: 1 });
    try {
      assert.match(app.errors[0], /extension preferences/);
      const catalog = await app.checkpoints();
      assert.equal(catalog.isError, false, JSON.stringify(catalog));
      assert.equal((catalog.details as any).baseline.kind, "baseline");
      assert.deepEqual(((await app.diff({ scope: "session" })).details as any).files, []);
      assert.deepEqual(app.notices, []);
    } finally { dispose(app.session); }
  });
}

test("preference failures explain invalid saved values in the active language and preserve underlying diagnostics", async () => {
  const workspace = await fixture();
  const app = await load(workspace);
  try {
    await app.session.prompt("/tree-versioning-language zh-CN");
    const path = join(workspace.agentDir, "tree-versioning", "preferences.json");
    for (const [damaged, reason] of [
      ["null", /JSON 对象/],
      ['{"language":"unknown"}', /语言偏好无效/],
      ['{"restoreEnabled":"off"}', /文件恢复偏好无效/],
      ['{"repositoryDepths":[]}', /仓库搜索深度偏好无效/],
      ["{invalid", /SyntaxError:/],
    ] as const) {
      await writeFile(path, damaged);
      await app.session.prompt("/tree-versioning-language en");
      const notice = app.notices.at(-1)!;
      assert.equal(notice.type, "error");
      assert.match(notice.message, /无法读取或保存扩展偏好/);
      assert.match(notice.message, reason);
      assert.deepEqual((await app.query("tree_versioning_status")).structuredContent, { restoreEnabled: false });
    }
  } finally { dispose(app.session); }
});

for (const [locale, reason] of [["en", "Git did not return a newline-terminated path"], ["zh-CN", "Git 返回的路径未以换行符结尾"]] as const) {
  test(`${locale} explains malformed Git paths on commands and session startup`, async () => {
    const workspace = await fixture({ repository: false });
    const app = await load(workspace);
    try {
      await app.runLanguageCommand(locale);
      const restorePath = await interceptGit(workspace, `
if (args.includes("--show-toplevel")) { process.stdout.write("unterminated"); return 0; }
`);
      try {
        for (const command of ["/tree-versioning-diff", "/tree-versioning-repository-depth", "/reload"]) {
          const before = app.notices.length;
          if (command === "/reload") await app.session.reload();
          else await app.session.prompt(command);
          const errors = app.notices.slice(before).filter(notice => notice.type === "error");
          assert.equal(errors.length, 1, command);
          assert.ok(errors[0].message.includes(reason), errors[0].message);
          if (locale === "zh-CN") assert.doesNotMatch(errors[0].message, /newline-terminated/);
        }
      } finally { restorePath(); }
    } finally { dispose(app.session); }
  });
}

test("auto recognizes supported system locales and falls back to English for unsupported locales", async () => {
  const previous = process.env.LC_ALL;
  try {
    for (const [locale, expected] of [
      ["zh_CN.UTF-8", /语言/], ["zh-Hans-SG", /语言/], ["en_GB.UTF-8", /language/],
      ["fr_FR.UTF-8", /language/], ["C", /language/], ["zh_TW.UTF-8", /language/],
    ] as const) {
      process.env.LC_ALL = locale;
      const app = await load(await fixture());
      try {
        await app.runLanguageCommand("help");
        assert.match(app.notices.at(-1)!.message, expected, locale);
        await app.runLanguageCommand("en");
        assert.match(app.notices.at(-1)!.message, /Language/);
        await app.runLanguageCommand("auto");
        await app.runLanguageCommand("help");
        assert.match(app.notices.at(-1)!.message, expected, locale);
      } finally { dispose(app.session); }
    }
  } finally { process.env.LC_ALL = previous; }
});

test("English and Simplified Chinese resources have identical keys and placeholder parameters", () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zhCN).sort());
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    assert.deepEqual(placeholders(zhCN[key]), placeholders(en[key]), key);
    assert.ok(en[key].length > 0 && zhCN[key].length > 0, key);
  }
});

test("language selection overrides the system and persists across reload and new sessions without changing pi settings", async () => {
  const testWorkspace = await fixture();
  const settingsPath = join(testWorkspace.agentDir, "settings.json");
  await writeFile(settingsPath, '{"theme":"dark"}\n');
  const app = await load(testWorkspace);
  try {
    assert.ok(app.session.extensionRunner.getCommand("tree-versioning-language"));
    await app.runLanguageCommand("zh-CN");
    assert.match(app.notices.at(-1)!.message, /语言.*zh-CN/);
    assert.match(app.session.extensionRunner.getCommand("tree-versioning-language")!.description!, /语言/);
    await app.runLanguageCommand("help");
    assert.match(app.notices.at(-1)!.message, /语言/);
    const chinese = await app.diff({ files: ["../outside"] });
    assert.equal(chinese.isError, true);
    assert.match(chinese.content[0].type === "text" ? chinese.content[0].text : "", /路径/);
    const beforeQuery = await readFile(join(testWorkspace.agentDir, "tree-versioning", "preferences.json"), "utf8");
    await app.diff();
    assert.equal(await readFile(join(testWorkspace.agentDir, "tree-versioning", "preferences.json"), "utf8"), beforeQuery);
    await app.session.reload();
    await app.runLanguageCommand("help");
    assert.match(app.notices.at(-1)!.message, /语言/);
    await app.runLanguageCommand("en");
    const english = await app.diff({ files: ["../outside"] });
    assert.deepEqual(english.details, chinese.details);
    assert.match(english.content[0].type === "text" ? english.content[0].text : "", /paths/i);
    await app.runLanguageCommand("zh-CN");
    assert.equal(await readFile(settingsPath, "utf8"), '{"theme":"dark"}\n');
  } finally { dispose(app.session); }
  const next = await load(testWorkspace);
  try {
    await next.runLanguageCommand("help");
    assert.match(next.notices.at(-1)!.message, /语言/);
    assert.equal(await readFile(settingsPath, "utf8"), '{"theme":"dark"}\n');
  } finally { dispose(next.session); }
});
