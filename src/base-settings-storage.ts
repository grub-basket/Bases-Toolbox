import { Notice, TAbstractFile, TFile, TFolder, normalizePath, parseYaml, stringifyYaml } from "obsidian";
import type BasesToolboxPlugin from "./main";
import { applyReadOnly } from "./read-only";
import {
  ALL_BASES,
  BaseConfig,
  COMPANION_SUFFIX,
  CONFIG_VERSION,
  ConfigMap,
  DEFAULT_SHARED_PATH,
  FlatSettings,
  MergeStrategy,
  STORAGE_MODES,
  StorageMode,
  applyEdits,
  UnreadableConfigError,
  Yaml,
  baseForCompanionPath,
  combineConfigs,
  hasOlderRules,
  configFromKey,
  mergeConfig,
  companionPathForBase,
  configKey,
  joinBases,
  mergeForMove,
  numberRules,
  rawBlock,
  readConfig,
  setBlock,
  splitByBase,
} from "./base-settings";

/**
 * Keeps base-specific settings in the place the user picked: the plugin's own
 * data, inside each `.base`, in a companion file next to it, or in one shared
 * vault file.
 *
 * The plugin's in-memory settings stay the single source every feature reads.
 * This class loads them from that place, writes back only the bases that
 * changed, and re-reads a file when sync or a hand edit changes it.
 *
 * An edit is first noted in a small journal in the plugin folder (the same
 * moment the rest of the settings save) and then written to its file after a
 * short pause. So typing doesn't rewrite a `.base` on every key, and closing
 * the app in between loses nothing. A base that can't be written keeps its
 * settings in the journal until it can.
 */

const yaml: Yaml = { parse: parseYaml, stringify: stringifyYaml };

const JOURNAL_REL = "base-settings-pending.json";
const WRITE_DELAY_MS = 600;
const RELOAD_DELAY_MS = 200;
/** Reported when the file holds something we haven't read yet. */
const CHANGED = "it changed on disk while saving";
/** An embedded base can write back a copy it read just before our write. */
const STALE_COPY_WINDOW_MS = 3000;

export const MODE_NAMES: Record<StorageMode, string> = {
  plugin: "Plugin data",
  base: "Inside each .base file",
  companion: "A file next to each base",
  shared: "One file in the vault",
};

interface Pending {
  config: BaseConfig | null;
  /** What the file held when this was noted, to tell later whether it changed. */
  seen?: string;
  /** The base isn't in the vault, so there's nowhere to write this yet. */
  orphan?: boolean;
}

export interface StorageStatus {
  busy: boolean;
  text: string;
  /** Bases whose settings couldn't be read or written, with the reason. */
  problems: { path: string; reason: string }[];
}

export interface Scan {
  configs: ConfigMap;
  unreadable: Map<string, string>;
}

export interface MoveProgress {
  text: string;
  done: number;
  total: number;
}

export interface MoveResult {
  ok: boolean;
  /** Bases whose settings now live in the new place. */
  moved: number;
  failed: { path: string; reason: string }[];
  leftBehind: { path: string; reason: string }[];
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const baseNameOf = (path: string): string =>
  path === ALL_BASES ? "Rules for all bases" : (path.split("/").pop() ?? path);

/** A safe, visible `.json` vault path for the shared file, or why it isn't one. */
export function checkSharedPath(raw: string, configDir: string): { path: string } | { error: string } {
  let p = raw.trim() || DEFAULT_SHARED_PATH;
  const parts = p.split(/[\\/]/);
  if (parts.some((s) => s === "..")) return { error: "The path can't contain “..”." };
  p = normalizePath(p);
  if (!p || p === "/") return { error: "Enter a file path." };
  if (!p.toLowerCase().endsWith(".json")) p += ".json";
  if (p.startsWith(`${configDir}/`) || p.split("/").some((s) => s.startsWith("."))) {
    return { error: "Pick a folder that isn't hidden, so it syncs with your notes." };
  }
  if (p.endsWith(COMPANION_SUFFIX)) return { error: `Names ending in “${COMPANION_SUFFIX}” are used for single bases.` };
  return { path: p };
}

export class BaseSettingsStorage {
  /** What each file holds, as last read or written. */
  private stored: ConfigMap = new Map();
  /** What memory held for each base when it last matched its file. */
  private baseline = new Map<string, string>();
  private pending = new Map<string, Pending>();
  private unreadable = new Map<string, string>();
  private journalText = "";
  private lastWrite = new Map<string, { prev: string; next: string; at: number; retried: boolean }>();

  /** True once settings have been read from where they live. */
  loaded = false;
  private moving = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** Pieces of storage work queued or running. */
  private working = 0;
  private flushTimer: number | null = null;
  private reloadTimer: number | null = null;
  private toReload = new Set<string>();
  private listeners = new Set<(s: StorageStatus) => void>();
  private busyText: string | null = null;
  private note = "";

  constructor(private plugin: BasesToolboxPlugin) {}

  private get app() {
    return this.plugin.app;
  }
  get mode(): StorageMode {
    const m = this.plugin.settings.baseSettingsStorage;
    return STORAGE_MODES.includes(m) ? m : "plugin";
  }
  get sharedPath(): string {
    return this.plugin.settings.baseSettingsSharedPath || DEFAULT_SHARED_PATH;
  }

  /* ---------- status ---------- */

  status(): StorageStatus {
    const problems = new Map(this.unreadable);
    for (const [path, p] of this.pending) {
      if (p.orphan) problems.set(path, "this base isn't in the vault; its settings are kept in plugin data");
      else if (this.failed.has(path)) problems.set(path, this.failed.get(path)!);
    }
    let text = this.busyText ?? "";
    if (!text) {
      const count = this.savedCount();
      text =
        this.mode === "plugin"
          ? "Saved in plugin data"
          : `${MODE_NAMES[this.mode]} · ${count ? `settings for ${plural(count, "base")}` : "no base has its own settings yet"}`;
      if (this.note) text += ` · ${this.note}`;
    }
    return {
      busy: this.busyText !== null,
      text,
      problems: [...problems].map(([path, reason]) => ({ path, reason })),
    };
  }

  private savedCount(): number {
    return [...this.stored.keys()].filter((p) => p !== ALL_BASES).length;
  }

  onStatus(cb: (s: StorageStatus) => void): () => void {
    this.listeners.add(cb);
    cb(this.status());
    return () => this.listeners.delete(cb);
  }

  private emit(busyText: string | null, note?: string): void {
    this.busyText = busyText;
    if (note !== undefined) this.note = note;
    const s = this.status();
    for (const cb of [...this.listeners]) cb(s);
  }

