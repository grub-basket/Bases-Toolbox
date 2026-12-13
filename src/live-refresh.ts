import { FileSystemAdapter, Notice, Platform, TFile, TFolder, parseYaml } from "obsidian";
import type BasesToolboxPlugin from "./main";
import { forEachComponent } from "./base-row";
import { baseFolderScope } from "./csv-export";

/**
 * Live refresh: pick up changes other people make to the notes an open base
 * shows, without restarting Obsidian.
 *
 * Obsidian normally learns about a changed file from the operating system's
 * file watcher. On a network drive, and some synced folders, that watcher
 * never fires, so a coworker's edit or new note stays invisible until a
 * restart rescans the vault. This checks the folders behind every open base on
 * a timer and asks Obsidian to re-read any file whose size or modified time on
 * disk differs from what it has. Obsidian then updates its cache and Bases
 * redraws by itself.
 *
 * Desktop only: it needs the desktop file system adapter.
 */

/** Stop a single check once it has looked at this many files. */
const MAX_FILES_PER_CHECK = 5000;
/** Files statted at once. */
const STAT_BATCH = 16;

/** Folder levels followed below a filter folder; stops symlink loops. */
const MAX_DEPTH = 12;
/** Folders listed in one check; with the depth limit, stops link loops with no files in them. */
const MAX_FOLDERS_PER_CHECK = 500;

/**
 * Paths that exist on disk but that Obsidian won't add however often it's asked,
 * such as a link to another folder inside the vault. Asking again every tick
 * would re-read them forever, so they're skipped until Obsidian knows them.
 */
const unresolvable = new Set<string>();

/**
 * Paths a check couldn't confirm (a stat or folder read failed), with when
 * that was first seen. Removed only if still missing at least MIN_GONE_MS
 * later, so a brief hiccup on the share never makes Obsidian drop notes.
 */
const pendingGone = new Map<string, number>();
const MIN_GONE_MS = 5000;

/** Set on unload, so a check still running or about to run stops. */
let unloaded = false;

interface Adapter {
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  stat(path: string): Promise<{ mtime: number; size: number; type: string } | null>;
  exists(path: string): Promise<boolean>;
  /** Re-reads one path, queued behind the adapter's own writes and renames. */
  update?: (path: string) => Promise<void>;
  getFullPath?: (path: string) => string;
  fsPromises?: { readdir?: (path: string) => Promise<string[]> };
}

/** `unknown`: names the folder holds that couldn't be read; they count as present. */
type Listing = { files: string[]; folders: string[]; unknown?: string[] };

/**
 * A folder's files and subfolders. Obsidian's own listing fails for the whole
 * folder when one entry can't be read (a broken link, a file deleted mid-list),
 * so fall back to reading the names and skipping any entry that won't stat.
 */
async function listFolder(adapter: Adapter, folder: string): Promise<Listing> {
  const vaultPath = folder === "" ? "/" : folder;
  try {
    return await adapter.list(vaultPath);
  } catch (err) {
    const readdir = adapter.fsPromises?.readdir;
    if (typeof readdir !== "function" || typeof adapter.getFullPath !== "function") throw err;
    const names = await readdir.call(adapter.fsPromises, adapter.getFullPath(folder));
    const listing: Listing = { files: [], folders: [], unknown: [] };
    for (const raw of names) {
      // Obsidian keys files by their NFC form; a share written from a Mac can
      // store names decomposed, which would look like a second, different file.
      // Obsidian also turns no-break spaces into plain ones in vault paths.
      const name = raw.normalize("NFC").replace(/[\u00A0\u202F]/g, " ");
      const path = folder === "" ? name : `${folder}/${name}`;
      const st = await adapter.stat(path).catch(() => null);
      if (st?.type === "folder") listing.folders.push(path);
      else if (st?.type === "file") listing.files.push(path);
      else listing.unknown?.push(path); // a timeout or I/O error isn't "gone"
    }
    return listing;
  }
}

interface Scope {
  /** Folders checked one level deep: where the notes an open base shows live. */
  flat: Set<string>;
  /** Folders checked with their subfolders: a base's `file.inFolder(...)` filters. */
  deep: Set<string>;
  /** The .base files themselves, so an edited base definition is picked up. */
  baseFiles: Set<string>;
}

