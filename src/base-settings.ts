import type { FormatOp, FormatRule, FormatScope } from "./conditional-format";
import type { DisabledFilter } from "./types";

/**
 * Base-specific settings as DATA: what one base owns, and how the plugin's flat
 * in-memory settings split into per-base pieces and back. No Obsidian imports,
 * so the logic can be exercised on its own.
 *
 * The rest of the plugin keeps reading `settings.formatRules`,
 * `settings.readOnlyBases` and `disabledFilters` exactly as before; only where
 * they are PERSISTED depends on the storage mode (see base-settings-storage.ts).
 */

/** Where base-specific settings are kept. */
export type StorageMode = "plugin" | "base" | "companion" | "shared";
export const STORAGE_MODES: StorageMode[] = ["plugin", "base", "companion", "shared"];

/** Top-level key used inside a `.base` file. Obsidian keeps keys it doesn't know. */
export const BASE_KEY = "basesToolbox";
/** `Projects.base` → `Projects.base-toolbox.json`, in the same folder. */
export const COMPANION_SUFFIX = ".base-toolbox.json";
export const DEFAULT_SHARED_PATH = "bases-toolbox-settings.json";
export const CONFIG_VERSION = 1;

/** Pseudo base path holding the rules that apply to every base. */
export const ALL_BASES = "*";

/** A rule as stored with a base: the base is implied, so `bases` is dropped. */
export type StoredRule = Omit<FormatRule, "bases">;

/** Everything one base owns. */
export interface BaseConfig {
  version: number;
  readOnly?: boolean;
  formatRules?: StoredRule[];
  disabledFilters?: DisabledFilter[];
}

/** The slice of plugin state that base-specific settings live in. */
export interface FlatSettings {
  formatRules: FormatRule[];
  readOnlyBases: string[];
  disabledFilters: Record<string, DisabledFilter[]>;
}

export type ConfigMap = Map<string, BaseConfig>;

/** Thrown for content we must not overwrite (broken, or from a newer version). */
export class UnreadableConfigError extends Error {}

/* ---------- reading untrusted content ---------- */