  private clock(): string {
    return new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  /* ---------- memory ---------- */

  private flat(): FlatSettings {
    return {
      formatRules: this.plugin.settings.formatRules,
      readOnlyBases: this.plugin.settings.readOnlyBases,
      disabledFilters: this.plugin.disabledFilters,
    };
  }

  /** Puts per-base configs into the plugin's settings and repaints if needed. */
  private setMemory(configs: ConfigMap): void {
    const next = joinBases(configs);
    // Compare like with like: rules made in the editor list their fields in a
    // different order, which must not count as a change and redraw the panel.
    if (JSON.stringify(next) === JSON.stringify(joinBases(splitByBase(this.flat())))) return;
    this.applyFlat(next);
  }

  private applyFlat(next: FlatSettings): void {
    // Count edits made here that weren't saved yet before the merge result
    // becomes the new starting point. Changes that came in already carry a
    // higher count and are left as they are.
    // On copies: these objects can be shared with what's recorded as saved.
    next = { ...next, formatRules: next.formatRules.map((r) => ({ ...r })) };
    this.plugin.stampRuleRevisions(next.formatRules);
    // Update rules in place: an open rule editor holds on to these objects, and
    // would otherwise go on editing ones nothing reads any more.
    const rules = this.plugin.settings.formatRules;
    const live = new Map(rules.map((r) => [r.id, r]));
    const merged = next.formatRules.map((r) => {
      const old = live.get(r.id);
      if (!old || old === r) return r;
      for (const key of Object.keys(old) as (keyof typeof old)[]) delete old[key];
      return Object.assign(old, r);
    });
    rules.splice(0, rules.length, ...merged);
    this.plugin.settings.readOnlyBases = next.readOnlyBases;
    this.plugin.disabledFilters = next.disabledFilters;
    applyReadOnly(this.plugin);
    this.plugin.refreshConditionalFormatting?.();
    this.plugin.refreshCfUi("storage");
  }

  /** Whether `path` is kept in the chosen place (rules for all bases usually aren't). */
  private owns(path: string): boolean {
    return path !== ALL_BASES || this.mode === "shared";
  }

  /** Bases whose settings in memory differ from what was last saved. */
  private dirtyPaths(cur: ConfigMap): string[] {
    return [...new Set([...cur.keys(), ...this.baseline.keys()])].filter(
      (p) => this.owns(p) && configKey(cur.get(p)) !== (this.baseline.get(p) ?? "")
    );
  }

  /**
   * Rebuilds memory from the stored configs, keeping edits that haven't been
   * written yet. `forced` entries replace whatever memory holds for that base.
   */
  private rebuild(forced: Map<string, BaseConfig | undefined> = new Map()): void {
    const cur = splitByBase(this.flat());
    const dirty = new Set(this.dirtyPaths(cur));
    const next: ConfigMap = new Map(this.stored);
    const put = (path: string, config: BaseConfig | undefined) => {
      if (config) next.set(path, config);
      else next.delete(path);
    };
    if (!this.owns(ALL_BASES)) put(ALL_BASES, cur.get(ALL_BASES));
    for (const [path, p] of this.pending) if (p.orphan) put(path, p.config ?? undefined);
    for (const path of dirty) put(path, cur.get(path));
    for (const [path, config] of forced) put(path, config);
    this.setMemory(next);
    this.settleBaseline(dirty);
  }

  /** Records memory as saved for every base except those in `except`. */
  private settleBaseline(except: Set<string>): void {
    const cur = splitByBase(this.flat());
    for (const path of new Set([...cur.keys(), ...this.baseline.keys()])) {
      if (except.has(path)) continue;
      const key = configKey(cur.get(path));
      this.setBaseline(path, key);
    }
  }

  /**
   * The part of the settings that still belongs in the plugin's own files, or
   * null when that's all of it.
   */
  pluginShare(): FlatSettings | null {
    if (this.mode === "plugin") return null;
    const toShared = this.mode === "shared" && this.loaded;
    return {
      formatRules: toShared ? [] : this.plugin.settings.formatRules.filter((r) => !r.bases?.length),
      readOnlyBases: [],
      disabledFilters: {},
    };
  }

  /* ---------- files ---------- */

  private file(path: string): TFile | null {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  private bases(): TFile[] {
    return this.app.vault.getFiles().filter((f) => f.extension === "base");
  }

  /** The files Live refresh should also watch for this base. */
  filesBehind(basePath: string): string[] {
    if (this.mode === "companion") return [companionPathForBase(basePath)];
    if (this.mode === "shared") return [this.sharedPath];
    return [];
  }

  private parseJson(text: string): Record<string, unknown> {
    if (!text.trim()) return {};
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new UnreadableConfigError("the settings file isn't valid JSON");
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      throw new UnreadableConfigError("the settings file isn't in a form this plugin knows");
    }
    return v as Record<string, unknown>;
  }

  /** The `bases` section of the shared file. */
  private sharedBases(doc: Record<string, unknown>): Record<string, unknown> {
    if (typeof doc.version === "number" && doc.version > CONFIG_VERSION) {
      throw new UnreadableConfigError("saved by a newer version of Bases Toolbox");
    }
    const b = doc.bases;
    if (b === undefined || b === null) return {};
    if (typeof b !== "object" || Array.isArray(b)) {
      throw new UnreadableConfigError("the settings file isn't in a form this plugin knows");
    }
    return b as Record<string, unknown>;
  }

  /** Reads one base's settings from its own file. */
  private async readOne(mode: "base" | "companion", path: string): Promise<BaseConfig | undefined> {
    const file = this.file(mode === "base" ? path : companionPathForBase(path));
    if (!file) return undefined;
    const raw = await this.app.vault.read(file);
    return readConfig(mode === "base" ? rawBlock(raw, yaml) : this.parseJson(raw));
  }

  /** Reads every setting kept in a place. Never throws. */
  async scan(mode: StorageMode, sharedPath = this.sharedPath, onProgress?: (p: MoveProgress) => void): Promise<Scan> {
    const configs: ConfigMap = new Map();
    const unreadable = new Map<string, string>();
    if (mode === "shared") {
      const file = this.file(sharedPath);
      if (file) {
        try {
          const bases = this.sharedBases(this.parseJson(await this.app.vault.read(file)));
          for (const [path, raw] of Object.entries(bases)) {
            try {
              const config = readConfig(raw);
              if (config) configs.set(path, config);
            } catch (e) {
              unreadable.set(path, reasonOf(e));
            }
          }
        } catch (e) {
          unreadable.set(sharedPath, reasonOf(e));
        }
      }
    } else if (mode !== "plugin") {
      const paths =
        mode === "base"
          ? this.bases().map((f) => f.path)
          : this.app.vault
              .getFiles()
              .map((f) => baseForCompanionPath(f.path))
              .filter((p): p is string => p !== null);
      let done = 0;
      const readNext = async (path: string): Promise<void> => {
        try {
          const config = await this.readOne(mode, path);
          if (config) configs.set(path, config);
        } catch (e) {
          unreadable.set(path, reasonOf(e));
        }
        done++;
        onProgress?.({ text: `Reading ${baseNameOf(path)}`, done, total: paths.length });
      };
      // A few at a time: quick on a network drive without flooding it.
      for (let i = 0; i < paths.length; i += 8) await Promise.all(paths.slice(i, i + 8).map(readNext));
    }
    return { configs, unreadable };
  }

  private async ensureFolder(path: string): Promise<void> {
    const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) {
      await this.app.vault.createFolder(dir);
    }
  }

