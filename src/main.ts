import { App, Notice, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, debounce, setIcon } from "obsidian";
import { AllowedValuesAuditModal, anyPinViolations, installAllowedValuePicker } from "./allowed-values";
import { FlatSettings, RuleRevisions, STORAGE_MODES, StorageMode, revisionSnapshot, stampRevisions } from "./base-settings";
import { BaseSettingsStorageModal, renderBaseSettingsSection, renderStorageStatus } from "./base-settings-modal";
import { BaseSettingsStorage, checkSharedPath } from "./base-settings-storage";
import { openBulkEdit } from "./bulk-edit";
import {
  CompanionNotesModal,
  MetadataStampModal,
  companionExistingFiles,
  installCompanionAuto,
  parseExts,
  vaultExtensions,
} from "./companion-notes";
import { installCellZoomTracking, openCellZoom } from "./cell-zoom";
import {
  CUSTOM_COLOR,
  DEFAULT_CUSTOM_HEX,
  FormatOp,
  FormatRule,
  FormatScope,
  OP_LABELS,
  RULE_COLORS,
  colorLabel,
  findDuplicateRule,
  installCfRowDrag,
  installConditionalFormatting,
  reorderRules,
  ruleSwatchColor,
  scheduleRedecorate,
  BaseScopeModal,
  VALUELESS_OPS,
} from "./conditional-format";
import { VaultInputSuggest, attachExtensionSuggest, attachFolderSuggest, attachPropertySuggest, attachValueSuggest, extensionSource } from "./suggest";
import { exportBaseCsv } from "./csv-export";
import { CsvImportModal, dismissImportDraft, importDraftInfo } from "./csv-import";
import { CsvImportView, VIEW_TYPE_CSV_IMPORT, openCsvImportView } from "./csv-import-view";
import { PropertiesModal, createNoteWithProperties, editActiveNoteProperties } from "./properties-modal";
import { CsvExportModal, CsvExportView, VIEW_TYPE_CSV_EXPORT, openCsvExportView } from "./csv-export-view";
import { installEmbedOptions } from "./embed-options";
import { generateEmbedReference } from "./embed-reference";
import { openFilterToggle } from "./filter-toggle";
import { openFormulaColumn } from "./formula-column";
import { AliasedLinkAuditModal } from "./link-alias-audit";
import {
  ReadOnlyBasePicker,
  applyReadOnly,
  installReadOnly,
  toggleActiveBaseReadOnly,
  toggleAllBasesReadOnly,
} from "./read-only";
import { installViewManagerButton, openViewManager } from "./view-manager";
import { installColumnManagerButton, openColumnManager } from "./column-manager";
import { openNewGrid } from "./gridsense";
import { installStashpadLinks, warnIfStashpadMissing } from "./stashpad-links";
import { checkNowWithNotice, installLiveRefresh } from "./live-refresh";
import { excludeSkippedExtensions } from "./skip-extensions";
import { ConditionalFormatView, VIEW_TYPE_CONDITIONAL_FORMAT, openConditionalFormatView } from "./conditional-format-view";
import { LauncherView, VIEW_TYPE_LAUNCHER, openLauncher } from "./launcher";
import { FormatDoctorView, VIEW_TYPE_FORMAT_DOCTOR, openFormatDoctor } from "./format-doctor";
import { PropertySuggestModal } from "./find-replace";
import { FindReplaceView, VIEW_TYPE_FIND_REPLACE } from "./find-replace-view";
import { undoLatest } from "./history";
import {
  HISTORY_DOMAINS,
  HistoryChunkStore,
  HistoryDomain,
  JsonStore,
  SETTINGS_BUCKETS,
  SettingsBucket,
  historyDomain,
} from "./store";

/** disabledFilters lives in its own file too (it is not a settings field). */
const FILTERS_REL = "filters.json";
import { HistoryView, VIEW_TYPE_HISTORY, openHistoryView } from "./history-view";
import { InlineFieldMigratorModal } from "./inline-fields";
import { DuplicateFinderModal, DuplicateFinderView, VIEW_TYPE_DUPLICATE_FINDER, openDuplicateFinderView, startMerge } from "./merge";
import { installNumberGuard } from "./number-guard";
import { installLiteralEnter } from "./literal-enter";
import { PropertyIndexView, VIEW_TYPE_PROPERTY_INDEX } from "./property-index";
import {
  ForkPropertyPicker,
  ForkRenameModal,
  TRANSFORM_LABELS,
  detectUnmanagedForks,
  installForkSync,
} from "./property-fork";
import { openRollup } from "./rollup";
import { openKanbanOrder } from "./kanban-order";
import { activeBaseView } from "./base-detect";
import { sanitizePresets } from "./property-order";
import { openPropertyOrder } from "./property-order-modal";
import { renderPropertyOrderSettings } from "./property-order-settings";
import { installKanbanButtons, toggleHideEmptyColumns } from "./kanban-toolbar";
import { openSyncFormula } from "./sync-formula";
import { PropertyCache } from "./scan";
import { BasesToolboxSettings, DEFAULT_SETTINGS, DisabledFilter, HistoryEntry, PluginData } from "./types";

export default class BasesToolboxPlugin extends Plugin {
  settings: BasesToolboxSettings = { ...DEFAULT_SETTINGS };
  /**
   * Resolves once plugin data (settings buckets + history files) has loaded.
   * `onload` deliberately does NOT await that IO: it's ~45 filesystem
   * round-trips (11 history domains + 6 settings buckets, each an exists/list/
   * read), which is instant on an SSD but seconds on a network drive — and it
   * was all on Obsidian's measured load path, earning the "plugin took too
   * long to load" flag. Registration is synchronous; data arrives right after.
   * Every save path awaits this first, so a save can never write the defaults
   * over the user's real data.
   */
  dataReady: Promise<void> = Promise.resolve();
  history: HistoryEntry[] = [];
  disabledFilters: Record<string, DisabledFilter[]> = {};
  propertyCache: PropertyCache = new PropertyCache(this.app);
  /** Loads and saves settings that belong to one base, wherever the user keeps them. */
  baseSettings: BaseSettingsStorage = new BaseSettingsStorage(this);
  /** Debounced re-decorate, set by installConditionalFormatting. */
  refreshConditionalFormatting?: () => void;
  /** Restarts the live-refresh timer after its settings change. Set by installLiveRefresh. */
  restartLiveRefresh?: () => void;
  /** The settings tab, so modals can refresh it live. Set when it mounts. */
  settingTab?: BasesToolboxSettingTab;
  /** The live "pinned values violated" toast, and whether it's currently up. */
  private pinNotice: Notice | null = null;
  /** True while the allowed-values audit modal is open — suppresses the toast
   * (the user is actively resolving violations; a toast reappearing behind the
   * modal reads as "stuck"). Reconciled once on close. */
  auditOpen = false;