const OPS: ReadonlySet<string> = new Set<FormatOp>([
  "equals",
  "not-equals",
  "contains",
  "gt",
  "gte",
  "lt",
  "lte",
  "empty",
  "not-empty",
  "duplicated",
]);
const COLORS: ReadonlySet<string> = new Set([
  "red",
  "orange",
  "yellow",
  "green",
  "cyan",
  "blue",
  "purple",
  "pink",
  "custom",
]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asText = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";

/** Fixed key order, so equal rules always serialise to equal text. */
function storedRule(r: FormatRule | StoredRule): StoredRule {
  return {
    id: r.id,
    ...(r.name ? { name: r.name } : {}),
    property: r.property,
    op: r.op,
    value: r.value,
    color: r.color,
    ...(r.customColor ? { customColor: r.customColor } : {}),
    scope: r.scope ?? "row",
    enabled: r.enabled,
    ...(r.order !== undefined ? { order: r.order } : {}),
    ...(r.rev ? { rev: r.rev } : {}),
  };
}

/** The rule without its edit count: what it does, for "did it change". */
const noRev = <T extends StoredRule>(r: T): T => ({ ...r, rev: undefined });

/** True when `theirs` holds a rule with a lower edit count than the same rule in `before`. */
export function hasOlderRules(before: BaseConfig | undefined, theirs: BaseConfig | undefined): boolean {
  const was = new Map((before?.formatRules ?? []).map((r) => [r.id, r.rev]));
  return (theirs?.formatRules ?? []).some((r) => {
    const w = was.get(r.id);
    return w !== undefined && r.rev !== undefined && r.rev < w;
  });
}

/** The last saved content and edit count of each rule, by id. */
export type RuleRevisions = Map<string, { key: string; rev: number }>;

const revKey = (r: FormatRule): string => canonical({ ...storedRule(r), id: "", order: undefined, rev: undefined });

export function revisionSnapshot(rules: FormatRule[]): RuleRevisions {
  return new Map(rules.map((r) => [r.id, { key: revKey(r), rev: r.rev ?? 0 }]));
}

/**
 * Raises the edit count of every rule edited since `last` (one taken when
 * memory last matched what was loaded or saved), then records the new state
 * in `last`. A rule that already carries a higher count, because it came in
 * that way from another device, is left as it is.
 */
export function stampRevisions(rules: FormatRule[], last: RuleRevisions): void {
  for (const r of rules) {
    const was = last.get(r.id);
    if (was && was.key !== revKey(r) && (r.rev ?? 0) <= was.rev) r.rev = was.rev + 1;
  }
  last.clear();
  for (const [id, v] of revisionSnapshot(rules)) last.set(id, v);
}

/** Throws on a rule it can't use: skipping it would erase it on the next save. */
function readRule(raw: unknown, index: number): StoredRule {
  if (!isObject(raw)) throw new UnreadableConfigError(`color rule ${index + 1} isn't in a form this plugin knows`);
  const op = asText(raw.op);
  const property = asText(raw.property);
  if (!OPS.has(op)) throw new UnreadableConfigError(`color rule ${index + 1} has an unknown operator, “${op}”`);
  const color = asText(raw.color);
  const custom = asText(raw.customColor);
  return storedRule({
    id: asText(raw.id) || `rule-${index + 1}-${property}`,
    name: asText(raw.name) || undefined,
    property,
    op: op as FormatOp,
    value: asText(raw.value),
    color: COLORS.has(color) ? color : "yellow",
    customColor: /^#[0-9a-fA-F]{6}$/.test(custom) ? custom : undefined,
    scope: (raw.scope === "cell" ? "cell" : "row") as FormatScope,
    enabled: raw.enabled !== false,
    order: typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : undefined,
    rev: typeof raw.rev === "number" && Number.isInteger(raw.rev) && raw.rev > 0 ? raw.rev : undefined,
  });
}

function readFilter(raw: unknown, index: number): DisabledFilter {
  if (!isObject(raw) || typeof raw.text !== "string" || !raw.text) {
    throw new UnreadableConfigError(`switched-off filter ${index + 1} has no text`);
  }
  return { text: raw.text, conj: raw.conj === "or" ? "or" : "and", scope: asText(raw.scope) };
}

/**
 * Validates a config that came from a file (synced, shared or hand-edited).
 * Undefined means "nothing stored". Throws rather than guessing when the
 * content isn't ours to rewrite.
 */
export function readConfig(raw: unknown): BaseConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new UnreadableConfigError("the settings aren't in a form this plugin knows");
  if (typeof raw.version === "number" && raw.version > CONFIG_VERSION) {
    throw new UnreadableConfigError("saved by a newer version of Bases Toolbox");
  }
  for (const key of ["formatRules", "disabledFilters"]) {
    if (raw[key] !== undefined && raw[key] !== null && !Array.isArray(raw[key])) {
      throw new UnreadableConfigError(`“${key}” should be a list`);
    }
  }
  const rules = ((raw.formatRules ?? []) as unknown[]).map(readRule);
  const filters = ((raw.disabledFilters ?? []) as unknown[]).map(readFilter);
  const config = makeConfig(raw.readOnly === true, rules, filters);
  return isEmptyConfig(config) ? undefined : config;
}

function makeConfig(readOnly: boolean, rules: StoredRule[], filters: DisabledFilter[]): BaseConfig {
  return {
    version: CONFIG_VERSION,
    ...(readOnly ? { readOnly: true } : {}),
    ...(rules.length ? { formatRules: rules } : {}),
    ...(filters.length ? { disabledFilters: filters } : {}),
  };
}

export const isEmptyConfig = (c: BaseConfig): boolean =>
  !c.readOnly && !c.formatRules?.length && !c.disabledFilters?.length;

/** Comparable text for a config ("" = nothing stored). */
export const configKey = (c: BaseConfig | null | undefined): string =>
  !c || isEmptyConfig(c) ? "" : JSON.stringify(c);

/* ---------- flat settings ↔ per-base configs ---------- */

/**
 * Numbers rules by position so their order survives being split across files
 * (the first matching rule wins, so order matters). Keeps every number that
 * still fits; moving one rule renumbers one rule, not all of them.
 */
