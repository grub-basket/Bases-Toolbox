import { Modal, Notice, Setting, setIcon } from "obsidian";
import type BasesToolboxPlugin from "./main";
import { ALL_BASES, COMPANION_SUFFIX, ConfigMap, MergeStrategy, STORAGE_MODES, StorageMode } from "./base-settings";
import { MODE_NAMES, MoveProgress, MoveResult, Scan, StorageStatus, baseNameOf, checkSharedPath } from "./base-settings-storage";
import { VaultInputSuggest, folderSource } from "./suggest";

/**
 * The UI for where base-specific settings live: the picker that moves them, the
 * live status line shown next to them, and the block in the settings tab.
 */

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const MODE_ICONS: Record<StorageMode, string> = {
  plugin: "plug",
  base: "file-code",
  companion: "files",
  shared: "file-json",
};

const MODE_DESCRIPTIONS: Record<StorageMode, string> = {
  plugin: "Kept with the plugin's other settings. Nothing is added to your vault. Reaches other devices only if you sync plugin settings.",
  base: "Added to each .base file as a section of its own. Travels with the base when you sync, move, copy or share it.",
  companion: `A small ${COMPANION_SUFFIX} file in the same folder. Leaves the .base file untouched, and follows it when you rename or move it in Obsidian.`,
  shared: "One settings file you can place anywhere. Also carries color rules that apply to all sheets.",
};

/* ---------- live status line ---------- */

/** One line that says what storage is doing right now, plus anything that went wrong. */
export function renderStorageStatus(plugin: BasesToolboxPlugin, parent: HTMLElement, opts: { change?: boolean } = {}): void {
  const root = parent.createDiv({ cls: "bases-toolbox-storage-status" });
  const line = root.createDiv({ cls: "bases-toolbox-storage-line" });
  const icon = line.createSpan({ cls: "bases-toolbox-storage-icon", attr: { "aria-hidden": "true" } });
  const text = line.createSpan({ cls: "bases-toolbox-storage-text", attr: { role: "status" } });
  if (opts.change !== false) {
    const change = line.createEl("button", { cls: "bases-toolbox-storage-change", text: "Change…" });
    change.setAttribute("aria-label", "Change where base settings are stored");
    change.addEventListener("click", () => plugin.openBaseSettingsStorage());
  }
  const problems = root.createDiv();

  let shown = "";
  let wasAttached = false;
  let stop: (() => void) | null = null;
  const draw = (s: StorageStatus): void => {
    // The panel and the settings tab rebuild often; drop the old line's listener.
    if (root.isConnected) wasAttached = true;
    else if (wasAttached) return stop?.();
    const key = JSON.stringify(s);
    if (key === shown) return;
    shown = key;
    const state = s.busy ? "busy" : s.problems.length ? "problem" : "ok";
    root.toggleClass("is-busy", state === "busy");
    root.toggleClass("is-problem", state === "problem");
    setIcon(icon, state === "busy" ? "loader-2" : state === "problem" ? "alert-triangle" : "check");
    text.setText(s.text);
    problems.empty();
    if (s.problems.length) renderProblems(problems, s.problems, () => void retry(plugin));
  };
  stop = plugin.baseSettings.onStatus(draw);
}

/** Saves what's waiting, then reads everything again. */
async function retry(plugin: BasesToolboxPlugin): Promise<void> {
  await plugin.baseSettings.flush();
  await plugin.baseSettings.reloadAll();
}

function renderProblems(parent: HTMLElement, problems: { path: string; reason: string }[], onRetry?: () => void): void {
  const list = parent.createEl("ul", { cls: "bases-toolbox-storage-problems" });
  for (const p of problems.slice(0, 20)) {
    const li = list.createEl("li");
    li.createSpan({ cls: "bases-toolbox-storage-problem-name", text: baseNameOf(p.path) });
    li.appendText(`: ${p.reason}`);
    li.setAttribute("title", p.path);
  }
  if (problems.length > 20) list.createEl("li", { text: `and ${problems.length - 20} more` });
  if (onRetry) parent.createEl("button", { text: "Try again" }).addEventListener("click", onRetry);
}