  onload(): void {
    installNumberGuard(this);
    installLiteralEnter(this);
    installEmbedOptions(this);
    installCellZoomTracking(this);
    installConditionalFormatting(this);
    installAllowedValuePicker(this);
    installForkSync(this);
    installCompanionAuto(this);
    installReadOnly(this);
    installViewManagerButton(this);
    installColumnManagerButton(this);
    installKanbanButtons(this);
    installStashpadLinks(this);
    installLiveRefresh(this);
    this.baseSettings.install();

    const dirty = () => this.propertyCache.markDirty();
    this.registerEvent(this.app.metadataCache.on("changed", dirty));
    this.registerEvent(this.app.metadataCache.on("deleted", dirty));
    this.registerEvent(this.app.vault.on("rename", dirty));

    // Warn (once, persistently) when a pinned property has out-of-list values,
    // with a one-click path to the audit. Re-checked as the vault changes.
    const checkPins = debounce(() => this.refreshPinViolationNotice(), 1500, false);
    this.app.workspace.onLayoutReady(() => void this.dataReady.then(() => this.refreshPinViolationNotice()));
    // Proactively flag an unfinished CSV import left over from a previous session
    // (crash / close), so the user knows it's recoverable without reopening the
    // importer. Persistent notice with a one-click way in.
    this.app.workspace.onLayoutReady(() => {
      void this.dataReady.then(() => importDraftInfo(this)).then((info) => {
        if (!info) return;
        const when = info.savedAt ? ` from ${new Date(info.savedAt).toLocaleString()}` : "";
        const notice = new Notice(
          createFragment((f) => {
            f.createSpan({ text: `[Bases Toolbox] You have an unfinished CSV import${when} (~${info.rows} lines). ` });
            const btn = f.createEl("button", { cls: "bases-toolbox-notice-btn", text: "Open importer to restore" });
            btn.addEventListener("click", () => void openCsvImportView(this));
            const ignore = f.createEl("button", { cls: "bases-toolbox-notice-btn", text: "Ignore" });
            ignore.addEventListener("click", () => {
              void dismissImportDraft(this);
              notice.hide();
            });
          }),
          0
        );
      });
    });
    this.registerEvent(this.app.metadataCache.on("resolved", () => checkPins()));

    // Right-click a note → edit its properties in the roomy form.
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFile && file.extension === "md") {
          menu.addItem((item) =>
            item
              .setTitle("Edit properties (Bases Toolbox)")
              .setIcon("table-properties")
              .onClick(() => new PropertiesModal(this, { kind: "edit", file }).open())
          );
        }
      })
    );

    this.registerView(VIEW_TYPE_PROPERTY_INDEX, (leaf) => new PropertyIndexView(leaf, this));
    this.registerView(VIEW_TYPE_FIND_REPLACE, (leaf) => new FindReplaceView(leaf, this));
    this.registerView(VIEW_TYPE_HISTORY, (leaf) => new HistoryView(leaf, this));
    this.registerView(VIEW_TYPE_FORMAT_DOCTOR, (leaf) => new FormatDoctorView(leaf, this));
    this.registerView(VIEW_TYPE_CONDITIONAL_FORMAT, (leaf) => new ConditionalFormatView(leaf, this));
    this.registerView(VIEW_TYPE_LAUNCHER, (leaf) => new LauncherView(leaf, this));
    this.registerView(VIEW_TYPE_DUPLICATE_FINDER, (leaf) => new DuplicateFinderView(leaf, this));
    this.registerView(VIEW_TYPE_CSV_IMPORT, (leaf) => new CsvImportView(leaf, this));
    this.registerView(VIEW_TYPE_CSV_EXPORT, (leaf) => new CsvExportView(leaf, this));

    this.addCommand({
      id: "find-replace-property-values",
      name: "Find and replace property values",
      callback: () => new PropertySuggestModal(this).open(),
    });

    this.addCommand({
      id: "undo-last-find-replace",
      name: "Undo last change (find & replace, merge, etc.)",
      callback: () => void undoLatest(this),
    });

    this.addCommand({
      id: "find-replace-history",
      name: "Bulk file change history",
      callback: () => void openHistoryView(this),
    });

    this.addCommand({
      id: "fork-property",
      name: "Convert or fork a property's format",
      callback: () => new ForkPropertyPicker(this).open(),
    });

    this.addCommand({
      id: "format-doctor",
      name: "Property format doctor",
      callback: () => void openFormatDoctor(this),
    });

    this.addCommand({
      id: "audit-aliased-links",
      name: "Audit aliased internal links in properties",
      callback: () => new AliasedLinkAuditModal(this).open(),
    });

    this.addCommand({
      id: "audit-allowed-values",
      name: "Audit pinned allowed values",
      callback: () => new AllowedValuesAuditModal(this).open(),
    });

    this.addCommand({
      id: "compute-rollup",
      name: "Compute rollup into property",
      callback: () => openRollup(this),
    });

    this.addCommand({
      id: "kanban-manual-order",
      name: "Manual card order for this base's kanban",
      callback: () => openKanbanOrder(this),
    });

    this.addCommand({
      id: "reorder-note-properties",
      name: "Reorder properties in notes",
      callback: () => openPropertyOrder(this, activeBaseView(this.app)),
    });

    this.addCommand({
      id: "kanban-toggle-hide-empty",
      name: "Toggle hide empty columns (kanban)",
      callback: () => toggleHideEmptyColumns(this),
    });

    this.addCommand({
      id: "sync-formula",
      name: "Sync formula into property",
      callback: () => void openSyncFormula(this),
    });

    this.addCommand({
      id: "migrate-inline-fields",
      name: "Migrate inline fields to properties",
      callback: () => new InlineFieldMigratorModal(this).open(),
    });

    this.addCommand({
      id: "merge-note",
      name: "Merge current note into another",
      callback: () => startMerge(this),
    });

    this.addCommand({
      id: "find-duplicates",
      name: "Find duplicate notes",
      callback: () => new DuplicateFinderModal(this).open(),
    });

    this.addCommand({
      id: "find-duplicates-tab",
      name: "Find duplicate notes (in a tab)",
      callback: () => void openDuplicateFinderView(this),
    });

    this.addCommand({
      id: "companion-notes",
      name: "Create companion notes for non-Markdown files",
      callback: () => new CompanionNotesModal(this).open(),
    });

    this.addCommand({
      id: "metadata-stamp",
      name: "Stamp file metadata into note properties",
      callback: () => new MetadataStampModal(this).open(),
    });

    this.addCommand({
      id: "import-csv",
      name: "Run importer on CSV file (dialog)",
      callback: () => new CsvImportModal(this).open(),
    });

    this.addCommand({
      id: "open-csv-import",
      name: "Run importer on CSV file (tab)",
      callback: () => void openCsvImportView(this),
    });

    this.addCommand({
      id: "edit-note-properties",
      name: "Edit properties of the active note",
      callback: () => editActiveNoteProperties(this),
    });

    this.addCommand({
      id: "new-note-with-properties",
      name: "New note with properties",
      callback: () => void createNoteWithProperties(this),
    });

    this.addCommand({
      id: "check-bases-for-changes",
      name: "Check open bases for changes on disk",
      callback: () => void checkNowWithNotice(this),
    });

    this.addCommand({
      id: "export-base-csv",
      name: "Export active base results as CSV",
      callback: () => void exportBaseCsv(this),
    });

    this.addCommand({
      id: "export-folder-csv",
      name: "Export a folder to CSV (dialog)",
      callback: () => new CsvExportModal(this).open(),
    });

    this.addCommand({
      id: "open-csv-export",
      name: "Export a folder to CSV (tab)",
      callback: () => void openCsvExportView(this),
    });

    this.addCommand({
      id: "bulk-edit-base-results",
      name: "Bulk edit base results",
      callback: () => openBulkEdit(this),
    });

    this.addCommand({
      id: "zoom-into-cell",
      name: "Zoom into focused cell",
      callback: () => openCellZoom(this),
    });

    this.addCommand({
      id: "toggle-base-filters",
      name: "Toggle base filters",
      callback: () => openFilterToggle(this),
    });

    this.addCommand({
      id: "add-formula-column",
      name: "Add or fix a base formula column",
      callback: () => openFormulaColumn(this),
    });

    this.addCommand({
      id: "manage-base-views",
      name: "Manage views for this base",
      callback: () => openViewManager(this),
    });

    this.addCommand({
      id: "manage-base-columns",
      name: "Manage columns for this base",
      callback: () => openColumnManager(this),
    });

    this.addCommand({
      id: "new-grid",
      name: "New grid (GridSense)",
      callback: () => openNewGrid(this.app),
    });

    this.addCommand({
      id: "exclude-skipped-extensions",
      name: "Exclude skipped file extensions from this base",
      callback: () => excludeSkippedExtensions(this),
    });

    this.addCommand({
      id: "toggle-base-readonly",
      name: "Toggle read-only for this base",
      callback: () => toggleActiveBaseReadOnly(this),
    });

    this.addCommand({
      id: "toggle-all-bases-readonly",
      name: "Toggle read-only for all bases",
      callback: () => void toggleAllBasesReadOnly(this),
    });

    this.addCommand({
      id: "open-property-index",
      name: "Open property index",
      callback: () => void this.activatePropertyIndex(),
    });

    this.addCommand({
      id: "toggle-number-guard",
      name: "Toggle number guard (arrow keys & scroll wheel)",
      callback: () => void this.toggleSetting("blockArrowAndWheel", "Number guard"),
    });

    this.addCommand({
      id: "toggle-digits-only",
      name: "Toggle digits-only typing on number properties",
      callback: () => void this.toggleSetting("digitsOnlyTyping", "Digits-only typing"),
    });

    this.addCommand({
      id: "toggle-multiline-list-cells",
      name: "Toggle multiline list cells",
      callback: () =>
        void this.toggleSetting("multilineListCells", "Multiline list cells", () =>
          this.applyMultilineListCells()
        ),
    });

    this.addCommand({
      id: "open-settings",
      name: "Open settings",
      callback: () => this.openSettingsSection(),
    });

    this.addCommand({
      id: "open-conditional-formatting",
      name: "Open conditional formatting rules (settings)",
      callback: () => this.openSettingsSection("formatting"),
    });

    this.addCommand({
      id: "open-conditional-formatting-panel",
      name: "Open conditional formatting panel",
      callback: () => void openConditionalFormatView(this),
    });

    this.addCommand({
      id: "toggle-conditional-formatting",
      name: "Toggle conditional formatting (all rules)",
      callback: () => {
        this.settings.cfEnabled = !this.settings.cfEnabled;
        void this.savePluginData();
        scheduleRedecorate(this);
        new Notice(`Conditional formatting ${this.settings.cfEnabled ? "enabled" : "disabled"}.`);
      },
    });

    this.addCommand({
      id: "choose-base-settings-storage",
      name: "Choose where base settings are stored",
      callback: () => this.openBaseSettingsStorage(),
    });

    this.addCommand({
      id: "open-launcher",
      name: "Open launcher",
      callback: () => void openLauncher(this),
    });

    this.addRibbonIcon("wrench", "Bases Toolbox — launch a feature", () =>
      void openLauncher(this)
    );

    this.addRibbonIcon("table-properties", "Open property index", () =>
      void this.activatePropertyIndex()
    );

    this.addSettingTab(new BasesToolboxSettingTab(this.app, this));

    // Load the data OFF the measured load path, then re-apply everything that
    // was installed above against the defaults.
    this.dataReady = this.loadPluginData()
      .then(() => {
        this.applyMultilineListCells();
        applyReadOnly(this);
        this.refreshConditionalFormatting?.();
      })
      .catch((e) => console.error("[Bases Toolbox] Plugin data failed to load.", e));
  }

  /** Saves and reads of the plugin's own files, one at a time. */
  private fileQueue: Promise<unknown> = Promise.resolve();

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.fileQueue.then(work);
    this.fileQueue = run.catch(() => undefined); // the caller gets the error
    return run;
  }

  /**
   * Base settings as the plugin's own files hold them right now, and as they
   * were when last read or written here. Null if a file is only half there, as
   * it can be while another device is still copying it.
   */
  readBaseSettingsFiles(): ReturnType<BasesToolboxPlugin["peekBaseSettings"]> {
    return this.oneAtATime(() => this.peekBaseSettings());
  }

  private async peekBaseSettings(): Promise<{
    before: FlatSettings;
    disk: FlatSettings;
    changed: boolean;
    hasRules: boolean;
  } | null> {
    const blank = (): FlatSettings => ({ formatRules: [], readOnlyBases: [], disabledFilters: {} });
    const before = blank();
    const disk = blank();
    const found = new Map<string, string>();
    /** Copies one file's contents into `into`. */
    const put = (into: FlatSettings, key: string, data: Record<string, unknown>) => {
      if (key === FILTERS_REL) into.disabledFilters = data as unknown as FlatSettings["disabledFilters"];
      if (Array.isArray(data.formatRules)) into.formatRules = data.formatRules as FlatSettings["formatRules"];
      if (Array.isArray(data.readOnlyBases)) into.readOnlyBases = data.readOnlyBases as string[];
    };
    const files = SETTINGS_BUCKETS.filter((b) => b.fields.includes("formatRules") || b.fields.includes("readOnlyBases"));
    try {
      for (const { key, rel } of [...files, { key: FILTERS_REL, rel: FILTERS_REL }]) {
        const saved = await this.bucketStore(rel).peek();
        if (saved) found.set(key, JSON.stringify(saved));
      }
    } catch {
      return null;
    }
    let changed = false;
    for (const key of [...files.map((b) => b.key), FILTERS_REL]) {
      const was = this.bucketClean.get(key);
      const now = found.get(key) ?? was; // a file that isn't there yet says nothing
      if (was !== undefined) put(before, key, JSON.parse(was) as Record<string, unknown>);
      if (now !== undefined) put(disk, key, JSON.parse(now) as Record<string, unknown>);
      if (now === undefined || now === was) continue;
      changed = true;
      this.bucketClean.set(key, now);
    }
    return { before, disk, changed, hasRules: found.has("cf") };
  }

  /** An edit is waiting for a half-copied file to become readable. */
  private heldBack = false;

  /** Until when the plugin's files may still be arriving from another device. */
  private followingUntil = 0;

  /** Called after following a switch made on another device: its files can arrive late, in any order. */
  expectSyncedFiles(): void {
    this.followingUntil = Date.now() + 10 * 60_000;
    for (const seconds of [3, 15, 60, 180, 605]) {
      const timer = window.setTimeout(() => {
        void this.oneAtATime(() => this.catchUp()).then((r) =>
          r === "changed" || this.heldBack ? this.savePluginData() : undefined
        );
      }, seconds * 1000);
      this.register(() => window.clearTimeout(timer));
    }
  }

  /** Takes in base settings that reached the plugin's files since we last looked. */
  private async catchUp(): Promise<"same" | "changed" | "unreadable"> {
    const read = await this.peekBaseSettings();
    if (!read) return "unreadable";
    if (!read.changed) return "same";
    this.baseSettings.absorb(read.before, read.disk);
    return "changed";
  }

  /** Plugin settings were changed on disk, usually by sync. */
  async onExternalSettingsChange(): Promise<void> {
    await this.dataReady;
    const data = (await this.loadData()) as Partial<PluginData> | null;
    const mode = data?.settings?.baseSettingsStorage;
    if (!mode || !STORAGE_MODES.includes(mode)) return;
    // Follow a move made on another device, rather than writing our old choice
    // back over it with the next save.
    const path = checkSharedPath(String(data?.settings?.baseSettingsSharedPath ?? ""), this.app.vault.configDir);
    await this.baseSettings.adopt(mode, "path" in path ? path.path : this.baseSettings.sharedPath);
  }

  onunload(): void {
    activeDocument.body.removeClass("bases-toolbox-multiline-lists");
    this.pinNotice?.hide();
    this.pinNotice = null;
  }

  /**
   * Keeps a single persistent toast in sync with pinned-value violations: shows
   * it (with an "Open audit" button) when any pinned property holds a value
   * outside its allowed list, and hides it once everything is back within the
   * lists. Only one toast at a time, so it never nags. Public so pin edits
   * (audit "Add to allowed", pin save/clear) can re-check immediately — those
   * change settings, not metadata, so the event-driven re-check wouldn't fire.
   */
  refreshPinViolationNotice(): void {
    // While the audit modal is open, never show the toast — the user is already
    // resolving violations there, and a toast popping up behind it looks stuck.
    if (this.auditOpen) {
      if (this.pinNotice) {
        this.pinNotice.hide();
        this.pinNotice = null;
      }
      return;
    }
    const violated = anyPinViolations(this);
    if (violated && !this.pinNotice) {
      const frag = createFragment((f) => {
        const wrap = f.createDiv({ cls: "bases-toolbox-pin-notice" });
        wrap.createDiv({
          text: "Bases Toolbox: some pinned properties have values outside their allowed list.",
        });
        const b = wrap.createEl("button", { text: "Open audit", cls: "mod-cta" });
        b.addEventListener("click", () => {
          new AllowedValuesAuditModal(this).open();
          this.pinNotice?.hide();
          this.pinNotice = null;
        });
      });
      this.pinNotice = new Notice(frag, 0);
    } else if (!violated && this.pinNotice) {
      this.pinNotice.hide();
      this.pinNotice = null;
    }
  }

  /**
   * Call after a settings-only pin change (audit "Add to allowed", pin
   * save/clear). Re-checks the violation toast AND re-renders any open property
   * index so its red pin icon updates — neither is driven by a metadata event.
   */
  refreshAfterPinChange(): void {
    this.refreshPinViolationNotice();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PROPERTY_INDEX)) {
      if (leaf.view instanceof PropertyIndexView) leaf.view.refreshNow();
    }
  }

  applyMultilineListCells(): void {
    activeDocument.body.toggleClass("bases-toolbox-multiline-lists", this.settings.multilineListCells);
  }

  /** Flips a boolean setting from a command, persists, and notifies. */
  async toggleSetting(
    key: "blockArrowAndWheel" | "digitsOnlyTyping" | "multilineListCells",
    label: string,
    after?: () => void
  ): Promise<void> {
    this.settings[key] = !this.settings[key];
    after?.();
    await this.savePluginData();
    new Notice(`${label}: ${this.settings[key] ? "on" : "off"}.`);
  }

  /**
   * Opens the plugin's settings tab, optionally scrolling a section into view
   * and flashing it. `app.setting` is undocumented but stable — probe defensively.
   */
  openSettingsSection(section?: string): void {
    const setting = (this.app as unknown as {
      setting?: { open: () => void; openTabById: (id: string) => void };
    }).setting;
    if (!setting) {
      new Notice("Couldn't open settings — open them manually and find Bases Toolbox.");
      return;
    }
    setting.open();
    setting.openTabById(this.manifest.id);
    if (!section) return;
    window.setTimeout(() => {
      const el = activeDocument.querySelector<HTMLElement>(`[data-bt-section="${section}"]`);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.addClass("bases-toolbox-flash");
      window.setTimeout(() => el.removeClass("bases-toolbox-flash"), 1600);
    }, 120);
  }

  async activatePropertyIndex(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_PROPERTY_INDEX)[0];
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      return;
    }
    const leaf: WorkspaceLeaf | null = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE_PROPERTY_INDEX, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Lazily-created per-domain history files (see src/store.ts). */
  private historyStores = new Map<HistoryDomain, HistoryChunkStore>();

  private historyStore(domain: HistoryDomain): HistoryChunkStore {
    let s = this.historyStores.get(domain);
    if (!s) {
      s = new HistoryChunkStore(this, domain);
      this.historyStores.set(domain, s);
    }
    return s;
  }

  /** Reads every domain file and merges them into one chronological list. */
  private async loadHistory(): Promise<HistoryEntry[]> {
    // All domains in parallel — serially this was 11 × (exists+list+reads) of
    // round-trip latency, the bulk of the network-drive load cost.
    const perDomain = await Promise.all(HISTORY_DOMAINS.map((d) => this.historyStore(d).load()));
    const all = perDomain.flat();
    all.sort((a, b) => a.timestamp - b.timestamp);
    return all;
  }

  /** Rewrites the given domains from the in-memory list (others untouched). */
  private async saveHistoryDomains(domains: Iterable<HistoryDomain>): Promise<void> {
    const buckets = new Map<HistoryDomain, HistoryEntry[]>();
    for (const d of domains) buckets.set(d, []);
    for (const e of this.history) {
      const d = historyDomain(e.source);
      buckets.get(d)?.push(e);
    }
    for (const [d, entries] of buckets) await this.historyStore(d).save(entries);
  }

  /** Persists every history domain. Used for reverts/clears that can span files. */
  async saveHistory(): Promise<void> {
    await this.dataReady;
    await this.saveHistoryDomains(HISTORY_DOMAINS);
  }

  async addHistoryEntry(entry: HistoryEntry): Promise<void> {
    await this.dataReady; // history must be loaded before it's appended to
    const before = this.history.length;
    this.history.push(entry);
    this.trimHistory();
    // A trim can drop entries from OTHER domains, so only the fast path (nothing
    // dropped) may write a single file.
    const trimmed = this.history.length !== before + 1;
    if (trimmed) await this.saveHistory();
    else await this.saveHistoryDomains([historyDomain(entry.source)]);
  }

  /** Drops the oldest entries when a cap is set. */
  trimHistory(): void {
    const cap = this.settings.historyCap;
    if (cap !== null && cap > 0 && this.history.length > cap)
      this.history = this.history.slice(-cap);
  }

  async clearHistory(): Promise<void> {
    this.history = [];
    await this.saveHistory();
  }

  private async loadPluginData(): Promise<void> {
    const data = ((await this.loadData()) ?? {}) as Partial<PluginData> & {
      lastOperation?: HistoryEntry | null;
    };
    this.settings = { ...DEFAULT_SETTINGS, ...data.settings };
    this.disabledFilters = data.disabledFilters ?? {};
    // Saved property orders are user data that can also arrive by import or a
    // hand-edited data.json — never trust their shape.
    this.settings.propertyOrders = sanitizePresets(this.settings.propertyOrders);
    if (this.settings.propertyOrderUnlisted !== "in-place") this.settings.propertyOrderUnlisted = "after";
    if (typeof this.settings.propertyOrderExportPath !== "string" || !this.settings.propertyOrderExportPath.trim()) {
      this.settings.propertyOrderExportPath = DEFAULT_SETTINGS.propertyOrderExportPath;
    }

    if (!STORAGE_MODES.includes(this.settings.baseSettingsStorage)) this.settings.baseSettingsStorage = "plugin";
    const shared = checkSharedPath(String(this.settings.baseSettingsSharedPath ?? ""), this.app.vault.configDir);
    this.settings.baseSettingsSharedPath = "path" in shared ? shared.path : DEFAULT_SETTINGS.baseSettingsSharedPath;
    const dismissed: unknown = this.settings.baseSettingsHintDismissed;
    this.settings.baseSettingsHintDismissed = STORAGE_MODES.filter((m) => Array.isArray(dismissed) && dismissed.includes(m));

    // Migrate the duplicate-finder exclude list from its old string[] shape to
    // FolderScope[]. Old entries excluded a folder AND its subfolders, so
    // recursive:true preserves behaviour.
    const exFolders = this.settings.dupExcludeFolders as unknown[];
    if (Array.isArray(exFolders) && exFolders.some((e) => typeof e === "string")) {
      this.settings.dupExcludeFolders = exFolders.map((e) =>
        typeof e === "string" ? { path: e, recursive: true } : (e as { path: string; recursive: boolean })
      );
    }

    // History lives in per-domain files now. Load those first, then fold in any
    // legacy in-data.json history (and the even older single-undo slot) and
    // migrate it out — after backing data.json up, since this is the user's only
    // undo record.
    this.history = await this.loadHistory();
    const legacy = [...(data.history ?? []), ...(data.lastOperation ? [data.lastOperation] : [])];
    if (legacy.length) {
      await this.backupLegacyData();
      this.history = [...this.history, ...legacy].sort((a, b) => a.timestamp - b.timestamp);
      // Direct (unguarded) writes — this IS the dataReady work; the guarded
      // wrappers would deadlock waiting for it to finish.
      await this.saveHistoryDomains(HISTORY_DOMAINS); // split files BEFORE dropping the old copy
      await this.writePluginData(); // rewrites data.json without `history`
    }
    // Settings buckets (CF rules, allowed values, forks, ignore lists, read-only)
    // and disabled filters live in their own files. A bucket file WINS over the
    // legacy copy in data.json; when it's absent but data.json still carries the
    // fields, that's a pre-split install to migrate.
    let migrateBuckets = false;
    const legacySettings = (data.settings ?? {}) as Record<string, unknown>;
    // All buckets (and the filters file) in parallel — each is an exists +
    // maybe-read pair, and on a network drive the serial version paid full
    // round-trip latency per file. Reads happen concurrently; the settings
    // object is only touched afterwards, in bucket order, same as before.
    const bucketReads = await Promise.all(
      SETTINGS_BUCKETS.map(async (b) => {
        const store = this.bucketStore(b.rel);
        return (await store.exists()) ? { b, saved: await store.load() } : { b, saved: null };
      })
    );
    for (const { b, saved } of bucketReads) {
      if (saved) {
        for (const f of b.fields) {
          if (f in saved && saved[f] !== undefined) {
            (this.settings as unknown as Record<string, unknown>)[f] = saved[f];
          }
        }
      } else if (b.fields.some((f) => legacySettings[f] !== undefined)) {
        migrateBuckets = true;
      }
      // What the FILE holds, so settings that now live with their bases get
      // cleaned out of it on the next save.
      const onDisk = this.settings as unknown as Record<string, unknown>;
      this.bucketClean.set(b.key, JSON.stringify(Object.fromEntries(b.fields.map((f) => [f, onDisk[f]]))));
    }
    const filtersStore = this.bucketStore(FILTERS_REL);
    if (await filtersStore.exists()) {
      this.disabledFilters = (await filtersStore.load()) as unknown as Record<string, DisabledFilter[]>;
    } else if (Object.keys(this.disabledFilters).length) {
      migrateBuckets = true;
    }
    this.bucketClean.set(FILTERS_REL, JSON.stringify(this.disabledFilters));
    if (migrateBuckets) {
      await this.backupLegacyData();
      // Force every bucket to write, then rewrite data.json without those fields.
      this.bucketClean.clear();
      await this.writePluginData();
    }

    // One-time: seed ".base" into the companion exclude list for existing users
    // (new installs already default to it). They can remove it afterwards — the
    // flag stops it coming back.
    if (!this.settings.companionBaseExclusionApplied) {
      const exts = parseExts(this.settings.companionExcludeExts);
      if (!exts.has("base")) {
        this.settings.companionExcludeExts =
          this.settings.companionExcludeExts.trim() === ""
            ? "base"
            : `${this.settings.companionExcludeExts.trim()}, base`;
      }
      this.settings.companionBaseExclusionApplied = true;
      await this.writePluginData();
    }
    this.noteRuleRevisions();
  }

  /** Lazily-created bucket files (CF rules, allowed values, forks, …). */
  private bucketStores = new Map<string, JsonStore<Record<string, unknown>>>();
  /** Last-written JSON per bucket, so unchanged buckets are skipped on save. */
  private bucketClean = new Map<string, string>();

  /** Each rule as last loaded, merged or saved, to count edits made here. */
  private ruleRevs: RuleRevisions = new Map();

  /** The rules in memory now are the starting point for counting edits. */
  noteRuleRevisions(): void {
    this.ruleRevs = revisionSnapshot(this.settings.formatRules);
  }

  /** Raises the count of rules edited since the last snapshot; `rules` becomes the new one. */
  stampRuleRevisions(rules: FormatRule[] = this.settings.formatRules): void {
    stampRevisions(rules, this.ruleRevs);
  }

  private bucketStore(rel: string): JsonStore<Record<string, unknown>> {
    let s = this.bucketStores.get(rel);
    if (!s) {
      s = new JsonStore<Record<string, unknown>>(this, rel, () => ({}));
      this.bucketStores.set(rel, s);
    }
    return s;
  }

  openBaseSettingsStorage(preselect?: StorageMode): void {
    new BaseSettingsStorageModal(this, preselect).open();
  }

  /** The slice of settings that a bucket owns. Settings kept with the bases
   * themselves are left out (see BaseSettingsStorage.pluginShare). */
  private bucketPayload(b: SettingsBucket): Record<string, unknown> {
    const src = { ...this.settings, ...this.baseSettings.pluginShare() } as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of b.fields) out[f] = src[f];
    return out;
  }

  /**
   * Writes data.json — core scalar settings ONLY. History lives in per-domain
   * files, and the growth-prone settings (CF rules, allowed values, forks,
   * ignore lists, read-only bases) plus disabled filters live in their own
   * bucket files, each written only when its contents actually changed. So the
   * ~50 callers of this (every settings toggle) stay valid but no longer rewrite
   * the undo record or unrelated data.
   */
  async savePluginData(): Promise<void> {
    await this.dataReady; // never let an early save write defaults over real data
    // Rules edited here get their edit count raised before anything is written.
    this.stampRuleRevisions();
    // First, so a setting leaving the plugin's files is already noted elsewhere.
    await this.baseSettings.noteChanges();
    return this.writePluginData();
  }

  /** The actual write. Load-time migrations call this directly — they run
   * INSIDE dataReady and would deadlock waiting on themselves. */
  private writePluginData(): Promise<void> {
    return this.oneAtATime(() => this.writeFiles());
  }

  private filtersPayload(): Record<string, unknown> {
    return (this.baseSettings.pluginShare()?.disabledFilters ?? this.disabledFilters) as unknown as Record<string, unknown>;
  }

  private async writeFiles(): Promise<void> {
    const bucketFields = new Set(SETTINGS_BUCKETS.flatMap((b) => b.fields));
    const core: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.settings as unknown as Record<string, unknown>)) {
      if (!bucketFields.has(k)) core[k] = v;
    }
    await this.saveData({ settings: core } as unknown as PluginData);

    // Don't write over settings that are still arriving from another device.
    const hold = Date.now() < this.followingUntil && (await this.catchUp()) === "unreadable";
    this.heldBack = hold;
    for (const b of SETTINGS_BUCKETS) {
      if (hold && b.fields.some((f) => f === "formatRules" || f === "readOnlyBases")) continue;
      const payload = this.bucketPayload(b);
      const json = JSON.stringify(payload);
      if (this.bucketClean.get(b.key) === json) continue;
      // A copy: typing goes on while this is being written.
      await this.bucketStore(b.rel).save(JSON.parse(json) as Record<string, unknown>);
      this.bucketClean.set(b.key, json);
    }
    const filters = this.filtersPayload();
    const filtersJson = JSON.stringify(filters);
    if (!hold && this.bucketClean.get(FILTERS_REL) !== filtersJson) {
      await this.bucketStore(FILTERS_REL).save(JSON.parse(filtersJson) as Record<string, unknown>);
      this.bucketClean.set(FILTERS_REL, filtersJson);
    }
  }

  /** One-time copy of the pre-split data.json, kept next to it (never deleted). */
  private async backupLegacyData(): Promise<void> {
    try {
      const adapter = this.app.vault.adapter;
      const src = `${this.manifest.dir}/data.json`;
      if (!(await adapter.exists(src))) return;
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = `${this.manifest.dir}/data.backup-pre-split-${stamp}.json`;
      if (await adapter.exists(dest)) return; // already backed up today
      await adapter.write(dest, await adapter.read(src));
    } catch (e) {
      console.error("[Bases Toolbox] Could not back up data.json before the history split.", e);
    }
  }

  /**
   * Keep the two conditional-formatting editors in sync: a change made in one
   * (the settings tab or an open sidebar/tab panel) re-renders the OTHER so both
   * always show the same rules. `origin` is the surface that made the change; we
   * never re-render it (it either updated itself or the user is typing in it, so
   * re-rendering would steal focus). Debounced so per-keystroke edits don't thrash
   * the heavier settings re-render.
   */
  refreshCfUi(origin: "settings" | "panel" | "storage"): void {
    // Rules that arrived from a file change both editors. A keystroke right
    // after must not cancel that by replacing the pending call.
    if (origin === "storage") this.cfUiStale = true;
    this.refreshCfUiSoon(origin);
  }
  private cfUiStale = false;
  private refreshCfUiSoon = debounce((by: "settings" | "panel" | "storage"): void => {
    const origin = this.cfUiStale ? "storage" : by;
    this.cfUiStale = false;
    if (origin !== "settings") this.settingTab?.refreshIfOpen();
    if (origin !== "panel") {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CONDITIONAL_FORMAT)) {
        (leaf.view as ConditionalFormatView).render();
      }
    }
  }, 150);
}