export function numberRules(rules: FormatRule[]): void {
  let prev = -Infinity;
  rules.forEach((rule, i) => {
    const next = rules[i + 1]?.order;
    const roomBelowNext = next !== undefined && next > prev;
    const fits = rule.order !== undefined && rule.order > prev;
    if (!fits || (roomBelowNext && rule.order! >= next)) {
      if (roomBelowNext) {
        const mid = prev === -Infinity ? next - 1 : (prev + next) / 2;
        // Numbers can run out of precision after very many moves in one spot.
        rule.order = mid > prev && mid < next ? mid : prev + 1;
      } else {
        rule.order = prev === -Infinity ? 1 : Math.floor(prev) + 1;
      }
    }
    prev = rule.order!;
  });
}

/** For comparing settings whatever order their fields are in, and however rules are numbered. */
export function canonical(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v: unknown) => {
      if (Array.isArray(v)) return v.length ? (v as unknown[]) : undefined;
      if (!isObject(v)) return v;
      return Object.fromEntries(
        Object.keys(v)
          .filter((k) => k !== "order")
          .sort()
          .map((k) => [k, v[k]])
      );
    }) ?? ""
  );
}

/** Short words for a rule's condition, for naming a kept copy. */
const OP_WORDS: Record<FormatOp, string> = {
  equals: "equals",
  "not-equals": "does not equal",
  contains: "contains",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  empty: "is empty",
  "not-empty": "is not empty",
  duplicated: "is duplicated",
};
const VALUELESS = new Set<FormatOp>(["empty", "not-empty", "duplicated"]);
export const OTHER_DEVICE_TAG = "(sync conflict copy)";

function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * The other device's version of a rule both devices changed, kept next to ours
 * under its own id and a name that says where it came from. The id comes from
 * the content, so running the same merge twice doesn't make a second copy.
 */
export function otherDeviceCopy<T extends StoredRule>(rule: T): T {
  const label =
    rule.name?.trim() ||
    `${rule.property || "(property)"} ${OP_WORDS[rule.op] ?? rule.op}${VALUELESS.has(rule.op) ? "" : ` ${rule.value}`}`;
  return {
    ...rule,
    // Without the bases, so the same rule's copy has one id in every base.
    // Nor the rule's own ~N suffix, which can change between merges.
    // Read as stored (scope filled in), so plugin data and files agree.
    id: `${rootId(rule.id)}-${hash(canonical(storedRule({ ...rule, id: rootId(rule.id), rev: undefined })))}`,
    name: label.endsWith(OTHER_DEVICE_TAG) ? label : `${label} ${OTHER_DEVICE_TAG}`,
    rev: undefined,
  };
}

const filterKey = (f: DisabledFilter): string => JSON.stringify([f.scope, f.conj, f.text]);

/** Filters switched off: our own switches applied on top of the file's list. */
function mergeFilters(before: DisabledFilter[] = [], mine: DisabledFilter[] = [], disk: DisabledFilter[] = []): DisabledFilter[] {
  const had = new Set(before.map(filterKey));
  const have = new Set(mine.map(filterKey));
  const out = disk.filter((f) => !had.has(filterKey(f)) || have.has(filterKey(f)));
  const present = new Set(out.map(filterKey));
  for (const f of mine) if (!had.has(filterKey(f)) && !present.has(filterKey(f))) out.push(f);
  return out;
}

/**
 * The file's settings with our own edits applied on top. `before` is what the
 * file held when we last read or wrote it, so `mine` against `before` is
 * exactly what was added, changed or removed here, and `disk` against `before`
 * what another device did. Nothing either side added or changed is dropped:
 * - a rule changed on both sides is kept twice: ours, then theirs as a copy
 *   named "(sync conflict copy)", for the person to pick from;
 * - a rule deleted on one side and changed on the other is kept, changed;
 * - a filter switched off on one side stays off, one switched back on stays on.
 */
