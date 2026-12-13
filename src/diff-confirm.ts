/**
 * Diff confirm overlay for /undo and /redo.
 *
 * The package is a vendored fork that deliberately imports only node builtins, so the host surface
 * used here (component, theme, keybindings, dialog options) is declared structurally instead of
 * importing @earendil-works/pi-tui. Long lines are clipped locally because the TUI cuts overly wide
 * component lines from the left; the right border would silently disappear otherwise.
 */

export type SnapshotDiffFile = {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
};

export type SnapshotDiff = {
  files: SnapshotDiffFile[];
  /** Unified reverse diff: "-" lines are the current workspace, "+" lines are what a restore writes. */
  patch: string;
  additions: number;
  deletions: number;
  /** The patch was omitted because the change set exceeded the configured line limit. */
  skipped: boolean;
};

export type DiffLimits = {
  contextLines?: number;
  maxLines?: number;
};

export type DiffConfirmRequest = {
  action: string;
  /** Where the files are moved to: "before", "after", or any other target the caller knows. */
  direction?: string;
  /** Scope note for the subtitle, e.g. "explicit files" when the workspace is not a git repo. */
  scope?: string;
  prompt?: string;
  diff: SnapshotDiff;
};

type DiffTheme = { fg(color: string, text: string): string; bold(text: string): string };
type DiffComponent = { render(width: number): string[]; invalidate?(): void; handleInput(data: string): void };
type DiffKeybindings = {
  matches(data: string, keybinding: string): boolean;
  /** KeybindingsManager.getKeys; omitted hosts fall back to the default key names. */
  getKeys?(keybinding: string): string[];
};
type DiffTui = { terminal: { rows: number }; requestRender(): void };

export type DiffConfirmUi = {
  custom<T>(
    factory: (tui: DiffTui, theme: DiffTheme, keybindings: DiffKeybindings, done: (result: T) => void) => DiffComponent,
    options?: { overlay?: boolean; overlayOptions?: Record<string, unknown> },
  ): Promise<T>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  theme: DiffTheme;
};

export type DiffConfirmContext = { hasUI: boolean; ui: DiffConfirmUi };

/** Share of the terminal the overlay may occupy; the viewport budget below depends on it. */
export const OVERLAY_MAX_HEIGHT_RATIO = 0.85;
/** Border rows around the scrollable body, excluding the header and the hint bar. */
const OVERLAY_CHROME_ROWS = 4;
const MAX_VIEWPORT_ROWS = 40;
const MIN_VIEWPORT_ROWS = 3;
const MAX_PATH_COLUMN = 56;

export async function confirmRestore(ctx: DiffConfirmContext, request: DiffConfirmRequest): Promise<boolean> {
  // The runner's no-op UI answers false for confirm and undefined for custom outside interactive
  // mode, so prompting there would block every /undo. Nothing to ask, so apply.
  if (!ctx.hasUI) return true;
  if (request.diff.files.length === 0) return true;

  if (request.diff.skipped) {
    return ctx.ui.confirm(summaryTitle(request), summaryText(request));
  }

  try {
    const accepted = await ctx.ui.custom<boolean>(
      (tui, theme, keybindings, done) => new DiffConfirmOverlay({ tui, theme, keybindings, done, request }),
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: "95%",
          minWidth: 50,
          maxHeight: `${Math.round(OVERLAY_MAX_HEIGHT_RATIO * 100)}%`,
          margin: 1,
        },
      },
    );
    return accepted === true;
  } catch (error) {
    ctx.ui.notify(`Pi undo/redo could not show the diff preview (${errorText(error)}); continuing without it`, "warning");
    return true;
  }
}

/** Plain-text summary for the fallback dialog and for hosts that cannot render the overlay. */
export function summaryTitle(request: DiffConfirmRequest): string {
  const { diff } = request;
  const count = `${diff.files.length} file${diff.files.length === 1 ? "" : "s"}`;
  const changed = diff.additions + diff.deletions;
  if (changed === 0) return `${request.action} · ${count}`;
  return `${request.action} · ${count} · +${diff.additions}/-${diff.deletions}`;
}

