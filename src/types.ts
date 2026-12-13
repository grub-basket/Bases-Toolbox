export interface ChangeRecord {
  path: string;
  property: string;
  /** Value before the change (absent when the operation created the property). */
  oldValue: unknown;
  /**
   * Value the operation wrote. Undefined only in entries migrated from the
   * pre-history format; those revert unconditionally.
   */
  newValue?: unknown;
  /** True when the operation created the property; revert deletes it. */
  created?: boolean;
  /** True when the operation deleted the property; revert restores oldValue. */
  deleted?: boolean;
}

/**
 * A whole-file snapshot, for operations that change more than frontmatter
 * (note merges rewrite bodies, trash sources, and re-point backlinks). Revert
 * restores `content` verbatim — recreating the file when it was `removed`.
 */
export interface FileSnapshot {
  path: string;
  /** Full file content before the operation. */
  content: string;
  /** "removed" = the op trashed it (revert recreates); "modified" = overwrite. */
  kind: "modified" | "removed";
}

/**
 * How to undo ONE base-view operation surgically — by applying the inverse to
 * the file as it is NOW, instead of restoring a whole-file snapshot (which
 * would also wipe any later changes to the same base).
 *
 * `op` is the action to PERFORM in order to undo, not the action that was done:
 * undoing a rename is another rename, undoing a duplicate is a remove, and
 * undoing a delete is an insert.
 */
export interface ViewOpUndo {
  /** The `.base` file the operation touched. */
  path: string;
  op: "rename" | "remove" | "insert" | "move" | "order";
  /** rename: what the view is called now, and the name to put back. */
  currentName?: string;
  previousName?: string;
  /** remove (undo of an add/duplicate): which view to take out again. */
  name?: string;
  /** remove/insert: where it sat, used to disambiguate same-named views. */
  index?: number;
  /** insert (undo of a delete): the whole view node to put back. */
  node?: Record<string, unknown>;
  /** move: put the view back by moving it from `fromIndex` to `toIndex`. */
  fromIndex?: number;
  toIndex?: number;
  /** order (column manager): which view's column list was rewritten. */
  viewName?: string;
  /**
   * order: the `order:` array to put back — or `null` when the view had NO
   * explicit order and the operation materialised one, in which case the undo
   * deletes the key again so Bases resumes picking the columns itself.
   */
  previousOrder?: string[] | null;
  /**
   * order: the list the operation wrote. Revert refuses if the view's order
   * no longer matches this — same "don't clobber newer work" stance as the
   * property-level revert.
   */
  expectedOrder?: string[];
}

export interface HistoryEntry {
  property: string;
  /** Display string of the value that was matched, or null for "all values". */
  find: string | null;
  replace: string;
  timestamp: number;
  changes: ChangeRecord[];
  /** Set once the entry has been fully reverted. */
  revertedAt?: number;
  /** Which feature produced the entry (find & replace, bulk edit, rollup…). */
  source?: string;
  /**
   * Whole-file snapshots. Present for operations (note merges) that can't be
   * revved by the property-diff path; when set, revert restores these instead
   * of walking `changes` (which is empty for such entries).
   */
  fileSnapshots?: FileSnapshot[];
  /**
   * Surgical undo for a base-view operation. Preferred over `fileSnapshots`
   * when present: it leaves later changes to the same base intact. Entries
   * written before 0.1.53 only have the snapshot, so revert falls back to that.
   */
  viewUndo?: ViewOpUndo;
  /**
   * Frontmatter KEY-ORDER changes (the "Reorder properties" tool). Values never
   * change, only the order of keys, so this can't be expressed as `changes`.
   * Revert puts each note's keys back in `before` order — but only while the
   * note still has exactly the `after` order (unless forced), so a note edited
   * since isn't reshuffled behind the user's back.
   */
  keyOrder?: KeyOrderChange[];
}

/** One note's frontmatter key order before and after a reorder. */
export interface KeyOrderChange {
  path: string;
  before: string[];
  after: string[];
}

/** A folder in a duplicate-finder scope, with whether it reaches into subfolders. */
export interface FolderScope {
  path: string;
  /** true = the folder AND all its subfolders; false = only its direct files. */
  recursive: boolean;
}