/* ---------- settings tab block ---------- */

export function renderBaseSettingsSection(plugin: BasesToolboxPlugin, containerEl: HTMLElement): void {
  new Setting(containerEl).setName("Where base settings are stored").setHeading();
  new Setting(containerEl)
    .setName(MODE_NAMES[plugin.baseSettings.mode])
    .setDesc(
      "Settings that belong to one base: color rules limited to certain sheets, switched-off filters, and read-only. Keep them with your notes if you want them on other devices without syncing plugin settings."
    )
    .addExtraButton((b) =>
      b
        .setIcon("refresh-cw")
        .setTooltip("Read base settings again")
        .onClick(() => void retry(plugin))
    )
    .addButton((b) => b.setButtonText("Change…").onClick(() => plugin.openBaseSettingsStorage()));
  renderStorageStatus(plugin, containerEl, { change: false });
}

/* ---------- the picker ---------- */

/** "4 color rules, 1 read-only base": what a set of configs holds. */
function describe(configs: ConfigMap): string {
  const rules = new Set<string>();
  let filters = 0;
  let locked = 0;
  let bases = 0;
  for (const [path, c] of configs) {
    if (path === ALL_BASES) continue;
    bases++;
    for (const r of c.formatRules ?? []) rules.add(r.id);
    filters += c.disabledFilters?.length ?? 0;
    if (c.readOnly) locked++;
  }
  if (!bases) return "";
  const parts = [
    ...(rules.size ? [plural(rules.size, "color rule")] : []),
    ...(filters ? [plural(filters, "switched-off filter")] : []),
    ...(locked ? [`${plural(locked, "base")} marked read-only`] : []),
  ];
  return `Settings for ${plural(bases, "base")}: ${parts.join(", ")}.`;
}

export class BaseSettingsStorageModal extends Modal {
  private picked: StorageMode;
  private sharedRaw: string;
  private strategy: MergeStrategy = "combine";
  private removeOld = true;
  private scans = new Map<StorageMode, Scan>();
  private counts = new Map<StorageMode, HTMLElement>();
  private detailEl!: HTMLElement;
  private scanToken = 0;
  private closed = false;
  private moving = false;

  constructor(
    private plugin: BasesToolboxPlugin,
    preselect?: StorageMode
  ) {
    super(plugin.app);
    this.picked = preselect ?? plugin.baseSettings.mode;
    this.sharedRaw = plugin.baseSettings.sharedPath;
  }

  private get store() {
    return this.plugin.baseSettings;
  }