export function summaryText(request: DiffConfirmRequest): string {
  const rows = request.diff.files.map((file) => {
    const status = file.binary ? "binary" : "change";
    const counts = file.binary ? "" : ` +${file.additions}/-${file.deletions}`;
    return `  ${status}  ${file.path}${counts}`;
  });
  return `${rows.join("\n")}\n\nThe change set is too large to preview as a diff.`;
}

export function diffHeadLines(request: DiffConfirmRequest, theme: DiffTheme): string[] {
  return [headTitleLine(request, theme), headDirectionLine(request, theme)];
}

export function diffBodyLines(request: DiffConfirmRequest, theme: DiffTheme): string[] {
  const statuses = fileStatuses(request.diff.patch);
  const files = request.diff.files.map((file) => ({
    path: file.path,
    additions: file.additions,
    deletions: file.deletions,
    binary: file.binary,
    status: file.binary ? "binary" : (statuses.get(file.path) ?? "modify"),
  }));
  const pathWidth = Math.min(MAX_PATH_COLUMN, Math.max(0, ...files.map((file) => displayWidth(file.path))));
  const addWidth = Math.max(0, ...files.map((file) => String(file.additions).length));
  const delWidth = Math.max(0, ...files.map((file) => String(file.deletions).length));
  const showCounts = files.some((file) => !file.binary);

  const lines: string[] = [];
  for (const file of files) {
    let row = `  ${theme.fg(statusColor(file.status), file.status.padEnd(6))} ${padPlain(file.path, pathWidth)}`;
    if (showCounts && !file.binary) {
      const added = `+${file.additions}`.padStart(addWidth + 1);
      const removed = `-${file.deletions}`.padStart(delWidth + 1);
      row += `  ${theme.fg(file.additions === 0 ? "dim" : "success", added)}  ${theme.fg(file.deletions === 0 ? "dim" : "error", removed)}`;
    } else if (showCounts) {
      row += `  ${" ".repeat(addWidth + 1)}  ${" ".repeat(delWidth + 1)}`;
    }
    lines.push(row.trimEnd());
  }
  lines.push("");
  if (request.diff.skipped) {
    lines.push(theme.fg("warning", "  The change set is too large to preview; the file list above is complete."));
    return lines;
  }

  const patchLines = request.diff.patch.split("\n");
  while (patchLines.length > 0 && patchLines[patchLines.length - 1] === "") patchLines.pop();
  if (patchLines.length === 0) {
    lines.push(theme.fg("dim", "  No textual changes."));
    return lines;
  }
  for (const line of patchLines) lines.push(colorPatchLine(line, theme));
  return lines;
}

/**
 * Hint bar rows, highest-priority first: apply and cancel are always rendered, narrower terminals
 * drop the tail instead of clipping the actions.
 */
export function diffHintLines(keybindings: DiffKeybindings, theme: DiffTheme, maxWidth: number): string[] {
  const entries: Array<{ keys: string; description: string; primary?: boolean }> = [
    { keys: `${keyList(keybindings, "tui.select.confirm", ["enter"], true)}/y`, description: "apply", primary: true },
    { keys: `${keyList(keybindings, "tui.select.cancel", ["escape"], true)}/n`, description: "cancel", primary: true },
    {
      keys: `${keyList(keybindings, "tui.select.up", ["up"])}/${keyList(keybindings, "tui.select.down", ["down"])}/j/k`,
      description: "scroll",
    },
    { keys: "space/b", description: "page" },
    { keys: "g/G", description: "ends" },
  ];

  const rendered = entries.map((entry) => hintText(entry, theme));
  const separator = theme.fg("dim", " · ");
  const separatorWidth = 3;
  const rows: string[] = [];
  let row: string[] = [];
  let rowWidth = 0;
  for (let index = 0; index < rendered.length; index++) {
    const width = displayWidth(rendered[index]);
    const extra = row.length === 0 ? width : rowWidth + separatorWidth + width;
    if (row.length > 0 && extra > maxWidth) {
      rows.push(row.join(separator));
      // Two rows is the budget; everything past the second row is dropped.
      if (rows.length === 2) return rows;
      row = [rendered[index]];
      rowWidth = width;
      continue;
    }
    if (row.length > 0) row.push(rendered[index]);
    else row = [rendered[index]];
    rowWidth = extra;
  }
  if (row.length > 0) rows.push(row.join(separator));
  return rows;
}

