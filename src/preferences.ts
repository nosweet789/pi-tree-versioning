import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { replaceJson } from "./atomic-json.ts";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isSearchDepth } from "./repositories.ts";
import { isLanguagePreference, LocalizedError, type LanguagePreference } from "./language.ts";

interface PreferenceValues {
  language: LanguagePreference;
  restoreEnabled: boolean;
  repositoryDepths: Record<string, number>;
}

function parsePreferences(content: string): PreferenceValues {
  const value = JSON.parse(content);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LocalizedError("invalidPreferences");
  const language = value.language === undefined ? "auto" : value.language;
  const restoreEnabled = value.restoreEnabled === undefined ? true : value.restoreEnabled;
  if (!isLanguagePreference(language)) throw new LocalizedError("invalidLanguagePreference");
  if (typeof restoreEnabled !== "boolean") throw new LocalizedError("invalidRestorePreference");
  const repositoryDepths = value.repositoryDepths === undefined ? {} : value.repositoryDepths;
  if (!repositoryDepths || typeof repositoryDepths !== "object" || Array.isArray(repositoryDepths) ||
      Object.entries(repositoryDepths).some(([root, depth]) => !isAbsolute(root) || !isSearchDepth(depth))) {
    throw new LocalizedError("invalidRepositoryPreferences");
  }
  return { language, restoreEnabled, repositoryDepths };
}

async function tryAcquirePreferenceLock(lock: string): Promise<boolean> {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 5_000;
  while (true) {
    try { await mkdir(lock, { mode: 0o700 }); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Never steal a lock from another process.
      if (Date.now() >= deadline) return false;
      await delay(25);
    }
  }
}

function mergePreferences(current: PreferenceValues, update: Partial<PreferenceValues>): PreferenceValues {
  return { ...current, ...update, repositoryDepths: { ...current.repositoryDepths, ...update.repositoryDepths } };
}

export class Preferences {
  private values: PreferenceValues = { language: "auto", restoreEnabled: true, repositoryDepths: {} };
  private readonly pendingSaves = new Set<Promise<void>>();

  constructor(private readonly path: string) {}

  get language() { return this.values.language; }
  get restoreEnabled() { return this.values.restoreEnabled; }
  repositoryDepth(root: string) { return this.values.repositoryDepths[root] ?? 0; }

  async saveRepositoryDepth(root: string, depth: number) {
    if (!isAbsolute(root) || !isSearchDepth(depth)) throw new LocalizedError("invalidRepositoryPreferences");
    await this.save({ repositoryDepths: { [root]: depth } });
  }

  private async readSaved() {
    try { return parsePreferences(await readFile(this.path, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // A dangling preferences link is a read failure, not a first run.
        const entry = await lstat(this.path).catch((lookupError: NodeJS.ErrnoException) => {
          if (lookupError.code !== "ENOENT") throw lookupError;
        });
        if (!entry) return this.values;
      }
      throw error;
    }
  }

  async load() {
    // A switch command can start in a later shutdown hook of the old runtime.
    try { this.values = await withFileMutationQueue(this.path, () => this.readSaved()); }
    catch (error) {
      // An unreadable switch must not silently enable destructive restoration.
      this.values = { ...this.values, restoreEnabled: false };
      throw error;
    }
  }

  async save(update: Partial<PreferenceValues>) {
    let savedValuesKnown = false;
    const readBeforeSave = async () => {
      const values = await this.readSaved();
      savedValuesKnown = true;
      return values;
    };
    const saving = withFileMutationQueue(this.path, async () => {
      const lock = this.path + ".lock";
      const acquired = await tryAcquirePreferenceLock(lock).catch(async error => {
        // A read-only directory prevents locking but need not make the saved switch unreadable.
        await readBeforeSave();
        throw error;
      });
      if (!acquired) throw new LocalizedError("preferenceLockBusy", { path: lock });
      let published = false;
      try {
        const previous = await readBeforeSave();
        await replaceJson(this.path, mergePreferences(previous, update));
        // The rename commits this choice. Other runtimes' settings stay on disk only.
        this.values = mergePreferences(this.values, update);
        published = true;
      } finally {
        try { await rm(lock, { recursive: true }); }
        catch (error) {
          if (published) throw new LocalizedError("preferenceLockCleanupFailed", { reason: String(error) });
          // Otherwise preserve the original read or publication failure.
        }
      }
    });
    this.pendingSaves.add(saving);
    try { await saving; }
    catch (error) {
      // An unresolved queue path, a busy/stale lock, or an unreadable saved switch fails closed.
      if (!savedValuesKnown) this.values = { ...this.values, restoreEnabled: false };
      throw error;
    } finally { this.pendingSaves.delete(saving); }
  }

  async waitForSaves() {
    while (this.pendingSaves.size) await Promise.allSettled(this.pendingSaves);
  }
}