  private async writeText(path: string, change: (raw: string) => string): Promise<void> {
    const file = this.file(path);
    if (file) {
      await this.app.vault.process(file, change);
      return;
    }
    await this.ensureFolder(path);
    await this.app.vault.create(path, change(""));
  }

  /**
   * Throws if the settings in a file aren't ours to overwrite: unreadable, from
   * a newer version, or changed since they were last read (`expected`).
   */
  private checkUnchanged(raw: unknown, next: BaseConfig | null, expected?: string): void {
    readConfig(next); // never write something we couldn't read back
    const key = configKey(readConfig(raw));
    if (expected !== undefined && key !== expected && key !== configKey(next)) throw new Error(CHANGED);
  }

  /** Writes one base's settings into its own file. Null clears them. */
  private async writeOne(
    mode: "base" | "companion",
    path: string,
    config: BaseConfig | null,
    expected?: string
  ): Promise<void> {
    if (mode === "companion") {
      const target = companionPathForBase(path);
      if (!config && !this.file(target)) return;
      await this.writeText(target, (raw) => {
        this.checkUnchanged(this.parseJson(raw), config, expected);
        return `${JSON.stringify(config ?? { version: CONFIG_VERSION }, null, 2)}\n`;
      });
      return;
    }
    const file = this.file(path);
    if (!file) throw new Error("this base isn't in the vault");
    // An open base tab may hold a change it hasn't saved. Save that first, so
    // the two don't have to be merged.
    for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
      const view = leaf.view as unknown as { file?: TFile; dirty?: boolean; save?: () => Promise<void> };
      if (view.file === file && view.dirty && view.save) await view.save();
    }
    await this.app.vault.process(file, (raw) => {
      this.checkUnchanged(rawBlock(raw, yaml), config, expected);
      return setBlock(raw, config, yaml);
    });
  }

  /** Writes several bases into the shared file in one go; returns any it had to refuse. */
  private async writeShared(
    path: string,
    changes: Map<string, BaseConfig | null>,
    expected?: (path: string) => string
  ): Promise<Map<string, string>> {
    const refused = new Map<string, string>();
    await this.writeText(path, (raw) => {
      refused.clear();
      const doc = this.parseJson(raw);
      const bases = { ...this.sharedBases(doc) };
      for (const [base, config] of changes) {
        try {
          this.checkUnchanged(bases[base], config, expected?.(base));
        } catch (e) {
          refused.set(base, reasonOf(e));
          continue;
        }
        if (config) bases[base] = config;
        else delete bases[base];
      }
      const sorted = Object.fromEntries(Object.keys(bases).sort().map((k) => [k, bases[k]]));
      return `${JSON.stringify({ ...doc, version: CONFIG_VERSION, bases: sorted }, null, 2)}\n`;
    });
    return refused;
  }

  /** Writes a batch; returns the ones that failed, with the reason. */
  private async writeMany(
    mode: StorageMode,
    sharedPath: string,
    changes: Map<string, BaseConfig | null>,
    onEach?: (path: string, done: number) => void,
    expected?: (path: string) => string
  ): Promise<Map<string, string>> {
    const failed = new Map<string, string>();
    if (mode === "plugin" || !changes.size) return failed;
    if (mode === "shared") {
      try {
        onEach?.(sharedPath, 0);
        return await this.writeShared(sharedPath, changes, expected);
      } catch (e) {
        for (const path of changes.keys()) failed.set(path, reasonOf(e));
      }
      return failed;
    }
    let done = 0;
    for (const [path, config] of changes) {
      onEach?.(path, done);
      try {
        await this.writeOne(mode, path, config, expected?.(path));
      } catch (e) {
        failed.set(path, reasonOf(e));
      }
      done++;
    }
    return failed;
  }

  /* ---------- saving ---------- */

  private failed = new Map<string, string>();

  private get journalPath(): string {
    return `${this.plugin.manifest.dir}/${JOURNAL_REL}`;
  }

  private async writeJournal(): Promise<void> {
    const text = this.pending.size
      ? JSON.stringify({ version: CONFIG_VERSION, mode: this.mode, pending: Object.fromEntries(this.pending) }, null, 2)
      : "";
    if (text === this.journalText) return;
    await this.app.vault.adapter.write(this.journalPath, text || "{}");
    this.journalText = text;
  }

  private async readJournal(): Promise<void> {
    this.pending.clear();
    try {
      if (!(await this.app.vault.adapter.exists(this.journalPath))) return;
      const doc = this.parseJson(await this.app.vault.adapter.read(this.journalPath));
      if (doc.mode !== this.mode || typeof doc.pending !== "object" || !doc.pending) return;
      for (const [path, raw] of Object.entries(doc.pending as Record<string, unknown>)) {
        const p = raw as { config?: unknown; orphan?: unknown } | null;
        if (!p || typeof p !== "object") continue;
        try {
          const seen = (raw as { seen?: unknown }).seen;
          this.pending.set(path, {
            config: readConfig(p.config) ?? null,
            ...(typeof seen === "string" ? { seen } : {}),
            ...(p.orphan === true ? { orphan: true } : {}),
          });
        } catch (e) {
          console.error(`[Bases Toolbox] Could not read unsaved settings for ${path}.`, e);
        }
      }
      // Compared with the next write, so a journal that's done with is emptied.
      this.journalText = JSON.stringify({ version: CONFIG_VERSION, mode: this.mode, pending: Object.fromEntries(this.pending) }, null, 2);
    } catch (e) {
      console.error("[Bases Toolbox] Could not read unsaved base settings.", e);
    }
  }

  /**
   * Called on every settings save, before the plugin's own files are written.
   * Notes what still has to reach its file, then schedules that write.
   */
  async noteChanges(): Promise<void> {
    if (this.mode === "plugin" || !this.loaded) return;
    numberRules(this.plugin.settings.formatRules);
    const cur = splitByBase(this.flat());
    const dirty = this.notePending(cur);
    if (dirty.size) {
      this.emit("Saving…");
      this.scheduleFlush();
    }
    await this.writeJournal();
  }

