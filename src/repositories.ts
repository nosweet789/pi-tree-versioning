import { execFile, spawnSync } from "node:child_process";
import { lstatSync, type Stats } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { delimiter, isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { LocalizedError } from "./language.ts";
import { canonicalLocation, isWithin, realLocation, realLocationSync, statIfPresent } from "./paths.ts";
import { joinPath as join, leafPath as basename, nativePath, parentPath as dirname, pathComponents, pathFromBytes, pathKey } from "./path-bytes.ts";

const exec = promisify(execFile);
const searchEntryLimit = 10_000;
const repositoryLimit = 256;
const searchTimeout = 30_000;

export interface RepositoryIdentity {
  path: string;
  gitDirectory: string;
  commonDirectory: string;
  device: number;
  inode: number;
}

export interface RepositoryScope {
  searchDepth: number;
  repositories: RepositoryIdentity[];
}

export function isSearchDepth(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function validPath(path: string): boolean {
  try {
    const key = pathKey(path);
    return !isAbsolute(key) && !(sep === "\\" && (key.includes("\\") || /^[a-z]:/i.test(key))) &&
      !key.split("/").some(segment => ["", ".", "..", ".git"].includes(segment.toLowerCase()));
  } catch { return false; }
}


function gitOptions(locale?: string) {
  const environment: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  if (locale) environment.LC_ALL = locale;
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete environment[key];
  }
  return { env: environment, encoding: "buffer" as const, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 };
}

function gitCommand(cwd: string | Buffer, args: string[], locale?: string) {
  if (typeof cwd === "string") return { file: "git", args: ["-C", cwd, ...args], options: gitOptions(locale) };
  // Node's child-process argv/cwd cannot reliably carry pathname bytes. Let
  // POSIX sh supply exactly one byte argument; the fixed script never evaluates
  // path data. The final dot preserves trailing newlines in command substitution.
  const octal = Array.from(cwd, byte => "\\0" + byte.toString(8).padStart(3, "0")).join("");
  const script = 'dir=$(printf "%b." "$1") || exit; shift; exec git -C "${dir%.}" "$@"';
  return { file: "/bin/sh", args: ["-c", script, "sh", octal, ...args], options: gitOptions("C") };
}

function gitOutput(stdout: Buffer, stderr: Buffer) {
  // Git may exit successfully while warning that unreadable directories were skipped.
  if (stderr.length) throw new Error(String(stderr));
  return stdout;
}

function gitPath(output: Buffer) {
  if (output.at(-1) !== 10) throw new LocalizedError("invalidGitPathOutput");
  return output.subarray(0, sep === "\\" && output.at(-2) === 13 ? -2 : -1);
}

function* gitRecords(data: Buffer) {
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0, start);
    if (end <= start) throw new Error("Invalid NUL-delimited Git output");
    yield data.subarray(start, end);
    start = end + 1;
  }
}

async function git(cwd: string | Buffer, args: string[], { input, locale }: { input?: Buffer; locale?: string } = {}): Promise<Buffer> {
  const invocation = gitCommand(cwd, args, locale);
  const command = exec(invocation.file, invocation.args, invocation.options);
  const inputComplete = input === undefined ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    const stream = command.child.stdin!;
    stream.on("error", reject);
    stream.end(input, (error?: Error | null) => error ? reject(error) : resolve());
  });
  const [{ stdout, stderr }] = await Promise.all([command.catch(error => {
    if (args[0] === "check-ignore" && error.code === 1) return { stdout: Buffer.alloc(0), stderr: error.stderr ?? Buffer.alloc(0) };
    throw error;
  }), inputComplete]);
  return gitOutput(stdout, stderr);
}

export async function workspaceRoot(cwd: string): Promise<string> {
  const output = await git(nativePath(cwd), ["rev-parse", "--show-toplevel"], { locale: "C" });
  return realLocation(gitPath(output));
}

async function discoveryCeilings() {
  const ceilings = new Set<string>();
  let resolveSymlinks = true;
  for (const entry of (process.env.GIT_CEILING_DIRECTORIES ?? "").split(delimiter)) {
    // Git trusts entries after the first empty component to be free of symlinks.
    if (!entry) { resolveSymlinks = false; continue; }
    if (!isAbsolute(entry)) continue;
    const ceiling = resolveSymlinks ? await realLocation(entry).catch(() => undefined) :
      entry.replace(sep === "\\" ? /[\\/]+$/ : /\/+$/, "");
    if (ceiling) ceilings.add(ceiling);
  }
  return ceilings;
}