export function applyEdits(before: FlatSettings, mine: FlatSettings, disk: FlatSettings): FlatSettings {
  const byId = (rules: FormatRule[]) => new Map(rules.map((r) => [r.id, r]));
  // Rules are compared without their edit counts; lists and filters as they are.
  const same = (a: unknown, b: unknown) =>
    canonical(Array.isArray(a) ? a.map((r: FormatRule) => noRev(r)) : isRule(a) ? noRev(a) : a) ===
    canonical(Array.isArray(b) ? b.map((r: FormatRule) => noRev(r)) : isRule(b) ? noRev(b) : b);
  // A rule in the file with a lower edit count than the version both last
  // agreed on was made before that version: an out-of-date copy, or an edit
  // made on a device that was behind. It never replaces the newer rule, but
  // when it says something different it's kept beside it as a conflict copy,
  // so nothing is lost. Without counts on both (an older build) there's no
  // telling, so it merges as an ordinary edit.
  const agreed = byId(before.formatRules);
  const older: FormatRule[] = [];
  disk = {
    ...disk,
    formatRules: disk.formatRules.map((r) => {
      const was = agreed.get(r.id);
      if (!(was?.rev !== undefined && r.rev !== undefined && r.rev < was.rev)) return r;
      if (!same(r, was)) older.push(r);
      return was;
    }),
  };

  let formatRules: FormatRule[];
  if (same(disk.formatRules, before.formatRules)) formatRules = [...mine.formatRules];
  else if (same(mine.formatRules, before.formatRules)) formatRules = [...disk.formatRules];
  else {
    const was = byId(before.formatRules);
    const ours = byId(mine.formatRules);
    const edited = (r: FormatRule) => was.has(r.id) && !same(r, was.get(r.id));
    // Added counts as changed: two sides adding different rules under one id
    // keep both.
    const changed = (r: FormatRule) => !was.has(r.id) || edited(r);
    formatRules = [];
    const add = (r: FormatRule) => formatRules.push(r);
    // A file edited by hand can hold two rules with one id: only the first
    // pairs with ours, the rest count as the file's own.
    const paired = new Set<string>();
    for (const r of disk.formatRules) {
      const own = paired.has(r.id) ? undefined : ours.get(r.id);
      if (own) paired.add(r.id);
      if (own) {
        if (!changed(own)) add(r);
        else if (!changed(r) || same(own, r)) add((r.rev ?? 0) > (own.rev ?? 0) && same(own, r) ? { ...own, rev: r.rev } : own);
        else {
          // Changed on both sides. A copy from an earlier merge that the file
          // still holds comes in with the file's rules; otherwise ours is kept
          // as it is here, edits included.
          const copy = otherDeviceCopy(r);
          add(own);
          if (!disk.formatRules.some((x) => rootId(x.id) === copy.id)) {
            add(mine.formatRules.find((x) => rootId(x.id) === copy.id) ?? copy);
          }
        }
      } else if (!was.has(r.id) || edited(r)) {
        add(r); // added there, or changed there and deleted here
      }
    }
    // Rules added here, or edited here and deleted there, go after the rule
    // they follow in our list.
    const placed = new Set(formatRules.map((r) => r.id));
    mine.formatRules.forEach((r, i) => {
      if (placed.has(r.id) || (was.has(r.id) && !edited(r))) return;
      let at = 0;
      for (let k = i - 1; k >= 0 && !at; k--) at = formatRules.findIndex((x) => x.id === mine.formatRules[k].id) + 1;
      formatRules.splice(at, 0, r);
      placed.add(r.id);
    });
  }

  // Older versions from the file go right after the rule they're a version of,
  // unless the result already says the same thing.
  for (const r of older) {
    const copy = otherDeviceCopy(r);
    if (formatRules.some((x) => rootId(x.id) === copy.id || same({ ...x, id: "", name: undefined }, { ...r, id: "", name: undefined }))) continue;
    const at = formatRules.findIndex((x) => x.id === r.id);
    formatRules.splice(at < 0 ? formatRules.length : at + 1, 0, copy);
  }

  // The same rule in the file with a higher edit count passes its count on.
  const theirs = byId(disk.formatRules);
  formatRules = formatRules.map((r) => {
    const t = theirs.get(r.id);
    return t && (t.rev ?? 0) > (r.rev ?? 0) && same(t, r) ? { ...r, rev: t.rev } : r;
  });

  const added = mine.readOnlyBases.filter((p) => !before.readOnlyBases.includes(p));
  const removed = before.readOnlyBases.filter((p) => !mine.readOnlyBases.includes(p));
  const readOnlyBases = [...new Set([...disk.readOnlyBases, ...added])].filter((p) => !removed.includes(p));

  const disabledFilters = { ...disk.disabledFilters };
  for (const path of new Set([...Object.keys(before.disabledFilters), ...Object.keys(mine.disabledFilters)])) {
    if (same(mine.disabledFilters[path], before.disabledFilters[path])) continue;
    const list = mergeFilters(before.disabledFilters[path], mine.disabledFilters[path], disk.disabledFilters[path]);
    if (list.length) disabledFilters[path] = list;
    else delete disabledFilters[path];
  }
  return { formatRules, readOnlyBases, disabledFilters };
}