  /** The shared file was deleted while its settings are still in use here. */
  private sharedGone(): boolean {
    return this.loaded && this.mode === "shared" && this.stored.size > 0 && !this.file(this.sharedPath);
  }

  /** Lists everything memory holds that its file doesn't. Returns the edited bases. */
  private notePending(cur: ConfigMap): Set<string> {
    const dirty = new Set(this.dirtyPaths(cur));
    const unsaved = new Set(dirty);
    if (this.sharedGone()) for (const path of cur.keys()) unsaved.add(path);
    for (const path of unsaved) {
      this.pending.set(path, { config: cur.get(path) ?? null, seen: configKey(this.stored.get(path)) });
    }
    for (const [path, p] of [...this.pending]) {
      if (!unsaved.has(path) && !p.orphan) this.pending.delete(path);
    }
    return dirty;
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(() => void this.flush(), WRITE_DELAY_MS);
  }

  /** Writes every unsaved base to its file now. */
  flush(): Promise<void> {
    if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
    this.flushTimer = null;
    return this.enqueue(() => this.flushNow());
  }

  /** Runs storage work one piece at a time, so reads and writes never cross. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.working++;
    const run = this.queue.then(work);
    this.queue = run
      .catch((e) => console.error("[Bases Toolbox] Base settings storage failed.", e))
      .then(() => this.working--);
    return run;
  }

  /**
   * Whether quitting now has to wait. Includes work under way in every mode:
   * a move out of plugin data still counts as "plugin" until it finishes.
   */
  private busyOrUnsaved(): boolean {
    if (this.working || this.flushTimer !== null) return true;
    return this.loaded && this.mode !== "plugin" && this.dirtyPaths(splitByBase(this.flat())).length > 0;
  }

  private async flushNow(restoreShared = false): Promise<void> {
    if (!this.loaded || this.mode === "plugin") return;
    // A file that couldn't be read may be fine by now, and hold settings we have
    // never seen. Read it before writing over it.
    const unread = this.dirtyPaths(splitByBase(this.flat())).filter(
      (p) => this.unreadable.has(p) || (this.mode === "shared" && this.unreadable.has(this.sharedPath))
    );
    if (unread.length) await this.reload(unread);
    const cur = splitByBase(this.flat());
    const changes = new Map<string, BaseConfig | null>();
    const dirty = new Set(this.dirtyPaths(cur));
    const gone = this.sharedGone();
    for (const path of [...this.failed.keys()]) if (!dirty.has(path)) this.failed.delete(path);
    // The shared file was deleted: write all of it again, not just the change.
    if (gone && (dirty.size || restoreShared)) for (const path of cur.keys()) dirty.add(path);
    for (const path of dirty) {
      const config = cur.get(path) ?? null;
      if (this.mode !== "shared" && !this.file(path) && !(this.mode === "companion" && this.file(companionPathForBase(path)))) {
        // No such base here (deleted, or not synced yet): keep it safe instead.
        if (config) this.pending.set(path, { config, orphan: true });
        else this.pending.delete(path);
        this.stored.delete(path);
        this.markSaved(path, config);
        continue;
      }
      changes.set(path, config);
    }
    if (changes.size) {
      const names = [...changes.keys()];
      this.emit(names.length === 1 ? `Saving ${baseNameOf(names[0])}…` : `Saving settings for ${names.length} bases…`);
      const before = new Map(names.map((p) => [p, configKey(this.stored.get(p))]));
      // Set first: Obsidian reports our own write back while it's happening.
      const at = Date.now();
      for (const [path, config] of changes) {
        // Only put a change back once, so two writers can't chase each other.
        const prior = this.lastWrite.get(path);
        const retried = !!prior?.retried && at - prior.at < 10 * STALE_COPY_WINDOW_MS;
        this.lastWrite.set(path, { prev: before.get(path) ?? "", next: configKey(config), at, retried });
      }
      const failed = await this.writeMany(this.mode, this.sharedPath, changes, undefined, (path) =>
        gone ? "" : configKey(this.stored.get(path))
      );
      const changedOnDisk: string[] = [];
      for (const [path, config] of changes) {
        const reason = failed.get(path);
        if (reason !== undefined) {
          this.lastWrite.delete(path);
          if (reason === CHANGED) changedOnDisk.push(path);
          else this.failed.set(path, reason);
          continue;
        }
        this.failed.delete(path);
        this.pending.delete(path);
        if (config) this.stored.set(path, config);
        else this.stored.delete(path);
        this.markSaved(path, config);
      }
      if (changedOnDisk.length) await this.reload(changedOnDisk); // combines, then saves again
    }
    await this.updateJournal(); // includes anything edited during the write
    const left = this.dirtyPaths(splitByBase(this.flat())).filter((p) => !this.failed.has(p));
    if (left.length) {
      this.scheduleFlush(); // edited again while writing
      return;
    }
    this.emit(null, this.failed.size ? `couldn't save ${plural(this.failed.size, "base")}` : `saved ${this.clock()}`);
  }

  private markSaved(path: string, config: BaseConfig | null): void {
    this.setBaseline(path, configKey(config));
  }

  private setBaseline(path: string, key: string): void {
    if (key) this.baseline.set(path, key);
    else this.baseline.delete(path);
  }

  /**
   * Three-way merge of one base against its baseline. A late copy from a device
   * that hadn't seen our last save isn't detected (beyond an exact match of
   * what we replaced): it reads as that device's edit, and can undo our save
   * or leave a conflict copy. A guess at staleness could undo a real edit.
   */
  private mergeWithBaseline(path: string, mine: BaseConfig | undefined, theirs: BaseConfig | undefined): BaseConfig | undefined {
    const before = configFromKey(this.baseline.get(path));
    // Nothing to compare against (or the file held nothing): every rule from
    // both is kept, ours winning where both have the same one, as before.
    if (!before) return combineConfigs(mine, theirs);
    // The file's settings gone altogether is more often another device
    // clearing them after moving elsewhere than deleting every one, so ours
    // are kept; the new place is read when the switch arrives.
    if (!theirs && mine) return mine;
    return mergeConfig(path, before, mine, theirs);
  }

  /* ---------- loading ---------- */

  install(): void {
    this.app.workspace.onLayoutReady(() => void this.start());
  }