  onOpen(): void {
    this.modalEl.addClass("bases-toolbox-storage-modal");
    this.setTitle("Where base settings are stored");
    this.renderPicker();
    void this.scanAll();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private renderPicker(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.counts.clear();
    contentEl.createEl("p", {
      cls: "bases-toolbox-storage-intro",
      text: "Pick where to keep the settings that belong to one base: its color rules, switched-off filters, and read-only. You can switch again at any time.",
    });
    const group = contentEl.createDiv({
      cls: "bases-toolbox-storage-options",
      attr: { role: "radiogroup", "aria-label": "Where base settings are stored" },
    });
    for (const mode of STORAGE_MODES) {
      const card = group.createEl("label", { cls: "bases-toolbox-storage-option" });
      const radio = card.createEl("input", { type: "radio", attr: { name: "bases-toolbox-storage", value: mode } });
      radio.checked = mode === this.picked;
      card.toggleClass("is-picked", radio.checked);
      if (radio.checked) window.setTimeout(() => radio.focus({ preventScroll: true }), 0);
      setIcon(card.createSpan({ cls: "bases-toolbox-storage-option-icon", attr: { "aria-hidden": "true" } }), MODE_ICONS[mode]);
      const body = card.createDiv({ cls: "bases-toolbox-storage-option-body" });
      const head = body.createDiv({ cls: "bases-toolbox-storage-option-head" });
      head.createSpan({ cls: "bases-toolbox-storage-option-name", text: MODE_NAMES[mode] });
      if (mode === this.store.mode) head.createSpan({ cls: "bases-toolbox-storage-badge", text: "Current" });
      body.createDiv({ cls: "bases-toolbox-storage-option-desc", text: MODE_DESCRIPTIONS[mode] });
      this.counts.set(mode, body.createDiv({ cls: "bases-toolbox-storage-option-count" }));
      radio.addEventListener("change", () => {
        this.picked = mode;
        group.querySelectorAll(".bases-toolbox-storage-option").forEach((el) => el.toggleClass("is-picked", el === card));
        this.renderDetail();
      });
    }
    this.detailEl = contentEl.createDiv({ cls: "bases-toolbox-storage-detail" });
    for (const mode of STORAGE_MODES) this.renderCount(mode);
    this.renderDetail();
  }

  private renderCount(mode: StorageMode): void {
    const el = this.counts.get(mode);
    if (!el) return;
    el.empty();
    if (mode === this.store.mode) {
      el.setText(this.store.loaded ? describe(this.store.current()) || "No base has its own settings yet." : "Loading…");
      return;
    }
    if (mode === "plugin") return;
    const scan = this.scans.get(mode);
    if (!scan) {
      spinner(el, "Checking…");
      return;
    }
    const found = describe(scan.configs);
    if (found) el.setText(`Already there: ${found.charAt(0).toLowerCase()}${found.slice(1)}`);
  }

  /** Looks at every place, so each card can say what's already in it. */
  private async scanAll(): Promise<void> {
    const token = ++this.scanToken;
    for (const mode of STORAGE_MODES) {
      if (mode === "plugin" || mode === this.store.mode) continue;
      const scan = await this.store.scan(mode, this.sharedTarget() ?? undefined);
      if (this.closed || token !== this.scanToken) return;
      this.scans.set(mode, scan);
      if (this.moving) continue;
      this.renderCount(mode);
      if (mode === this.picked) this.renderDetail();
    }
  }

  private sharedTarget(): string | null {
    const check = checkSharedPath(this.sharedRaw, this.app.vault.configDir);
    return "path" in check ? check.path : null;
  }

  private renderDetail(): void {
    const el = this.detailEl;
    el.empty();
    const from = this.store.mode;
    const target = this.picked;
    if (target === "shared") this.renderSharedPath(el);
    this.renderPlan(el.createDiv(), from, target);
  }

  private renderSharedPath(el: HTMLElement): void {
    const setting = new Setting(el).setName("Settings file").setDesc("A .json file in your vault.");
    const error = el.createDiv({ cls: "bases-toolbox-storage-error", attr: { role: "alert" } });
    setting.addText((t) => {
      t.setPlaceholder("bases-toolbox-settings.json").setValue(this.sharedRaw);
      t.inputEl.setAttribute("aria-label", "Settings file");
      new VaultInputSuggest(this.app, t.inputEl, () => [
        ...this.app.vault
          .getFiles()
          .filter((f) => f.extension.toLowerCase() === "json" && !f.name.endsWith(COMPANION_SUFFIX))
          .map((f) => f.path),
        ...folderSource(this.app).map((f) => `${f}/bases-toolbox-settings.json`),
      ]);
      let timer = 0;
      t.onChange((v) => {
        this.sharedRaw = v;
        const check = checkSharedPath(v, this.app.vault.configDir);
        error.setText("error" in check ? check.error : "");
        this.scans.delete("shared");
        const plan = el.lastElementChild as HTMLElement;
        plan.empty();
        if ("error" in check) return;
        this.renderPlan(plan, this.store.mode, "shared");
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          const token = ++this.scanToken;
          void this.store.scan("shared", check.path).then((scan) => {
            if (this.closed || this.moving || token !== this.scanToken) return;
            this.scans.set("shared", scan);
            if (this.store.mode !== "shared") this.renderCount("shared");
            if (this.picked !== "shared" || !plan.isConnected) return;
            plan.empty();
            this.renderPlan(plan, this.store.mode, "shared");
          });
        }, 300);
      });
    });
  }

  private renderPlan(el: HTMLElement, from: StorageMode, target: StorageMode): void {
    const path = this.sharedTarget();
    if (target === "shared" && path === null) return;
    if (from === target && (target !== "shared" || path === this.store.sharedPath)) {
      el.createDiv({ cls: "bases-toolbox-storage-note", text: "This is where your base settings are now." });
      return;
    }
    if (!this.store.loaded) {
      spinner(el, "Your settings are still loading…");
      return;
    }
    const scan = target === "plugin" ? { configs: new Map(), unreadable: new Map<string, string>() } : this.scans.get(target);
    if (!scan) {
      spinner(el, "Checking what's already there…");
      return;
    }

    const mine = this.store.current();
    const lines = el.createEl("ul", { cls: "bases-toolbox-storage-plan" });
    const here = describe(mine);
    lines.createEl("li", { text: here ? `Will move: ${here.charAt(0).toLowerCase()}${here.slice(1)}` : "No base has its own settings yet. New ones will be kept there." });
    const all = mine.get(ALL_BASES)?.formatRules?.length ?? 0;
    if (all && (from === "shared") !== (target === "shared")) {
      lines.createEl("li", {
        text:
          target === "shared"
            ? `${plural(all, "color rule")} for all sheets will move too.`
            : `${plural(all, "color rule")} for all sheets will be kept in plugin data, since no single base owns them. To move one, pick its sheets in the rule.`,
      });
    } else if (all && target !== "shared" && target !== "plugin") {
      lines.createEl("li", { text: `${plural(all, "color rule")} for all sheets will stay in plugin data.` });
    }
    if (target === "base") lines.createEl("li", { text: "Adds a “basesToolbox” section to those .base files. Obsidian ignores it and keeps it." });
    if (target === "companion" || target === "shared") {
      lines.createEl("li", { text: "If you use Obsidian Sync, turn on “Sync all other types” so .json files are included." });
    }
    lines.createEl("li", { text: "A backup is saved in the plugin's folder first." });
    if (scan.unreadable.size) {
      el.createDiv({ cls: "bases-toolbox-storage-note", text: "These can't be read there, and will be left alone:" });
      renderProblems(el, [...scan.unreadable].map(([p, reason]) => ({ path: p, reason })));
    }

    const overlap = [...scan.configs.keys()].filter((p) => mine.has(p)).length;
    if (overlap) {
      new Setting(el)
        .setName(overlap === 1 ? "One base has settings in both places" : `${overlap} bases have settings in both places`)
        .setDesc("Choose what to keep for those. Everything else is kept either way.")
        .addDropdown((d) =>
          d
            .addOptions({ combine: "Combine both", theirs: "Keep what's already there", mine: "Use this device's settings" })
            .setValue(this.strategy)
            .onChange((v) => (this.strategy = v as MergeStrategy))
        );
    }
    if (from !== "plugin") {
      new Setting(el)
        .setName("Remove the old copies")
        .setDesc(
          from === "base"
            ? "Takes the section out of your .base files. Leave this off while other devices still read them there."
            : "Moves the old settings files to the trash. Leave this off while other devices still read them there."
        )
        .addToggle((t) => t.setValue(this.removeOld).onChange((v) => (this.removeOld = v)));
    }
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(here ? "Move settings" : "Use this place")
          .setCta()
          .onClick(() => void this.run(target, path ?? this.store.sharedPath))
      );
  }

  private async run(target: StorageMode, sharedPath: string): Promise<void> {
    if (this.moving) return;
    this.moving = true;
    const { contentEl } = this;
    contentEl.empty();
    const box = contentEl.createDiv({ cls: "bases-toolbox-storage-progress" });
    const label = spinner(box, "Starting…");
    const bar = box.createEl("progress", { attr: { "aria-label": "Moving settings" } });
    box.createDiv({ cls: "bases-toolbox-storage-note", text: "You can close this. It keeps going, and tells you when it's done." });
    const startedAt = Date.now();
    const show = (p: MoveProgress): void => {
      label.setText(p.total ? `${p.text} (${Math.min(p.done + 1, p.total)} of ${p.total})` : p.text);
      if (p.total) {
        bar.max = p.total;
        bar.value = p.done;
      } else {
        bar.removeAttribute("value");
      }
    };
    let result: MoveResult;
    try {
      result = await this.store.move(target, { sharedPath, strategy: this.strategy, removeOld: this.removeOld }, show);
    } catch (e) {
      console.error("[Bases Toolbox] Moving base settings failed.", e);
      result = { ok: false, moved: 0, failed: [{ path: "Move", reason: e instanceof Error ? e.message : String(e) }], leftBehind: [] };
    }
    this.plugin.refreshCfUi("storage");
    // Small vaults finish instantly; stay long enough to be seen.
    const wait = 500 - (Date.now() - startedAt);
    if (wait > 0 && !this.closed) await sleep(wait);
    this.moving = false;
    const summary = summarize(result, target);
    if (this.closed) {
      const issues = result.failed.length + result.leftBehind.length;
      new Notice(`[Bases Toolbox] ${summary}${issues ? ` ${plural(issues, "problem")}: see Settings → Bases Toolbox.` : ""}`, issues ? 0 : 6000);
      return;
    }
    this.renderResult(result, summary, target);
  }

  private renderResult(result: MoveResult, summary: string, target: StorageMode): void {
    const { contentEl } = this;
    contentEl.empty();
    const head = contentEl.createDiv({
      cls: `bases-toolbox-storage-result ${result.ok ? "is-ok" : "is-problem"}`,
      attr: { role: "status" },
    });
    setIcon(head.createSpan({ cls: "bases-toolbox-storage-icon", attr: { "aria-hidden": "true" } }), result.ok ? "check-circle" : "alert-triangle");
    head.createSpan({ text: summary });
    if (result.failed.length) {
      contentEl.createDiv({
        cls: "bases-toolbox-storage-note",
        text: result.ok ? "These couldn't be written. Their settings are safe in plugin data, and will be tried again:" : "What went wrong:",
      });
      renderProblems(contentEl, result.failed);
    }
    if (result.leftBehind.length) {
      contentEl.createDiv({ cls: "bases-toolbox-storage-note", text: "These old copies were left in place:" });
      renderProblems(contentEl, result.leftBehind);
    }
    if (result.ok && target !== "plugin") {
      contentEl.createDiv({
        cls: "bases-toolbox-storage-note",
        text: "On your other devices, choose the same place after they sync. Bases Toolbox will offer it when it finds these settings.",
      });
    }
    new Setting(contentEl)
      .addButton((b) =>
        b.setButtonText("Back").onClick(() => {
          this.picked = this.store.mode;
          this.scans.clear();
          this.renderPicker();
          void this.scanAll();
        })
      )
      .addButton((b) => {
        b.setButtonText("Done").setCta().onClick(() => this.close());
        b.buttonEl.focus();
      });
  }
}

function summarize(result: MoveResult, target: StorageMode): string {
  if (!result.ok) return "Nothing was moved. Your settings are still where they were.";
  const place = MODE_NAMES[target].toLowerCase();
  return result.moved
    ? `Done. Settings for ${plural(result.moved, "base")} are now kept here: ${place}.`
    : `Done. Base settings will now be kept here: ${place}.`;
}

/** A spinner with a label; returns the label so it can be updated. */
function spinner(parent: HTMLElement, text: string): HTMLElement {
  const row = parent.createDiv({ cls: "bases-toolbox-storage-line is-busy" });
  setIcon(row.createSpan({ cls: "bases-toolbox-storage-icon", attr: { "aria-hidden": "true" } }), "loader-2");
  return row.createSpan({ text, attr: { role: "status" } });
}