/** The current file content, from a configKey ("" = nothing stored). */
export function configFromKey(key: string | undefined): BaseConfig | undefined {
  if (!key) return undefined;
  try {
    // The same checks as a settings file, so a damaged value can't break a merge.
    return readConfig(JSON.parse(key));
  } catch {
    return undefined;
  }
}

/**
 * A rule unchanged since last time keeps last time's id, even if it was
 * renumbered (x~2 to x when its sibling went), so siblings pair up by content.
 */
function alignByContent(rules: StoredRule[], baseline: StoredRule[]): StoredRule[] {
  const key = (r: StoredRule) => canonical({ ...storedRule(r), id: "", order: undefined, rev: undefined });
  const ids: (string | undefined)[] = rules.map(() => undefined);
  const taken = new Set<string>();
  const give = (i: number, id: string) => {
    ids[i] = id;
    taken.add(id);
  };
  // Same id, same content first; then same content under a sibling's id.
  rules.forEach((r, i) => {
    const b = baseline.find((x) => x.id === r.id);
    if (b && !taken.has(b.id) && key(b) === key(r)) give(i, b.id);
  });
  rules.forEach((r, i) => {
    if (ids[i]) return;
    const b = baseline.find((x) => !taken.has(x.id) && rootId(x.id) === rootId(r.id) && key(x) === key(r));
    if (b) give(i, b.id);
  });
  // The rest keep their id (an edit of that rule) unless another rule here
  // turned out to be that rule unchanged; then it's new, under a free id.
  const inUse = new Set([...baseline.map((b) => b.id), ...rules.map((r) => r.id)]);
  rules.forEach((r, i) => {
    if (ids[i]) return;
    if (!taken.has(r.id)) return give(i, r.id);
    let n = 2;
    while (inUse.has(`${rootId(r.id)}~${n}`) || taken.has(`${rootId(r.id)}~${n}`)) n++;
    give(i, `${rootId(r.id)}~${n}`);
  });
  return rules.map((r, i) => (ids[i] === r.id ? r : { ...r, id: ids[i]! }));
}

/**
 * One base's settings, three ways: `before` is what the file held when we last
 * read or wrote it, `mine` what's here now, `theirs` what the file holds now.
 * Same rules as applyEdits, so edits from both sides are all kept.
 */
export function mergeConfig(
  path: string,
  before: BaseConfig | undefined,
  mine: BaseConfig | undefined,
  theirs: BaseConfig | undefined
): BaseConfig | undefined {
  // Rules keep their stored ids (joinBases would renumber a base's x~2).
  const flat = (c: BaseConfig | undefined): FlatSettings => ({
    formatRules: (c?.formatRules ?? []).map((r) => ({ ...r, ...(path === ALL_BASES ? {} : { bases: [path] }) })),
    readOnlyBases: c?.readOnly && path !== ALL_BASES ? [path] : [],
    disabledFilters: c?.disabledFilters?.length && path !== ALL_BASES ? { [path]: c.disabledFilters.map((f) => ({ ...f })) } : {},
  });
  const was = before?.formatRules ?? [];
  const byContent = (c: BaseConfig | undefined): BaseConfig | undefined =>
    c?.formatRules ? { ...c, formatRules: alignByContent(c.formatRules, was) } : c;
  mine = byContent(mine);
  theirs = byContent(theirs);
  const merged = applyEdits(flat(before), flat(mine), flat(theirs));
  merged.formatRules = merged.formatRules.map((r) => ({ ...r }));
  numberRules(merged.formatRules);
  return splitByBase(merged).get(path);
}

