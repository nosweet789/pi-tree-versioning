import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Fixture } from "./harness.ts";

export function runHeadlessCommand(workspace: Fixture, mode: "print" | "json", command: string, locale: string) {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const entry = process.env.TREE_VERSIONING_TEST_PACKAGE ?? resolve("src/index.ts");
  const { PATH, HOME, TMPDIR, XDG_CACHE_HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = process.env;
  const run = promisify(execFile)(process.execPath, [cli, "--offline", "-ne", "-e", entry, "--no-mcp", "--no-approve",
    ...(mode === "print" ? ["-p"] : ["--mode", "json"]), command], {
    cwd: workspace.cwd, timeout: 10_000,
    env: { PATH, HOME, TMPDIR, XDG_CACHE_HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM,
      PI_CODING_AGENT_DIR: workspace.agentDir, PI_TELEMETRY: "0", LC_ALL: locale },
  });
  run.child.stdin!.end();
  return run;
}