export interface CheckResult {
  /** Files Obsidian was asked to re-read (changed, new or gone). */
  updated: number;
  /** Files looked at. */
  checked: number;
  /** False when nothing was checked: no base open, or not the desktop app. */
  ran: boolean;
  /** True when the file cap cut the check short. */
  capped: boolean;
}

const parentOf = (path: string): string => {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
};

/** Paths Obsidian keeps out of the vault: the config folder and dot-files. */
const isHidden = (path: string): boolean => path.split("/").some((part) => part.startsWith("."));

/** Cached filter folders per .base file, keyed by its modified time. */
const filterFolderCache = new Map<string, { mtime: number; folders: string[] }>();

async function filterFolders(plugin: BasesToolboxPlugin, base: TFile): Promise<string[]> {
  const cached = filterFolderCache.get(base.path);
  if (cached && cached.mtime === base.stat.mtime) return cached.folders;
  let folders: string[] = [];
  try {
    const doc = (parseYaml(await plugin.app.vault.cachedRead(base)) ?? {}) as {
      filters?: unknown;
      views?: { filters?: unknown }[];
    };
    const views = Array.isArray(doc.views) ? doc.views : [];
    folders = baseFolderScope(doc.filters, ...views.map((v) => v?.filters)).folders;
  } catch {
    /* an unreadable base just contributes no filter folders */
  }
  filterFolderCache.set(base.path, { mtime: base.stat.mtime, folders });
  return folders;
}

/** The folders and base files behind every base that's open anywhere. */
async function collectScope(plugin: BasesToolboxPlugin): Promise<Scope> {
  const scope: Scope = { flat: new Set(), deep: new Set(), baseFiles: new Set() };
  const bases = new Set<TFile>();
  forEachComponent(plugin.app, (node, base) => {
    const results = node.results;
    if (!(results instanceof Map)) return;
    if (base) bases.add(base);
    for (const file of results.keys()) {
      if (file instanceof TFile) scope.flat.add(parentOf(file.path));
    }
  });
  // A base tab names its file. A tab Obsidian hasn't loaded yet (every
  // background tab after a restart) has no view to ask, so read it from the
  // tab's saved state: switching to it builds the table from what Obsidian
  // knows, which should already be current.
  for (const leaf of plugin.app.workspace.getLeavesOfType("bases")) {
    let file = (leaf.view as unknown as { file?: unknown }).file;
    if (!(file instanceof TFile)) {
      const saved = (leaf.getViewState()?.state as { file?: unknown } | undefined)?.file;
      file = typeof saved === "string" ? plugin.app.vault.getAbstractFileByPath(saved) : null;
    }
    if (file instanceof TFile) bases.add(file);
  }
  for (const base of bases) {
    scope.baseFiles.add(base.path);
    for (const path of plugin.baseSettings.filesBehind(base.path)) scope.baseFiles.add(path);
    for (const folder of await filterFolders(plugin, base)) scope.deep.add(folder);
  }
  return scope;
}

/** The check in progress, so a second caller waits for it instead of starting another. */
let inFlight: Promise<CheckResult> | null = null;