  private async start(): Promise<void> {
    await this.plugin.dataReady;
    const { vault, workspace } = this.app;
    this.plugin.registerEvent(vault.on("modify", (f) => this.fileChanged(f)));
    this.plugin.registerEvent(vault.on("create", (f) => this.fileChanged(f)));
    this.plugin.registerEvent(vault.on("delete", (f) => this.fileRemoved(f.path)));
    this.plugin.registerEvent(vault.on("rename", (f, old) => this.fileRenamed(f, old)));
    this.plugin.registerEvent(
      workspace.on("quit", (tasks) => {
        // Obsidian shows "Saving..." for any task, even one with nothing to do.
        if (this.busyOrUnsaved()) tasks.add(() => this.flush());
      })
    );
    this.plugin.register(() => {
      if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
      if (this.flushTimer !== null) void this.flush();
      this.listeners.clear();
    });
    await this.reloadAll();
    const hint = window.setTimeout(() => void this.suggestFoundSettings(), 3000);
    this.plugin.register(() => window.clearTimeout(hint));
  }

  /** Reads everything again from where it lives. */
  reloadAll(): Promise<void> {
    return this.enqueue(() => this.reloadNow());
  }

  private async reloadNow(agreed?: (path: string) => BaseConfig | undefined): Promise<void> {
    if (this.mode === "plugin") {
      this.loaded = true;
      this.emit(null);
      return;
    }
    if (this.sharedGone()) return this.flushNow(true); // deleted: write it again from memory
    this.emit("Loading base settings…");
    const first = !this.loaded;
    if (first) await this.readJournal();
    const { configs, unreadable } = await this.scan(this.mode, this.sharedPath, (p) =>
      this.emit(`Loading base settings… ${p.done} of ${p.total}`)
    );
    this.unreadable = unreadable;
    const noFile = this.mode === "shared" && unreadable.has(this.sharedPath);
    if (noFile && !first) {
      // The whole file is unreadable. Keep what's in memory; don't empty it.
      this.emit(null, "couldn't read the settings file");
      return;
    }
    const cur = splitByBase(this.flat());
    const forced = new Map<string, BaseConfig | undefined>();
    if (first) {
      // Anything already in memory was added while this was loading. Right
      // after following another device's switch, `agreed` says what each base
      // held when both devices last agreed, so a rule changed on only one side
      // takes that change and one changed on both keeps both versions.
      for (const [path, config] of cur) {
        if (this.owns(path)) forced.set(path, combineConfigs(configs.get(path), config, agreed?.(path)));
      }
      // With no readable file to compare against, the journal is all there is.
      const noneToCompare = noFile || (this.mode === "shared" && !this.file(this.sharedPath));
      for (const [path, p] of this.pending) {
        if (p.orphan) continue;
        const alone = noneToCompare || unreadable.has(path);
        forced.set(path, alone ? (p.config ?? undefined) : this.settle(path, p, configs.get(path)));
      }
    } else {
      // Edited here and changed in the file: keep both.
      const dirty = new Set(this.dirtyPaths(cur));
      for (const path of dirty) {
        const config = configs.get(path);
        if (!unreadable.has(path) && configKey(config) !== configKey(this.stored.get(path))) {
          forced.set(path, this.mergeWithBaseline(path, cur.get(path), config));
        }
      }
      // Not edited here, but the file brings back an older version of a rule
      // (a lower edit count than what was last agreed): merge, so it can't
      // replace the newer one.
      for (const [path, config] of configs) {
        if (dirty.has(path) || unreadable.has(path) || !this.owns(path)) continue;
        if (hasOlderRules(configFromKey(this.baseline.get(path)), config)) {
          forced.set(path, this.mergeWithBaseline(path, cur.get(path), config));
        }
      }
    }
    // Settings that were waiting for a base that's here now.
    for (const [path, p] of [...this.pending]) {
      if (!p.orphan || !(this.file(path) || configs.has(path))) continue;
      this.pending.delete(path);
      forced.set(path, combineConfigs(p.config ?? undefined, configs.get(path)));
    }
    // A base that can't be read right now keeps the settings it had.
    for (const path of unreadable.keys()) {
      const kept = this.stored.get(path);
      if (kept) configs.set(path, kept);
    }
    this.stored = configs;
    this.loaded = true;
    this.rebuild(forced);
    for (const path of forced.keys()) this.markSaved(path, this.stored.get(path) ?? null);
    this.emit(null, noFile ? "couldn't read the settings file" : `loaded ${this.clock()}`);
    // Saving also clears out of the plugin's files what now lives elsewhere.
    if (forced.size) await this.plugin.savePluginData();
    else if (first) await this.writeJournal();
  }

  /** An edit noted before a restart, against what its file holds now. */
  private settle(path: string, p: Pending, file: BaseConfig | undefined): BaseConfig | undefined {
    const now = configKey(file);
    if (now === p.seen) return p.config ?? undefined; // the file didn't change
    // We didn't change it: take the file, unless it brings back older versions.
    if (configKey(p.config) === p.seen && !hasOlderRules(configFromKey(p.seen), file)) return file;
    // An entry without a record of the file can't tell their edits from ours.
    if (p.seen === undefined || (p.seen && !configFromKey(p.seen))) return combineConfigs(p.config ?? undefined, file);
    return mergeConfig(path, configFromKey(p.seen), p.config ?? undefined, file);
  }

  /** Plugin settings synced from another device that has picked another place. */
  adopt(mode: StorageMode, sharedPath: string): Promise<void> {
    return this.enqueue(async () => {
      const s = this.plugin.settings;
      const from = this.mode;
      if (mode === from && (mode !== "shared" || sharedPath === this.sharedPath)) return;
      // Taken before the flush: an edit still waiting to save hasn't been
      // seen by the other device, so it mustn't count as agreed.
      const baseline = new Map(this.baseline);
      await this.flushNow();
      this.loaded = false; // until the new place is read, the plugin's files keep what they have
      s.baseSettingsStorage = mode;
      s.baseSettingsSharedPath = sharedPath;
      const waiting = [...this.pending].filter(([, p]) => p.orphan);
      // What each base held when both devices last agreed. Coming from the
      // plugin's own files, that's what they held (filled in below once read).
      let agreed: ((path: string) => BaseConfig | undefined) | undefined =
        from === "plugin" ? undefined : (path) => (path === ALL_BASES && from !== "shared" ? undefined : configFromKey(baseline.get(path)));
      for (const map of [this.stored, this.baseline, this.pending, this.unreadable, this.failed, this.lastWrite]) map.clear();
      // Going on matters more than the journal: nothing saves until this is done.
      await this.writeJournal().catch((e) => console.error("[Bases Toolbox] Could not write unsaved settings.", e));
      for (const [path, p] of waiting) if (mode !== "plugin") this.pending.set(path, p);
      // The other device may just have put settings into the plugin's own files.
      const read = await this.plugin.readBaseSettingsFiles();
      if (read) {
        numberRules(read.disk.formatRules);
        numberRules(s.formatRules);
        const disk = splitByBase(read.disk);
        // What each base held when both devices last agreed, so an edit made
        // on only one side wins, and one made on both keeps both versions.
        const before = splitByBase(read.before);
        agreed = (path) =>
          from === "plugin" || (path === ALL_BASES && from !== "shared")
            ? before.get(path)
            : configFromKey(baseline.get(path));
        const merged = mergeForMove(splitByBase(this.flat()), disk, "combine", agreed);
        // Rules for all bases stay in the plugin's files unless the shared file
        // is involved, so what's there now is the latest. A switch to the shared
        // file empties them, which doesn't mean they were deleted.
        if (read.hasRules && from !== "shared" && mode !== "shared") {
          const all = disk.get(ALL_BASES);
          if (all) merged.set(ALL_BASES, all);
          else merged.delete(ALL_BASES);
        }
        this.setMemory(merged);
      }
      this.plugin.expectSyncedFiles();
      // What's in memory now is combined with what the new place holds.
      await this.reloadNow(agreed);
      await this.plugin.savePluginData();
    });
  }