export interface BasesToolboxSettings {
  /** Swallow ArrowUp/ArrowDown and scroll-wheel spin on number property inputs. */
  blockArrowAndWheel: boolean;
  /** Swallow character keys other than digits, "." and "-" on number property inputs. */
  digitsOnlyTyping: boolean;
  /** Max history entries to keep; null = unlimited. Oldest are dropped first. */
  historyCap: number | null;
  /** Stack list-property pills vertically in Bases table cells. */
  multilineListCells: boolean;
  /** Whether the "raise the row height" tip was already shown once on enable. */
  multilineTipShown: boolean;
  /** Conditional row-coloring rules for Bases views. */
  formatRules: import("./conditional-format").FormatRule[];
  /** Master switch for conditional formatting — off suspends ALL rules without
   * deleting them (and clears any applied colors). */
  cfEnabled: boolean;
  /** Pinned allowed values per property (key: lowercase property name). */
  allowedValues: Record<string, string[]>;
  /** Live-synced property forks (source → target with a transform). */
  propertyForks: import("./property-fork").PropertyForkDef[];
  /** Forks deleted from settings, kept so they can be restored. */
  removedForks: import("./property-fork").PropertyForkDef[];
  /** Last-used companions destination ("" = adjacent to each file). */
  companionsFolder: string;
  /** Legacy include-filter (unused since 0.1.4 — see companionExcludeExts). */
  companionExts: string;
  /** Extensions to EXCLUDE from companioning (comma-separated, no dot). */
  companionExcludeExts: string;
  /** Companion the whole vault (off by default — scope to folders instead). */
  companionVaultWide: boolean;
  /** Folders to limit auto/retroactive companioning to (one path per line). */
  companionFolders: string;
  /** Automatically create companions for newly added non-md files. */
  companionAuto: boolean;
  /**
   * Format-doctor issues the user marked "ignore" (see issueKey() in
   * format-doctor.ts: path + property + JSON of the current value). An ignore
   * only holds while the value is unchanged — if the value changes ("breaks"),
   * the key no longer matches and the issue re-flags.
   */
  ignoredFormatIssues: string[];
  /**
   * Duplicate groups the user marked "ignore" in the duplicate finder. The key
   * is the group's sorted member paths joined with NUL (see groupKey() in
   * merge.ts). Like format-doctor ignores, it only holds while the group is
   * unchanged — add or remove a near-duplicate and the key no longer matches,
   * so the group re-flags for review.
   */
  ignoredDuplicateGroups: string[];
  /** Duplicate finder: LOCK the scan to these folders (empty = whole vault).
   * Each folder scans its subfolders too, or just its top level, per `recursive`. */
  dupIncludeFolders: FolderScope[];
  /** Duplicate finder: folders to skip when scanning (e.g. daily notes). Each
   * excludes its subfolders too, or just its top level, per `recursive`.
   * MIGRATED from the old `string[]` shape (each string → {path, recursive:true}). */
  dupExcludeFolders: FolderScope[];
  /** Duplicate finder: don't name-group date-like / purely numeric basenames
   * (kills the "every daily note is a duplicate" false positives). */
  dupSkipDateLikeNames: boolean;
  /** Duplicate finder: which note in each group is pre-selected as the one to
   * keep. "none" = no default (user picks explicitly). Applied across every
   * merge group in the finder. */
  dupKeepPolicy: "none" | "oldest" | "newest" | "longest";
  /** One-time flag: the ".base" default exclusion has been merged into an
   * existing user's companionExcludeExts. Prevents re-adding it after they
   * deliberately remove it. */
  companionBaseExclusionApplied: boolean;
  /** Launcher features the user pinned, by id ("view:<type>" / "cmd:<command>"
   * / "settings"). Shown in a Favorites section at the top of the launcher. */
  favoriteFeatures: string[];
  /** How many blank property rows a plain "New note with properties" starts
   * with (base-driven creates use the base's columns instead). */
  newNoteMinRows: number;
  /** Read-only: when true, EVERY base is read-only (cells can't be edited). */
  readOnlyAllBases: boolean;
  /** Read-only: individual `.base` file paths made read-only (applies when
   * readOnlyAllBases is off; when it's on, all bases are read-only regardless). */
  readOnlyBases: string[];
  /** Read-only refinement: also hide the toolbar "New" button on read-only
   * bases, so rows can't be added either. Separate opt-in — some teams want
   * append-only bases, others want a hard lock. */
  readOnlyBlockNewRow: boolean;
  /** Literal Enter: with the value-suggestion popup open, Enter commits exactly
   * what was typed instead of the highlighted suggestion — unless the user
   * arrow-navigated to a suggestion first (deliberate pick still works). */
  literalEnter: boolean;
  /** Clicking a Stashpad note's link in a base opens it in the Stashpad view
   * instead of the markdown editor. Off by default — silently redirecting link
   * clicks is surprising unless you asked for it. */
  stashpadLinks: boolean;
  /** Extensions to exclude when the "exclude skipped extensions" command runs
   * on a base (comma/space/newline-separated, dots optional). Nothing happens
   * automatically — the command appends `file.ext != "<ext>"` to the base's
   * top-level filter. Seeded with Stashpad's encrypted-note extension. */
  skipExtensions: string;
  /** Saved CSV-importer setups (folder, mapping, policies) by name — for
   * recurring imports like a provider roster re-imported every month. */
  importPresets: import("./csv-import").ImportPreset[];
  /** Importer setups remembered per destination folder — auto-saved on each
   * import and offered back (one click) the next time that folder is the
   * target. Keyed by normalized folder path. */
  importFolderSetups: Record<string, import("./csv-import").ImportPreset>;
  /** Saved property orders for "Reorder properties in notes" (named presets).
   * Shared, portable shape — see src/property-order.ts for the export format. */
  propertyOrders: import("./property-order").PropertyOrderPreset[];
  /** Default for keys NOT in the reorder list: "after" = put them after the
   * listed keys, "in-place" = leave them where they are. Overridable per run. */
  propertyOrderUnlisted: import("./property-order").UnlistedMode;
  /** Last vault path "Export property orders" wrote to. */
  propertyOrderExportPath: string;
  /** Check the folders behind open bases for changes on disk, on a timer. */
  liveRefresh: boolean;
  /** Seconds between live-refresh checks. */
  liveRefreshSeconds: number;
  /** Where settings that belong to one base are kept (base-settings-storage.ts). */
  baseSettingsStorage: import("./base-settings").StorageMode;
  /** Vault path of the file used by the "shared" storage place. */
  baseSettingsSharedPath: string;
  /** Places whose "found settings from another device" notice was dismissed. */
  baseSettingsHintDismissed: import("./base-settings").StorageMode[];
}

