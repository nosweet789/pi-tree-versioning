import { getAgentDir, truncateHead, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { checkpointsOutput, checkpointsParameters, diffOutput, diffParameters, statusOutput, statusParameters } from "./tool-contract.ts";
export type { CheckpointsInput, DiffInput, StatusInput } from "./tool-contract.ts";
import { checkpointEntryType, SessionFiles, type CheckpointEntryData, type RestorePermit, type RestoreTarget, type SessionPosition } from "./session-files.ts";
import { isRestoreDestinationCurrent, metadataChildren, NativeNavigation } from "./native-navigation.ts";
import { confirmFileRestore } from "./restore-confirmation.ts";
import { VersioningError } from "./errors.ts";
import { isLanguagePreference, Language, LocalizedError, type MessageKey } from "./language.ts";
import { Preferences } from "./preferences.ts";
import { directoryFromHost } from "./paths.ts";
import { exportOutput } from "./tool-output.ts";
import { diffCommandName, diffView, roundDiffArgument, setRoundDiffPreview, showDiff, terminalText } from "./diff-view.ts";
import { findWorkspaceRoot, isSearchDepth, workspaceRoot, type repositoryCoverage } from "./repositories.ts";

type VersioningCommand = Pick<RegisteredCommand, "name" | "handler" | "getArgumentCompletions"> & { descriptionKey: MessageKey };

function notify(ctx: ExtensionContext, message: string, type: "info" | "error") {
  if (ctx.hasUI) ctx.ui.notify(message, type);
}

// Explicit command replies go to stderr without mixing into model text or JSON events.
async function commandInfo(ctx: ExtensionCommandContext, message: string) {
  if (ctx.hasUI) ctx.ui.notify(message, "info");
  else await new Promise<void>((resolve, reject) => {
    process.stderr.write(message + "\n", error => error ? reject(error) : resolve());
  });
}

// Failures must also reach the non-UI host error channel.
function reportError(ctx: ExtensionContext, message: string) {
  if (!ctx.hasUI) throw new Error(message);
  ctx.ui.notify(message, "error");
}

export default async function treeVersioning(pi: ExtensionAPI) {
  const storage = join(getAgentDir(), "tree-versioning");
  const files = new SessionFiles(storage);
  let directory: string | undefined;
  const sessionDirectory = (ctx: ExtensionContext) => directory ??= directoryFromHost(ctx.cwd);
  function position(ctx: ExtensionContext): SessionPosition {
    return {
      sessionId: ctx.sessionManager.getSessionId(), cwd: sessionDirectory(ctx),
      sessionFile: ctx.sessionManager.getSessionFile(),
      leafId: ctx.sessionManager.getLeafId(),
      entries: ctx.sessionManager.getEntries(),
    };
  }
  let skippedSessionId: string | undefined;
  const isFileVersioningSkipped = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId() === skippedSessionId;
  let activeWorkspace: { root: string; coverage: ReturnType<typeof repositoryCoverage> } | undefined;
  let policy: RestorePermit = { allowed: true }, writePermit: RestorePermit = { allowed: true };
  const navigation = new NativeNavigation();
  let hereGeneration = 0;
  let pendingLanding: SessionPosition | undefined;
  let active = true;
  const supersedeWrites = () => {
    writePermit.allowed = false;
    pendingLanding = undefined;
    return writePermit = { allowed: true };
  };
  const supersedeWritesIfMoved = (ctx: ExtensionContext) => {
    if (navigation.observe(ctx.sessionManager)) supersedeWrites();
  };
  // An old post-navigation notification can supersede a pending write, but
  // cannot change the policy under which a separate fork was requested.
  const revokeRequests = () => {
    policy.allowed = false;
    policy = { allowed: true };
    return supersedeWrites();
  };
  const releaseLanding = (landing: SessionPosition | undefined) => {
    if (pendingLanding === landing) pendingLanding = undefined;
  };
  pi.on("session_before_fork", (event, ctx) => {
    if (!active) return;
    try { files.prepareFork(position(ctx), event.entryId, event.position, restorationEnabled() ? policy : undefined); }
    catch { reportError(ctx, language.message("inheritanceFailed")); }
  });
  pi.on("session_shutdown", async (event, ctx) => {
    if (!active) return;
    const permit = restorationEnabled() ? policy : { allowed: false };
    active = false;
    pendingLanding = undefined;
    await preferences.waitForSaves();
    let persistence;
    try { persistence = await files.shutdown(position(ctx), event, permit); }
    catch { reportError(ctx, language.message("inheritanceFailed")); return; }
    if (persistence === "memory-only") reportError(ctx, language.message("volatileForkReceipt"));
  });
  pi.on("before_agent_start", () => { if (active) revokeRequests(); });
  pi.on("session_before_tree", (event, ctx) => {
    if (!active) return;
    if (navigation.prepare(event, ctx.sessionManager, restorationEnabled() ? policy : undefined)) supersedeWrites();
    hereGeneration++; // A new navigation attempt invalidates interactive consent.
    // The attempt itself may be cancelled or remain at the same landing. A
    // departure already visible here is real, even if its tree event is delayed.
    if (pendingLanding && !isRestoreDestinationCurrent(pendingLanding, "native", ctx.sessionManager)) {
      supersedeWrites();
    }
  });
  const preferences = new Preferences(join(storage, "preferences.json"));
  const language = new Language(() => preferences.language);
  const errorReason = (error: unknown) => error instanceof LocalizedError ? language.message(error.reason, error.parameters) :
    error instanceof VersioningError ? language.message(error.code) : String(error);
  const preferenceFailure = (error: unknown) => {
    const reason = errorReason(error);
    return error instanceof LocalizedError && error.reason === "preferenceLockCleanupFailed" ? reason :
      language.message("preferences_failed", { reason });
  };
  let preferenceError: unknown;
  try { await preferences.load(); } catch (error) { preferenceError = error; }
  let pendingRestoreChanges = 0;
  const restorationEnabled = () => preferences.restoreEnabled && pendingRestoreChanges === 0;
  // A command or round run by an earlier child startup hook cannot upgrade
  // the native fork that brought us here into a new restore request.
  const startupAuthorization = restorationEnabled() ? writePermit : undefined;
  let previewGeneration = 0;
  const isCurrentLeaf = (ctx: ExtensionContext, leafId: string | null) =>
    active && ctx.sessionManager.getLeafId() === leafId;
  const refreshRoundPreview = async (ctx: ExtensionContext, leafId = ctx.sessionManager.getLeafId()) => {
    if (ctx.mode !== "tui" || !isCurrentLeaf(ctx, leafId)) return;
    const generation = ++previewGeneration;
    const preview = await files.roundDiffPreview(position(ctx));
    if (isCurrentLeaf(ctx, leafId) && generation === previewGeneration) setRoundDiffPreview(ctx, language, preview);
  };

  const diffCommandUsage = { command: `/${diffCommandName}`, round: roundDiffArgument };
  const commands: VersioningCommand[] = [{
    name: diffCommandName, descriptionKey: "diffCommand",
    handler: async (args, ctx) => {
      const argument = args.trim();
      const round = argument === roundDiffArgument;
      if (argument && !round) {
        notify(ctx, language.message("diffHelp", diffCommandUsage), "info");
        return;
      }
      if (isFileVersioningSkipped(ctx)) {
        let root: string | undefined;
        try { root = await findWorkspaceRoot(sessionDirectory(ctx)); }
        catch (error) {
          reportError(ctx, language.message("query_failed") + " " + errorReason(error));
          return;
        }
        await commandInfo(ctx, language.message(root === undefined ? "diffOutsideGit" : "diffSkippedAtStartup"));
        return;
      }
      if (ctx.mode !== "tui") {
        reportError(ctx, language.message("viewerRequiresTui"));
        return;
      }
      try {
        const selected = position(ctx);
        const preview = round ? await files.roundDiffPreview(selected) : undefined;
        if (round && !preview) {
          notify(ctx, language.message("roundDiffNoPreview", diffCommandUsage), "info");
          return;
        }
        const comparison = preview ? preview.diff : await files.diff(selected, { scope: "session" });
        if (!isCurrentLeaf(ctx, selected.leafId)) return;
        previewGeneration++;
        setRoundDiffPreview(ctx, language);
        try { await showDiff(comparison, language, ctx); }
        finally { await refreshRoundPreview(ctx, selected.leafId); }
      } catch (error) {
        const reason = error instanceof VersioningError ? errorReason(error) : language.message("query_failed") + " " + errorReason(error);
        notify(ctx, reason, "error");
      }
    },
  }, {
    name: "tree-versioning-restore", descriptionKey: "restoreCommand",
    getArgumentCompletions: prefix => ["on", "off", "here"].filter(value => value.startsWith(prefix))
      .map(value => value === "here" ? { value, label: value, description: language.message("restoreHereCompletion") } : { value, label: value }),
    handler: async (args, ctx) => {
      const choice = args.trim();
      if (choice === "here") {
        if (active) supersedeWritesIfMoved(ctx);
        await restore(position(ctx), ctx, "here", writePermit);
        return;
      }
      if (choice !== "on" && choice !== "off") {
        await commandInfo(ctx, language.message("restoreHelp", { state: language.message(restorationEnabled() ? "restoreOn" : "restoreOff") }) +
          " " + language.message("restoreHereRisk"));
        return;
      }
      revokeRequests();
      pendingRestoreChanges++;
      try {
        await preferences.save({ restoreEnabled: choice === "on" });
        notify(ctx, language.message("restoreSaved", { state: language.message(preferences.restoreEnabled ? "restoreOn" : "restoreOff") }) + " " +
          language.message(preferences.restoreEnabled ? "restorePolicy" : "restoreDisabled"), "info");
      } catch (error) {
        reportError(ctx, preferenceFailure(error));
      } finally { pendingRestoreChanges--; }
    },
  }, {
    name: "tree-versioning-repository-depth", descriptionKey: "repositoryDepthCommand",
    handler: async (args, ctx) => {
      const choice = args.trim();
      try {
        const root = activeWorkspace?.root ?? await workspaceRoot(sessionDirectory(ctx));
        if (choice && /^(0|[1-9][0-9]*)$/.test(choice) && isSearchDepth(Number(choice))) {
          await preferences.saveRepositoryDepth(root, Number(choice));
          notify(ctx, language.message("repositoryDepthSaved", { depth: Number(choice) }), "info");
          return;
        }
        const coverage = activeWorkspace?.coverage;
        notify(ctx, language.message("repositoryDepthHelp", { depth: preferences.repositoryDepth(root) }) + "\n" +
          (coverage ? language.message("repositoryCoverage", { depth: coverage.searchDepth,
            repositories: terminalText(JSON.stringify(coverage.repositories)) }) : language.message("repositoryCoverageUnavailable")), "info");
      } catch (error) { reportError(ctx, preferenceFailure(error)); }
    },
  }, {
    name: "tree-versioning-language", descriptionKey: "languageCommand",
    getArgumentCompletions: prefix => ["en", "zh-CN", "auto"].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      const choice = args.trim();
      if (!isLanguagePreference(choice)) {
        notify(ctx, language.message("languageHelp", { preference: preferences.language }), "info");
        return;
      }
      try {
        await preferences.save({ language: choice });
        notify(ctx, language.message("languageSaved", { preference: choice }), "info");
      } catch (error) {
        reportError(ctx, preferenceFailure(error));
      } finally { registerCommands(); }
    },
  }];
  function registerCommands() {
    for (const { name, descriptionKey, ...options } of commands) {
      pi.registerCommand(name, { ...options, description: language.message(descriptionKey) });
    }
  }
  registerCommands();
  pi.registerEntryRenderer<CheckpointEntryData>(checkpointEntryType, (entry, options, theme) =>
    diffView(entry.data?.diff, language, options, theme));
  pi.on("session_start", async (event, ctx) => {
    if (ctx.mode === "tui") {
      ctx.ui.addAutocompleteProvider(current => {
        // Pi's provider caches the initial descriptions with host metadata around them.
        const descriptions = new Map(commands.map(({ name, descriptionKey }) =>
          [name, { key: descriptionKey, cached: language.message(descriptionKey) }]));
        return {
          triggerCharacters: current.triggerCharacters,
          async getSuggestions(lines, cursorLine, cursorCol, options) {
            const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
            if (!suggestions?.prefix.startsWith("/") || suggestions.prefix.includes(" ")) return suggestions;
            return {
              ...suggestions,
              items: suggestions.items.map(item => {
                const description = descriptions.get(item.value.replace(/:\d+$/, ""));
                return description ? { ...item, description: item.description?.replace(description.cached,
                  language.message(description.key)) } : item;
              }),
            };
          },
          applyCompletion: (...args) => current.applyCompletion(...args),
          shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
        };
      });
    }
    if (preferenceError) notify(ctx, preferenceFailure(preferenceError), "error");
    // Authorize at most this child landing in this generation, not whichever
    // position happens to be current when the asynchronous copy finishes.
    let authorizedLanding: SessionPosition | undefined, startupFailure: string | undefined;
    let shouldRestore = false;
    try {
      const session = { ...position(ctx), sessionCreatedAt: ctx.sessionManager.getHeader()?.timestamp };
      const forkAllowed = event.reason === "fork" && startupAuthorization?.allowed === true;
      if (forkAllowed) authorizedLanding = pendingLanding = session;
      skippedSessionId = undefined;
      activeWorkspace = undefined;
      const initialized = await files.initialize(session, event, root => preferences.repositoryDepth(root));
      if (!initialized) {
        skippedSessionId = session.sessionId;
      } else {
        const { baseline, created, workspaceRoot: root, coverage } = initialized;
        activeWorkspace = { root, coverage };
        if (created) {
          pi.appendEntry("tree-versioning.baseline", baseline);
          notify(ctx, language.message("baselineCreated"), "info");
        }
        if (coverage.searchDepth > 0) {
          notify(ctx, language.message("repositoryCoverage", { depth: coverage.searchDepth,
            repositories: terminalText(JSON.stringify(coverage.repositories)) }), "info");
        }
        notify(ctx, language.message(preferences.restoreEnabled ? "restorePolicy" : "restoreDisabled"), "info");
        shouldRestore = initialized.restore && forkAllowed;
      }
    } catch (error) {
      const reason = errorReason(error);
      startupFailure = event.reason === "fork" ? language.message("inheritanceFailed") + " " + reason : language.message("startupFailed", { reason });
    }
    try {
      if (startupFailure) reportError(ctx, startupFailure);
      if (shouldRestore && authorizedLanding) await restore(authorizedLanding, ctx, "native", startupAuthorization);
    } finally { releaseLanding(authorizedLanding); }
    await refreshRoundPreview(ctx);
    // Report optional preference failures only after independent file-history initialization.
    if (preferenceError && !ctx.hasUI) throw new Error(preferenceFailure(preferenceError));
  });
  pi.on("agent_settled", async (_event, ctx) => {
    if (isFileVersioningSkipped(ctx)) return;
    let recorded: Awaited<ReturnType<SessionFiles["record"]>>;
    try {
      recorded = await files.record(position(ctx));
      const { checkpoint, comparison } = recorded;
      if (!ctx.sessionManager.getBranch().some(entry => entry.id === checkpoint.nodeId)) {
        throw new VersioningError("storage_failed", "Session left the settled node ancestry during checkpoint collection.");
      }
      recorded.assertStillSaved();
      // One publication keeps the association and its display on the same native branch.
      pi.appendEntry(checkpointEntryType, { ...checkpoint, diff: comparison });
    } catch (error) {
      reportError(ctx, language.message("checkpointFailed", { reason: errorReason(error) }));
      return;
    }
    if (recorded.comparison.status === "error") {
      reportError(ctx, language.message("diffFailed", { reason: language.message(recorded.comparison.code) }));
    }
  });

  const restore = async (destination: SessionPosition, ctx: ExtensionContext, mode: "native" | "here", permit: RestorePermit | undefined,
    existingChildren = metadataChildren(destination.entries, destination.leafId)) => {
    const here = mode === "here";
    if (!here && isFileVersioningSkipped(ctx)) return;
    if (!restorationEnabled()) {
      if (here) reportError(ctx, language.message("restoreDisabled"));
      return;
    }
    if (here && !ctx.hasUI) {
      reportError(ctx, language.message("restoreConfirmationUnavailable"));
      return;
    }
    // An unconfirmed request must not cancel an in-flight native restore.
    const hereRequest = here ? ++hereGeneration : undefined;
    const stillCurrent = () => {
      if (!active || !restorationEnabled()) return false;
      supersedeWritesIfMoved(ctx);
      return !!permit?.allowed && ctx.isIdle() && (!here || hereRequest === hereGeneration) &&
        isRestoreDestinationCurrent(destination, mode, ctx.sessionManager, existingChildren);
    };
    const describeTarget = (target: RestoreTarget) => {
      const [preview, success] = target.kind === "baseline" ? ["restoreHereBaseline", "restoredBaseline"] as const :
        target.nodeId === destination.leafId ? ["restoreHereCheckpoint", "restoredCheckpoint"] as const :
        ["restoreHerePredecessor", "restoredPredecessor"] as const;
      return { preview, success, values: { id: terminalText(target.id),
        nodeId: target.kind === "checkpoint" ? terminalText(target.nodeId) : "" } };
    };
    try {
      // During another before-tree hook Pi is temporarily busy even if that
      // operation will not move. Native scans are read-only; require idle at
      // the write boundary, not before scanning. Manual consent still needs it now.
      if (here && !stillCurrent()) throw new VersioningError("restore_superseded", "The restore destination is no longer current.");
      if (isFileVersioningSkipped(ctx)) throw new VersioningError("no_baseline", "File versioning was skipped at session start.");
      const restored = await files.restore(destination, stillCurrent, here ? async target => {
        const { preview, values } = describeTarget(target);
        let confirmed: boolean | undefined;
        try { confirmed = await confirmFileRestore(ctx, language, language.message(preview, values)); }
        catch { /* A failed dialog cannot grant consent. */ }
        if (confirmed === true) {
          if (!stillCurrent()) throw new VersioningError("restore_superseded", "The confirmed restore is no longer current.");
          // Only a current, approved request can supersede another restore still scanning.
          permit = revokeRequests();
          return true;
        }
        if (active) {
          if (confirmed === false) notify(ctx, language.message("restoreCancelled"), "info");
          else reportError(ctx, language.message("restoreConfirmationUnavailable"));
        }
        return false;
      } : undefined);
      if (!active || !restored) return;
      const { success, values } = describeTarget(restored);
      notify(ctx, language.message(success, values), "info");
    } catch (error) {
      if (!active) return;
      const code = error instanceof VersioningError ? error.code : "restore_failed";
      reportError(ctx, code === "no_baseline" || code === "snapshot_unavailable" || code === "workspace_mismatch"
        ? language.message("restoreUnavailable", { reason: language.message(code) })
        : language.message(code === "restore_superseded" ? code : "restore_failed"));
    }
  };
  pi.on("session_tree", async (event, ctx) => {
    if (!active) return;
    if (event.newLeafId === event.oldLeafId) { navigation.finishNoop(event.oldLeafId, ctx); return; }
    supersedeWritesIfMoved(ctx);
    const move = navigation.claim(event, ctx.sessionManager);
    const landing = { ...position(ctx), leafId: event.newLeafId };
    const permit = move?.permit?.allowed ? supersedeWrites() : undefined;
    if (permit) pendingLanding = landing;
    // A delayed event still reports missing history, but without a permit it
    // cannot authorize a write or cancel a newer restore.
    try { await restore(landing, ctx, "native", permit, move?.existingChildren); }
    finally { releaseLanding(landing); }
  });
  pi.on("session_tree", async (event, ctx) => {
    // Never append a card to the native branch just to display an existing one.
    if (event.newLeafId !== event.oldLeafId) await refreshRoundPreview(ctx, event.newLeafId);
  });

  const queryError = async (error: unknown) => {
    const rawDiagnostic = error instanceof Error ? error.message : String(error);
    const diagnostic = truncateHead(rawDiagnostic, { maxBytes: 32 * 1024, maxLines: 1500 });
    let diagnosticExport: { diagnosticPath: string } | { diagnosticExportFailed: true } | undefined;
    if (diagnostic.truncated) {
      try { diagnosticExport = { diagnosticPath: await exportOutput(rawDiagnostic, activeWorkspace?.root, "diagnostic.txt") }; }
      catch { diagnosticExport = { diagnosticExportFailed: true }; }
    }
    const details = {
      status: "error" as const,
      code: error instanceof VersioningError ? error.code : "query_failed" as const,
      diagnostic: diagnostic.content, diagnosticTruncated: diagnostic.truncated, ...diagnosticExport,
    };
    const notice = diagnosticExport && "diagnosticPath" in diagnosticExport
      ? language.message("diagnosticTruncated", { path: diagnosticExport.diagnosticPath })
      : diagnosticExport ? language.message("diagnosticExportFailed") : "";
    const text = language.message(details.code) + "\n" + details.diagnostic + (notice ? "\n" + notice : "");
    return { isError: true, content: [{ type: "text" as const, text }], details, structuredContent: details };
  };

  const queryOutput = async (value: unknown, workspaceRoot: string, filename: string, heading: string) => {
    const fullText = JSON.stringify(value, null, 2);
    const bounded = truncateHead(fullText);
    const fullOutputPath = bounded.truncated ? await exportOutput(fullText, workspaceRoot, filename) : undefined;
    const text = heading + "\n" + bounded.content +
      (fullOutputPath ? "\n" + language.message("outputTruncated", { path: fullOutputPath }) : "");
    return { text, fullOutputPath };
  };

  pi.registerTool({
    name: "tree_versioning_status", get label() { return language.message("statusLabel"); },
    description: "Read whether file restoration is currently enabled in this runtime. Returns restoreEnabled; does not scan the workspace or change files, preferences, or history. The switch controls restoration from native /tree, /fork, and the user command /tree-versioning-restore here, not checkpoint collection or diff queries.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters: statusParameters, outputSchema: statusOutput,
    async execute() {
      const details = { restoreEnabled: restorationEnabled() };
      return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, structuredContent: details };
    },
  });

  pi.registerTool({
    name: "session_checkpoints", get label() { return language.message("checkpointsLabel"); },
    description: "Read available file checkpoints, native node associations, and frozen repository coverage for this session. Output is limited to 2000 lines / 50 KiB; larger catalogs are exported to a private temporary JSON file.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters: checkpointsParameters, outputSchema: checkpointsOutput,
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      try {
        const catalog = await files.checkpoints(position(ctx));
        const { text, fullOutputPath } = await queryOutput(catalog, catalog.workspaceRoot, "checkpoints.json",
          language.message("checkpoints", { count: catalog.checkpoints.length }));
        const { checkpoints: _checkpoints, coverage: _coverage, ...association } = catalog;
        const details = fullOutputPath ? {
          ...association, output: { truncated: true as const, fullOutputPath, totalCheckpoints: catalog.checkpoints.length,
            totalRepositories: catalog.coverage.repositories.length },
        } : catalog;
        return { content: [{ type: "text" as const, text }], details, structuredContent: details };
      } catch (error) { return queryError(error); }
    },
  });

  pi.registerTool({
    name: "session_diff", get label() { return language.message("diffLabel"); },
    description: "Read round, saved-session, or unsnapshotted workspace differences with explicit endpoints, frozen repository coverage, and optional exact outer-workspace-relative file filters. Text is limited to 2000 lines / 50 KiB; larger comparisons are exported to a private temporary JSON file, not a checkpoint.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters: diffParameters,
    outputSchema: diffOutput,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const comparison = await files.diff(position(ctx), params);
        const { text, fullOutputPath } = await queryOutput(comparison, comparison.to.workspaceRoot, "comparison.json",
          language.message("comparison", { scope: comparison.scope, count: comparison.files.length }));
        const { files: _fileChanges, coverage: _coverage, ...comparisonEndpoints } = comparison;
        const details = fullOutputPath ? {
          ...comparisonEndpoints, output: { truncated: true as const, fullOutputPath, totalFiles: comparison.files.length,
            totalRepositories: comparison.coverage.repositories.length },
        } : comparison;
        return { content: [{ type: "text" as const, text }], details, structuredContent: details };
      } catch (error) { return queryError(error); }
    },
  });
}