  /** Takes in base settings that just arrived in the plugin's own files. */
  absorb(before: FlatSettings, disk: FlatSettings): void {
    if (this.mode === "shared") return;
    if (this.mode === "plugin") return this.applyFlat(applyEdits(before, this.flat(), disk));
    // In the other modes only rules for all bases belong in the plugin's files.
    const shared = (flat: FlatSettings): FlatSettings => ({
      formatRules: flat.formatRules.filter((r) => !r.bases?.length),
      readOnlyBases: [],
      disabledFilters: {},
    });
    const next = applyEdits(shared(before), shared(this.flat()), shared(disk));
    numberRules(next.formatRules);
    const memory = splitByBase(this.flat());
    const all = splitByBase(next).get(ALL_BASES);
    if (all) memory.set(ALL_BASES, all);
    else memory.delete(ALL_BASES);
    this.setMemory(memory);
  }

  /** Which base's settings a vault file holds in the current mode. */
  private baseFor(path: string): string | null {
    if (this.mode === "base") return path.toLowerCase().endsWith(".base") ? path : null;
    if (this.mode === "companion") return baseForCompanionPath(path);
    if (this.mode === "shared") return path === this.sharedPath ? path : null;
    return null;
  }

  private fileChanged(f: TAbstractFile): void {
    if (!(f instanceof TFile)) return;
    const base = this.baseFor(f.path);
    if (base !== null) this.queueReload(base);
    // A base arriving that has settings waiting for it.
    else if (f.extension === "base" && this.pending.get(f.path)?.orphan) this.queueReload(f.path);
  }

  private queueReload(path: string): void {
    this.toReload.add(path);
    if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
    this.reloadTimer = window.setTimeout(() => {
      this.reloadTimer = null;
      const paths = [...this.toReload];
      this.toReload.clear();
      void this.enqueue(() => this.reload(paths));
    }, RELOAD_DELAY_MS);
  }

  private async reload(paths: string[]): Promise<void> {
    const mode = this.mode;
    if (mode === "plugin") return;
    let found: Map<string, BaseConfig | undefined>;
    const readable = new Set<string>();
    if (mode === "shared") {
      const { configs, unreadable } = await this.scan("shared");
      for (const p of this.unreadable.keys()) if (!unreadable.has(p)) readable.add(p);
      this.unreadable = unreadable;
      if (unreadable.has(this.sharedPath)) return this.emit(null, "couldn't read the settings file");
      found = new Map([...this.stored.keys()].map((p) => [p, undefined]));
      for (const [p, c] of configs) found.set(p, c);
      for (const p of unreadable.keys()) found.delete(p);
    } else {
      found = new Map();
      for (const path of paths) {
        try {
          found.set(path, await this.readOne(mode, path));
          if (this.unreadable.delete(path)) readable.add(path);
        } catch (e) {
          this.unreadable.set(path, reasonOf(e));
        }
      }
    }

    const dirty = new Set(this.dirtyPaths(splitByBase(this.flat())));
    const forced = new Map<string, BaseConfig | undefined>();
    const rewrite = new Set<string>();
    const changed: string[] = [];
    for (const [path, config] of found) {
      const key = configKey(config);
      const orphan = this.pending.get(path)?.orphan;
      if (orphan) {
        // The base is here now: give it the settings that were waiting for it.
        const kept = this.pending.get(path)?.config ?? undefined;
        this.pending.delete(path);
        forced.set(path, combineConfigs(kept, config));
        rewrite.add(path);
      } else if (key === configKey(this.stored.get(path)) && !readable.has(path)) {
        continue;
      } else {
        const own = this.lastWrite.get(path);
        if (own && !own.retried && key === own.prev && key !== own.next && Date.now() - own.at < STALE_COPY_WINDOW_MS) {
          // Something wrote back the copy it read just before our write.
          own.retried = true;
          forced.set(path, splitByBase(this.flat()).get(path));
          rewrite.add(path);
        } else if (dirty.has(path) || hasOlderRules(configFromKey(this.baseline.get(path)), config)) {
          // Edited here and changed in the file: keep both. Also when the file
          // brings back an older version of a rule (a lower edit count than
          // what was last agreed), so it can't replace the newer one.
          forced.set(path, this.mergeWithBaseline(path, splitByBase(this.flat()).get(path), config));
          rewrite.add(path);
        }
      }
      if (config) this.stored.set(path, config);
      else this.stored.delete(path);
      changed.push(path);
    }
    if (!changed.length) {
      await this.updateJournal();
      return this.emit(null);
    }
    this.rebuild(forced);
    for (const path of rewrite) this.markSaved(path, this.stored.get(path) ?? null);
    const bases = changed.filter((p) => p !== ALL_BASES);
    this.emit(
      null,
      `updated from ${bases.length === 1 ? baseNameOf(bases[0]) : plural(changed.length, "changed file")} ${this.clock()}`
    );
    if (rewrite.size) await this.plugin.savePluginData();
    else await this.updateJournal();
  }

  private async updateJournal(): Promise<void> {
    this.notePending(splitByBase(this.flat()));
    await this.writeJournal();
  }

  private fileRemoved(path: string): void {
    const base = this.baseFor(path);
    if (base === null) return;
    void this.enqueue(async () => {
      if (this.file(path)) return this.reload([base]); // already back (a sync replacing it)
      if (this.mode === "shared") {
        // Losing every base's settings to one deleted file would be harsh: keep
        // them here and in the journal. The next change writes the file again.
        await this.updateJournal();
        this.emit(null, "the settings file is gone; it will be written again with your next change");
        return;
      }
      // The settings lived in that file, so they go with it.
      this.stored.delete(base);
      this.pending.delete(base);
      this.unreadable.delete(base);
      this.failed.delete(base);
      this.rebuild(new Map([[base, undefined]]));
      this.markSaved(base, null);
      await this.writeJournal();
      this.emit(null);
    });
  }