/** What each base owns. Rules for all bases land under ALL_BASES. */
export function splitByBase(flat: FlatSettings): ConfigMap {
  const rules = new Map<string, StoredRule[]>();
  for (const rule of flat.formatRules) {
    for (const path of rule.bases?.length ? new Set(rule.bases) : [ALL_BASES]) {
      const list = rules.get(path) ?? [];
      list.push(storedRule(rule));
      rules.set(path, list);
    }
  }
  const readOnly = new Set(flat.readOnlyBases);
  const out: ConfigMap = new Map();
  for (const path of new Set([...rules.keys(), ...readOnly, ...Object.keys(flat.disabledFilters)])) {
    const config = makeConfig(
      readOnly.has(path),
      rules.get(path) ?? [],
      (flat.disabledFilters[path] ?? []).map((f) => ({ text: f.text, conj: f.conj, scope: f.scope }))
    );
    if (!isEmptyConfig(config)) out.set(path, config);
  }
  return out;
}

const rootId = (id: string): string => id.replace(/~\d+$/, "");
const ruleContent = (r: StoredRule): string => JSON.stringify({ ...r, id: "", order: 0, rev: undefined });
const isRule = (v: unknown): v is FormatRule => isObject(v) && typeof v.op === "string" && typeof v.property === "string";

/**
 * The inverse of splitByBase. One rule stored with several bases comes back as
 * one rule listing them. If the copies differ (one base was edited elsewhere),
 * they come back as separate rules so neither version is lost.
 */
export function joinBases(configs: ConfigMap): FlatSettings {
  interface Group {
    rule: StoredRule;
    content: string;
    order: number;
    paths: string[];
  }
  const groups: Group[] = [];
  const byRoot = new Map<string, Group[]>();
  const readOnlyBases: string[] = [];
  const disabledFilters: Record<string, DisabledFilter[]> = {};

  for (const path of [...configs.keys()].sort()) {
    const config = configs.get(path)!;
    if (path !== ALL_BASES) {
      if (config.readOnly) readOnlyBases.push(path);
      if (config.disabledFilters?.length) disabledFilters[path] = config.disabledFilters.map((f) => ({ ...f }));
    }
    let last = 0;
    for (const rule of config.formatRules ?? []) {
      const order = rule.order ?? last;
      last = order;
      const root = rootId(rule.id);
      const content = ruleContent(rule);
      const siblings = byRoot.get(root) ?? [];
      const match = siblings.find(
        (g) =>
          g.content === content &&
          !g.paths.includes(path) &&
          (path === ALL_BASES) === (g.paths[0] === ALL_BASES)
      );
      if (match) {
        match.paths.push(path);
        continue;
      }
      const group: Group = { rule, content, order, paths: [path] };
      siblings.push(group);
      byRoot.set(root, siblings);
      groups.push(group);
    }
  }

  for (const [root, siblings] of byRoot) {
    siblings.forEach((g, i) => (g.rule = { ...g.rule, id: i === 0 ? root : `${root}~${i + 1}` }));
  }
  groups.sort((a, b) => a.order - b.order);
  return {
    formatRules: groups.map((g) => ({
      ...g.rule,
      ...(g.paths[0] === ALL_BASES ? {} : { bases: g.paths }),
    })),
    readOnlyBases,
    disabledFilters,
  };
}

/** A base name no file can have, for merges not tied to one base. */
const COMBINE = "\u0000combine";

/**
 * Both configs in one. With `before` (what both started from) it's the same
 * three-way merge as everywhere else: the side that changed something wins,
 * a rule changed on both sides is kept twice (the file's as a "(sync conflict
 * copy)"), and filters and read-only follow whichever side changed them. Only
 * deletions made on `other`'s side count: a rule the file lacks may simply not
 * have reached the device that wrote it. Without it there's no telling which is newer: nothing is deleted,
 * `preferred` wins where both hold a rule, and a rule set up separately on
 * both (same condition and colour) is kept once.
 */