export function clampScroll(scroll: number, bodyLength: number, viewport: number): number {
  if (!Number.isFinite(scroll)) return 0;
  const maxScroll = Math.max(0, bodyLength - Math.max(0, viewport));
  return Math.min(Math.max(0, Math.floor(scroll)), maxScroll);
}

export function windowRows(body: string[], scroll: number, viewport: number): string[] {
  const top = clampScroll(scroll, body.length, viewport);
  const shown = body.slice(top, top + viewport);
  while (shown.length < viewport) shown.push("");
  return shown;
}

export function diffViewportRows(terminalRows: number, headCount: number, hintRows = 1): number {
  const rows = Number.isFinite(terminalRows) && terminalRows > 0 ? Math.floor(terminalRows) : 32;
  // The overlay is capped at OVERLAY_MAX_HEIGHT_RATIO, so budget against that ceiling rather than the
  // terminal height; the two spare rows keep the box off the prompt.
  const ceiling = Math.floor(rows * OVERLAY_MAX_HEIGHT_RATIO) - 2;
  const available = ceiling - headCount - OVERLAY_CHROME_ROWS - Math.max(1, hintRows);
  return Math.max(MIN_VIEWPORT_ROWS, Math.min(MAX_VIEWPORT_ROWS, available));
}

function headTitleLine(request: DiffConfirmRequest, theme: DiffTheme): string {
  const { diff } = request;
  const parts = [theme.fg("accent", theme.bold(request.action)), theme.fg("dim", " · ")];
  parts.push(theme.fg("text", `${diff.files.length} file${diff.files.length === 1 ? "" : "s"}`));
  const binaryOnly = diff.files.length > 0 && diff.files.every((file) => file.binary);
  if (binaryOnly) {
    parts.push(theme.fg("dim", " · "), theme.fg("muted", "binary"));
  } else if (diff.additions + diff.deletions > 0) {
    parts.push(
      theme.fg("dim", " · "),
      theme.fg("success", `+${diff.additions}`),
      " ",
      theme.fg("error", `-${diff.deletions}`),
    );
  }
  return parts.join("");
}

function headDirectionLine(request: DiffConfirmRequest, theme: DiffTheme): string {
  const parts = [theme.fg("muted", `restore files to ${request.direction ?? defaultDirection(request.action)}`)];
  const prompt = request.prompt ? firstLine(request.prompt) : "";
  if (prompt) parts.push(theme.fg("muted", ": "), theme.fg("dim", `"${prompt}"`));
  if (request.scope) parts.push(theme.fg("dim", `  ·  ${request.scope}`));
  return parts.join("");
}

function defaultDirection(action: string): string {
  const normalized = action.trim().toLowerCase();
  if (normalized === "undo") return "before";
  if (normalized === "redo") return "after";
  return "the snapshot";
}

function hintText(entry: { keys: string; description: string; primary?: boolean }, theme: DiffTheme): string {
  return theme.fg(entry.primary ? "text" : "dim", entry.keys) + theme.fg("muted", ` ${entry.description}`);
}

const KEY_ALIASES: Record<string, string> = {
  escape: "esc",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  pageup: "pgup",
  pagedown: "pgdn",
};