  private fileRenamed(f: TAbstractFile, old: string): void {
    if (!(f instanceof TFile)) return;
    if (this.mode === "shared" && old === this.sharedPath) {
      const check = checkSharedPath(f.path, this.app.vault.configDir);
      if ("path" in check && check.path === f.path) {
        this.plugin.settings.baseSettingsSharedPath = f.path;
        void this.plugin.savePluginData();
      } else {
        this.fileRemoved(old);
      }
      return;
    }
    const wasBase = old.toLowerCase().endsWith(".base");
    if (wasBase && f.extension === "base") {
      void this.enqueue(() => this.baseRenamed(old, f.path));
      return;
    }
    if (this.baseFor(old) !== null) this.fileRemoved(old);
    if (this.baseFor(f.path) !== null) this.fileChanged(f);
  }

  /** Everything that names the base follows it to its new path. */
  private async baseRenamed(old: string, path: string): Promise<void> {
    if (this.mode === "companion") {
      const from = this.file(companionPathForBase(old));
      const to = companionPathForBase(path);
      if (from && from.path !== to) {
        try {
          const leftover = this.file(to);
          if (leftover) {
            // From a base that used to have this name and is gone.
            await this.trash(leftover);
            for (const map of [this.stored, this.pending, this.unreadable, this.failed]) map.delete(path);
            this.rebuild(new Map([[path, undefined]]));
            this.markSaved(path, null);
          }
          await this.app.vault.rename(from, to);
        } catch (e) {
          console.error(`[Bases Toolbox] Could not move ${from.path}.`, e);
        }
      }
    }
    const cur = splitByBase(this.flat());
    const config = cur.get(old);
    const ownFile =
      this.mode === "base" ||
      (this.mode === "companion" &&
        this.file(companionPathForBase(path)) !== null &&
        (companionPathForBase(old) === companionPathForBase(path) || !this.file(companionPathForBase(old))));
    if (ownFile) {
      const move = <T>(map: Map<string, T>) => {
        const v = map.get(old);
        map.delete(old);
        if (v !== undefined) map.set(path, v);
      };
      move<BaseConfig>(this.stored);
      move(this.baseline);
      move(this.pending);
      move(this.unreadable);
      move(this.failed);
      move(this.lastWrite);
    }
    if (!config) return;
    const s = this.plugin.settings;
    const swap = (p: string) => (p === old ? path : p);
    for (const rule of s.formatRules) {
      if (rule.bases?.includes(old)) rule.bases = [...new Set(rule.bases.map(swap))];
    }
    s.readOnlyBases = [...new Set(s.readOnlyBases.map(swap))];
    const filters = this.plugin.disabledFilters;
    if (filters[old]) {
      filters[path] = [...(filters[path] ?? []), ...filters[old]];
      delete filters[old];
    }
    this.plugin.refreshConditionalFormatting?.();
    applyReadOnly(this.plugin);
    this.plugin.refreshCfUi("storage");
    await this.plugin.savePluginData();
  }

  /**
   * A `.base` restored from an older copy (history revert) keeps the settings
   * it has now rather than going back to old rules.
   */
  keepSettingsIn(current: string, restored: string): string {
    try {
      return setBlock(restored, rawBlock(current, yaml), yaml);
    } catch {
      return restored;
    }
  }

  /* ---------- moving ---------- */

  /** What would move: every base's own settings (and rules for all bases). */
  current(): ConfigMap {
    return splitByBase(this.flat());
  }

  /**
   * Moves settings to another place. Order matters: write the new copies, read
   * them back, switch over, and only then clear the old ones, so an interrupted
   * move never leaves a setting in neither place.
   */
  move(
    target: StorageMode,
    opts: { sharedPath: string; strategy: MergeStrategy; removeOld: boolean },
    onProgress: (p: MoveProgress) => void
  ): Promise<MoveResult> {
    return this.enqueue(async () => {
      if (!this.loaded) throw new Error("Your settings are still loading. Try again in a moment.");
      const from = this.mode;
      const fromShared = this.sharedPath;
      const result: MoveResult = { ok: false, moved: 0, failed: [], leftBehind: [] };
      const notRead = [...this.unreadable].map(([path, reason]) => ({ path, reason: `not moved: ${reason}` }));
      if (from === target && (target !== "shared" || fromShared === opts.sharedPath)) return { ...result, ok: true };
      this.moving = true;
      this.emit(`Moving base settings to: ${MODE_NAMES[target]}…`);
      try {
        onProgress({ text: "Saving a backup", done: 0, total: 0 });
        await this.flushNow();
        this.emit(`Moving base settings to: ${MODE_NAMES[target]}…`);
        numberRules(this.plugin.settings.formatRules);
        const mine = splitByBase(this.flat());
        await this.backup(mine);

        onProgress({ text: "Checking what's already there", done: 0, total: 0 });
        const theirs = await this.scan(target, opts.sharedPath);
        const sharedBroken = theirs.unreadable.get(opts.sharedPath);
        if (target === "shared" && sharedBroken !== undefined) {
          result.failed.push({ path: opts.sharedPath, reason: sharedBroken });
          return result;
        }
        const final = mergeForMove(mine, theirs.configs, opts.strategy);
        // Rules for all bases only travel with the shared file; otherwise they
        // stay in plugin data.
        const toShared = target === "shared";

        const changes = new Map<string, BaseConfig | null>();
        const orphans = new Map<string, BaseConfig>();
        if (target !== "plugin") {
          for (const path of new Set([...final.keys(), ...theirs.configs.keys()])) {
            if (path === ALL_BASES && !toShared) continue;
            const config = final.get(path) ?? null;
            const differs = configKey(config) !== configKey(theirs.configs.get(path));
            if (config && differs && !toShared && !this.file(path)) {
              orphans.set(path, config);
              continue;
            }
            if (differs) {
              changes.set(path, config);
            }
          }
        }
        const total = changes.size;
        const failed = await this.writeMany(target, opts.sharedPath, changes, (path, done) =>
          onProgress({ text: `Writing ${baseNameOf(path)}`, done, total })
        );
        onProgress({ text: "Checking the new copies", done: total, total });
        const written = target === "plugin" ? null : await this.scan(target, opts.sharedPath);
        for (const [path, config] of changes) {
          if (failed.has(path)) continue;
          if (configKey(written?.configs.get(path)) !== configKey(readConfig(config))) {
            failed.set(path, "the new copy didn't match when read back");
          }
        }
        for (const [path, reason] of failed) result.failed.push({ path, reason });
        if (changes.size && failed.size === changes.size) return result; // nothing got through: stay put

        // Switch over. Edits made during the move are laid on top and saved next.
        const now = splitByBase(this.flat());
        const edited = new Map<string, BaseConfig | undefined>();
        for (const path of new Set([...now.keys(), ...mine.keys()])) {
          if (configKey(now.get(path)) !== configKey(mine.get(path))) edited.set(path, now.get(path));
        }
        this.plugin.settings.baseSettingsStorage = target;
        this.plugin.settings.baseSettingsSharedPath = opts.sharedPath;
        this.stored = written?.configs ?? new Map();
        this.unreadable = new Map([...(written?.unreadable ?? [])]);
        this.pending.clear();
        this.failed.clear();
        this.lastWrite.clear();
        this.baseline.clear();
        for (const [path, config] of orphans) this.pending.set(path, { config, orphan: true });
        for (const [path, reason] of failed) {
          this.pending.set(path, { config: final.get(path) ?? null });
          this.failed.set(path, reason);
        }
        for (const [path, config] of edited) {
          if (config) final.set(path, config);
          else final.delete(path);
        }
        this.setMemory(final);
        this.settleBaseline(new Set([...failed.keys(), ...edited.keys()]));
        for (const path of [...failed.keys(), ...edited.keys()]) this.markSaved(path, this.stored.get(path) ?? null);

        result.leftBehind.push(...notRead);
        onProgress({ text: "Saving", done: total, total });
        await this.writeJournal();
        this.dismissHint(from, !opts.removeOld);
        this.dismissHint(target, false);
        await this.plugin.savePluginData();

        if (opts.removeOld && from !== "plugin") {
          const left = await this.removeCopies(from, fromShared, failed, (path, done, n) =>
            onProgress({ text: `Clearing the old copy: ${baseNameOf(path)}`, done, total: n })
          );
          result.leftBehind.push(...left);
          if (left.length) {
            this.dismissHint(from, true);
            await this.plugin.savePluginData();
          }
        }
        result.ok = true;
        result.moved = [...final.keys()].filter((p) => p !== ALL_BASES && !failed.has(p) && !orphans.has(p)).length;
        return result;
      } finally {
        this.moving = false;
        this.emit(null, result.ok ? `moved ${this.clock()}` : "");
      }
    });
  }