/** Initialization may skip an absent worktree, but validation of saved worktrees stays strict. */
export async function findWorkspaceRoot(cwd: string): Promise<string | undefined> {
  try { return await workspaceRoot(cwd); }
  catch (error) {
    const failure = error as { code?: number; stderr?: Buffer };
    if (failure?.code !== 128 || !Buffer.isBuffer(failure.stderr)) throw error;
    const diagnostic = failure.stderr.toString("latin1").trimEnd();
    // Git discovered a repository, but it has no working tree here (e.g. a bare repository).
    if (diagnostic === "fatal: this operation must be run in a work tree") return undefined;
    const mount = /^fatal: not a git repository \(or any parent up to mount point (.+)\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/s.exec(diagnostic);
    if (!mount && diagnostic !== "fatal: not a git repository (or any of the parent directories): .git") throw error;

    const currentDirectory = await realLocation(nativePath(cwd));
    const boundary = mount ? await realLocation(Buffer.from(mount[1]!, "latin1")) : undefined;
    if (boundary && !isWithin(boundary, currentDirectory)) throw error;
    const ceilings = await discoveryCeilings();
    // Git can report the same diagnostic for an invalid or unreadable .git directory.
    // Git searches the current directory and mount root, but not its discovery ceiling.
    for (let directory = currentDirectory; ; directory = dirname(directory)) {
      if (directory !== currentDirectory && ceilings.has(directory)) return undefined;
      const marker = await lstat(nativePath(join(directory, ".git"))).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (marker) throw error;
      if (directory === boundary || dirname(directory) === directory) return undefined;
    }
  }
}


async function entryLocation(path: string) {
  const stat = await statIfPresent(path);
  // Resolve filesystem spelling without following a leaf symbolic link.
  const location = stat && !stat.isSymbolicLink() ? await realLocation(nativePath(path)) :
    join(await canonicalLocation(nativePath(dirname(path))), basename(path));
  return { location, stat };
}


async function isAdministrativeDirectory(path: string) {
  if (!(await statIfPresent(join(path, "HEAD")))?.isFile() ||
      !(await statIfPresent(join(path, "objects")))?.isDirectory() ||
      !(await statIfPresent(join(path, "refs")))?.isDirectory()) return false;
  return await realLocation(gitPath(await git(nativePath(path), ["rev-parse", "--absolute-git-dir"]))) === path;
}

async function isRepositoryBoundary(path: string) {
  return !!await statIfPresent(join(path, ".git")) || await isAdministrativeDirectory(path);
}

async function assertDirectory(root: string, path: string) {
  let current = root;
  for (const segment of [".", ...pathComponents(path).filter(segment => segment !== ".")]) {
    current = join(current, segment);
    if (!(await lstat(nativePath(current))).isDirectory()) throw new Error("Repository path is missing or traverses a symbolic link: " + current);
  }
}

function matchesDirectory(stat: Stats, expected: Pick<Stats, "dev" | "ino">) {
  return stat.isDirectory() && stat.dev === expected.dev && stat.ino === expected.ino;
}

function verifyGitDirectory(identity: RepositoryIdentity, stat: Stats) {
  if (!matchesDirectory(stat, { dev: identity.device, ino: identity.inode })) {
    throw new Error("Repository disappeared or changed during collection: " + identity.path);
  }
}

type AdministrativePathFlag = "--absolute-git-dir" | "--git-common-dir";
const administrativePathArgs = (flag: AdministrativePathFlag) => ["rev-parse", "--path-format=absolute", flag];

function liveAdministrativePath(directory: string, flag: AdministrativePathFlag) {
  // Resolve redirects using Git's own rules. Keep this last read bounded because
  // it runs synchronously in the write window rather than during collection.
  const invocation = gitCommand(nativePath(directory), administrativePathArgs(flag));
  const { error, status, stdout, stderr } = spawnSync(invocation.file, invocation.args, {
    ...invocation.options, timeout: 5_000, killSignal: "SIGKILL",
  });
  if (error) throw error;
  if (status !== 0) throw new Error("Git could not resolve the repository layout before restoration: " + directory);
  return realLocationSync(gitPath(gitOutput(stdout, stderr)));
}

async function repository(root: string, path: string) {
  await assertDirectory(root, path);
  const directory = join(root, path);
  const markerPath = join(directory, ".git");
  const marker = await lstat(nativePath(markerPath));
  if (path !== "." && !marker.isDirectory()) throw new Error("Nested repository is no longer an ordinary repository: " + path);
  if (await workspaceRoot(directory) !== directory) throw new Error("Repository root changed: " + path);
  const administrativePath = async (flag: AdministrativePathFlag) =>
    realLocation(gitPath(await git(nativePath(directory), administrativePathArgs(flag))));
  const gitDirectory = await administrativePath("--absolute-git-dir");
  const commonMarkerPath = join(gitDirectory, "commondir");
  const commonMarker = await statIfPresent(commonMarkerPath);
  const commonDirectory = await administrativePath("--git-common-dir");
  const layoutBindings = [
    { path: markerPath, stat: marker, flag: "--absolute-git-dir", resolved: gitDirectory },
    { path: commonMarkerPath, stat: commonMarker, flag: "--git-common-dir", resolved: commonDirectory },
  ] as const;
  if (path !== "." && (gitDirectory !== join(directory, ".git") || commonDirectory !== gitDirectory)) {
    throw new Error("Nested worktrees and redirected Git directories are not supported: " + path);
  }
  const administrative = await lstat(nativePath(gitDirectory));
  const commonIdentity = commonDirectory === gitDirectory ? undefined : await lstat(nativePath(commonDirectory));
  const identity: RepositoryIdentity = {
    path, gitDirectory, commonDirectory, device: administrative.dev, inode: administrative.ino,
  };
  const tracked = await git(nativePath(directory), ["ls-files", "--stage", "-z"]);
  const untracked = await git(nativePath(directory), ["ls-files", "--others", "--exclude-standard", "-z"]);
  const paths = new Set(Array.from(gitRecords(untracked), pathFromBytes));
  const trackedPaths = new Set<string>();
  const excluded = [gitDirectory, commonDirectory];
  for (const record of gitRecords(tracked)) {
    const tab = record.indexOf(9);
    if (tab < 0) throw new Error("Invalid Git index record");
    const file = pathFromBytes(record.subarray(tab + 1));
    if (record.subarray(0, 7).toString() === "160000 ") excluded.push(join(directory, file));
    else { paths.add(file); trackedPaths.add(file); }
  }
  return { identity, directory, paths, trackedPaths, excluded, layoutBindings, commonIdentity };
}

/** Discover only at baseline creation. Later reads validate the saved coverage instead. */
export async function discoverRepositories(root: string, searchDepth: number): Promise<RepositoryScope> {
  if (!isSearchDepth(searchDepth)) throw new Error("Invalid repository search depth");
  const deadline = Date.now() + searchTimeout;
  const checkDeadline = () => {
    if (Date.now() > deadline) throw new Error("Repository search exceeded its time limit");
  };
  const first = await repository(root, ".");
  const repositories = [first.identity];
  const excluded = new Set(first.excluded);
  const pending = [{ path: ".", depth: 0 }];
  let entries = 0;
  while (pending.length) {
    const parent = pending.pop()!;
    if (parent.depth >= searchDepth) continue;
    await assertDirectory(root, parent.path);
    // Node supports Buffer dirent names; the opendir declarations omit that encoding.
    for await (const entry of await opendir(nativePath(join(root, parent.path)), { encoding: "buffer" as BufferEncoding })) {
      checkDeadline();
      if (++entries > searchEntryLimit) throw new Error("Repository search exceeded its entry limit");
      if (!entry.isDirectory()) continue;
      if (!Buffer.isBuffer(entry.name)) throw new Error("Directory did not return pathname bytes");
      const name = pathFromBytes(entry.name);
      const path = parent.path === "." ? name : parent.path + "/" + name;
      if (!validPath(path)) continue;
      const directory = join(root, path);
      if ([...excluded].some(exclusion => isWithin(exclusion, directory))) continue;
      await assertDirectory(root, path);
      if (await isAdministrativeDirectory(directory)) continue;
      const marker = await statIfPresent(join(directory, ".git"));
      if (marker && !marker.isDirectory()) continue;
      if (marker) {
        if (repositories.length >= repositoryLimit) throw new Error("Repository search exceeded its repository limit");
        const nested = await repository(root, path);
        repositories.push(nested.identity);
        for (const exclusion of nested.excluded) excluded.add(exclusion);
      }
      pending.push({ path, depth: parent.depth + 1 });
    }
  }
  checkDeadline();
  const nested = repositories.slice(1).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { searchDepth, repositories: [first.identity, ...nested] };
}

function canonicalAbsolutePath(path: unknown): boolean {
  if (typeof path !== "string") return false;
  try {
    const key = pathKey(path);
    return isAbsolute(key) && resolve(key) === key;
  } catch { return false; }
}

export function isRepositoryScope(value: unknown): value is RepositoryScope {
  const scope = value as RepositoryScope | undefined;
  if (!scope || !isSearchDepth(scope.searchDepth) || !Array.isArray(scope.repositories) ||
      !scope.repositories.length || scope.repositories.length > repositoryLimit || scope.repositories[0]?.path !== ".") return false;
  const paths = new Set<string>();
  for (const item of scope.repositories) {
    if (!item || typeof item.path !== "string" ||
        !(item.path === "." || validPath(item.path) && pathComponents(item.path).length <= scope.searchDepth) ||
        paths.has(item.path) || !canonicalAbsolutePath(item.gitDirectory) || !canonicalAbsolutePath(item.commonDirectory) ||
        !Number.isSafeInteger(item.device) || !Number.isSafeInteger(item.inode)) return false;
    paths.add(item.path);
  }
  return true;
}

export function repositoryCoverage(scope?: RepositoryScope) {
  return { searchDepth: scope?.searchDepth ?? 0, repositories: scope?.repositories.map(item => item.path) ?? ["."] };
}

/** One scope owns candidate enumeration, repository ownership, and restore preflight. */
export async function workspaceScope(root: string, saved?: RepositoryScope) {
  const repositories: Awaited<ReturnType<typeof repository>>[] = [];
  for (const expected of saved?.repositories ?? [{ path: "." }]) {
    const current = await repository(root, expected.path);
    if (saved && JSON.stringify(current.identity) !== JSON.stringify(expected)) {
      throw new Error("Repository identity or administrative layout changed: " + expected.path);
    }
    repositories.push(current);
  }
  const exclusions = await Promise.all(repositories.flatMap(item => item.excluded).map(async path => ({
    path, ...await entryLocation(path),
  })));
  const marker = await lstat(nativePath(join(root, ".git")));
  const alternate = await statIfPresent(join(root, ".GIT"));
  const caseInsensitive = alternate?.dev === marker.dev && alternate.ino === marker.ino;
  const spelling = (path: string) => caseInsensitive ? path.normalize("NFD").toLowerCase() : path;
  const contains = (parent: string, child: string) => isWithin(spelling(parent), spelling(child));
  for (const item of repositories.slice(1)) {
    if (exclusions.some(exclusion => contains(exclusion.location, item.directory))) {
      throw new Error("Enrolled repository is now inside excluded content: " + item.identity.path);
    }
  }
  const byPath = new Map(repositories.map(item => [item.identity.path, item]));
  const specificity = (item: typeof repositories[number]) => item.identity.path === "." ? 0 : item.identity.path.length;
  const declaredOwner = (path: string) => repositories.filter(item =>
    item.identity.path === "." || path.startsWith(item.identity.path + "/"))
    .sort((left, right) => specificity(right) - specificity(left))[0]!;
  const ownership = new Map<string, Promise<string | undefined>>();
  const currentOwner = (path: string): Promise<string | undefined> => {
    const parent = pathComponents(path).slice(0, -1).join("/") || ".";
    const cached = ownership.get(parent);
    if (cached) return cached;
    const checking = (async () => {
      let owner = ".";
      let current = "";
      for (const segment of parent === "." ? [] : pathComponents(parent)) {
        current = current ? current + "/" + segment : segment;
        const stat = await statIfPresent(join(root, current));
        if (!stat) break;
        if (!stat.isDirectory()) return stat.isFile() ? owner : undefined;
        if (byPath.has(current)) owner = current;
        else if (await isRepositoryBoundary(join(root, current))) return current;
      }
      return owner;
    })();
    ownership.set(parent, checking);
    return checking;
  };
  const paths = new Set<string>();
  const trackedPaths = new Set<string>();
  for (const item of repositories) {
    for (const local of item.paths) {
      const path = item.identity.path === "." ? local : item.identity.path + "/" + local;
      if (!validPath(path) || declaredOwner(path) !== item || await currentOwner(path) !== item.identity.path) continue;
      paths.add(path);
      if (item.trackedPaths.has(local)) trackedPaths.add(path);
    }
  }
  const excludes = async (path: string, replacingDirectory = false) => {
    if (await currentOwner(path) !== declaredOwner(path).identity.path) return true;
    const entry = await entryLocation(join(root, path));
    if (replacingDirectory && entry.stat?.isDirectory() && await isAdministrativeDirectory(entry.location)) return true;
    return !contains(root, entry.location) || exclusions.some(exclusion =>
      contains(exclusion.location, entry.location) ||
      replacingDirectory && contains(entry.location, exclusion.location) ||
      entry.stat && exclusion.stat && entry.stat.dev === exclusion.stat.dev && entry.stat.ino === exclusion.stat.ino);
  };
  return {
    paths, excludes,
    async assertOwnership(knownPaths: string[]) {
      for (const path of knownPaths) {
        // Missing ordinary directories are file deletions; a new repository boundary is not.
        const owner = await currentOwner(path);
        const leafIsRepository = owner !== undefined && (await statIfPresent(join(root, path)))?.isDirectory() &&
          await isRepositoryBoundary(join(root, path));
        // Do not resolve descendants through a replaced symbolic-link ancestor.
        // Lexical gitlink protection still applies even when that ancestor is a link.
        const absolute = join(root, path);
        const location = owner === undefined ? absolute : (await entryLocation(absolute)).location;
        const excluded = exclusions.some(exclusion => contains(exclusion.path, absolute) || contains(exclusion.location, location));
        if (owner !== undefined && owner !== declaredOwner(path).identity.path || leafIsRepository || excluded) {
          throw new Error("A new repository boundary intersects saved files: " + path);
        }
      }
    },
    async assertRestorable(targetPaths: string[]) {
      for (const path of targetPaths) {
        if (await excludes(path, true)) throw new Error("Restore would replace excluded content: " + path);
      }
      for (const item of repositories) {
        const targets = targetPaths.filter(path => declaredOwner(path) === item && !trackedPaths.has(path))
          .map(path => item.identity.path === "." ? path : path.slice(item.identity.path.length + 1));
        if (!targets.length) continue;
        // A leading ./ makes even a name starting with ':' a literal Git path.
        const input = Buffer.concat(targets.flatMap(path => [Buffer.from("./"), Buffer.from(nativePath(path)), Buffer.from([0])]));
        if ((await git(nativePath(item.directory), ["check-ignore", "--no-index", "-z", "--stdin"], { input })).length) {
          throw new Error("Restore would replace an untracked ignored path in repository: " + item.identity.path);
        }
      }
    },
    async verify() {
      for (const { identity } of repositories) {
        await assertDirectory(root, identity.path);
        verifyGitDirectory(identity, await lstat(nativePath(identity.gitDirectory)));
      }
    },
    verifyBeforeWrite() {
      // Join the synchronous restore window after the caller's final Git lookup.
      for (const { directory, identity, layoutBindings, commonIdentity } of repositories) {
        if (realLocationSync(nativePath(directory)) !== directory) throw new Error("Repository path changed before restoration: " + identity.path);
        for (const { path, stat, flag, resolved } of layoutBindings) {
          const current = lstatSync(nativePath(path), { throwIfNoEntry: false });
          if (stat?.dev !== current?.dev || stat?.ino !== current?.ino ||
              (stat && !stat.isDirectory() && (stat.ctimeMs !== current?.ctimeMs || stat.size !== current?.size ||
                liveAdministrativePath(directory, flag) !== resolved))) {
            throw new Error("Repository layout changed before restoration: " + identity.path);
          }
        }
        verifyGitDirectory(identity, lstatSync(nativePath(identity.gitDirectory)));
        if (commonIdentity && !matchesDirectory(lstatSync(nativePath(identity.commonDirectory)), commonIdentity)) {
          throw new Error("Common Git directory changed before restoration: " + identity.path);
        }
      }
    },
  };
}