function keyList(keybindings: DiffKeybindings, keybinding: string, fallback: string[], first = false): string {
  const live = keybindings.getKeys?.(keybinding);
  const keys = live && live.length > 0 ? live : fallback;
  // Secondary bindings (ctrl+c next to escape) would push the hint bar onto a second row for no gain.
  return (first ? keys.slice(0, 1) : keys).map(formatKeyId).join("/");
}

function formatKeyId(key: string): string {
  return KEY_ALIASES[key.toLowerCase()] ?? key;
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

function padPlain(text: string, width: number): string {
  if (displayWidth(text) <= width) return `${text}${" ".repeat(width - displayWidth(text))}`;
  if (width <= 1) return text.slice(0, width);
  return `${clipPlain(text, width - 1)}…`;
}

function clipPlain(text: string, width: number): string {
  return [...text].slice(0, Math.max(0, width)).join("");
}

function statusColor(status: string): string {
  if (status === "create") return "success";
  if (status === "delete") return "error";
  if (status === "binary") return "muted";
  return "accent";
}

/**
 * Reverse diffs report a file that does not exist in the target snapshot as deleted.
 *
 * The `new file mode`/`deleted file mode` line carries the status and the path comes from
 * whichever of the `---`/`+++` lines is not `/dev/null`, so the mapping does not depend on the
 * a/ and b/ labels: `git diff -R` swaps them, which is exactly the diff this overlay shows.
 */
function fileStatuses(patch: string): Map<string, "create" | "delete"> {
  const statuses = new Map<string, "create" | "delete">();
  let status: "create" | "delete" | undefined;
  let path: string | undefined;
  let inHunk = false;
  const flush = () => {
    if (status && path) statuses.set(path, status);
    status = undefined;
    path = undefined;
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      inHunk = false;
      continue;
    }
    // A removed line that reads `-- x` renders as `--- x`; inside a hunk it is content, not a header.
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (inHunk) continue;
    if (line.startsWith("new file mode ")) status = "create";
    else if (line.startsWith("deleted file mode ")) status = "delete";
    else if (!path && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      const candidate = unquoteDiffPath(line.slice(4));
      if (candidate && candidate !== "/dev/null") path = stripDiffPrefix(candidate);
    }
  }
  flush();
  return statuses;
}

function stripDiffPrefix(file: string): string {
  return file.startsWith("a/") || file.startsWith("b/") ? file.slice(2) : file;
}

function unquoteDiffPath(value: string): string {
  const trimmed = value.split("\t", 1)[0] ?? "";
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  return trimmed;
}

function colorPatchLine(line: string, theme: DiffTheme): string {
  if (line.startsWith("@@")) return theme.fg("accent", line);
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("Binary files ")
  ) {
    return theme.fg("dim", line);
  }
  if (line.startsWith("+")) return theme.fg("success", line);
  if (line.startsWith("-")) return theme.fg("error", line);
  return line;
}

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

function displayWidth(text: string): number {
  return [...text.replace(ANSI_PATTERN, "")].length;
}