  /** A copy of everything before a move, kept in the plugin folder. */
  private async backup(configs: ConfigMap): Promise<void> {
    const adapter = this.app.vault.adapter;
    const dir = `${this.plugin.manifest.dir}/backups`;
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await adapter.write(
      `${dir}/base-settings-${stamp}.json`,
      JSON.stringify({ version: CONFIG_VERSION, from: this.mode, bases: Object.fromEntries(configs) }, null, 2)
    );
  }

  /** Clears a place after its settings moved elsewhere. Files go to the trash. */
  private async removeCopies(
    mode: StorageMode,
    sharedPath: string,
    keep: Map<string, string>,
    onEach: (path: string, done: number, total: number) => void
  ): Promise<{ path: string; reason: string }[]> {
    const problems: { path: string; reason: string }[] = [];
    const attempt = async (path: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (e) {
        problems.push({ path, reason: reasonOf(e) });
      }
    };
    if (mode === "shared") {
      const file = this.file(sharedPath);
      const { configs, unreadable } = await this.scan("shared", sharedPath);
      if (!file || unreadable.has(sharedPath)) return problems;
      onEach(sharedPath, 0, 1);
      await attempt(sharedPath, async () => {
        if (!keep.size && !unreadable.size) return this.trash(file);
        // Something in it didn't move. Take out only what did.
        const moved = [...configs.keys()].filter((p) => !keep.has(p));
        await this.writeShared(sharedPath, new Map(moved.map((p) => [p, null])));
      });
      return problems;
    }
    const { configs } = await this.scan(mode, sharedPath);
    const paths = [...configs.keys()].filter((p) => !keep.has(p));
    if (mode === "companion") {
      // Emptied companions hold nothing but still belong to this plugin.
      for (const f of this.app.vault.getFiles()) {
        const base = baseForCompanionPath(f.path);
        if (base === null || keep.has(base) || paths.includes(base)) continue;
        try {
          if (!(await this.readOne("companion", base))) paths.push(base);
        } catch {
          /* not readable, so not ours to remove */
        }
      }
    }
    let done = 0;
    for (const path of paths) {
      onEach(path, done++, paths.length);
      await attempt(path, async () => {
        if (mode === "base") return this.writeOne("base", path, null);
        const file = this.file(companionPathForBase(path));
        if (file) await this.trash(file);
      });
    }
    return problems;
  }

  private async trash(file: TFile): Promise<void> {
    // From Obsidian 1.15.1 this reports false when the system trash refuses a
    // file and leaves it in place; the vault's own trash always works.
    const done: unknown = await this.app.fileManager.trashFile(file);
    if (done === false) await this.app.vault.trash(file, false);
  }

  /* ---------- settings that arrived from another device ---------- */

  private dismissHint(mode: StorageMode, dismissed: boolean): void {
    const s = this.plugin.settings;
    const set = new Set(s.baseSettingsHintDismissed);
    if (dismissed) set.add(mode);
    else set.delete(mode);
    s.baseSettingsHintDismissed = [...set];
  }

  /** Offers to switch when synced files hold settings this device isn't using. */
  private async suggestFoundSettings(): Promise<void> {
    const skip = new Set<StorageMode>(["plugin", this.mode, ...this.plugin.settings.baseSettingsHintDismissed]);
    for (const mode of STORAGE_MODES) {
      if (skip.has(mode)) continue;
      const { configs } = await this.scan(mode);
      if (!configs.size || this.moving) continue;
      const where =
        mode === "base"
          ? `inside ${plural(configs.size, ".base file")}`
          : mode === "companion"
            ? `next to ${plural(configs.size, "base")}`
            : `in ${this.sharedPath}`;
      const notice = new Notice(
        createFragment((f) => {
          f.createDiv({
            text: `[Bases Toolbox] Found settings ${where}, probably from another device. This device keeps its own in: ${MODE_NAMES[this.mode]}.`,
          });
          const row = f.createDiv({ cls: "bases-toolbox-storage-notice" });
          row.createEl("button", { cls: "mod-cta", text: "Review" }).addEventListener("click", () => {
            notice.hide();
            this.plugin.openBaseSettingsStorage(mode);
          });
          row.createEl("button", { text: "Don't ask again" }).addEventListener("click", () => {
            notice.hide();
            this.dismissHint(mode, true);
            void this.plugin.savePluginData();
          });
        }),
        0
      );
      return; // one question at a time
    }
  }
}