/** One pass: re-read every file in scope whose size or modified time changed on disk. */
export function checkOpenBasesForChanges(plugin: BasesToolboxPlugin): Promise<CheckResult> {
  if (!inFlight) {
    inFlight = runCheck(plugin)
      .catch((err: unknown): CheckResult => {
        console.error("Bases Toolbox: live refresh check failed", err);
        return { updated: 0, checked: 0, ran: false, capped: false };
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

async function runCheck(plugin: BasesToolboxPlugin): Promise<CheckResult> {
  const result: CheckResult = { updated: 0, checked: 0, ran: false, capped: false };
  const adapter = plugin.app.vault.adapter as unknown as Adapter;
  if (!Platform.isDesktopApp || !(plugin.app.vault.adapter instanceof FileSystemAdapter)) return result;
  if (typeof adapter.update !== "function") return result;
  {
    const scope = await collectScope(plugin);
    if (!scope.flat.size && !scope.deep.size && !scope.baseFiles.size) {
      pendingGone.clear();
      return result;
    }
    result.ran = true;
    const vault = plugin.app.vault;

    const toReread = new Set<string>();
    const filesToStat = new Set<string>(scope.baseFiles);
    const visited = new Set<string>();

    const known = (path: string) => vault.getAbstractFileByPath(path === "" ? "/" : path);
    const knownFolder = (path: string): TFolder | null => {
      const f = path === "" ? vault.getRoot() : known(path);
      return f instanceof TFolder ? f : null;
    };
    /** Missing from a folder this check read successfully: removed at once. */
    const removed = new Set<string>();
    /** Missing only because a stat or a folder read failed: needs a second look. */
    const doubtful = new Set<string>();

    /** True when `folder`'s parent can be read and no longer holds it. */
    const goneFromParent = async (folder: string): Promise<boolean> => {
      if (folder === "") return false;
      try {
        const parent = await listFolder(adapter, parentOf(folder));
        return (
          !parent.folders.includes(folder) &&
          !parent.files.includes(folder) &&
          !(parent.unknown ?? []).includes(folder)
        );
      } catch {
        return false; // can't tell, so assume it's still there
      }
    };

    const visitFolder = async (folder: string, deep: boolean, depth = 0): Promise<void> => {
      const key = `${deep ? "d" : "f"}:${folder}`;
      if (unloaded || visited.has(key) || isHidden(folder)) return;
      // Only folders Obsidian itself lists. That skips a filter folder that
      // doesn't exist, one spelled in a different case, and links to other
      // folders, whose contents Obsidian would otherwise list a second time.
      const vaultFolder = knownFolder(folder);
      if (!vaultFolder) return;
      // Listing stats every entry too, so the file cap covers it.
      if (filesToStat.size >= MAX_FILES_PER_CHECK || visited.size >= MAX_FOLDERS_PER_CHECK) {
        result.capped = true;
        return;
      }
      visited.add(key);
      let listing: Listing;
      try {
        listing = await listFolder(adapter, folder);
      } catch {
        if (await goneFromParent(folder)) doubtful.add(folder);
        return;
      }
      const filesOnDisk = new Set<string>();
      for (const path of listing.files) {
        if (isHidden(path)) continue;
        filesOnDisk.add(path);
        filesToStat.add(path);
      }
      const foldersOnDisk = new Set(listing.folders);
      const unreadable = new Set(listing.unknown ?? []);
      for (const child of vaultFolder.children) {
        if (unreadable.has(child.path)) continue;
        if (child instanceof TFile && !filesOnDisk.has(child.path)) removed.add(child.path);
        if (child instanceof TFolder && !foldersOnDisk.has(child.path)) removed.add(child.path);
      }
      for (const sub of listing.folders) {
        if (isHidden(sub)) continue;
        // A new folder: re-reading it adds everything inside it too.
        if (!known(sub)) toReread.add(sub);
        else if (deep && depth < MAX_DEPTH) await visitFolder(sub, true, depth + 1);
      }
    };

    // A disconnected share looks like every folder vanished. Do nothing at all
    // unless the vault's own top folder can be read.
    const vaultReachable = async (): Promise<boolean> =>
      listFolder(adapter, "").then(
        () => true,
        () => false
      );
    if (!(await vaultReachable())) {
      pendingGone.clear(); // the next two looks must both happen with the vault up
      return result;
    }

    for (const folder of scope.deep) await visitFolder(folder, true);
    for (const folder of scope.flat) await visitFolder(folder, false);

    const paths = [...filesToStat];
    if (paths.length > MAX_FILES_PER_CHECK) {
      result.capped = true;
      paths.length = MAX_FILES_PER_CHECK;
    }
    for (let i = 0; i < paths.length && !unloaded; i += STAT_BATCH) {
      await Promise.all(
        paths.slice(i, i + STAT_BATCH).map(async (path) => {
          const st = await adapter.stat(path).catch(() => null);
          result.checked++;
          const file = known(path);
          if (!st) {
            if (file) doubtful.add(path);
            return;
          }
          if (!(file instanceof TFile) || file.stat.mtime !== st.mtime || file.stat.size !== st.size) {
            toReread.add(path);
          }
        })
      );
    }

    // Removals the folder listing proves go first, so a renamed note or folder
    // never shows under both names. Doubtful ones need a second look at least
    // MIN_GONE_MS later, with the vault still reachable.
    const now = Date.now();
    const confirmed: string[] = [];
    for (const p of doubtful) {
      const first = pendingGone.get(p);
      if (first === undefined) pendingGone.set(p, now);
      else if (now - first >= MIN_GONE_MS) confirmed.push(p);
    }
    for (const p of [...pendingGone.keys()]) if (!doubtful.has(p)) pendingGone.delete(p);
    const removals = [...removed];
    if (confirmed.length && (await vaultReachable())) removals.push(...confirmed);
    for (const path of removals) {
      if (unloaded) break;
      try {
        await adapter.update(path);
        result.updated++;
        pendingGone.delete(path);
      } catch {
        /* keep going */
      }
    }

    // Parents first, so a new folder exists before the files inside it.
    for (const path of [...toReread].sort((a, b) => a.length - b.length)) {
      try {
        if (unloaded) break;
        const wasKnown = !!known(path);
        if (!wasKnown) {
          if (unresolvable.has(path)) continue;
          // Only add things inside a folder Obsidian already lists.
          if (!knownFolder(parentOf(path))) continue;
        }
        await adapter.update(path);
        result.updated++;
        pendingGone.delete(path);
        // Asked to add it and it's still missing, yet it's on disk.
        if (!wasKnown && !known(path) && (await adapter.exists(path).catch(() => false))) {
          unresolvable.add(path);
        } else {
          unresolvable.delete(path);
        }
      } catch {
        /* one unreadable file shouldn't stop the rest */
      }
    }
    return result;
  }
}

/** Starts the timer when the setting is on, and the immediate checks on focus. */
export function installLiveRefresh(plugin: BasesToolboxPlugin): void {
  let timer: number | null = null;
  let warnedCap = false;

  unloaded = false;
  unresolvable.clear();
  pendingGone.clear();
  const runQuietly = async (): Promise<void> => {
    if (unloaded || !plugin.settings.liveRefresh) return;
    const r = await checkOpenBasesForChanges(plugin);
    if (r.capped && !warnedCap) {
      warnedCap = true;
      new Notice(
        `Live refresh checks up to ${MAX_FILES_PER_CHECK.toLocaleString()} files at a time. ` +
          "Your open bases cover more, so some changes may take a restart to show."
      );
    }
  };

  const restart = (): void => {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    if (!plugin.settings.liveRefresh || !Platform.isDesktopApp) return;
    const seconds = Math.max(3, plugin.settings.liveRefreshSeconds || 10);
    timer = window.setInterval(() => void runQuietly(), seconds * 1000);
  };
  plugin.restartLiveRefresh = restart;
  let delayed: number | null = null;
  plugin.register(() => {
    unloaded = true;
    if (timer !== null) window.clearInterval(timer);
    if (delayed !== null) window.clearTimeout(delayed);
  });

  // Check at once when the user comes back to Obsidian or switches to a base,
  // rather than waiting for the next tick.
  plugin.registerDomEvent(window, "focus", () => void runQuietly());
  plugin.registerEvent(
    plugin.app.workspace.on("active-leaf-change", (leaf) => {
      // Again once the tab has loaded its rows, which adds their folders.
      if (leaf?.view?.getViewType() === "bases") {
        void runQuietly();
        if (delayed !== null) window.clearTimeout(delayed);
        delayed = window.setTimeout(() => {
          delayed = null;
          void runQuietly();
        }, 1500);
      }
    })
  );

  plugin.app.workspace.onLayoutReady(() => void plugin.dataReady.then(restart));
}

/** The command: check now and say what happened. */
export async function checkNowWithNotice(plugin: BasesToolboxPlugin): Promise<void> {
  if (!Platform.isDesktopApp) {
    new Notice("Checking for changes on disk works on desktop only.");
    return;
  }
  const r = await checkOpenBasesForChanges(plugin);
  if (!r.ran) {
    new Notice("Open a base first: this checks the notes your open bases show.");
    return;
  }
  new Notice(
    r.updated
      ? `Picked up ${r.updated} changed file${r.updated === 1 ? "" : "s"} (checked ${r.checked}).`
      : `No changes on disk (checked ${r.checked} file${r.checked === 1 ? "" : "s"}).`
  );
}