export const DEFAULT_SETTINGS: BasesToolboxSettings = {
  blockArrowAndWheel: true,
  digitsOnlyTyping: true,
  historyCap: null,
  multilineListCells: false,
  multilineTipShown: false,
  formatRules: [],
  cfEnabled: true,
  allowedValues: {},
  propertyForks: [],
  removedForks: [],
  companionsFolder: "",
  companionExts: "",
  companionExcludeExts: "base",
  companionVaultWide: false,
  companionFolders: "",
  companionAuto: false,
  ignoredFormatIssues: [],
  ignoredDuplicateGroups: [],
  dupIncludeFolders: [],
  dupExcludeFolders: [],
  dupSkipDateLikeNames: true,
  dupKeepPolicy: "none",
  // Default false so the one-time migration runs for existing users (whose
  // saved data lacks this flag → falls back to the default).
  companionBaseExclusionApplied: false,
  favoriteFeatures: ["cmd:new-note-with-properties"],
  newNoteMinRows: 5,
  readOnlyAllBases: false,
  readOnlyBases: [],
  readOnlyBlockNewRow: false,
  literalEnter: false,
  stashpadLinks: false,
  skipExtensions: "edtz",
  importPresets: [],
  importFolderSetups: {},
  propertyOrders: [],
  propertyOrderUnlisted: "after",
  propertyOrderExportPath: "property-orders.json",
  liveRefresh: false,
  liveRefreshSeconds: 10,
  baseSettingsStorage: "plugin",
  baseSettingsSharedPath: "bases-toolbox-settings.json",
  baseSettingsHintDismissed: [],
};

/** A filter condition removed from a .base file, kept so it can be re-enabled. */
export interface DisabledFilter {
  /** The raw condition string as it appeared in the .base YAML. */
  text: string;
  /** Which conjunction array it came from. */
  conj: "and" | "or";
  /** "" for base-level filters, otherwise the view name. */
  scope: string;
}

export interface PluginData {
  settings: BasesToolboxSettings;
  /**
   * LEGACY. History now lives in per-domain files under `history/` (see
   * src/store.ts) so data.json stays small and a settings toggle no longer
   * rewrites every history entry. Kept optional so an old data.json still
   * loads — it's migrated into the split files on first run, then dropped.
   */
  history?: HistoryEntry[];
  /** Disabled filters keyed by .base file path. */
  disabledFilters: Record<string, DisabledFilter[]>;
}