function clipToWidth(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  // Reserve one column for the ellipsis so a cut line still reports that it was cut.
  const budget = Math.max(0, maxWidth - 1);
  let width = 0;
  let output = "";
  let index = 0;
  while (index < text.length && width < budget) {
    if (text[index] === "\x1b") {
      const end = text.indexOf("m", index);
      if (end === -1) break;
      output += text.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    output += text[index];
    width++;
    index++;
  }
  return `${output}…\x1b[0m`;
}

function padRow(theme: DiffTheme, innerWidth: number, content: string): string {
  const clipped = clipToWidth(content, innerWidth);
  const pad = " ".repeat(Math.max(0, innerWidth - displayWidth(clipped)));
  return `${theme.fg("border", "│")}${clipped}${pad}${theme.fg("border", "│")}`;
}

/** Bottom border with the scroll range embedded, so the hint bar never competes with it. */
function borderBottom(theme: DiffTheme, innerWidth: number, range: string | undefined): string {
  const plain = () => theme.fg("border", `╰${"─".repeat(innerWidth)}╯`);
  if (!range) return plain();
  const label = ` ${range} `;
  const rest = innerWidth - displayWidth(label) - 1;
  if (rest < 1) return plain();
  return `${theme.fg("border", "╰─")}${theme.fg("dim", label)}${theme.fg("border", `${"─".repeat(rest)}╯`)}`;
}

type OverlayInit = {
  tui: DiffTui;
  theme: DiffTheme;
  keybindings: DiffKeybindings;
  done: (result: boolean) => void;
  request: DiffConfirmRequest;
};

class DiffConfirmOverlay implements DiffComponent {
  private readonly opts: OverlayInit;
  private readonly head: string[];
  private readonly body: string[];
  private scroll = 0;
  private width = 80;

  constructor(opts: OverlayInit) {
    this.opts = opts;
    this.head = diffHeadLines(opts.request, opts.theme);
    this.body = diffBodyLines(opts.request, opts.theme);
  }

  render(width: number): string[] {
    const theme = this.opts.theme;
    this.width = width;
    const innerWidth = Math.max(4, width - 2);
    const hints = this.hints(innerWidth);
    const viewport = this.viewport(hints.length);
    this.scroll = clampScroll(this.scroll, this.body.length, viewport);
    const shown = windowRows(this.body, this.scroll, viewport);
    const edge = (text: string) => theme.fg("border", text);
    return [
      edge(`╭${"─".repeat(innerWidth)}╮`),
      ...this.head.map((line) => padRow(theme, innerWidth, ` ${line}`)),
      edge(`├${"─".repeat(innerWidth)}┤`),
      ...shown.map((line) => padRow(theme, innerWidth, line)),
      edge(`├${"─".repeat(innerWidth)}┤`),
      ...hints.map((line) => padRow(theme, innerWidth, ` ${line}`)),
      borderBottom(theme, innerWidth, rangeLabel(this.scroll, viewport, this.body.length)),
    ];
  }

  invalidate(): void {
    // Stateless render: colors are resolved per frame from the current theme.
  }

  handleInput(data: string): void {
    const keys = this.opts.keybindings;
    if (keys.matches(data, "tui.select.confirm") || data === "y") {
      this.opts.done(true);
      return;
    }
    if (keys.matches(data, "tui.select.cancel") || data === "n" || data === "q" || data === "\x03") {
      this.opts.done(false);
      return;
    }
    if (keys.matches(data, "tui.select.up") || data === "k") {
      this.scrollTo(this.scroll - 1);
      return;
    }
    if (keys.matches(data, "tui.select.down") || data === "j") {
      this.scrollTo(this.scroll + 1);
      return;
    }
    if (keys.matches(data, "tui.select.pageUp") || data === "b") {
      this.scrollTo(this.scroll - this.pageSize());
      return;
    }
    if (keys.matches(data, "tui.select.pageDown") || data === " ") {
      this.scrollTo(this.scroll + this.pageSize());
      return;
    }
    if (data === "g") this.scrollTo(0);
    else if (data === "G") this.scrollTo(this.body.length);
  }

  private hints(innerWidth: number): string[] {
    return diffHintLines(this.opts.keybindings, this.opts.theme, Math.max(10, innerWidth - 2));
  }

  private pageSize(): number {
    return Math.max(1, this.viewport(this.hints(Math.max(4, this.width - 2)).length) - 1);
  }

  private viewport(hintRows: number): number {
    return diffViewportRows(this.opts.tui.terminal?.rows ?? 32, this.head.length, hintRows);
  }

  private scrollTo(next: number): void {
    const viewport = this.viewport(this.hints(Math.max(4, this.width - 2)).length);
    const clamped = clampScroll(next, this.body.length, viewport);
    if (clamped === this.scroll) return;
    this.scroll = clamped;
    this.opts.tui.requestRender();
  }
}

function rangeLabel(scroll: number, viewport: number, total: number): string | undefined {
  if (total <= viewport) return undefined;
  return `${scroll + 1}-${scroll + viewport}/${total}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
