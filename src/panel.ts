import {
  type EngineWorker,
  type FsaDirectoryHandle,
  type RunSummary,
  type WorkerSession,
  MemoryVfs,
  commitToDirectory,
  createEngineWorker,
  createFetchTransport,
  describeFailure,
  planImport,
} from "import-export-libs-js/browser";
import { explainFailure, isErrorLevel } from "./errors.js";
import { explainNetworkFailure, normalizeTargetUrl, sameEnvironment } from "./target-url.js";
import {
  type PackageElement,
  type Selection,
  buildRequest,
  describeSelection,
  elementKey,
  emptySelection,
  filterElements,
  groupByType,
  hasSelection,
  packageState,
  packagesNeedingContents,
  selectPackage,
  splitPackage,
} from "./export-select.js";
import {
  type PackageFiles,
  type ReadableDirectory,
  filesFromDirectory,
  filesFromZip,
  manifestsIn,
  matchManifestCase,
  stripTopFolder,
} from "./import-prep.js";
import { addToPackageFlow } from "./add-to-package.js";
import { type OpenItem, type PageInfo, type TokenResult, findElementsByName, findPackagesOf, listChangedElements, listLastImports, listPackageContents, listPackages, probeAras, readOpenItem, readToken } from "./page-bridge.js";
import { workerUrl } from "./worker-url.js";

/**
 * The side panel. It finds the Aras tab you are on, reads the environment and the signed-in session from that tab, lists the
 * packages, and runs the library's export and import with that session: no URL, database or password to type. The library runs
 * here in the panel, in its Web Worker; its requests go out from the panel (the extension's host permission for the Aras origin lets
 * them through without CORS), and its bearer token is asked from the Aras tab each time it is needed.
 */

// ---------------------------------------------------------------------------------------------------------------- dom

/** The shadow root the panel lives in; set by `start`. */
let root!: ShadowRoot;

const $ = <T extends HTMLElement>(id: string): T => {
  const element = root.getElementById(id);
  if (element === null) throw new Error(`panel.html has no #${id}`);
  return element as T;
};

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className !== "") element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

// Export and Import each keep their own status, errors and log (the elements marked `data-r` inside each tab), so one never shows
// the other's. `area` is the tab a run started in.
type Area = "export" | "import" | "send" | "delta";
let area: Area = "export";
const r = <T extends HTMLElement>(role: string, which: Area = area): T => {
  const element = root.querySelector<T>(`#tab-${which} [data-r="${role}"]`);
  if (element === null) throw new Error(`panel.html has no ${role} in ${which}`);
  return element;
};
const currentTab = (): Area => {
  const tab = root.querySelector<HTMLButtonElement>("[data-tab][aria-selected='true']")?.dataset.tab;
  return tab === "import" || tab === "send" || tab === "delta" ? tab : "export";
};
const logs: Record<Area, string[]> = { export: [], import: [], send: [], delta: [] };
const errorCounts: Record<Area, number> = { export: 0, import: 0, send: 0, delta: 0 };
// The log keeps only its last lines, so a very long run cannot fill the browser's memory.
const MAX_LOG = 1500;
const log = (text: string): void => {
  const lines = logs[area];
  lines.push(text);
  const box = r<HTMLPreElement>("log");
  if (lines.length > MAX_LOG + 200) {
    lines.splice(0, lines.length - MAX_LOG);
    box.textContent = `${lines.join("\n")}\n`;
  } else {
    box.textContent += `${text}\n`;
  }
  box.scrollTop = box.scrollHeight;
};
const setStatus = (text: string): void => {
  r("status").textContent = text;
  r("status").title = text;
};

/** A loading line with a spinner, so a wait never looks like a hang. */
function loadingLine(text: string): HTMLDivElement {
  const line = make("div", "loading");
  line.append(make("span", "spinner"), make("span", "", text));
  return line;
}

// -------------------------------------------------------------------------------------------------------- error cards


/** One failure as a card: the cause in a line, where it happened, and the full server text one click away. */
function addErrorCard(text: string): void {
  errorCounts[area] += 1;
  if (errorCounts[area] > 100) {
    // the log still has every one; the page does not need thousands of cards
    if (errorCounts[area] === 101) r("errors").append(make("div", "where", "More errors are in the log."));
    return;
  }
  const explained = explainFailure(text);
  const card = make("div", "card");
  // a value in the message can be huge (a 600-character name): the card shows a clipped line, the details and Copy have it all
  const clip = (text: string, length: number): string =>
    text.length > length ? `${text.slice(0, Math.ceil(length / 2))} … ${text.slice(-Math.floor(length / 2))}` : text;
  card.append(make("div", "cause", clip(explained.summary, 300)));
  if (explained.where !== "") card.append(make("div", "where", clip(explained.where, 200)));
  if (explained.raw.trim() !== explained.summary) {
    const details = make("details");
    details.append(make("summary", "", "Full message from the server"));
    details.append(make("pre", "", explained.raw));
    card.append(details);
  }
  const tools = make("div", "tools");
  const copy = make("button", "", "Copy");
  copy.type = "button";
  copy.addEventListener("click", () => void navigator.clipboard.writeText(`${explained.summary}\n${explained.where}\n\n${explained.raw}`));
  tools.append(copy);
  card.append(tools);
  r("errors").append(card);
  card.scrollIntoView({ block: "nearest" });
}

function clearResults(which: Area = area): void {
  errorCounts[which] = 0;
  logs[which].length = 0;
  r("errors", which).replaceChildren();
  r("log", which).textContent = "";
  r("status", which).textContent = "";
  r("results", which).hidden = true;
  r<HTMLProgressElement>("progress", which).hidden = true;
}

function showSummary(summary: RunSummary): void {
  const line = make("div", summary.result === "success" ? "summary-ok" : "summary-bad");
  const errors = summary.messages.errors;
  const packages = summary.packages.length;
  line.textContent =
    summary.result === "success"
      ? `Done: ${packages} package${packages === 1 ? "" : "s"}, no errors.`
      : summary.result === "cancelled"
        ? "The run was cancelled."
        : `${summary.result}: ${errors} error${errors === 1 ? "" : "s"}${packages > 0 ? ` in ${packages} package${packages === 1 ? "" : "s"}` : ""}.`;
  r("errors").prepend(line);
}

// ---------------------------------------------------------------------------------------------------- remembered state


function openHandleStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("aras-package-tools", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("handles");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function rememberHandle(key: string, handle: unknown): Promise<void> {
  try {
    const database = await openHandleStore();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("handles", "readwrite");
      transaction.objectStore("handles").put(handle, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  } catch {
    // remembering a folder is a convenience only
  }
}

async function recallHandle<T>(key: string): Promise<T | undefined> {
  try {
    const database = await openHandleStore();
    return await new Promise<T | undefined>((resolve, reject) => {
      const request = database.transaction("handles").objectStore("handles").get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return undefined;
  }
}

type Permissioned = { requestPermission?(options: { mode: "read" | "readwrite" }): Promise<string> };

async function allowed(handle: unknown, mode: "read" | "readwrite"): Promise<boolean> {
  const request = (handle as Permissioned).requestPermission;
  return request === undefined ? true : (await request.call(handle, { mode })) === "granted";
}

// ------------------------------------------------------------------------------------------------------ the Aras tab

interface Environment {
  origin: string;
  /** The server address as the library takes it: `https://host/InnovatorServer`. */
  url: string;
  database: string;
  userName: string;
}

let environment: Environment | undefined;

/** The address the library wants, from the client's own server address or, failing that, the page address up to `/Client`. */
function serverUrlOf(info: PageInfo): string {
  const fromBase = info.serverBase
    .replace(/\/Server\/InnovatorServer\.aspx.*$/i, "")
    .replace(/\/Server\/?$/i, "")
    .replace(/\/+$/, "");
  if (fromBase !== "") return fromBase;
  const page = new URL(info.pageUrl);
  const cut = page.pathname.search(/\/Client(\/|$)/i);
  return page.origin + (cut >= 0 ? page.pathname.slice(0, cut) : "");
}

/** The script runs inside the Aras page, so the client is simply `window.aras`. */
async function findEnvironment(): Promise<Environment> {
  const info = probeAras();
  if (info === null) throw new Error("This page is not an Aras Innovator client (no `aras` object).");
  if (info.database === "") throw new Error("The Aras client did not report its database.");
  return { origin: location.origin, url: serverUrlOf(info), database: info.database, userName: info.userName };
}

async function tokenFromPage(): Promise<string> {
  const result: TokenResult | null = await readToken();
  if (result?.token !== undefined) return result.token;
  throw new Error(`Could not read the session token from the Aras client. ${result?.error ?? "No Aras client."}`);
}

function needEnvironment(): Environment {
  if (environment === undefined) throw new Error("Connect to the Aras tab first.");
  return environment;
}

// ------------------------------------------------------------------------------------------------------- the engine

interface Callbacks {
  signal: AbortSignal;
  onMessage: (message: { level: string; text: string }) => void;
  onProgress: (event: { phase: string; package: string | undefined; item?: { type: string; name: string }; index?: number; total?: number }) => void;
}

const callbacks = (signal: AbortSignal): Callbacks => {
  // The engine's own item counter does not move in its messages ("Item 1 of 878" every time), so the items are counted here.
  let currentPackage = "";
  let done = 0;
  return {
    signal,
    onMessage: (message) => {
      log(`[${message.level}] ${message.text}`);
      if (isErrorLevel(message.level)) addErrorCard(message.text);
      // an export says "Exporting package X"; an import says "****Import   X****"
      const starting = /^(?:Exporting|Importing) package (.+)$/.exec(message.text) ?? /\*{4}\s*(?:Import|Export)\s+(.+?)\s*\*{4}/.exec(message.text);
      if (starting?.[1] !== undefined) {
        currentPackage = starting[1];
        done = 0;
        setStatus(`${currentPackage}…`);
      }
      const item = /^Item \d+ of (\d+): /.exec(message.text);
      if (item?.[1] !== undefined) {
        done += 1;
        const bar = r<HTMLProgressElement>("progress");
        bar.hidden = false;
        bar.max = Number(item[1]);
        bar.value = done;
        setStatus(`${currentPackage} · ${done} of ${item[1]}`);
      }
    },
    onProgress: (event) => {
      if (event.phase === "item" && event.index !== undefined && event.total !== undefined && event.index > 1) {
        // an engine that does report a moving index: use it
        const bar = r<HTMLProgressElement>("progress");
        bar.hidden = false;
        bar.max = event.total;
        bar.value = event.index;
        setStatus(`${event.package ?? currentPackage} · ${event.index} of ${event.total}`);
        done = event.index;
      }
    },
  };
};

/** One logged-in session on a new Worker, closed again when the work is done. */
async function withSession<T>(env: Environment, work: (worker: EngineWorker, session: WorkerSession) => Promise<T>): Promise<T> {
  const worker = createEngineWorker({ worker: workerUrl() });
  currentWorker = worker;
  try {
    const session = await worker.connect({
      url: env.url,
      database: env.database,
      engine: "auto",
      tokenProvider: { getAccessToken: () => tokenFromPage() },
      // sent from this page, where the extension's host permission applies (no CORS)
      transport: createFetchTransport(),
    });
    log(`Connected to ${env.url} (${env.database}) as ${session.userName}; Aras ${session.serverVersionText}, engine ${session.engine}.`);
    return await work(worker, session);
  } finally {
    // Stops the Worker without sending the logoff: the session belongs to the Aras tab, and must stay signed in.
    await worker.dispose({ force: true });
    if (currentWorker === worker) currentWorker = undefined;
  }
}

let currentAbort: AbortController | undefined;
/** The Worker of the run in progress, so Abort can stop it for good when the engine does not stop at once. */
let currentWorker: EngineWorker | undefined;

const BUSY_BUTTONS = [
  "export-run",
  "export-reload",
  "pick-export-folder",
  "pick-delta-folder",
  "delta-find",
  "delta-run",
  "import-pick-mf",
  "import-run",
  "send-prepare",
  "send-run",
  "send-cancel",
];

/**
 * The folder pickers exist only on a secure page (https, or localhost). An Aras served over plain http (an address like
 * http://192.168.0.55/...) has none, so there the export is a zip and the import reads a folder through a file input.
 */
const hasFolderPicker = typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";

function setBusy(busy: boolean): void {
  for (const id of BUSY_BUTTONS) $<HTMLButtonElement>(id).disabled = busy;
  if (!hasFolderPicker) {
    $<HTMLButtonElement>("pick-export-folder").disabled = true;
    $<HTMLButtonElement>("pick-delta-folder").disabled = true;
  }
  r("spin").hidden = !busy;
  for (const button of root.querySelectorAll<HTMLButtonElement>(".abort-btn")) button.disabled = !busy;
}

async function run(title: string, work: (signal: AbortSignal) => Promise<void>, options: { clear?: boolean } = {}): Promise<void> {
  area = currentTab();
  if (options.clear !== false) clearResults();
  // the connect at start stays quiet: its panel (status, log) only shows when there is something to say
  if (title !== "Connecting") r("results").hidden = false;
  currentAbort = new AbortController();
  setBusy(true);
  setStatus(`${title}…`);
  try {
    await work(currentAbort.signal);
    setStatus(`${title}: finished.`);
  } catch (error) {
    // an abort that stops a picker or a run is not a failure
    if (currentAbort?.signal.aborted === true || (error instanceof DOMException && error.name === "AbortError")) {
      setStatus(`${title}: cancelled.`);
    } else {
      const text = describeFailure(error);
      log(`ERROR: ${text}`);
      addErrorCard(text);
      setStatus(`${title}: failed.`);
    }
  } finally {
    setBusy(false);
    currentAbort = undefined;
    r<HTMLProgressElement>("progress").hidden = true;
  }
}

// ------------------------------------------------------------------------------------------------------- export tree

const selection: Selection = emptySelection();
const contents = new Map<string, PackageElement[]>();
const expandedPackages = new Set<string>();
const expandedTypes = new Set<string>();
const loading = new Set<string>();
let packageNames: string[] = [];
let exportDir: FsaDirectoryHandle | undefined;

/** The packages the filter lets through (by package name, or by an item the filter finds in a package already opened). */
type Scope = "all" | "packages" | "items";
const searchScope = (): Scope => {
  const value = $<HTMLSelectElement>("export-scope").value;
  return value === "packages" || value === "items" ? value : "all";
};

/** While "Changed since" is on: the items changed in each package (only packages with one are shown). Otherwise `undefined`. */
let changed: Map<string, PackageElement[]> | undefined;

/** The elements the tree shows for a package: the changed ones while that filter is on, else the package's whole contents. */
const elementsOf = (name: string): PackageElement[] | undefined => (changed === undefined ? contents.get(name) : (changed.get(name) ?? []));

/** A package's box: with the changed filter it ticks the changed items one by one (not the whole package, which holds more). */
function boxState(name: string, elements: readonly PackageElement[] | undefined): "all" | "some" | "none" {
  if (changed === undefined || elements === undefined) return packageState(selection, name, elements);
  const ticked = elements.filter((element) => selection.items.has(elementKey(element))).length;
  return ticked === 0 ? "none" : ticked === elements.length ? "all" : "some";
}

function shownPackages(): string[] {
  const filter = $<HTMLInputElement>("export-filter").value;
  const needle = filter.trim().toLowerCase();
  const scope = searchScope();
  return packageNames.filter((name) => {
    if (changed !== undefined && !changed.has(name)) return false;
    if (needle === "") return true;
    if (scope !== "items" && name.toLowerCase().includes(needle)) return true;
    const elements = elementsOf(name);
    return scope !== "packages" && elements !== undefined && filterElements(elements, filter).length > 0;
  });
}

function updateSummary(): void {
  const shown = shownPackages();
  const ticked = shown.filter((name) => boxState(name, elementsOf(name)) === "all").length;
  const all = $<HTMLInputElement>("select-all");
  all.checked = shown.length > 0 && ticked === shown.length;
  all.indeterminate = ticked > 0 && ticked < shown.length;
  all.disabled = shown.length === 0;
  $("export-summary").hidden = !hasSelection(selection);
  $("export-summary").textContent = hasSelection(selection) ? `Selected: ${describeSelection(selection)}.` : "";
  $<HTMLButtonElement>("export-run").textContent = hasSelection(selection) ? `Export ${describeSelection(selection)}` : "Export selected";
}

let searchToken = 0;

/**
 * The filter also finds items inside packages that were never opened: one query names the packages that hold a match, and those
 * packages' contents are loaded (up to 15) so the tree can show the matching items.
 */
async function searchItems(text: string): Promise<void> {
  const token = ++searchToken;
  const needle = text.trim();
  if (needle.length < 2 || searchScope() === "packages") return;
  const answer = findElementsByName(needle, 300);
  if (answer === null || "error" in answer) return;
  const packages = [...new Set(answer.found.map((hit) => hit.package))].filter((name) => !contents.has(name)).slice(0, 15);
  if (packages.length === 0) return;
  $("export-tree").replaceChildren(loadingLine("Searching items…"));
  for (const name of packages) {
    if (token !== searchToken) return;
    try {
      await loadContents(name);
    } catch {
      // that package is skipped; the others still show
    }
  }
  if (token === searchToken) renderTree();
}

async function loadContents(name: string): Promise<PackageElement[]> {
  const known = contents.get(name);
  if (known !== undefined) return known;
  const env = needEnvironment();
  const answer = listPackageContents(name);
  if (answer === null) throw new Error(`No frame of the tab could read the contents of ${name}.`);
  if ("error" in answer) throw new Error(`Reading the contents of ${name} failed: ${answer.error}`);
  contents.set(name, answer.elements);
  return answer.elements;
}

function checkbox(checked: boolean, indeterminate: boolean, onChange: (checked: boolean) => void, label: string): HTMLInputElement {
  const box = make("input");
  box.type = "checkbox";
  box.checked = checked;
  box.indeterminate = indeterminate;
  box.setAttribute("aria-label", label);
  box.addEventListener("change", () => onChange(box.checked));
  return box;
}

function toggleButton(open: boolean, onClick: () => void): HTMLButtonElement {
  const button = make("button", "toggle", open ? "▾" : "▸");
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

function renderTree(): void {
  const tree = $("export-tree");
  const filter = $<HTMLInputElement>("export-filter").value;
  const needle = filter.trim().toLowerCase();
  tree.replaceChildren();
  let shown = 0;

  for (const name of packageNames) {
    if (changed !== undefined && !changed.has(name)) continue;
    const elements = elementsOf(name);
    const scope = searchScope();
    const nameMatches = needle === "" || (scope !== "items" && name.toLowerCase().includes(needle));
    const itemMatches = needle !== "" && scope !== "packages" && elements !== undefined && filterElements(elements, filter).length > 0;
    if (!nameMatches && !itemMatches) continue;
    shown += 1;

    const packageWrap = make("div", "twrap top");
    const row = make("div", "node");
    const open = expandedPackages.has(name) || (itemMatches && !nameMatches);
    row.append(
      toggleButton(open, () => {
        if (expandedPackages.has(name)) expandedPackages.delete(name);
        else {
          expandedPackages.add(name);
          if (changed === undefined && !contents.has(name) && !loading.has(name)) {
            loading.add(name);
            void loadContents(name)
              .catch((error: unknown) => addErrorCard(error instanceof Error ? error.message : String(error)))
              .finally(() => {
                loading.delete(name);
                renderTree();
              });
          }
        }
        renderTree();
      }),
      checkbox(boxState(name, elements) === "all", boxState(name, elements) === "some", (on) => {
        if (changed !== undefined) {
          for (const element of elements ?? []) {
            if (on) selection.items.set(elementKey(element), element);
            else selection.items.delete(elementKey(element));
          }
        } else if (on) selectPackage(selection, name, elements);
        else {
          selection.packages.delete(name);
          // a package shown as partly ticked, unticked: its loose items go too
          for (const element of elements ?? []) selection.items.delete(elementKey(element));
        }
        renderTree(); // the boxes below follow the package
      }, `Export package ${name}`),
      make("span", "", name),
    );
    packageWrap.append(row);
    tree.append(packageWrap);
    if (!open) continue;

    const typeBox = make("div", "tchildren");
    packageWrap.append(typeBox);
    const leaf = (node: HTMLElement): HTMLElement => {
      const wrap = make("div", "twrap");
      wrap.append(node);
      return wrap;
    };
    if (elements === undefined) {
      typeBox.append(leaf(loading.has(name) ? loadingLine("Loading contents…") : make("div", "loading", "Contents not loaded.")));
      continue;
    }
    const matching = needle === "" || scope === "packages" ? elements : filterElements(elements, filter);
    const listed = matching.length === 0 && nameMatches ? elements : matching;
    for (const [type, list] of groupByType(listed)) {
      const typeKey = `${name}|${type}`;
      const wholePackage = selection.packages.has(name);
      const selectedCount = wholePackage ? list.length : list.filter((element) => selection.items.has(elementKey(element))).length;
      const typeWrap = make("div", "twrap");
      const typeRow = make("div", "node");
      const typeOpen = expandedTypes.has(typeKey) || (needle !== "" && !nameMatches);
      typeRow.append(
        toggleButton(typeOpen, () => {
          if (expandedTypes.has(typeKey)) expandedTypes.delete(typeKey);
          else expandedTypes.add(typeKey);
          renderTree();
        }),
        checkbox(selectedCount === list.length, selectedCount > 0 && selectedCount < list.length, (on) => {
          // unticking inside a whole package: the package becomes its items, minus the ones unticked
          splitPackage(selection, name, elements);
          for (const element of list) {
            if (on) selection.items.set(elementKey(element), element);
            else selection.items.delete(elementKey(element));
          }
          updateSummary();
          renderTree();
        }, `All ${type} items of ${name}`),
        make("span", "", type),
        make("span", "count", `(${list.length})`),
      );
      typeWrap.append(typeRow);
      typeBox.append(typeWrap);
      if (!typeOpen) continue;
      const itemBox = make("div", "tchildren");
      typeWrap.append(itemBox);
      const LIMIT = 200;
      if (list.length > LIMIT) itemBox.append(leaf(make("div", "loading", `Showing the first ${LIMIT} of ${list.length}; narrow it with the filter (the type's box still ticks all ${list.length}).`)));
      for (const element of list.slice(0, LIMIT)) {
        const itemRow = make("div", "node");
        itemRow.append(
          // the room a toggle takes on a type row, so the item's box sits one level in from its type's box
          make("span", "spacer"),
          checkbox(wholePackage || selection.items.has(elementKey(element)), false, (on) => {
            splitPackage(selection, name, elements);
            if (on) selection.items.set(elementKey(element), element);
            else selection.items.delete(elementKey(element));
            updateSummary();
            renderTree();
          }, `${type} ${element.name}`),
          make("span", "", element.name),
        );
        itemBox.append(leaf(itemRow));
      }
    }
  }
  if (shown === 0) tree.append(make("div", "loading", packageNames.length === 0 ? "No packages." : "No package or item matches the filter."));
  updateSummary();
}

// ------------------------------------------------------------------------------------------------------------ connect

// ------------------------------------------------------------------------------------- when this environment was last exported

const lastExportKey = (env: Environment): string => `web-import-export-aras:last-export:${env.url}|${env.database}`;

function readLastExport(env: Environment): number | undefined {
  try {
    const value = Number(localStorage.getItem(lastExportKey(env)));
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Remembers an export that finished: its start, so a change saved while it ran is offered again rather than missed. */
function rememberLastExport(env: Environment, startedAt: number): void {
  try {
    localStorage.setItem(lastExportKey(env), String(startedAt));
  } catch {
    // the shortcut is a convenience only
  }
  showLastExport(env);
}

/** The "since the last export" choice shows once this environment has been exported from, with that time. */
function showLastExport(env: Environment): void {
  const option = $("export-changed").querySelector<HTMLOptionElement>('option[value="last-export"]');
  if (option === null) return;
  const at = readLastExport(env);
  option.textContent =
    at === undefined
      ? "Changed: since last export (none yet)"
      : `Changed: since last export (${new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })})`;
}

// ------------------------------------------------------------------------------------------------------- export delta

const deltaSelection: Selection = emptySelection();
const deltaChanged = new Map<string, PackageElement[]>();
const deltaOpen = new Set<string>();
let deltaSearched = false;
const deltaSource: ExportSource = { chosen: deltaSelection, referencedId: "delta-referenced", levelId: "delta-level", nameId: "delta-name" };

function updateDeltaSummary(): void {
  const total = [...deltaChanged.values()].reduce((sum, list) => sum + list.length, 0);
  const all = $<HTMLInputElement>("delta-all");
  all.checked = total > 0 && deltaSelection.items.size === total;
  all.indeterminate = deltaSelection.items.size > 0 && deltaSelection.items.size < total;
  all.disabled = total === 0;
  const text = deltaSelection.items.size > 0 ? `Selected: ${describeSelection(deltaSelection)}.` : "";
  $("delta-summary").hidden = text === "";
  $("delta-summary").textContent = text;
  $<HTMLButtonElement>("delta-run").textContent = deltaSelection.items.size > 0 ? `Export ${describeSelection(deltaSelection)}` : "Export selected";
}

function renderDelta(): void {
  const tree = $("delta-tree");
  tree.replaceChildren();
  if (deltaChanged.size === 0) {
    tree.append(make("div", "loading", deltaSearched ? "Nothing changed in that period." : "Choose a period and press Find changes."));
    updateDeltaSummary();
    return;
  }
  for (const [name, elements] of [...deltaChanged].sort(([a], [b]) => a.localeCompare(b))) {
    const packageWrap = make("div", "twrap top");
    const row = make("div", "node");
    const ticked = elements.filter((element) => deltaSelection.items.has(elementKey(element))).length;
    const open = deltaOpen.has(name);
    row.append(
      toggleButton(open, () => {
        if (deltaOpen.has(name)) deltaOpen.delete(name);
        else deltaOpen.add(name);
        renderDelta();
      }),
      checkbox(ticked === elements.length, ticked > 0 && ticked < elements.length, (on) => {
        for (const element of elements) {
          if (on) deltaSelection.items.set(elementKey(element), element);
          else deltaSelection.items.delete(elementKey(element));
        }
        renderDelta();
      }, `Export the changed items of ${name}`),
      make("span", "", name),
      make("span", "count", `(${elements.length})`),
    );
    packageWrap.append(row);
    tree.append(packageWrap);
    if (!open) continue;
    const box = make("div", "tchildren");
    packageWrap.append(box);
    const LIMIT = 200;
    for (const element of [...elements].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name)).slice(0, LIMIT)) {
      const itemRow = make("div", "node");
      itemRow.append(
        make("span", "spacer"),
        checkbox(deltaSelection.items.has(elementKey(element)), false, (on) => {
          if (on) deltaSelection.items.set(elementKey(element), element);
          else deltaSelection.items.delete(elementKey(element));
          renderDelta();
        }, `${element.type} ${element.name}`),
        make("span", "", `${element.type}: ${element.name}`),
      );
      const wrap = make("div", "twrap");
      wrap.append(itemRow);
      box.append(wrap);
    }
    if (elements.length > LIMIT) box.append(make("div", "loading", `Showing the first ${LIMIT} of ${elements.length}; the package's box ticks all of them.`));
  }
  updateDeltaSummary();
}

/** Finds the items changed in the chosen period (since each package's last import, since midnight today, or since a date) and lists them. */
async function findDelta(): Promise<void> {
  needEnvironment();
  const mode = $<HTMLSelectElement>("delta-mode").value;
  const note = $("delta-note");
  deltaChanged.clear();
  deltaSelection.items.clear();
  deltaSearched = false;
  note.hidden = true;

  let since: number | Record<string, number>;
  let label: string;
  if (mode === "last-import") {
    $("delta-tree").replaceChildren(loadingLine("Reading the import history…"));
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    const imports = listLastImports();
    if (imports === null) throw new Error("No frame of the tab could read the import history.");
    if ("error" in imports) throw new Error(`Reading the import history failed: ${imports.error}`);
    const times: Record<string, number> = {};
    for (const name of packageNames) if (imports.byPackage[name] !== undefined) times[name] = imports.byPackage[name];
    if (Object.keys(times).length === 0) {
      renderDelta();
      note.hidden = false;
      note.textContent = "No package has an import record (database upgrade) on this server yet. Use Today or Custom date.";
      return;
    }
    since = times;
    label = `since each package's last import (${Object.keys(times).length} packages have an import record; the others are not shown)`;
  } else if (mode === "today") {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    since = midnight.getTime();
    label = `since midnight today (${midnight.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })})`;
  } else {
    const picked = new Date($<HTMLInputElement>("delta-since").value).getTime();
    if (Number.isNaN(picked)) {
      renderDelta();
      note.hidden = false;
      note.textContent = "Pick the date and time to look from.";
      return;
    }
    since = picked;
    label = `since ${new Date(picked).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
  }

  $("delta-tree").replaceChildren(loadingLine("Finding changed items…"));
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  const answer = listChangedElements(since);
  if (answer === null) throw new Error("No frame of the tab could read the changed items.");
  if ("error" in answer) {
    renderDelta();
    throw new Error(`Finding the changed items failed: ${answer.error}`);
  }
  const seen = new Set<string>();
  for (const hit of answer.changed) {
    const key = `${hit.package}|${hit.type}:${hit.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = deltaChanged.get(hit.package) ?? [];
    list.push({ type: hit.type, id: hit.id, name: hit.name });
    deltaChanged.set(hit.package, list);
  }
  deltaSearched = true;
  deltaOpen.clear();
  if (deltaChanged.size <= 3) for (const name of deltaChanged.keys()) deltaOpen.add(name);
  note.hidden = false;
  note.textContent =
    seen.size === 0
      ? `Nothing changed ${label}.`
      : `${seen.size} item${seen.size === 1 ? "" : "s"} in ${deltaChanged.size} package${deltaChanged.size === 1 ? "" : "s"} changed ${label}. Tick what to export.`;
  log(`Delta ${label}: ${seen.size} items in ${deltaChanged.size} packages.`);
  for (const line of answer.notes) log(line);
  renderDelta();
}

/** Shows, for each package, what changed after that package's last successful import (from the database upgrade records). */
async function applyLastImportFilter(note: HTMLElement): Promise<void> {
  $("export-tree").replaceChildren(loadingLine("Reading the import history…"));
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  const imports = listLastImports();
  if (imports === null) throw new Error("No frame of the tab could read the import history.");
  if ("error" in imports) {
    changed = undefined;
    renderTree();
    throw new Error(`Reading the import history failed: ${imports.error}`);
  }
  const times: Record<string, number> = {};
  for (const name of packageNames) if (imports.byPackage[name] !== undefined) times[name] = imports.byPackage[name];
  const imported = Object.keys(times).length;
  if (imported === 0) {
    changed = undefined;
    note.hidden = false;
    note.textContent = "No package has an import record (database upgrade) on this server yet.";
    renderTree();
    return;
  }
  $("export-tree").replaceChildren(loadingLine("Finding changed items…"));
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  const answer = listChangedElements(times);
  if (answer === null) throw new Error("No frame of the tab could read the changed items.");
  if ("error" in answer) {
    changed = undefined;
    renderTree();
    throw new Error(`Finding the changed items failed: ${answer.error}`);
  }
  const byPackage = new Map<string, PackageElement[]>();
  const seen = new Set<string>();
  for (const hit of answer.changed) {
    const key = `${hit.package}|${hit.type}:${hit.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = byPackage.get(hit.package) ?? [];
    list.push({ type: hit.type, id: hit.id, name: hit.name });
    byPackage.set(hit.package, list);
  }
  changed = byPackage;
  note.hidden = false;
  note.textContent =
    seen.size === 0
      ? `Nothing changed in the ${imported} imported package${imported === 1 ? "" : "s"} since their last import.`
      : `${seen.size} item${seen.size === 1 ? "" : "s"} in ${byPackage.size} package${byPackage.size === 1 ? "" : "s"} changed since each package's last import (${imported} package${imported === 1 ? "" : "s"} have an import record; the others are not shown). Tick packages to export just those items.`;
  log(`Changed since last import: ${seen.size} items in ${byPackage.size} of ${imported} imported packages.`);
  for (const line of answer.notes) log(line);
  renderTree();
}

/** Reads "Changed since" and shows only the packages and items changed after it (or everything again for "any time"). */
async function applyChangedFilter(): Promise<void> {
  const choice = $<HTMLSelectElement>("export-changed").value;
  const since = $<HTMLInputElement>("export-since");
  const note = $("export-changed-note");
  since.hidden = choice !== "custom";
  selection.packages.clear();
  selection.items.clear();
  if (choice === "") {
    changed = undefined;
    note.hidden = true;
    renderTree();
    return;
  }
  if (choice === "last-import") return applyLastImportFilter(note);
  const sinceMs =
    choice === "custom"
      ? new Date(since.value).getTime()
      : choice === "last-export"
        ? (readLastExport(needEnvironment()) ?? Number.NaN)
        : Date.now() - Number(choice);
  if (Number.isNaN(sinceMs)) {
    changed = undefined;
    note.hidden = false;
    note.textContent = choice === "last-export" ? "No export has been recorded for this environment yet. Export once, then this shows what changed after it." : "Pick the date and time to look from.";
    renderTree();
    return;
  }
  $("export-tree").replaceChildren(loadingLine("Finding changed items…"));
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  const answer = listChangedElements(sinceMs);
  if (answer === null) throw new Error("No frame of the tab could read the changed items.");
  if ("error" in answer) {
    changed = undefined;
    renderTree();
    throw new Error(`Finding the changed items failed: ${answer.error}`);
  }
  const byPackage = new Map<string, PackageElement[]>();
  const seen = new Set<string>();
  for (const hit of answer.changed) {
    const key = `${hit.package}|${hit.type}:${hit.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = byPackage.get(hit.package) ?? [];
    list.push({ type: hit.type, id: hit.id, name: hit.name });
    byPackage.set(hit.package, list);
  }
  changed = byPackage;
  note.hidden = false;
  note.textContent =
    answer.changed.length === 0
      ? `Nothing in any package changed since ${answer.cutoff.replace("T", " ")} (your time).`
      : `${seen.size} item${seen.size === 1 ? "" : "s"} in ${byPackage.size} package${byPackage.size === 1 ? "" : "s"} changed since ${answer.cutoff.replace("T", " ")} (your time). Tick packages to export just those items.`;
  log(`Changed since ${answer.cutoff}: ${seen.size} items in ${byPackage.size} packages.`);
  for (const line of answer.notes) log(line);
  renderTree();
}

async function readPackageList(env: Environment): Promise<void> {
  $("export-tree").replaceChildren(loadingLine("Loading packages…"));
  // let the browser paint the message before the (possibly long) read starts
  await new Promise<void>((resolve) => setTimeout(resolve, 30)); // not requestAnimationFrame: a hidden tab never runs it
  const answer = listPackages();
  if (answer === null) throw new Error("No frame of the tab could list the packages.");
  if ("error" in answer) throw new Error(`Listing the packages failed: ${answer.error}`);
  packageNames = answer.names;
  contents.clear();
  selection.packages.clear();
  selection.items.clear();
  expandedPackages.clear();
  expandedTypes.clear();
  deltaChanged.clear();
  deltaSelection.items.clear();
  deltaSearched = false;
  renderDelta();
  changed = undefined;
  $<HTMLSelectElement>("export-changed").value = "";
  $("export-since").hidden = true;
  $("export-changed-note").hidden = true;
  renderTree();
  log(`${packageNames.length} packages on the server.`);
}

function showEnvironment(env: Environment): void {
  const link = $<HTMLAnchorElement>("env-url");
  link.textContent = env.url;
  link.href = env.url;
  $("env-db").textContent = env.database;
  $("env-user").textContent = env.userName === "" ? "" : `(${env.userName})`;
  $("env-box").hidden = false;
}

async function connect(): Promise<void> {
  const env = await findEnvironment();
  const same = environment !== undefined && environment.url === env.url && environment.database === env.database && packageNames.length > 0;
  environment = env;
  showEnvironment(env);
  showLastExport(env);
  log(`Found the Aras client: ${env.url}, database ${env.database}.`);
  $("work").hidden = false;
  if (!same) await readPackageList(env);
  try {
    await applyOpenItem(env);
  } catch (error) {
    log(`Open item: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** If an item is open in the Aras tab, preselect it in the export list and say which package holds it. */
/** Whether the item is already ticked in the export tree (a package refers to an item by its config id). */
function isItemSelected(item: OpenItem): boolean {
  const wanted = new Set([item.id.toUpperCase(), item.configId.toUpperCase()]);
  return [...selection.items.values()].some((element) => element.type === item.type && wanted.has(element.id.toUpperCase()));
}

/** Ticks the item in each package that holds it, keeping everything that was ticked before, and opens it in the tree. */
async function selectOpenItem(item: OpenItem, packages: string[]): Promise<void> {
  for (const name of packages) {
    const elements = await loadContents(name);
    const element =
      elements.find((candidate) => candidate.id.toUpperCase() === item.configId.toUpperCase() || candidate.id.toUpperCase() === item.id.toUpperCase()) ??
      elements.find((candidate) => candidate.type === item.type && candidate.name === item.name);
    if (element === undefined) continue;
    selection.items.set(elementKey(element), element);
    expandedPackages.add(name);
    expandedTypes.add(`${name}|${element.type}`);
  }
}

let promptToken = 0;

/**
 * Asks about the item open in the selected Aras tab: add it to the export (it stays ticked with everything ticked before), or, when
 * no package holds it, add it to a package first. Called when the drawer opens and every time another tab is selected.
 */
async function applyOpenItem(env: Environment): Promise<void> {
  const token = ++promptToken;
  const item: OpenItem | undefined = readOpenItem() ?? undefined;
  const box = $("context");
  if (item === undefined || item.isNew) {
    box.hidden = true;
    return;
  }
  const close = (): void => {
    box.hidden = true;
  };
  const button = (label: string, primary: boolean, onClick: () => void): HTMLButtonElement => {
    const element = make("button", primary ? "primary" : "", label);
    element.type = "button";
    element.addEventListener("click", onClick);
    return element;
  };
  if (isItemSelected(item)) {
    const note = make("div", "", `${item.type} "${item.name}" is already selected for export.`);
    const buttons = make("div", "tools");
    buttons.append(button("Close", false, close));
    box.replaceChildren(note, buttons);
    box.hidden = false;
    return;
  }
  box.replaceChildren(loadingLine(`Open item: ${item.type} ${item.name}…`));
  box.hidden = false;
  const found = findPackagesOf(item.id, item.type, item.name, item.configId);
  if (token !== promptToken) return; // another tab was selected meanwhile
  if (found === null || "error" in found) {
    box.textContent = `Open item: ${item.type} "${item.name}". ${found === null ? "" : `Could not look up its package: ${found.error}`}`;
    return;
  }
  if (found.names.length === 0) {
    // not in a package: offer to add it to one, or close this note
    const note = make("div", "", `Open item: ${item.type} "${item.name}" is not in any package.`);
    const buttons = make("div", "tools");
    buttons.append(
      button("Add to package…", true, () => {
        const holder = make("div");
        box.replaceChildren(holder);
        addToPackageFlow(holder, item, (addedTo) => {
          if (addedTo === undefined) {
            close();
            return;
          }
          contents.delete(addedTo); // its contents changed
          void applyOpenItem(env);
        });
      }),
      button("Close", false, close),
    );
    box.replaceChildren(note, buttons);
    return;
  }
  const names = found.names;
  const text = make("div", "", `Open item: ${item.type} "${item.name}" · in ${names.join(", ")}. Add it to the export?`);
  const tools = make("div", "tools");
  tools.append(
    button("Add to export", true, () => {
      box.replaceChildren(loadingLine("Finding the item in its package…"));
      void run("Selecting the item", () => selectOpenItem(item, names), { clear: false }).finally(() => {
        box.hidden = true;
        $<HTMLInputElement>("export-filter").value = "";
        root.querySelector<HTMLButtonElement>('[data-tab="export"]')?.click();
        renderTree();
        for (const box of Array.from($("export-tree").querySelectorAll("input"))) {
          if (box.getAttribute("aria-label") === `${item.type} ${item.name}`) box.scrollIntoView({ block: "nearest" });
        }
      });
    }),
    button("No", false, close),
  );
  box.replaceChildren(text, tools);
}

// ------------------------------------------------------------------------------------------------------------ export

const stamp = (): string => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");

/** Shows where an export goes: the Downloads folder (as one zip, the default) or the folder the person chose with Change. */
function showSaveTarget(): void {
  $("export-folder-name").textContent = exportDir === undefined ? "Downloads (as a zip)" : exportDir.name;
  $("export-folder-name").title = $("export-folder-name").textContent ?? "";
  $("reset-export-folder").hidden = exportDir === undefined;
  $("delta-folder-name").textContent = $("export-folder-name").textContent;
  $("delta-folder-name").title = $("export-folder-name").textContent ?? "";
}

async function chooseExportFolder(): Promise<FsaDirectoryHandle> {
  if (!hasFolderPicker) throw new Error("This page is not secure (plain http), so the browser offers no folder picker. Save as a zip instead.");
  const handle = await showDirectoryPicker({ mode: "readwrite", id: "aras-export", startIn: exportDir ?? "downloads" });
  exportDir = handle;
  showSaveTarget();
  await rememberHandle("export-folder", handle);
  return handle;
}

/** The name the person typed for the export, made safe for a file or folder name; empty when none was typed. */
function exportName(id = "export-name"): string {
  return $<HTMLInputElement>(id)
    .value.trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
}

type ExportRequestBody = { packages: string[] } | { items: Array<{ type: string; id: string }> } | { allPackages: true };

/** What the engine is asked to export for the current selection (whole packages, or single items), reading package contents as needed. */
async function exportRequest(everything: boolean, chosen: Selection = selection): Promise<ExportRequestBody> {
  if (everything) return { allPackages: true };
  for (const name of packagesNeedingContents(chosen)) await loadContents(name);
  return buildRequest(chosen, contents);
}

/** Which tab's selection and options an export takes: the Export tab's, or the Export Delta tab's. */
interface ExportSource {
  chosen: Selection;
  referencedId: string;
  levelId: string;
  nameId: string;
}
const exportTabSource: ExportSource = { chosen: selection, referencedId: "export-referenced", levelId: "export-level", nameId: "export-name" };

/** The Release box: the "Upgraded To" of the database upgrade record each imported package gets (as the Aras import tool writes it). */
function releaseOption(id: string): { release?: string } {
  const value = $<HTMLInputElement>(id).value.trim();
  return value === "" ? {} : { release: value };
}

/** The engine's export level from a Level box: a whole number of 1 or more, else nothing (the engine's own default, 1). */
function levelOption(id: string): { level?: string } {
  const value = Number($<HTMLInputElement>(id).value);
  return Number.isInteger(value) && value >= 1 ? { level: String(value) } : {};
}

async function exportRun(signal: AbortSignal, everything: boolean, source: ExportSource = exportTabSource): Promise<void> {
  const env = needEnvironment();
  const base = exportName(source.nameId) || `export-${env.database}-${stamp()}`;
  // "A folder" is the one chosen before (the picker opens in Downloads the first time); or a zip download.
  // Downloads (one zip, which keeps the folder layout) unless a folder was chosen with Change.
  const mode = exportDir === undefined || !hasFolderPicker ? "zip" : "folder";
  const toFolder = mode === "folder";

  // The picker needs the click that started this run, so the folder is settled before anything slow.
  let target: FsaDirectoryHandle | undefined;
  if (toFolder) {
    target = exportDir;
    if (target === undefined || !(await allowed(target, "readwrite"))) target = await chooseExportFolder();
  }

  const startedAt = Date.now();
  const request = await exportRequest(everything, source.chosen);

  await withSession(env, async (worker, session) => {
    log(everything ? "Exporting all packages…" : `Exporting ${describeSelection(source.chosen)}…`);
    const result = await worker.exportPackages(session, {
      ...request,
      exportReferencedItems: $<HTMLInputElement>(source.referencedId).checked,
      ...levelOption(source.levelId),
      ...(mode === "zip" ? { zip: true } : {}),
      ...callbacks(signal),
    });
    showSummary(result.summary);
    if (result.summary.aborted) {
      log("The export was cancelled; nothing was saved.");
      throw new DOMException("cancelled", "AbortError");
    }
    if (target !== undefined) {
      const tree = new MemoryVfs();
      const mount: Record<string, Uint8Array> = {};
      for (const [path, bytes] of result.files) mount[`/${path}`] = bytes;
      tree.mount(mount);
      // a folder with this name from an earlier export is reused: files with the same names are replaced, nothing else is removed
      const destination = await target.getDirectoryHandle(base, { create: true });
      const written = await commitToDirectory(tree, destination, { signal });
      log(`Wrote ${written.files} files into ${target.name}/${destination.name}.`);
    } else if (result.zip !== undefined) {
      downloadBytes(`${base}.zip`, result.zip, "application/zip");
      log(`Exported ${result.files.size} files; saved as ${base}.zip.`);
    } else {
      log("The export produced no files.");
    }
    if (result.summary.result === "success") rememberLastExport(env, startedAt);
    else log("The export had errors, so it is not remembered as the last export.");
  });
}

function downloadBytes(name: string, bytes: Uint8Array, type: string): void {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
  const link = make("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ------------------------------------------------------------------------------------------------------------ send

/** A target environment as typed in the Send tab. The password lives in this object only, and in the field until it is cleared. */
interface Target {
  url: string;
  database: string;
  userName: string;
  password: string;
}

/** What Preview exported and checked, waiting for the person's confirmation. */
interface Prepared {
  files: PackageFiles;
  manifest: string;
  packages: string[];
  target: Target;
  targetVersion: string;
  merge: boolean;
}
let prepared: Prepared | undefined;

function readTarget(env: Environment): Target {
  const value = (id: string): string => $<HTMLInputElement>(id).value.trim();
  const url = normalizeTargetUrl(value("send-url"));
  const target: Target = { url, database: value("send-db"), userName: value("send-user"), password: $<HTMLInputElement>("send-pass").value };
  if (target.database === "") throw new Error("Enter the target database.");
  if (target.userName === "") throw new Error("Enter the target user name.");
  if (target.password === "") throw new Error("Enter the target password.");
  if (sameEnvironment(target, env)) throw new Error("The target is the environment this page is signed in to. Choose another environment or database.");
  return target;
}

/** One login to the target with the typed credentials. Unlike the page's own session, this one is ours, so it is logged off at the end. */
async function withTargetSession<T>(target: Target, work: (worker: EngineWorker, session: WorkerSession) => Promise<T>): Promise<T> {
  const worker = createEngineWorker({ worker: workerUrl() });
  currentWorker = worker;
  try {
    let session: WorkerSession;
    try {
      session = await worker.connect({
        url: target.url,
        database: target.database,
        userName: target.userName,
        password: target.password,
        engine: "auto",
        transport: createFetchTransport(),
      });
    } catch (error) {
      // the plain cause, not the raw SOAP text: the run's error card parses a message that still holds a request and response
      throw new Error(explainNetworkFailure(explainFailure(describeFailure(error)).summary, target.url));
    }
    log(`Connected to the target ${target.url} (${target.database}) as ${session.userName}; Aras ${session.serverVersionText}, engine ${session.engine}.`);
    return await work(worker, session);
  } finally {
    await worker.dispose();
    if (currentWorker === worker) currentWorker = undefined;
  }
}

function clearPrepared(): void {
  prepared = undefined;
  $("send-preview").hidden = true;
  $("send-preview-text").replaceChildren();
}

/** Forgets the typed password: it is held for the preview and the send only. */
function forgetTargetPassword(): void {
  $<HTMLInputElement>("send-pass").value = "";
  if (prepared !== undefined) prepared.target.password = "";
}

function showSendSelection(): void {
  $("send-selection").textContent = hasSelection(selection)
    ? `To send: ${describeSelection(selection)} (from the Export tab).`
    : "Nothing is ticked yet. Tick packages or items in the Export tab first.";
}

/** Checks the target login, exports the selection into memory, and shows what would be imported. Nothing is changed on the target. */
async function prepareSend(signal: AbortSignal): Promise<void> {
  const env = needEnvironment();
  clearPrepared();
  if (!hasSelection(selection)) throw new Error("Tick packages or items in the Export tab first.");
  const target = readTarget(env);
  const merge = $<HTMLInputElement>("send-merge").checked;
  const request = await exportRequest(false);

  setStatus("Signing in to the target…");
  // first, so a wrong address or password fails before the export is run
  const targetVersion = await withTargetSession(target, async (_worker, session) => `Aras ${session.serverVersionText}, as ${session.userName}`);

  setStatus("Exporting from here…");
  const exported = await withSession(env, async (worker, session) => {
    log(`Exporting ${describeSelection(selection)}…`);
    const result = await worker.exportPackages(session, {
      ...request,
      exportReferencedItems: $<HTMLInputElement>("send-referenced").checked,
      ...levelOption("send-level"),
      ...callbacks(signal),
    });
    showSummary(result.summary);
    if (result.summary.aborted) throw new DOMException("cancelled", "AbortError");
    if (result.summary.messages.errors > 0) throw new Error("The export had errors, so nothing was prepared to send. See the errors above.");
    return result.files;
  });

  const files: PackageFiles = {};
  for (const [path, bytes] of exported) files[path] = bytes;
  const manifests = manifestsIn(files);
  const manifest = manifests[0];
  if (manifest === undefined) throw new Error("The export produced no manifest (.mf), so there is nothing to send.");
  const tree = new MemoryVfs(Object.fromEntries(Object.entries(files).map(([path, bytes]) => [`/${path}`, bytes.slice()])));
  const plan = planImport({ source: tree, manifestPath: `/${manifest}` });
  for (const warning of plan.warnings) log(`[warning] ${warning}`);
  prepared = { files, manifest: `/${manifest}`, packages: plan.order, target, targetVersion, merge };

  const text = $("send-preview-text");
  text.replaceChildren(
    make("div", "", `Send to ${target.database} at ${target.url}`),
    make("div", "hint", `${targetVersion}${merge ? " · merge mode" : ""}`),
    make("div", "", `${plan.order.length} package${plan.order.length === 1 ? "" : "s"}, ${Object.keys(files).length} files, in import order:`),
    make("div", "hint", plan.order.join(", ")),
    ...plan.warnings.map((warning) => make("div", "hint", `Warning: ${warning}`)),
  );
  $<HTMLButtonElement>("send-run").textContent = `Send to ${target.database}`;
  $("send-preview").hidden = false;
  setStatus("Ready: check the preview, then send.");
}

/** Imports the prepared files into the target. */
async function sendRun(signal: AbortSignal): Promise<void> {
  const job = prepared;
  if (job === undefined) throw new Error("Preview first.");
  // the password is used once more, then dropped whatever happens
  const files = job.files;
  try {
    await withTargetSession(job.target, async (worker, session) => {
      log(`Importing ${job.packages.join(", ")} into ${job.target.database}${job.merge ? " (merge mode)" : ""}…`);
      const copy = Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, bytes.slice()]));
      const result = await worker.importPackages(session, {
        source: { files: copy },
        manifestPath: job.manifest,
        packages: job.packages,
        ...(job.merge ? { merge: true } : {}),
        ...releaseOption("send-release"),
        ...callbacks(signal),
      });
      showSummary(result.summary);
      if (result.summary.aborted) throw new DOMException("cancelled", "AbortError");
    });
  } finally {
    forgetTargetPassword();
    clearPrepared();
  }
}

// ------------------------------------------------------------------------------------------------------------ import

let importFiles: PackageFiles | undefined;
let importManifest = "";

async function loadPackage(files: PackageFiles, label: string): Promise<void> {
  const manifests = manifestsIn(files);
  if (manifests.length === 0) throw new Error(`${label} has no .mf manifest file in it.`);
  const select = $<HTMLSelectElement>("import-mf");
  select.replaceChildren(...manifests.map((path) => new Option(path, path)));
  select.hidden = manifests.length === 1;
  importFiles = files;
  const source = $("import-source");
  source.textContent = `Source: ${label}`;
  source.hidden = false;
  if (manifests.length > 1) log(`${manifests.length} manifests found; pick the one to use.`);
  planSelectedManifest(label);
}

function planSelectedManifest(label: string): void {
  const files = importFiles;
  if (files === undefined) return;
  const manifest = $<HTMLSelectElement>("import-mf").value;
  const manifestFolder = manifest.includes("/") ? manifest.slice(0, manifest.lastIndexOf("/")) : "";
  const text = new TextDecoder().decode(files[manifest]);
  const fixed = matchManifestCase(files, text, manifestFolder);
  for (const change of fixed.renamed) log(`[note] folder case differed from the manifest and was matched: ${change}`);
  importFiles = fixed.files;
  importManifest = `/${manifest}`;
  const tree = new MemoryVfs(Object.fromEntries(Object.entries(fixed.files).map(([path, bytes]) => [`/${path}`, bytes.slice()])));
  const plan = planImport({ source: tree, manifestPath: importManifest });
  const list = $("import-list");
  list.replaceChildren();
  for (const name of plan.order) {
    const row = make("label");
    const box = make("input");
    box.type = "checkbox";
    box.value = name;
    box.checked = true;
    row.append(box, ` ${name}`);
    list.append(row);
  }
  for (const warning of plan.warnings) log(`[warning] ${warning}`);
  log(`${label}: manifest ${manifest}, ${plan.order.length} packages, in import order.`);
  $("import-box").hidden = false;
}

/** The main way in: the `.mf` file, then its folder (the picker opens beside the manifest, so it is one confirm). */
async function pickManifest(): Promise<void> {
  const lastFolder = await recallHandle<FsaDirectoryHandle>("import-folder");
  const [file] = await showOpenFilePicker({
    id: "aras-manifest",
    types: [{ description: "Aras package manifest", accept: { "text/xml": [".mf"] } }],
    ...(lastFolder === undefined ? {} : { startIn: lastFolder }),
  });
  if (file === undefined) return;
  // A browser cannot see the folder beside a picked file. But a folder the person allowed before can be asked where the file lies in it
  // (`resolve`), so a .mf inside a remembered folder needs no second pick.
  type Rooted = FsaDirectoryHandle & {
    resolve(possibleDescendant: unknown): Promise<string[] | null>;
    requestPermission(descriptor: { mode: "read" }): Promise<string>;
  };
  let directory: FsaDirectoryHandle | undefined;
  const root = await recallHandle<Rooted>("import-root");
  if (root !== undefined) {
    try {
      if ((await root.requestPermission({ mode: "read" })) === "granted") {
        const path = await root.resolve(file);
        if (path !== null && path.length >= 1) {
          let current: FsaDirectoryHandle = root;
          for (const part of path.slice(0, -1)) current = await current.getDirectoryHandle(part);
          directory = current;
        }
      }
    } catch {
      // fall through to asking
    }
  }
  if (directory === undefined) {
    setStatus(`Allow the folder that holds ${file.name}, or a parent of it: later manifests inside it open with one click.`);
    const picked = await showDirectoryPicker({ mode: "read", id: "aras-package-folder", startIn: file });
    await rememberHandle("import-root", picked);
    const rooted = picked as Rooted;
    const path = await rooted.resolve(file).catch(() => null);
    if (path === null) throw new Error(`${file.name} is not inside the folder "${picked.name}". Choose the folder that contains the .mf file, or a parent of it.`);
    let walk: FsaDirectoryHandle = picked;
    for (const part of path.slice(0, -1)) walk = await walk.getDirectoryHandle(part);
    directory = walk;
  }
  const dir: FsaDirectoryHandle = directory;
  await rememberHandle("import-folder", dir);
  setStatus("Reading the package…");
  const files = await filesFromDirectory(dir as unknown as ReadableDirectory, (path) => {
    if (path.endsWith(".mf")) log(`found ${path}`);
  });
  await loadPackage(files, `${dir.name}/${file.name}`);
  // the manifest the person picked is the one to use, even when the folder holds others
  const select = $<HTMLSelectElement>("import-mf");
  if (select.querySelector(`option[value="${CSS.escape(file.name)}"]`) !== null && select.value !== file.name) {
    select.value = file.name;
    planSelectedManifest(`${dir.name}/${file.name}`);
  }
}

async function readZip(): Promise<void> {
  const file = $<HTMLInputElement>("import-file").files?.[0];
  if (file === undefined) return;
  await loadPackage(stripTopFolder(filesFromZip(new Uint8Array(await file.arrayBuffer()))), file.name);
}

async function readFolderInput(): Promise<void> {
  const list = [...($<HTMLInputElement>("import-folder").files ?? [])];
  if (list.length === 0) return;
  const files: PackageFiles = {};
  for (const file of list) files[file.webkitRelativePath === "" ? file.name : file.webkitRelativePath] = new Uint8Array(await file.arrayBuffer());
  await loadPackage(stripTopFolder(files), list[0]?.webkitRelativePath.split("/")[0] ?? "folder");
}

async function importSelected(signal: AbortSignal): Promise<void> {
  const env = needEnvironment();
  if (importFiles === undefined) throw new Error("Choose a manifest (.mf), a package zip or a folder first.");
  const packages = [...$("import-list").querySelectorAll<HTMLInputElement>("input:checked")].map((box) => box.value);
  if (packages.length === 0) throw new Error("Tick at least one package to import.");

  const files = importFiles;
  const merge = $<HTMLInputElement>("import-merge").checked;
  await withSession(env, async (worker, session) => {
    log(`Importing ${packages.join(", ")}${merge ? " (merge mode)" : ""}…`);
    // the buffers are handed to the Worker, so each run gets its own copies
    const copy = Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, bytes.slice()]));
    const result = await worker.importPackages(session, {
      source: { files: copy },
      manifestPath: importManifest,
      packages,
      ...(merge ? { merge: true } : {}),
      ...releaseOption("import-release"),
      ...callbacks(signal),
    });
    showSummary(result.summary);
    if (result.summary.aborted) throw new DOMException("cancelled", "AbortError");
  });
}

// ------------------------------------------------------------------------------------------------------------- wiring

/** Mounts the panel's behaviour on its shadow root. Returns `refresh`, for the shortcut pressed while the panel is open. */
export interface PanelApi {
  refresh(): void;
  promptOpenItem(): void;
  clearPrompt(): void;
  /** The drawer was closed: forget the typed target password and any preview waiting for confirmation. */
  clearSecrets(): void;
}
export function start(shadow: ShadowRoot): PanelApi {
  root = shadow;
  if (!hasFolderPicker) {
    $<HTMLButtonElement>("pick-export-folder").disabled = true;
    $("pick-export-folder").title = "A folder can be chosen on an https page only";
    $("import-pick-mf").textContent = "Select package folder…";
  }
  void recallHandle<FsaDirectoryHandle>("export-folder").then((handle) => {
    if (handle !== undefined) {
      exportDir = handle;
      showSaveTarget();
    }
  });
  // ------------------------------------------------------------------------------------------------------------- wiring

  
  // Opened by the shortcut: connect at once.
  let startupNote = "";
  void run(
    "Connecting",
    async () => {
      try {
        await connect();
      } catch (error) {
        // not an Aras tab (or no client yet): say so quietly, no error card
        startupNote = error instanceof Error ? error.message : String(error);
      }
    },
    { clear: false },
  ).then(() => {
    if (environment !== undefined) return;
    r("results").hidden = false;
    setStatus(startupNote);
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>(".abort-btn")) {
    button.addEventListener("click", () => {
      currentAbort?.abort();
      setStatus("Aborting…");
      // The engine only looks at the signal now and then (a big package can take a minute); after a moment the Worker is stopped.
      const worker = currentWorker;
      setTimeout(() => {
        if (worker !== undefined && currentWorker === worker) void worker.dispose({ force: true });
      }, 1500);
    });
  }
  for (const which of ["export", "import", "send", "delta"] as const) {
    r(`log-download`, which).addEventListener("click", () =>
      downloadBytes(`aras-package-tools-${which}-${stamp()}.log`, new TextEncoder().encode(logs[which].join("\n")), "text/plain"),
    );
  }

  // What was open before a search started comes back when it ends, so a search never leaves packages expanded.
  let beforeSearch: { packages: Set<string>; types: Set<string> } | undefined;
  const restoreExpansion = (): void => {
    if (beforeSearch === undefined) return;
    expandedPackages.clear();
    for (const name of beforeSearch.packages) expandedPackages.add(name);
    expandedTypes.clear();
    for (const key of beforeSearch.types) expandedTypes.add(key);
    beforeSearch = undefined;
  };
  let filterTimer: ReturnType<typeof setTimeout> | undefined;
  const onSearchChange = (): void => {
    clearTimeout(filterTimer);
    const text = $<HTMLInputElement>("export-filter").value;
    if (text.trim() === "") restoreExpansion();
    else beforeSearch ??= { packages: new Set(expandedPackages), types: new Set(expandedTypes) };
    filterTimer = setTimeout(() => {
      renderTree();
      void searchItems(text);
    }, 250);
  };
  const onChangedChange = (): void => void run("Finding changed items", applyChangedFilter, { clear: false });
  $("export-changed").addEventListener("change", onChangedChange);
  $("export-since").addEventListener("change", onChangedChange);
  $("export-filter").addEventListener("input", onSearchChange);
  $("export-scope").addEventListener("change", onSearchChange);
  $("export-none").addEventListener("click", () => {
    selection.packages.clear();
    selection.items.clear();
    renderTree();
  });
  $("export-reload").addEventListener("click", () => void run("Reloading packages", () => readPackageList(needEnvironment()), { clear: false }));
  $("reset-export-folder").addEventListener("click", () => {
    exportDir = undefined;
    showSaveTarget();
    void rememberHandle("export-folder", undefined);
  });
  $("pick-export-folder").addEventListener("click", () => void run("Choosing folder", async () => void (await chooseExportFolder()), { clear: false }));
  $("export-run").addEventListener("click", () => void run("Export", (signal) => exportRun(signal, false)));
  $<HTMLInputElement>("select-all").addEventListener("change", (event) => {
    const on = (event.target as HTMLInputElement).checked;
    for (const name of shownPackages()) {
      if (changed !== undefined) {
        for (const element of changed.get(name) ?? []) {
          if (on) selection.items.set(elementKey(element), element);
          else selection.items.delete(elementKey(element));
        }
      } else if (on) selection.packages.add(name);
      else selection.packages.delete(name);
    }
    renderTree();
  });

  $("import-pick-mf").addEventListener("click", () => {
    // no file picker for a manifest without https: choose the package folder instead (its .mf is found inside)
    if (!hasFolderPicker) $("import-folder").click();
    else void run("Reading the package", pickManifest);
  });
  $("import-pick-zip").addEventListener("click", (event) => {
    event.preventDefault();
    $("import-file").click();
  });
  $("import-pick-folder").addEventListener("click", (event) => {
    event.preventDefault();
    $("import-folder").click();
  });
  $("import-file").addEventListener("change", () => void run("Reading the package", readZip));
  $("import-folder").addEventListener("change", () => void run("Reading the package", readFolderInput));
  $("import-mf").addEventListener("change", () => void run("Reading the manifest", async () => planSelectedManifest("package"), { clear: false }));
  $("import-run").addEventListener("click", () => void run("Import", importSelected));
  $("delta-mode").addEventListener("change", () => {
    $("delta-since").hidden = $<HTMLSelectElement>("delta-mode").value !== "custom";
  });
  $("delta-find").addEventListener("click", () => void run("Finding changes", findDelta, { clear: false }));
  $("delta-run").addEventListener("click", () => void run("Export", (signal) => exportRun(signal, false, deltaSource)));
  $("pick-delta-folder").addEventListener("click", () => void run("Choosing folder", async () => void (await chooseExportFolder()), { clear: false }));
  $("delta-all").addEventListener("change", (event) => {
    const on = (event.target as HTMLInputElement).checked;
    for (const elements of deltaChanged.values()) {
      for (const element of elements) {
        if (on) deltaSelection.items.set(elementKey(element), element);
        else deltaSelection.items.delete(elementKey(element));
      }
    }
    renderDelta();
  });
  $("send-prepare").addEventListener("click", () => void run("Preview", prepareSend));
  $("send-run").addEventListener("click", () => void run("Send", sendRun));
  $("send-cancel").addEventListener("click", () => {
    forgetTargetPassword();
    clearPrepared();
    setStatus("Cancelled; the password was cleared.");
  });

  for (const tab of root.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    tab.addEventListener("click", () => {
      for (const other of root.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
        other.setAttribute("aria-selected", String(other === tab));
        $(`tab-${other.dataset.tab}`).hidden = other !== tab;
      }
      if (tab.dataset.tab === "send") showSendSelection();
    });
  }
  
  return {
    refresh() {
      if (currentAbort !== undefined) return;
      void run(
        "Connecting",
        async () => {
          try {
            await connect();
          } catch {
            // not an Aras client: nothing to refresh
          }
        },
        { clear: false },
      );
    },
    /** Another tab was selected while the drawer is open: ask about its item. */
    promptOpenItem() {
      // a run in progress (the connect right after the drawer opened, an export) finishes first; the question is then still asked
      void (async () => {
        for (let waited = 0; (environment === undefined || currentAbort !== undefined) && waited < 60; waited += 1) {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        if (environment !== undefined && currentAbort === undefined) await applyOpenItem(environment);
      })();
    },
    /** Another tab was selected: the note about the previous tab's item must not stay. */
    clearPrompt() {
      promptToken += 1;
      $("context").hidden = true;
    },
    clearSecrets() {
      forgetTargetPassword();
      clearPrepared();
    },
  };
}