class BasesToolboxSettingTab extends PluginSettingTab {
  private plugin: BasesToolboxPlugin;
  /** True while the tab is on screen — gates live re-renders from modals. */
  private mounted = false;

  constructor(app: App, plugin: BasesToolboxPlugin) {
    super(app, plugin);
    this.plugin = plugin;
    plugin.settingTab = this;
  }

  hide(): void {
    this.mounted = false;
    super.hide();
  }

  /** Re-render only if the tab is currently open (e.g. after a fork is added). */
  refreshIfOpen(): void {
    if (this.mounted) this.display();
  }

  display(): void {
    const { containerEl } = this;
    this.mounted = true;
    containerEl.empty();

    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "The defaults are safe — you don't need to change anything here to start. The tools themselves live in the launcher (the wrench icon in the left ribbon); the Reference at the bottom of this page explains each one.",
    });

    new Setting(containerEl)
      .setName("Block arrow-key and scroll-wheel changes")
      .setDesc(
        "Number properties (in frontmatter and Bases) no longer change value on ArrowUp/ArrowDown or the mouse wheel."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.blockArrowAndWheel).onChange(async (v) => {
          this.plugin.settings.blockArrowAndWheel = v;
          await this.plugin.savePluginData();
        })
      );

    new Setting(containerEl)
      .setName("Digits-only typing")
      .setDesc(
        'Number properties only accept digits, ".", "," and "-" — other character keys (like "e") are swallowed. Editing and shortcut keys still work.'
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.digitsOnlyTyping).onChange(async (v) => {
          this.plugin.settings.digitsOnlyTyping = v;
          await this.plugin.savePluginData();
        })
      );

    new Setting(containerEl)
      .setName("Literal Enter (don't let suggestions steal your input)")
      .setDesc(
        "When the value-suggestion popup is open, Enter commits exactly what you typed instead of the highlighted suggestion. Picking a suggestion with the arrow keys first still works. Applies to property fields and Bases cells."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.literalEnter).onChange(async (v) => {
          this.plugin.settings.literalEnter = v;
          await this.plugin.savePluginData();
        })
      );

    new Setting(containerEl)
      .setName("Open Stashpad notes in Stashpad")
      .setDesc(
        "In a base, clicking a note that lives in a Stashpad folder opens it in the Stashpad view instead of the markdown editor, so you keep its parent/children context. Cmd/Ctrl-click and middle-click open it in a new tab, still in Stashpad. Notes outside Stashpad — and Stashpad folder files that aren't notes, like authors — open normally. Needs the Stashpad plugin."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.stashpadLinks).onChange(async (v) => {
          this.plugin.settings.stashpadLinks = v;
          await this.plugin.savePluginData();
          // Turning it on with Stashpad absent is silently a no-op otherwise.
          if (v) warnIfStashpadMissing(this.plugin.app);
        })
      );

    new Setting(containerEl)
      .setName("Always skip file extensions")
      .setDesc(
        "Extensions the “Exclude skipped file extensions from this base” command removes from a base (comma or space separated — the dot is optional). Nothing changes on its own: run the command on a base and it appends a filter so files with these extensions stop appearing in every view. Revertible from history."
      )
      .addText((t) => {
        t.setPlaceholder("edtz, png, pdf")
          .setValue(this.plugin.settings.skipExtensions)
          .onChange(async (v) => {
            this.plugin.settings.skipExtensions = v;
            await this.plugin.savePluginData();
          });
        // Extensions actually present in the vault; completes the item at the caret.
        attachExtensionSuggest(this.plugin, t.inputEl, { list: ", " });
      });

    new Setting(containerEl)
      .setName("Multiline list cells")
      .setDesc(
        "In Bases table views, show list-property values stacked one per line instead of a single row of pills. Long lists scroll inside the cell — pair with the Bases row height option for taller rows."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.multilineListCells).onChange(async (v) => {
          this.plugin.settings.multilineListCells = v;
          this.plugin.applyMultilineListCells();
          // One-time nudge: stacking doesn't grow the (virtualized) row height,
          // so the list scrolls inside a short cell until the user raises Bases'
          // own row-height option. Point them there once, the first time they enable.
          if (v && !this.plugin.settings.multilineTipShown) {
            this.plugin.settings.multilineTipShown = true;
            new Notice(
              "Tip: raise the base's row height (Bases view options → row height) to see more of each stacked list.",
              8000
            );
          }
          await this.plugin.savePluginData();
        })
      );

    new Setting(containerEl)
      .setName("New-note blank properties")
      .setDesc(
        'How many empty property rows "New note with properties" starts with (when not launched from a base). 0–20.'
      )
      .addText((t) => {
        t.inputEl.type = "number";
        t.inputEl.min = "0";
        t.inputEl.max = "20";
        t.setValue(String(this.plugin.settings.newNoteMinRows)).onChange(async (v) => {
          const n = Math.max(0, Math.min(20, Math.round(Number(v) || 0)));
          this.plugin.settings.newNoteMinRows = n;
          await this.plugin.savePluginData();
        });
      });

    new Setting(containerEl)
      .setName("Base embeds reference")
      .setDesc(
        "Generate a note in your vault documenting the base-embed display flags (bases-no-toolbar, bases-no-header, bt-height-<px>) with copy-paste examples. Packaged with the plugin — no internet needed."
      )
      .addButton((b) =>
        b.setButtonText("Generate reference note").onClick(() => void generateEmbedReference(this.plugin))
      );

    this.renderFormatRules(containerEl);

    // ---- Property forks (own section; heading always shows so the builder
    // has a clear home even before any fork exists) ----
    new Setting(containerEl)
      .setName("Property forks")
      .setDesc("Keep a second copy of a property in a different format (dates, wikilinks), recomputed live when the source changes.")
      .setHeading();

    new Setting(containerEl)
      .setName("Add a fork")
      .setDesc("Open the builder to convert or fork a property's format. Enable live sync there to manage it below.")
      .addButton((b) =>
        b.setButtonText("Fork builder…").setCta().onClick(() => new ForkPropertyPicker(this.plugin).open())
      );

    if (this.plugin.settings.propertyForks.length) {
      for (const def of [...this.plugin.settings.propertyForks]) {
        // Intuitive rename catch: if the source or target property no longer
        // exists in the vault, the fork is probably broken (a property rename
        // in the All Properties view rewrites keys but leaves the fork def
        // pointing at the old name). Flag it and offer a one-click fix.
        const sourceMissing = !this.plugin.propertyCache.usage(def.source);
        const targetMissing = !this.plugin.propertyCache.usage(def.target);
        const warn =
          def.ignoreWarning || (!sourceMissing && !targetMissing)
            ? ""
            : sourceMissing
              ? ` · ⚠ source “${def.source}” not found — renamed or removed?`
              : ` · ⚠ target “${def.target}” not found — a rename here means the fork recreates the old name`;
        const setting = new Setting(containerEl)
          .setName(`${def.source} → ${def.target}`)
          .setDesc(`${TRANSFORM_LABELS[def.transform]}${def.active === false ? " · paused" : ""}${warn}`);
        if (warn) setting.descEl.addClass("bases-toolbox-fr-warning");
        // Fix names inline (repoint a fork after a property rename).
        setting.addExtraButton((b) =>
          b
            .setIcon("pencil")
            .setTooltip("Edit source / target property names")
            .onClick(() => new ForkRenameModal(this.plugin, def, () => this.display()).open())
        );
        if (warn) {
          setting.addExtraButton((b) =>
            b
              .setIcon("bell-off")
              .setTooltip("Ignore this warning (the fork is fine as-is)")
              .onClick(() =>
                void (async () => {
                  def.ignoreWarning = true;
                  await this.plugin.savePluginData();
                  this.display();
                })()
              )
          );
        }
        setting.addToggle((t) =>
          t
            .setTooltip("Active — recompute the fork when the source changes")
            .setValue(def.active !== false)
            .onChange((v) =>
              void (async () => {
                def.active = v;
                await this.plugin.savePluginData();
                this.display();
              })()
            )
        );
        setting.addExtraButton((b) =>
          b
            .setIcon("trash")
            .setTooltip("Delete (keeps existing property values; restorable below)")
            .onClick(() =>
              void (async () => {
                this.plugin.settings.propertyForks = this.plugin.settings.propertyForks.filter(
                  (d) => d !== def
                );
                this.plugin.settings.removedForks.unshift(def);
                this.plugin.settings.removedForks = this.plugin.settings.removedForks.slice(0, 20);
                await this.plugin.savePluginData();
                this.display();
              })()
            )
        );
      }
    }

    // Adopt fork-shaped properties that aren't tracked yet (e.g. forks made
    // before live-sync recording existed, or before the listing bug fix).
    const unmanaged = detectUnmanagedForks(this.plugin);
    if (unmanaged.length) {
      const adopt = async (defs: typeof unmanaged) => {
        for (const def of defs) this.plugin.settings.propertyForks.push({ ...def, active: true });
        await this.plugin.savePluginData();
        this.display();
      };
      new Setting(containerEl)
        .setName("Detected forks not yet managed")
        .setDesc(
          "Fork-shaped properties found in your vault that aren't tracked here. Adopt one to manage it — pause, edit, or keep it in live sync."
        )
        .setHeading()
        .addButton((b) =>
          b
            .setButtonText(`Adopt all (${unmanaged.length})`)
            .onClick(() => void adopt(unmanaged))
        );
      for (const def of unmanaged) {
        const count = this.plugin.propertyCache.usage(def.target)?.count ?? 0;
        new Setting(containerEl)
          .setName(`${def.source} → ${def.target}`)
          .setDesc(`${TRANSFORM_LABELS[def.transform]} · found in ${count} file${count === 1 ? "" : "s"}`)
          .addButton((b) =>
            b
              .setButtonText("Adopt")
              .setCta()
              .onClick(() => void adopt([def]))
          );
      }
    }

    // Restore deleted forks.
    if (this.plugin.settings.removedForks.length) {
      new Setting(containerEl).setName("Recently removed forks").setHeading();
      for (const def of [...this.plugin.settings.removedForks]) {
        new Setting(containerEl)
          .setName(`${def.source} → ${def.target}`)
          .setDesc(TRANSFORM_LABELS[def.transform])
          .addExtraButton((b) =>
            b
              .setIcon("rotate-ccw")
              .setTooltip("Restore this fork (re-adds it, active)")
              .onClick(() =>
                void (async () => {
                  this.plugin.settings.removedForks = this.plugin.settings.removedForks.filter(
                    (d) => d !== def
                  );
                  this.plugin.settings.propertyForks.push({ ...def, active: true });
                  await this.plugin.savePluginData();
                  this.display();
                })()
              )
          )
          .addExtraButton((b) =>
            b
              .setIcon("x")
              .setTooltip("Forget this removed fork")
              .onClick(() =>
                void (async () => {
                  this.plugin.settings.removedForks = this.plugin.settings.removedForks.filter(
                    (d) => d !== def
                  );
                  await this.plugin.savePluginData();
                  this.display();
                })()
              )
          );
      }
    }

    const pinned = Object.entries(this.plugin.settings.allowedValues);
    if (pinned.length) {
      new Setting(containerEl)
        .setName("Pinned allowed values")
        .setDesc("Properties whose values are restricted to a pinned list (pin more from the property index).")
        .setHeading();
      for (const [prop, values] of pinned) {
        new Setting(containerEl)
          .setName(prop)
          .setDesc(`${values.length} allowed: ${values.slice(0, 8).join(", ")}${values.length > 8 ? "…" : ""}`)
          .addExtraButton((b) =>
            b
              .setIcon("trash")
              .setTooltip("Remove pin")
              .onClick(() =>
                void (async () => {
                  delete this.plugin.settings.allowedValues[prop];
                  await this.plugin.savePluginData();
                  this.display();
                })()
              )
          );
      }
    }

    new Setting(containerEl)
      .setName("Live refresh")
      .setDesc(
        "For vaults shared on a network drive or synced folder, where other people's edits don't show until you restart Obsidian."
      )
      .setHeading();

    new Setting(containerEl)
      .setName("Check open bases for changes on disk")
      .setDesc(
        "Regularly re-reads the notes your open bases show, and picks up new notes in their folders, so a coworker's changes appear without a restart. Leave it off if changes already show up on their own. Desktop only."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.liveRefresh).onChange(async (v) => {
          this.plugin.settings.liveRefresh = v;
          await this.plugin.savePluginData();
          this.plugin.restartLiveRefresh?.();
          this.display();
        })
      );

    if (this.plugin.settings.liveRefresh) {
      new Setting(containerEl)
        .setName("How often")
        .setDesc("Shorter is closer to real time but reads the disk more often, which is slower on a network drive.")
        .addDropdown((d) => {
          for (const s of [5, 10, 30, 60]) d.addOption(String(s), s === 60 ? "Every minute" : `Every ${s} seconds`);
          d.setValue(String(this.plugin.settings.liveRefreshSeconds)).onChange(async (v) => {
            this.plugin.settings.liveRefreshSeconds = Number(v);
            await this.plugin.savePluginData();
            this.plugin.restartLiveRefresh?.();
          });
        });
    }

    renderBaseSettingsSection(this.plugin, containerEl);

    new Setting(containerEl)
      .setName("Read-only bases")
      .setDesc("Lock bases so their cells can't be edited (guards against accidental edits/deletes). Links and the date-picker stay clickable.")
      .setHeading();

    new Setting(containerEl)
      .setName("Make all bases read-only")
      .setDesc("When on, every base is read-only. When off, only the bases listed below are.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.readOnlyAllBases).onChange(async (v) => {
          this.plugin.settings.readOnlyAllBases = v;
          await this.plugin.savePluginData();
          applyReadOnly(this.plugin);
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("Also prevent adding rows")
      .setDesc("On read-only bases, also hide the toolbar “New” button so rows can't be added. Off = read-only locks editing but rows can still be appended.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.readOnlyBlockNewRow).onChange(async (v) => {
          this.plugin.settings.readOnlyBlockNewRow = v;
          await this.plugin.savePluginData();
          applyReadOnly(this.plugin);
        })
      );

    if (!this.plugin.settings.readOnlyAllBases) {
      const roList = this.plugin.settings.readOnlyBases;
      new Setting(containerEl)
        .setName("Individually read-only bases")
        .setDesc(roList.length ? "" : "None yet \u2014 add one to lock just that base.")
        .addButton((b) =>
          b
            .setButtonText("Add a base\u2026")
            .onClick(() => new ReadOnlyBasePicker(this.plugin, () => this.display()).open())
        );
      for (const path of [...roList]) {
        const exists = this.plugin.app.vault.getAbstractFileByPath(path) instanceof TFile;
        new Setting(containerEl)
          .setName(path)
          .setDesc(exists ? "" : "\u26a0 this .base no longer exists")
          .addExtraButton((b) =>
            b
              .setIcon("x")
              .setTooltip("Make editable again (remove from read-only)")
              .onClick(async () => {
                this.plugin.settings.readOnlyBases = this.plugin.settings.readOnlyBases.filter((p) => p !== path);
                await this.plugin.savePluginData();
                applyReadOnly(this.plugin);
                this.display();
              })
          );
      }
    }

    renderPropertyOrderSettings(this.plugin, containerEl, () => this.display());

    new Setting(containerEl)
      .setName("Companion notes")
      .setDesc("Companions make non-Markdown files queryable in Bases. Run via the command \u201cCreate companion notes for non-Markdown files\u201d.")
      .setHeading();

    new Setting(containerEl)
      .setName("Companion destination")
      .setDesc("Empty = companions live adjacent to their files. A folder path collects them there instead (mirroring the source structure).")
      .addText((t) => {
        t.setPlaceholder("(adjacent)");
        t.setValue(this.plugin.settings.companionsFolder);
        attachFolderSuggest(this.plugin, t.inputEl);
        t.onChange(async (v) => {
          this.plugin.settings.companionsFolder = v.trim().replace(/^\/+|\/+$/g, "");
          await this.plugin.savePluginData();
        });
      });

    new Setting(containerEl)
      .setName("Whole vault")
      .setDesc("Auto mode companions every eligible file in the vault. Off by default — scope to folders below instead.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.companionVaultWide).onChange(async (v) => {
          this.plugin.settings.companionVaultWide = v;
          await this.plugin.savePluginData();
        })
      );

    new Setting(containerEl)
      .setName("Companion folders")
      .setDesc("Auto mode only companions files under these folders (one path per line). Ignored when Whole vault is on.")
      .addTextArea((t) => {
        t.setPlaceholder("Attachments\nProjects/assets");
        t.setValue(this.plugin.settings.companionFolders);
        attachFolderSuggest(this.plugin, t.inputEl, { list: "\n,;" });
        t.onChange(async (v) => {
          this.plugin.settings.companionFolders = v;
          await this.plugin.savePluginData();
        });
      });

    this.renderCompanionExtensions(containerEl);

    new Setting(containerEl)
      .setName("Auto-create companions for new files")
      .setDesc("When a non-excluded file is added to the vault, its companion is created automatically. Turning this on also companions eligible files that already exist.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.companionAuto).onChange((v) =>
          void (async () => {
            this.plugin.settings.companionAuto = v;
            await this.plugin.savePluginData();
            if (v) {
              const n = await companionExistingFiles(this.plugin);
              new Notice(
                n
                  ? `Auto companions on. Companioned ${n} existing file${n === 1 ? "" : "s"}.`
                  : "Auto companions on."
              );
            }
          })()
        )
      );

    new Setting(containerEl)
      .setName("History cap")
      .setDesc(
        "Max operations to keep in the change history. Leave empty for no cap. Lowering it drops the oldest entries immediately."
      )
      .addText((t) => {
        t.setPlaceholder("No cap");
        t.setValue(this.plugin.settings.historyCap?.toString() ?? "");
        t.onChange(async (v) => {
          const trimmed = v.trim();
          const n = Number(trimmed);
          if (trimmed !== "" && (!Number.isInteger(n) || n < 1)) return; // ignore invalid input
          this.plugin.settings.historyCap = trimmed === "" ? null : n;
          this.plugin.trimHistory();
          await this.plugin.savePluginData();
        });
      });

    new Setting(containerEl)
      .setName("Clear change history")
      .setDesc("Removes all logged operations. Reverting them is no longer possible.")
      .addButton((b) => {
        const label = () =>
          `Clear (${this.plugin.history.length} entr${this.plugin.history.length === 1 ? "y" : "ies"})`;
        let armed = false;
        b.setButtonText(label()).onClick(async () => {
          if (!armed) {
            armed = true;
            b.setButtonText("Click again to confirm");
            b.buttonEl.addClass("mod-warning");
            return;
          }
          await this.plugin.clearHistory();
          armed = false;
          b.setButtonText(label());
          b.buttonEl.removeClass("mod-warning");
        });
      });

    this.renderReference(containerEl);
  }

  /**
   * A full, in-app catalogue of everything the plugin offers — commands,
   * panels, and automatic features — so users never have to leave Obsidian to
   * discover what's here. Collapsed by default to keep settings tidy.
   */
  private renderReference(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Reference").setHeading();
    const details = containerEl.createEl("details", { cls: "bases-toolbox-ref" });
    details.createEl("summary", {
      text: "Everything in Bases Toolbox — commands, panels & features",
    });

    const groups: { title: string; note?: string; items: [string, string][] }[] = [
      {
        title: "Panels & tabs",
        note: "Open from the launcher (ribbon), the command palette, or the commands below. Each can live in the sidebar or a tab — use the tab-header actions to move it.",
        items: [
          ["Property index", "An always-complete, searchable list of every frontmatter property in your vault — each value it takes and the files using that value — so you can review, rename, delete, pin allowed values, or open the files. Unlike the Bases filter dropdown it never “forgets” a property. Also on the left ribbon (table icon)."],
          ["Find & replace", "Change a property's values across the whole vault: pick the property, pick one value (or “all values”), preview exactly which files change (old → new) as a checklist, and apply only the ones you check. An empty replacement clears the value."],
          ["Bulk file change history", "A log of every change these tools make — find & replace, merges, format fixes, property removals, and so on. Expand an entry to see the per-file before → after, then revert it — all of it, or just the files you pick (with an option to force-overwrite files that were edited since)."],
          ["Property format doctor", "Finds values that don't match their property's assigned type — e.g. a date property holding “March 4, 2024”, or an aliases property holding a bare word — shows a suggested fix you can edit, and applies only what you check. Nothing is ever erased. Ignore any you're happy to leave as-is (it re-flags if the value later changes)."],
          ["Conditional formatting", "Color Bases rows or cells by their values, using rules you define — e.g. color a row red when Status = “blocked”, or highlight duplicate values. Manage the rules in a side panel or in settings; the panel pops out to its own tab."],
        ],
      },
      {
        title: "Commands",
        note: "Run from the command palette (Cmd/Ctrl-P), or the launcher.",
        items: [
          ["Find and replace property values", "Opens the Find & Replace tab (see above). Works on every note in the vault that has the property — not just a base's rows. To change only the notes a base shows, use Bulk edit base results."],
          ["Undo last change", "Reverts the most recent change made by these tools — find & replace, a merge, format fixes, and so on. (Everything is also individually revertible from the History tab.)"],
          ["Convert or fork a property's format", "Bases expects dates as YYYY-MM-DD and links as [[wikilinks]], but you might store them differently. This normalizes dates or (un)wraps wikilinks — either in place, or into a SECOND property that stays in sync with the original, so you keep your format AND the one Bases wants."],
          ["Audit pinned allowed values", "You can “pin” the set of values a property is allowed to have (from the property index). This lists any value currently outside that set and lets you fix it (find & replace) or accept it (add to the allowed list)."],
          ["Compute rollup into property", "For each note in the open base, gathers the notes linked to it (incoming or outgoing) and aggregates them — count of linked notes, or sum / average / min / max of a number property on them — writing the result into a property you name. E.g. give every Project a “task-count” of the Tasks that link to it, or a “total-hours”. One-shot and revertible; re-run to refresh."],
          ["Toggle hide empty columns (kanban)", "A one-click button in a kanban base's toolbar (and a command) that hides the columns with no cards — Bases' own hideEmptyGroups option, surfaced so you don't have to dig into the view-options menu. The button only shows on kanban views and reflects the current state; click again to bring the empty columns back."],
          ["Manual card order for this base's kanban", "Bases' kanban orders cards inside each column by the base's sort, so there's no persistent manual position — reload and a dragged card snaps back. This gives the base a numeric order property, seeds it (spaced, so you can slot a card between two others) from a basis you pick — creation date, modification date, name, or the current order — and points the kanban's sort at it, so the order becomes a real, editable, persistent thing. Re-run any time to reseed. Both the values and the sort change are revertible from history."],
          ["Reorder properties in notes", "Sets the ORDER properties appear in inside each note — what Obsidian's Properties view shows — across many notes at once. Values never change and nothing extra is written into your notes; only the order of the frontmatter keys. Pick the notes (the open base's current view, the whole base ignoring the view's filters, or every note in the vault), arrange the list (it starts from the view's columns, then every other property by how often it's used; drag or use the arrows, remove one to leave it alone), and choose what happens to properties not in the list — after the listed ones, or left where they are. Shows how many notes will change first; notes already in order aren't touched. Save orders by name to reuse them, and export/import them from settings (the same file works in GridSense). Also reachable from the Manage columns dialog. Revertible from history. Note: Obsidian rewrites the frontmatter when saving it, so YAML comments in the reordered notes are dropped."],
          ["Sync formula into property", "For each note in the open base, evaluates one of the base's formula (computed) columns and writes the result into a real frontmatter property you name — so a value that only existed as a live formula becomes a stored property you can sort, filter, or reuse elsewhere. Pick the formula, name the property. One-shot and revertible; re-run to refresh. The sibling of Compute rollup, for computed columns instead of linked notes."],
          ["Migrate inline fields to properties", "Converts inline “key:: value” fields written in a note's body into real frontmatter properties that Bases can use."],
          ["Merge current note into another", "Combines the current note — its body and its properties — into another note you pick, then tidies up (re-points links, trashes the source). Recorded to History, so the whole merge can be reverted."],
          ["Find duplicate notes", "Finds notes that are near-duplicates (similar names, same property value, or identical bodies; scope the scan to folders, or exclude some) so you can merge them. Each group shows size / property count / dates per note, a BODY DIFF against the kept note, and a per-note tick so part of a group can be left out of the merge. A keep-policy (oldest/newest/longest) pre-selects the survivor, and with one set, “Merge all visible groups” clears a whole scan in one go. When no copy deserves to survive, “Merge all N into a new note” combines every ticked note into a brand-new one (in the oldest note's folder, inheriting its created date and its values on conflicts). Every merge — bulk included — is individually revertible from History."],
          ["Create companion notes for non-Markdown files", "Bases can only query Markdown notes. This creates a small Markdown “companion” beside a PDF/image/etc. that mirrors the file's metadata as properties, so those files appear in Bases."],
          ["Stamp file metadata into note properties", "Writes the file's created/modified dates into frontmatter so they're durable (survive sync/export) and usable in Bases."],
          ["Import CSV as notes", "Turns each row of a CSV into a note, with the columns becoming frontmatter properties. Built for recurring imports: a ROW PICKER chooses exactly which rows import (filterable, with chips showing what each row will do — new / update / overwrite / skip), PRESETS save the whole setup (folder, column mapping, policies) under a name so re-importing the same provider's sheet is one pick (columns match by header, so a re-exported sheet lines up even if its column order changed), and in update mode a CONFLICT policy decides whether the sheet's value or the note's existing value wins — globally or per column — so hand-corrected fields survive the next import. COMPOSITE PROPERTIES concatenate several columns with your own separators (a “{{Last}}, {{First}}” pattern into a new or existing property), and a FILENAME PATTERN builds each note's name from a “{{First}} {{Last}}” pattern instead of a single column — so you can join two columns without a spreadsheet pre-pass. Each import also remembers its whole setup PER DESTINATION FOLDER, so returning to a folder offers a one-click “reuse that setup” — the automatic sibling of named presets."],
          ["Export base results as CSV", "Exports the rows the open base currently shows to a CSV file."],
          ["Bulk edit base results", "Set, append to, remove from, or clear a property across every note the open base returns — after its filters and search — in one action. To change a property everywhere in the vault instead, use Find and replace."],
          ["Zoom into focused cell", "Opens a large editor for the Bases cell you're on, for comfortable editing of long values."],
          ["Audit aliased internal links in properties", "Finds property values whose internal links use aliases ([[Note|Alias]]) and groups them by target, flagging any note that's shown more than one way (different aliases, or aliased in some values and plain in others) — the ones worth standardizing. Read-only."],
          ["Choose where base settings are stored", "Settings that belong to one base (color rules limited to certain sheets, switched-off filters, read-only) can live in four places: plugin data (the default), inside each .base file, in a small file next to each base, or in one file in the vault. The last three travel with your notes, so they reach your other devices even if plugin settings aren't synced. Switch any time: it shows what will move first, shows progress, and keeps a backup. Color rules for all sheets stay in plugin data unless you pick one file in the vault. Also under Settings → Where base settings are stored."],
          ["Check open bases for changes on disk", "Re-reads the notes your open bases show, and picks up new notes in their folders, for vaults on a network drive or synced folder where other people's edits otherwise only show after a restart. Settings → Live refresh does this automatically every few seconds. Desktop only."],
          ["Toggle base filters", "Temporarily disable (and later re-enable) a base's filters without editing the .base file."],
          ["Open Stashpad notes in Stashpad", "A setting, not a command. With it on, clicking a note in a base that lives in a Stashpad folder opens it in the Stashpad view (keeping its place in the tree) rather than the plain editor; Cmd/Ctrl-click and middle-click do the same in a new tab. Only notes with a Stashpad id are redirected, so author files and anything outside a Stashpad folder open as usual. Off by default; needs the Stashpad plugin."],
          ["Exclude skipped file extensions from this base", "Appends an exclusion to the base's top-level filter so files with the extensions in your skip list (Settings → Always skip file extensions — .edtz by default) stop showing up as rows in every view. Idempotent (running it again won't duplicate), and if the base uses an “or” filter it's wrapped in an “and” so the exclusion still holds. Revertible from the bulk file change history."],
          ["New grid (GridSense)", "Opens an editable, Excel-style grid over a folder's notes, using the separate GridSense plugin — pick the folder and it opens. If GridSense isn't installed (or is switched off), this tells you so rather than doing nothing; nothing else in Bases Toolbox depends on it."],
          ["Manage views for this base", "One dialog for all of a base's views instead of Obsidian's four-levels-deep menu: rename in place, duplicate (the whole view — columns, sort, filters and all), reorder, set the default, show one, add, and delete. Also on a button next to the base's view switcher."],
          ["Manage columns for this base", "Hide and reveal a view's columns, reorder them, and jump to one that's scrolled off-screen. The reveal list is built from the properties this base's notes actually use (plus its formulas), so you can switch on a property that isn't a column yet. “Group” re-sorts so your own properties lead instead of the file ones. Also on a button next to the base's view switcher. Note: a view with no explicit column list gets one written the first time you change something here — after that, new properties no longer appear on their own; reveal them from this dialog."],
          ["Toggle read-only for this base / all bases", "Lock a base (or every base) so its cells can't be edited — guards against accidental edits and deletes. Links and the date-picker stay clickable. Manage the list under Settings → Read-only bases."],
          ["Add or fix a base formula column", "Add a computed (formula) column to a base by writing it into the .base file, and repair Obsidian's empty-formula glitch — a blank formula the Bases UI locks you out of editing. Never writes an empty formula."],
          ["Toggle number guard", "Stops number properties from changing when you accidentally press arrow keys or scroll over them."],
          ["Literal Enter", "Stops the value-suggestion popup from replacing what you typed: Enter commits your exact text unless you arrow-navigated to a suggestion first. Enable under Settings → Literal Enter."],
          ["Toggle digits-only typing", "On number properties, ignores keystrokes that aren't digits, so a stray letter can't sneak in."],
          ["Toggle multiline list cells", "In Bases tables, stacks a list property's values one per line instead of a single row of pills."],
          ["Open Bases Toolbox launcher / property index / settings", "Shortcuts that open the launcher, the property index, or these settings."],
          ["Open conditional formatting rules / panel", "Jump to the rules editor here in settings, or open the manager as a side panel."],
        ],
      },
      {
        title: "Bases built-in properties (add these when the picker “forgets” them)",
        note: "Obsidian's Bases property menu sometimes drops the built-in file attributes. They are NOT formulas — re-add one by its identifier: in a table view open the column/property menu and pick it under “File”, or edit the .base file's `order:` list and type the identifier. For a formatted or computed column (e.g. a readable date), make a formula instead — add a block like `formulas:` then `created: file.ctime`, and reference it as `formula.created`. Bases Toolbox's “Add or fix a base formula column” command writes these for you (and repairs the empty-formula glitch), and — while the base is open — embeds Obsidian's own formula editor for autocomplete + live validation. The Formula Forge community plugin is complementary — reusable global functions + rendering formulas in note bodies.",
        items: [
          ["file.name", "the note's name (without extension)"],
          ["file.ext", "file extension"],
          ["file.path · file.folder", "full path · containing folder path"],
          ["file.size", "file size in bytes"],
          ["file.ctime · file.mtime", "created time · modified time"],
          ["file.tags", "every tag in the note (frontmatter + body)"],
          ["file.links · file.backlinks · file.embeds", "outgoing links · backlinks · embeds"],
          ["file.properties", "all frontmatter properties on the file"],
          [
            "Recipe — XLOOKUP (look up a linked note's value)",
            "If a property links to another note, a formula can pull that note's property in — like Excel's XLOOKUP. Simple names: `linkProp.asFile().properties.otherProp`. Names with spaces/symbols: `note[\"Account\"].asFile().properties[\"Account Holder Name\"]`. Add it under `formulas:` and reference as `formula.<name>`. (A plain Bases formula, not a plugin feature.)",
          ],
        ],
      },
      {
        title: "Automatic features",
        note: "Active in the background once enabled — no command needed.",
        items: [
          ["Conditional formatting", "Applies your coloring rules to Bases rows/cells live as the table renders."],
          ["Number guard & digits-only typing", "Protects number properties from accidental edits — arrow keys, scroll wheel, and stray non-digit keys."],
          ["Multiline list cells", "Shows a list property's values stacked vertically in Bases tables (toggle above)."],
          ["Allowed-value dropdowns", "When you pin a set of allowed values to a property, editing that property offers them as a pick-list."],
          ["Property forks (live sync)", "A forked property automatically recomputes whenever its source property changes, keeping the two formats in sync."],
          ["Embed options", "Display flags for embedded bases — e.g. ![[My Base.base|bases-no-toolbar]] hides the toolbar, |bases-no-header hides the header."],
          ["Auto companions", "When enabled, any new non-Markdown file added to your vault (or a chosen folder) automatically gets a companion note."],
        ],
      },
    ];

    for (const g of groups) {
      details.createDiv({ cls: "bases-toolbox-ref-group", text: g.title });
      if (g.note) details.createDiv({ cls: "bases-toolbox-ref-note", text: g.note });
      const list = details.createDiv({ cls: "bases-toolbox-ref-list" });
      for (const [term, desc] of g.items) {
        const item = list.createDiv({ cls: "bases-toolbox-ref-item" });
        item.createEl("strong", { text: term });
        item.createSpan({ text: ` — ${desc}` });
      }
    }
  }

  private saveAndPaint(): void {
    void this.plugin.savePluginData();
    scheduleRedecorate(this.plugin);
    this.plugin.refreshCfUi("settings"); // mirror into any open CF panel
  }

  private renderFormatRules(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("Conditional formatting")
      .setDesc("Color Bases rows or cells by property value. Rules apply top to bottom; the first match wins (per row, and per cell).")
      .setHeading()
      .settingEl.setAttribute("data-bt-section", "formatting");

    new Setting(containerEl)
      .setName("Enable conditional formatting")
      .setDesc("Master switch. Turn off to suspend every rule at once (nothing is deleted) and clear all applied colors.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.cfEnabled).onChange((v) => {
          this.plugin.settings.cfEnabled = v;
          this.saveAndPaint();
        })
      );

    const rules = this.plugin.settings.formatRules;
    renderStorageStatus(this.plugin, containerEl);
    const list = containerEl.createDiv({ cls: "bases-toolbox-cf-list" });
    if (!rules.length && this.plugin.baseSettings.loaded) {
      list.createDiv({ cls: "bases-toolbox-fr-info", text: "No rules yet — add one below." });
    }
    rules.forEach((rule, i) => this.renderRuleRow(list, rule, i));
    this.renderAddRule(containerEl);
  }

  private renderRuleRow(list: HTMLElement, rule: FormatRule, index: number): void {
    const rules = this.plugin.settings.formatRules;
    const row = list.createDiv({ cls: "bases-toolbox-cf-rule" });

    const grip = row.createSpan({ cls: "bases-toolbox-cf-grip", attr: { "aria-label": "Drag to reorder" } });
    setIcon(grip, "grip-vertical");
    installCfRowDrag(row, grip, index, rules.length, (from, to) => {
      reorderRules(rules, from, to);
      this.saveAndPaint();
      this.display();
    });
    // Up/down stacked into a column on the left of the row.
    const reorderStack = row.createDiv({ cls: "bases-toolbox-cf-reorder" });

    const swatch = row.createDiv({ cls: "bases-toolbox-cf-swatch" });
    const paintSwatch = () => swatch.setCssStyles({ backgroundColor: ruleSwatchColor(rule) });
    paintSwatch();

    const name = row.createEl("input", {
      type: "text",
      cls: "bases-toolbox-cf-name",
      attr: { placeholder: "name", "aria-label": "Rule name (optional)" },
    });
    name.value = rule.name ?? "";
    name.addEventListener("input", () => {
      rule.name = name.value.trim() || undefined;
      this.saveAndPaint();
    });

    const prop = row.createEl("input", {
      type: "text",
      cls: "bases-toolbox-cf-prop",
      attr: { placeholder: "property" },
    });
    prop.value = rule.property;
    attachPropertySuggest(this.plugin, prop);
    prop.addEventListener("input", () => {
      rule.property = prop.value.trim();
      this.saveAndPaint();
    });

    const op = row.createEl("select", { cls: "dropdown bases-toolbox-cf-op" });
    for (const [k, label] of Object.entries(OP_LABELS)) op.createEl("option", { value: k, text: label });
    op.value = rule.op;

    const val = row.createEl("input", {
      type: "text",
      cls: "bases-toolbox-cf-val",
      attr: { placeholder: "value" },
    });
    val.value = rule.value;
    attachValueSuggest(this.plugin, val, () => rule.property);
    const syncVal = () =>
      val.setCssStyles({ display: VALUELESS_OPS.has(rule.op) ? "none" : "" });
    syncVal();
    op.addEventListener("change", () => {
      rule.op = op.value as FormatOp;
      syncVal();
      this.saveAndPaint();
    });
    val.addEventListener("input", () => {
      rule.value = val.value;
      this.saveAndPaint();
    });

    const scope = row.createEl("select", { cls: "dropdown bases-toolbox-cf-scope" });
    scope.createEl("option", { value: "row", text: "Row" });
    scope.createEl("option", { value: "cell", text: "Cell" });
    scope.value = rule.scope ?? "row";
    scope.addEventListener("change", () => {
      rule.scope = scope.value as FormatScope;
      this.saveAndPaint();
    });

    // Which sheets (bases) this rule applies to — all, or a chosen subset.
    const sheetsBtn = row.createEl("button", { cls: "bases-toolbox-cf-sheets" });
    const sheetLabel = () =>
      rule.bases?.length ? `${rule.bases.length} sheet${rule.bases.length === 1 ? "" : "s"}` : "All sheets";
    sheetsBtn.setText(sheetLabel());
    sheetsBtn.setAttribute("aria-label", "Choose which bases this rule applies to");
    sheetsBtn.addEventListener("click", () => {
      new BaseScopeModal(this.plugin, rule.bases ?? [], (sel) => {
        rule.bases = sel.length ? sel : undefined;
        sheetsBtn.setText(sheetLabel());
        this.saveAndPaint();
      }).open();
    });

    const color = row.createEl("select", { cls: "dropdown bases-toolbox-cf-colorsel" });
    for (const c of Object.keys(RULE_COLORS)) color.createEl("option", { value: c, text: colorLabel(c) });
    color.createEl("option", { value: CUSTOM_COLOR, text: colorLabel(CUSTOM_COLOR) });
    color.value = rule.color;

    const custom = row.createEl("input", { type: "color", cls: "bases-toolbox-color-input" });
    custom.value = rule.customColor ?? DEFAULT_CUSTOM_HEX;
    const syncCustom = () =>
      custom.setCssStyles({ display: rule.color === CUSTOM_COLOR ? "" : "none" });
    syncCustom();
    color.addEventListener("change", () => {
      rule.color = color.value;
      syncCustom();
      paintSwatch();
      this.saveAndPaint();
    });
    custom.addEventListener("input", () => {
      rule.customColor = custom.value;
      paintSwatch();
      this.saveAndPaint();
    });

    const enabled = row.createEl("input", { type: "checkbox", cls: "bases-toolbox-cf-enabled" });
    enabled.checked = rule.enabled;
    enabled.setAttribute("aria-label", "Enable rule");
    enabled.addEventListener("change", () => {
      rule.enabled = enabled.checked;
      this.saveAndPaint();
    });

    const mkBtn = (
      icon: string,
      label: string,
      disabled: boolean,
      fn: () => void,
      parent: HTMLElement = row,
      extraCls = ""
    ) => {
      const b = parent.createEl("button", {
        cls: `bases-toolbox-cf-btn clickable-icon ${extraCls}`.trim(),
        attr: { "aria-label": label },
      });
      setIcon(b, icon);
      b.disabled = disabled;
      b.addEventListener("click", fn);
    };
    mkBtn("chevron-up", "Move up", index === 0, () => {
      [rules[index - 1], rules[index]] = [rules[index], rules[index - 1]];
      this.saveAndPaint();
      this.display();
    }, reorderStack);
    mkBtn("chevron-down", "Move down", index === rules.length - 1, () => {
      [rules[index + 1], rules[index]] = [rules[index], rules[index + 1]];
      this.saveAndPaint();
      this.display();
    }, reorderStack);
    mkBtn("copy", "Duplicate rule", false, () => {
      rules.splice(index + 1, 0, { ...rule, id: `${Date.now()}-${rules.length}` });
      this.saveAndPaint();
      this.display();
    });
    mkBtn("trash", "Delete rule", false, () => {
      this.plugin.settings.formatRules = rules.filter((r) => r !== rule);
      this.saveAndPaint();
      this.display();
    }, row, "bases-toolbox-cf-trash");

    // Flag a rule that duplicates the condition of an earlier one (redundant).
    const dupOf = findDuplicateRule(rules, rule, index);
    if (dupOf !== -1 && dupOf < index) {
      row.addClass("bases-toolbox-cf-dup");
      const msg = `Duplicate condition — same as rule #${dupOf + 1} above`;
      row.setAttribute("aria-label", msg);
      row.setAttribute("title", msg);
    }
  }

  private renderCompanionExtensions(containerEl: HTMLElement): void {
    const excluded = parseExts(this.plugin.settings.companionExcludeExts);
    const setExcluded = async (next: Set<string>) => {
      this.plugin.settings.companionExcludeExts = [...next].sort().join(", ");
      await this.plugin.savePluginData();
      this.display();
    };

    // Add-to-blacklist text box.
    let addEl: HTMLInputElement | null = null;
    const add = () => {
      const v = (addEl?.value ?? "").trim().toLowerCase().replace(/^\./, "");
      if (!v) return;
      excluded.add(v);
      void setExcluded(excluded);
    };
    new Setting(containerEl)
      .setName("Excluded extensions")
      .setDesc("Companions are created for every non-Markdown file EXCEPT these extensions. Click a chip to remove it; click a detected extension below to exclude it.")
      .addText((t) => {
        t.setPlaceholder(".tmp");
        addEl = t.inputEl;
        // Vault extensions not already excluded.
        new VaultInputSuggest(this.app, t.inputEl, () =>
          extensionSource(this.app).filter((i) => !excluded.has(i.value))
        );
        t.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        });
      })
      .addExtraButton((b) => b.setIcon("plus").setTooltip("Exclude this extension").onClick(add));

    // Excluded chips (X to remove).
    const exclDiv = containerEl.createDiv({ cls: "bases-toolbox-chips" });
    if (!excluded.size) {
      exclDiv.createSpan({ cls: "bases-toolbox-chips-empty", text: "Nothing excluded — every non-Markdown file gets a companion." });
    } else {
      for (const ext of [...excluded].sort()) {
        const chip = exclDiv.createSpan({ cls: "bases-toolbox-chip" });
        chip.createSpan({ text: `.${ext}` });
        setIcon(chip.createSpan({ cls: "bases-toolbox-chip-icon" }), "x");
        chip.setAttribute("aria-label", `Stop excluding .${ext}`);
        chip.addEventListener("click", () => {
          excluded.delete(ext);
          void setExcluded(excluded);
        });
      }
    }

    // Detected extensions in the vault (not excluded) — click to exclude.
    const detected = vaultExtensions(this.plugin).filter((e) => !excluded.has(e));
    new Setting(containerEl)
      .setName("Extensions in your vault")
      .setDesc("Non-Markdown file types found in this vault. Click one to exclude it from companioning.");
    const detDiv = containerEl.createDiv({ cls: "bases-toolbox-chips" });
    if (!detected.length) {
      detDiv.createSpan({ cls: "bases-toolbox-chips-empty", text: "None (or all are already excluded)." });
    } else {
      for (const ext of detected) {
        const chip = detDiv.createSpan({ cls: "bases-toolbox-chip bases-toolbox-chip-muted" });
        chip.createSpan({ text: `.${ext}` });
        setIcon(chip.createSpan({ cls: "bases-toolbox-chip-icon" }), "plus");
        chip.setAttribute("aria-label", `Exclude .${ext}`);
        chip.addEventListener("click", () => {
          excluded.add(ext);
          void setExcluded(excluded);
        });
      }
    }
  }

  private renderAddRule(containerEl: HTMLElement): void {
    // A custom flex row (matching the rule rows) instead of a Setting — the
    // Setting name column truncates to "A… r…" once the controls get wide.
    const row = containerEl.createDiv({ cls: "bases-toolbox-cf-rule bases-toolbox-cf-add" });
    row.createSpan({ cls: "bases-toolbox-cf-addlabel", text: "Add formatting rule" });

    const propEl = row.createEl("input", {
      type: "text",
      cls: "bases-toolbox-cf-prop",
      attr: { placeholder: "property" },
    });
    attachPropertySuggest(this.plugin, propEl);
    const opEl = row.createEl("select", { cls: "dropdown bases-toolbox-cf-op" });
    for (const [k, label] of Object.entries(OP_LABELS)) opEl.createEl("option", { value: k, text: label });
    const valEl = row.createEl("input", {
      type: "text",
      cls: "bases-toolbox-cf-val",
      attr: { placeholder: "value" },
    });
    attachValueSuggest(this.plugin, valEl, () => propEl.value.trim());
    const scopeEl = row.createEl("select", { cls: "dropdown bases-toolbox-cf-scope" });
    scopeEl.createEl("option", { value: "row", text: "Row" });
    scopeEl.createEl("option", { value: "cell", text: "Cell" });
    const colorEl = row.createEl("select", { cls: "dropdown bases-toolbox-cf-colorsel" });
    for (const c of Object.keys(RULE_COLORS)) colorEl.createEl("option", { value: c, text: colorLabel(c) });
    colorEl.createEl("option", { value: CUSTOM_COLOR, text: colorLabel(CUSTOM_COLOR) });
    const customEl = row.createEl("input", { type: "color", cls: "bases-toolbox-color-input" });
    customEl.value = DEFAULT_CUSTOM_HEX;
    customEl.setCssStyles({ display: "none" });
    colorEl.addEventListener("change", () =>
      customEl.setCssStyles({ display: colorEl.value === CUSTOM_COLOR ? "" : "none" })
    );

    const addBtn = row.createEl("button", { cls: "mod-cta", text: "Add" });
    addBtn.addEventListener("click", () => {
      const property = propEl.value.trim();
      if (!property) return;
      const colorKey = colorEl.value;
      const candidate: FormatRule = {
        id: `${Date.now()}-${this.plugin.settings.formatRules.length}`,
        property,
        op: opEl.value as FormatOp,
        value: valEl.value,
        scope: scopeEl.value as FormatScope,
        color: colorKey,
        ...(colorKey === CUSTOM_COLOR ? { customColor: customEl.value } : {}),
        enabled: true,
      };
      // Refuse an exact-condition duplicate of an existing rule.
      const dup = findDuplicateRule(this.plugin.settings.formatRules, candidate);
      if (dup !== -1) {
        new Notice(`That condition already exists (rule #${dup + 1}).`);
        return;
      }
      this.plugin.settings.formatRules.push(candidate);
      this.saveAndPaint();
      this.display();
    });
  }

}