export function combineConfigs(
  preferred: BaseConfig | undefined,
  other: BaseConfig | undefined,
  before?: BaseConfig
): BaseConfig | undefined {
  if (!preferred || !other) return preferred ?? other;
  // With a baseline it's an ordinary three-way merge, deletions, filters and
  // read-only included; `preferred` is the file, `other` what's here.
  if (before) {
    // A rule the file lacks may simply not have reached the device that wrote
    // it before it switched, so it's read as still there, unchanged: only
    // deletions made here count.
    const fileRules = preferred.formatRules ?? [];
    const missing = (before.formatRules ?? []).filter(
      (b) => !fileRules.some((r) => r.id === b.id || ruleContent(r) === ruleContent(b))
    );
    const file = missing.length ? { ...preferred, formatRules: [...fileRules, ...missing] } : preferred;
    return mergeConfig(COMBINE, before, other, file);
  }
  // Without one there's no telling which is newer: ours (`preferred`) wins
  // where both have a rule, and the other side's own rules are added.
  const look = (r: StoredRule) => ruleContent({ ...r, name: undefined, enabled: true });
  const mineList = preferred.formatRules ?? [];
  const looks = new Set(mineList.map(look));
  const roots = new Set(mineList.map((r) => rootId(r.id)));
  const rules = [...mineList, ...(other.formatRules ?? []).filter((r) => !roots.has(rootId(r.id)) && !looks.has(look(r)))];
  const filters = new Set(preferred.disabledFilters?.map(filterKey));
  return makeConfig(!!preferred.readOnly || !!other.readOnly, rules, [
    ...(preferred.disabledFilters ?? []),
    ...(other.disabledFilters ?? []).filter((f) => !filters.has(filterKey(f))),
  ]);
}

/** What to do for a base that has settings here AND in the place being moved to. */
export type MergeStrategy = "combine" | "theirs" | "mine";

/** Every base found in either place is kept; the strategy only settles overlaps. */
export function mergeForMove(
  mine: ConfigMap,
  theirs: ConfigMap,
  strategy: MergeStrategy,
  before?: (path: string) => BaseConfig | undefined
): ConfigMap {
  const out: ConfigMap = new Map(mine);
  for (const [path, config] of theirs) {
    const own = mine.get(path);
    if (!own || strategy === "theirs") out.set(path, config);
    else if (strategy === "combine") out.set(path, combineConfigs(config, own, before?.(path))!);
  }
  return out;
}

/* ---------- inside a .base file ---------- */

export interface Yaml {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}

/** The parsed document, or throws UnreadableConfigError. */
function parseBase(raw: string, yaml: Yaml): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = yaml.parse(raw);
  } catch {
    throw new UnreadableConfigError("the .base file has a formatting error");
  }
  if (doc === null || doc === undefined || doc === "") return {};
  if (!isObject(doc)) throw new UnreadableConfigError("the .base file has a formatting error");
  return doc;
}

/** The untouched value under our key, whatever it is. */
export const rawBlock = (raw: string, yaml: Yaml): unknown => parseBase(raw, yaml)[BASE_KEY];

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
}
const sameData = (a: unknown, b: unknown): boolean =>
  JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

/**
 * Returns the `.base` text with our block set (or removed when `value` is
 * null/undefined). Only our lines change, so comments and formatting elsewhere
 * survive. If that can't be done cleanly the whole file is re-written from its
 * parsed data, which is what Obsidian itself does on every save.
 */
export function setBlock(raw: string, value: unknown, yaml: Yaml): string {
  const doc = parseBase(raw, yaml);
  const want: Record<string, unknown> = { ...doc };
  const remove = value === null || value === undefined;
  if (remove) delete want[BASE_KEY];
  else want[BASE_KEY] = value;
  if (sameData(doc, want)) return raw;

  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const block = remove ? [] : yaml.stringify({ [BASE_KEY]: value }).trimEnd().split("\n");
  const start = lines.findIndex((l) => l.startsWith(`${BASE_KEY}:`));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !/^\S/.test(lines[end])) end++;
    while (end > start + 1 && lines[end - 1].trim() === "") end--; // keep blank lines after it
    lines.splice(start, end - start, ...block);
  } else {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push(...block, "");
  }
  const text = lines.join(eol);
  try {
    const back = yaml.parse(text) ?? {};
    if (sameData(back, want)) return text;
  } catch {
    /* fall through to a full rewrite */
  }
  return Object.keys(want).length ? yaml.stringify(want) : "";
}

/* ---------- paths ---------- */

export const companionPathForBase = (basePath: string): string =>
  basePath.replace(/\.base$/i, "") + COMPANION_SUFFIX;

/** The base a companion file belongs to, or null if the path isn't one. */
export const baseForCompanionPath = (path: string): string | null =>
  path.endsWith(COMPANION_SUFFIX) ? `${path.slice(0, -COMPANION_SUFFIX.length)}.base` : null;
