/**
 * The functions the panel runs inside the Aras tab (`chrome.scripting.executeScript`, `world: "MAIN"`), where the Aras client's own
 * `aras` object lives. Each one is sent to the page as source text, so it must be self-contained: no imports, and no reference to
 * anything outside its own body.
 *
 * Which `aras.*` call gives the token differs between builds and could not be checked against a live server while this was
 * written. `readToken` tries the known ones in turn and says which one answered (or what the page has), so a failure is
 * diagnosable from the panel's log.
 */

// biome-ignore lint/suspicious/noExplicitAny: the page's `aras` object has no declarations.
type Aras = Record<string, any>;

export interface PageInfo {
  /** `aras.getServerBaseURL()` as the page reports it, or empty. */
  serverBase: string;
  /** The page's own address. */
  pageUrl: string;
  database: string;
  userName: string;
}

export interface TokenResult {
  token?: string;
  /** Which call gave it. */
  via?: string;
  /** Why none did, and what the page offers. */
  error?: string;
}

/** The environment of the Aras client in this frame, or `null` when this frame is not one. Never returns the token. */
export function probeAras(): PageInfo | null {
  const aras = (() => {
    for (const candidate of [window]) {
      try {
        const found = (candidate as unknown as { aras?: Aras } | null)?.aras;
        if (found !== undefined && typeof found.getDatabase === "function") return found;
      } catch {
        // a cross-origin top window cannot be read
      }
    }
    return undefined;
  })();
  if (aras === undefined || typeof aras.getDatabase !== "function") return null;
  const text = (call: () => unknown): string => {
    try {
      const value = call();
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  };
  return {
    serverBase: text(() => aras.getServerBaseURL()) || text(() => aras.getServerURL()),
    pageUrl: window.location.href,
    database: text(() => aras.getDatabase()),
    userName: text(() => aras.getLoginName()),
  };
}

/** The Aras client's current access token, as the page itself would send it. */
export async function readToken(): Promise<TokenResult | null> {
  const aras = (() => {
    for (const candidate of [window]) {
      try {
        const found = (candidate as unknown as { aras?: Aras } | null)?.aras;
        if (found !== undefined && typeof found.getDatabase === "function") return found;
      } catch {
        // a cross-origin top window cannot be read
      }
    }
    return undefined;
  })();
  if (aras === undefined || typeof aras.getDatabase !== "function") return null;

  const bare = (value: unknown): string | undefined => {
    if (typeof value !== "string" || value === "") return undefined;
    return value.replace(/^Bearer\s+/i, "");
  };
  const candidates: Array<[string, () => unknown]> = [
    ["aras.OAuthClient.getAuthorizationHeader()", () => aras.OAuthClient.getAuthorizationHeader()?.Authorization],
    ["aras.OAuthClient.getToken()", () => aras.OAuthClient.getToken()],
    [
      "aras.getHttpHeadersForSoapMessage()",
      () => {
        const headers: unknown = aras.getHttpHeadersForSoapMessage();
        if (Array.isArray(headers)) {
          const pair = headers.find((entry: unknown) => Array.isArray(entry) && String(entry[0]).toLowerCase() === "authorization");
          return pair === undefined ? undefined : (pair as unknown[])[1];
        }
        if (headers !== null && typeof headers === "object") {
          const key = Object.keys(headers).find((name) => name.toLowerCase() === "authorization");
          return key === undefined ? undefined : (headers as Record<string, unknown>)[key];
        }
        return undefined;
      },
    ],
  ];
  const failures: string[] = [];
  for (const [via, call] of candidates) {
    try {
      const token = bare(await call());
      if (token !== undefined) return { token, via };
      failures.push(`${via}: no token returned`);
    } catch (error) {
      failures.push(`${via}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const oauth = aras.OAuthClient;
  const offered = oauth !== null && typeof oauth === "object" ? Object.keys(oauth).join(", ") : "(no aras.OAuthClient)";
  return { error: `${failures.join("; ")}. aras.OAuthClient offers: ${offered}` };
}

/** The names of the packages on this server, read through the client's own IOM (so with the signed-in user's rights). */
export function listPackages(): { names: string[] } | { error: string } | null {
  const aras = (() => {
    for (const candidate of [window]) {
      try {
        const found = (candidate as unknown as { aras?: Aras } | null)?.aras;
        if (found !== undefined && typeof found.getDatabase === "function") return found;
      } catch {
        // a cross-origin top window cannot be read
      }
    }
    return undefined;
  })();
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const innovator = aras.newIOMInnovator();
    const query = innovator.newItem("PackageDefinition", "get");
    query.setAttribute("select", "name");
    query.setProperty("name", "%");
    query.setPropertyCondition("name", "like");
    query.setAttribute("orderBy", "name");
    const result = query.apply();
    if (result.isError()) {
      // "No items of type PackageDefinition found" is an empty list, not a failure
      const code = typeof result.getErrorCode === "function" ? String(result.getErrorCode()) : "";
      return code === "0" ? { names: [] } : { error: String(result.getErrorString()) };
    }
    const names: string[] = [];
    const count = Number(result.getItemCount());
    for (let index = 0; index < count; index += 1) names.push(String(result.getItemByIndex(index).getProperty("name")));
    return { names };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface ContentsResult {
  elements: Array<{ type: string; id: string; name: string }>;
}

/** The items a package holds (`PackageDefinition > PackageGroup > PackageElement`), read through the client's own IOM. */
export function listPackageContents(packageName: string): ContentsResult | { error: string } | null {
  const aras = (() => {
    for (const candidate of [window]) {
      try {
        const found = (candidate as unknown as { aras?: Aras } | null)?.aras;
        if (found !== undefined && typeof found.getDatabase === "function") return found;
      } catch {
        // a cross-origin top window cannot be read
      }
    }
    return undefined;
  })();
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const innovator = aras.newIOMInnovator();
    const definition = innovator.newItem("PackageDefinition", "get");
    definition.setAttribute("select", "name");
    definition.setProperty("name", packageName);
    const group = innovator.newItem("PackageGroup", "get");
    group.setAttribute("select", "name");
    const element = innovator.newItem("PackageElement", "get");
    element.setAttribute("select", "element_type,element_id,name");
    group.addRelationship(element);
    definition.addRelationship(group);
    const result = definition.apply();
    if (result.isError()) {
      const code = typeof result.getErrorCode === "function" ? String(result.getErrorCode()) : "";
      return code === "0" ? { elements: [] } : { error: String(result.getErrorString()) };
    }
    const elements: Array<{ type: string; id: string; name: string }> = [];
    const groups = result.getRelationships("PackageGroup");
    const groupCount = Number(groups.getItemCount());
    for (let g = 0; g < groupCount; g += 1) {
      const members = groups.getItemByIndex(g).getRelationships("PackageElement");
      const count = Number(members.getItemCount());
      for (let m = 0; m < count; m += 1) {
        const member = members.getItemByIndex(m);
        elements.push({ type: String(member.getProperty("element_type")), id: String(member.getProperty("element_id")), name: String(member.getProperty("name") ?? "") });
      }
    }
    return { elements };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface OpenItem {
  type: string;
  id: string;
  name: string;
  /** Whether this frame is on screen (an Aras tab that is not the current one holds its item in a hidden frame). */
  visible: boolean;
  /** How deep the frame is; the deepest visible one is the item being worked on. */
  depth: number;
  /** The id a package refers to (`config_id`; the same as `id` for an item with one generation). */
  configId: string;
  /** A new item that is not saved yet. */
  isNew: boolean;
}

// biome-ignore lint/suspicious/noExplicitAny: the page's window has no declarations.
function openItemFromTabRecord(page: any, tabId: string): OpenItem | null {
  const entry = page.arasTabs?.data?.get?.(tabId);
  const id: unknown = entry?.itemId;
  const typeId: unknown = entry?.itemTypeId;
  if (typeof id !== "string" || id === "" || typeof typeId !== "string" || typeId === "") return null;
  const aras = page.aras;
  const type: unknown = aras?.getItemTypeName?.(typeId);
  if (typeof type !== "string" || type === "") return null;
  let configId = id;
  let name = String(entry.label ?? "");
  let isNew = false;
  try {
    // the item as saved: its config id and name; one that is not saved yet is not offered
    const query = aras.newIOMInnovator().newItem(type, "get");
    query.setAttribute("select", "config_id,keyed_name,name");
    query.setID(id);
    const result = query.apply();
    if (result.isError()) {
      isNew = String(result.getErrorCode?.()) === "0";
    } else {
      configId = String(result.getProperty("config_id") || id);
      name = String(result.getProperty("keyed_name") || result.getProperty("name") || name);
    }
  } catch {
    // the record's own values stand
  }
  return { type, id, name, visible: true, depth: 1, configId, isNew };
}

/**
 * The item open in the Aras tab that is on screen. Aras 14 keeps every open tab as an iframe of the main window (`aras tabs`), each
 * with its own `thisItem`; the one whose frame is displayed is the one being worked on. `null` when that tab shows no item
 * (a search grid, for instance).
 */
export function readOpenItem(): OpenItem | null {
  // biome-ignore lint/suspicious/noExplicitAny: the page's window has no declarations.
  const page: any = window;
  const tabIds: unknown = page.arasTabs?.tabs;
  if (!Array.isArray(tabIds)) return null;
  // The frames of all open tabs sit on top of each other, so being on screen proves nothing: the selected tab is the one that counts.
  const selected: unknown = page.arasTabs?.selectedTab;
  const candidates: unknown[] = typeof selected === "string" && selected !== "" ? [selected] : tabIds;
  for (const tabId of candidates) {
    try {
      const frame = document.getElementById(String(tabId)) as HTMLIFrameElement | null;
      if (frame === null || frame.getClientRects().length === 0 || getComputedStyle(frame).visibility === "hidden") continue;
      // biome-ignore lint/suspicious/noExplicitAny: the tab's window has no declarations.
      const item: any = (frame.contentWindow as any)?.thisItem;
      const id = item?.getID?.();
      const type = item?.getType?.();
      if (typeof id !== "string" || id === "" || typeof type !== "string" || type === "") {
        // An item window with its own editor (a Form, for one) has no `thisItem`; every tab still has a record of its item.
        const fromRecord = openItemFromTabRecord(page, String(tabId));
        if (fromRecord !== null) return fromRecord;
        continue;
      }
      const name = String(item.getProperty?.("keyed_name") || item.getProperty?.("name") || "");
      const configId = String(item.getProperty?.("config_id") || id);
      const isNew = item.getAttribute?.("isNew") === "1" || item.getAttribute?.("action") === "add";
      return { type, id, name, visible: true, depth: 1, configId, isNew };
    } catch {
      // another tab
    }
  }
  return null;
}

/** The packages that hold this item: by its id (`PackageElement.element_id`), else by type and name; read through the client's own IOM. */
export function findPackagesOf(itemId: string, itemType: string, itemName: string, configId?: string): { names: string[] } | { error: string } | null {
  const aras = (() => {
    for (const candidate of [window]) {
      try {
        const found = (candidate as unknown as { aras?: Aras } | null)?.aras;
        if (found !== undefined && typeof found.getDatabase === "function") return found;
      } catch {
        // a cross-origin top window cannot be read
      }
    }
    return undefined;
  })();
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const innovator = aras.newIOMInnovator();
    const lookup = (filter: Record<string, string>): string[] => {
      const definition = innovator.newItem("PackageDefinition", "get");
      definition.setAttribute("select", "name");
      const group = innovator.newItem("PackageGroup", "get");
      group.setAttribute("select", "name");
      const element = innovator.newItem("PackageElement", "get");
      element.setAttribute("select", "element_id");
      for (const [key, value] of Object.entries(filter)) element.setProperty(key, value);
      group.addRelationship(element);
      definition.addRelationship(group);
      const result = definition.apply();
      if (result.isError()) {
        const code = typeof result.getErrorCode === "function" ? String(result.getErrorCode()) : "";
        if (code === "0") return [];
        throw new Error(String(result.getErrorString()));
      }
      const names: string[] = [];
      const count = Number(result.getItemCount());
      for (let index = 0; index < count; index += 1) names.push(String(result.getItemByIndex(index).getProperty("name")));
      return names;
    };
    let names = lookup({ element_id: configId !== undefined && configId !== "" ? configId : itemId });
    if (names.length === 0 && configId !== undefined && configId !== "" && configId !== itemId) names = lookup({ element_id: itemId });
    // a versioned item (a Method, a Form) may be listed under another generation's id: fall back to its type and name
    if (names.length === 0 && itemName !== "") names = lookup({ element_type: itemType, name: itemName });
    return { names };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface FoundElement {
  package: string;
  type: string;
  id: string;
  name: string;
}

/** Packaged items whose name contains `text` (one query for every package), read through the client's own IOM. */
export function findElementsByName(text: string, limit: number): { found: FoundElement[] } | { error: string } | null {
  const aras = (() => {
    for (const candidate of [window]) {
      try {
        const found = (candidate as unknown as { aras?: Aras } | null)?.aras;
        if (found !== undefined && typeof found.getDatabase === "function") return found;
      } catch {
        // not readable
      }
    }
    return undefined;
  })();
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const innovator = aras.newIOMInnovator();
    const query = innovator.newItem("PackageElement", "get");
    query.setAttribute("select", "element_type,element_id,name,source_id(source_id(name))");
    query.setAttribute("maxRecords", String(limit));
    query.setProperty("name", `%${text}%`);
    query.setPropertyCondition("name", "like");
    const result = query.apply();
    if (result.isError()) {
      const code = typeof result.getErrorCode === "function" ? String(result.getErrorCode()) : "";
      return code === "0" ? { found: [] } : { error: String(result.getErrorString()) };
    }
    const found: Array<{ package: string; type: string; id: string; name: string }> = [];
    const count = Number(result.getItemCount());
    for (let index = 0; index < count; index += 1) {
      const element = result.getItemByIndex(index);
      let packageName = "";
      try {
        packageName = String(element.getPropertyItem("source_id")?.getPropertyItem("source_id")?.getProperty("name") ?? "");
      } catch {
        // the package name stays empty
      }
      if (packageName === "") continue;
      found.push({ package: packageName, type: String(element.getProperty("element_type")), id: String(element.getProperty("element_id")), name: String(element.getProperty("name") ?? "") });
    }
    return { found };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Whether packages hold items of this type at all (a configuration type such as Method or Form, not data such as Part). */
export function isPackagedType(itemType: string): boolean | null {
  const aras = (window as unknown as { aras?: Aras }).aras;
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const query = aras.newIOMInnovator().newItem("PackageElement", "get");
    query.setAttribute("select", "element_type");
    query.setAttribute("maxRecords", "1");
    query.setProperty("element_type", itemType);
    const result = query.apply();
    return !result.isError() && Number(result.getItemCount()) > 0;
  } catch {
    return null;
  }
}

/**
 * Turns a date string of the server (neutral, in the corporate time zone, which is not UTC and not the user's) into milliseconds.
 * The client says how far the user's time is from the corporate one (`getCorporateToLocalOffset`, minutes, local = corporate - offset):
 * the string is moved by that to the user's wall clock, then read as the browser's local time. Without that call it is read as UTC.
 */
function neutralConverter(aras: Aras): (neutral: string) => number {
  const corporateOffset: unknown = (() => {
    try {
      return aras.getCorporateToLocalOffset?.();
    } catch {
      return undefined;
    }
  })();
  return (neutral: string): number => {
    const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(neutral);
    if (match === null) return Number.NaN;
    const fields = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
    if (typeof corporateOffset !== "number" || Number.isNaN(corporateOffset)) return fields;
    const wall = fields - corporateOffset * 60000; // the user's wall clock, written as if it were UTC
    return wall + new Date(wall).getTimezoneOffset() * 60000;
  };
}

/**
 * When each package was last imported successfully, from the `DatabaseUpgrade` rows the Aras import tool (and this tool) write for every
 * package they import (type 1, status 1, `applied_on`). The newest such row of a package wins.
 */
export function listLastImports(): { byPackage: Record<string, number> } | { error: string } | null {
  const aras = (window as unknown as { aras?: Aras }).aras;
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const toMs = neutralConverter(aras);
    const query = aras.newIOMInnovator().newItem("DatabaseUpgrade", "get");
    query.setAttribute("select", "name,applied_on");
    query.setProperty("type", "1");
    query.setProperty("upgrade_status", "1");
    const result = query.apply();
    if (result.isError()) {
      const code = typeof result.getErrorCode === "function" ? String(result.getErrorCode()) : "";
      return code === "0" ? { byPackage: {} } : { error: String(result.getErrorString()) };
    }
    const byPackage: Record<string, number> = {};
    const count = Number(result.getItemCount());
    for (let index = 0; index < count; index += 1) {
      const row = result.getItemByIndex(index);
      const name = String(row.getProperty("name") ?? "");
      const at = toMs(String(row.getProperty("applied_on") ?? ""));
      if (name === "" || Number.isNaN(at)) continue;
      if (byPackage[name] === undefined || at > byPackage[name]) byPackage[name] = at;
    }
    return { byPackage };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface ChangedElement {
  package: string;
  type: string;
  id: string;
  name: string;
  modified: string;
}

/**
 * The packaged items that were modified at or after `sinceMs` (milliseconds since 1970). Every PackageElement is read once, then
 * for each item type the items modified within a generous window before that time are asked for and matched to the elements by id
 * (`config_id` or `id`). The server's date strings are turned into the user's own time by the offset the Aras client reports
 * (corporate to local), and only then compared with `sinceMs`, so the server's time zone never has to be guessed. `notes` says what
 * went wrong for a type (it is skipped) and which change was the newest, to make a surprising result explainable.
 */
export function listChangedElements(
  since: number | Record<string, number>,
): { changed: ChangedElement[]; cutoff: string; notes: string[] } | { error: string } | null {
  const aras = (window as unknown as { aras?: Aras }).aras;
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    // one time for every package, or one per package (a package without a time is left out)
    const perPackage = typeof since === "number" ? undefined : since;
    const times = perPackage === undefined ? [] : Object.values(perPackage);
    if (perPackage !== undefined && times.length === 0) return { changed: [], cutoff: "", notes: [] };
    const sinceMs = typeof since === "number" ? since : Math.min(...times);
    const two = (value: number): string => String(value).padStart(2, "0");
    const show = (when: Date): string =>
      `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())} ${two(when.getHours())}:${two(when.getMinutes())}:${two(when.getSeconds())}`;
    const cutoff = show(new Date(sinceMs));
    const notes: string[] = [];
    const toMs = neutralConverter(aras);
    // 36 hours before `since`, as the server's strings might read in any time zone: a window, filtered exactly afterwards
    const bound = new Date(sinceMs - 36 * 3600 * 1000).toISOString().slice(0, 19);

    const innovator = aras.newIOMInnovator();
    const all = innovator.newItem("PackageElement", "get");
    all.setAttribute("select", "element_type,element_id,name,source_id(source_id(name))");
    const result = all.apply();
    if (result.isError()) {
      const code = typeof result.getErrorCode === "function" ? String(result.getErrorCode()) : "";
      return code === "0" ? { changed: [], cutoff, notes } : { error: String(result.getErrorString()) };
    }
    const byType = new Map<string, Map<string, Array<{ package: string; name: string }>>>();
    const count = Number(result.getItemCount());
    for (let index = 0; index < count; index += 1) {
      const element = result.getItemByIndex(index);
      let packageName = "";
      try {
        packageName = String(element.getPropertyItem("source_id")?.getPropertyItem("source_id")?.getProperty("name") ?? "");
      } catch {
        // skipped below
      }
      if (packageName === "") continue;
      const type = String(element.getProperty("element_type"));
      const id = String(element.getProperty("element_id"));
      let ids = byType.get(type);
      if (ids === undefined) byType.set(type, (ids = new Map()));
      const list = ids.get(id);
      const entry = { package: packageName, name: String(element.getProperty("name") ?? "") };
      if (list === undefined) ids.set(id, [entry]);
      else list.push(entry);
    }
    notes.push(`${count} package entries of ${byType.size} item types.`);

    const changed: ChangedElement[] = [];
    let newest = "";
    const unpackaged: string[] = [];
    for (const [type, ids] of byType) {
      try {
        const ask = (select: string) => {
          const query = innovator.newItem(type, "get");
          query.setAttribute("select", select);
          query.setProperty("modified_on", bound);
          query.setPropertyCondition("modified_on", "gt");
          return query.apply();
        };
        let found = ask("id,config_id,modified_on,keyed_name");
        if (found.isError() && String(found.getErrorCode?.()) !== "0") found = ask("id,config_id,modified_on");
        if (found.isError() && String(found.getErrorCode?.()) !== "0") found = ask("id,modified_on");
        if (found.isError()) {
          if (String(found.getErrorCode?.()) !== "0") notes.push(`${type}: ${String(found.getErrorString()).slice(0, 120)}`);
          continue;
        }
        const n = Number(found.getItemCount());
        for (let i = 0; i < n; i += 1) {
          const item = found.getItemByIndex(i);
          const modified = String(item.getProperty("modified_on") ?? "");
          if (modified === "") continue;
          const at = toMs(modified);
          if (Number.isNaN(at)) continue;
          let matched = false;
          for (const key of [String(item.getProperty("config_id") ?? ""), String(item.getID())]) {
            const hits = ids.get(key);
            if (hits === undefined) continue;
            matched = true;
            if (modified > newest) newest = modified;
            for (const hit of hits) {
              const from = perPackage === undefined ? sinceMs : perPackage[hit.package];
              if (from !== undefined && at >= from) changed.push({ package: hit.package, type, id: key, name: hit.name, modified });
            }
            break;
          }
          // changed since, but no package lists it: say so (a package only exports what it lists)
          if (!matched && perPackage === undefined && at >= sinceMs && unpackaged.length < 12) unpackaged.push(`${type} "${String(item.getProperty("keyed_name") ?? item.getID())}" (${modified})`);
        }
      } catch (error) {
        notes.push(`${type}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (unpackaged.length > 0) notes.push(`Changed since then, but in no package: ${unpackaged.join("; ")}.`);
    if (newest !== "") notes.push(`Newest packaged change seen: ${newest} (server) = ${show(new Date(toMs(newest)))} (your time).`);
    return { changed, cutoff, notes };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Creates an empty package definition with the given name (through the client's IOM, with the signed-in user's rights). */
export function createPackage(name: string): { ok: true } | { error: string } | null {
  const aras = (window as unknown as { aras?: Aras }).aras;
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const innovator = aras.newIOMInnovator();
    const created = innovator.newItem("PackageDefinition", "add");
    created.setProperty("name", name);
    const made = created.apply();
    if (made.isError()) return { error: String(made.getErrorString()) };
    return { ok: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Adds an item to a package definition the way the Aras client records it: a PackageElement under the package's PackageGroup
 * for the item's type (the group is made when the package has none for that type). Read and written through the client's own IOM,
 * so with the signed-in user's rights.
 */
export function addItemToPackage(
  packageName: string,
  itemType: string,
  elementId: string,
  itemName: string,
): { ok: true; already: boolean } | { error: string } | null {
  const aras = (window as unknown as { aras?: Aras }).aras;
  if (aras === undefined || typeof aras.newIOMInnovator !== "function") return null;
  try {
    const innovator = aras.newIOMInnovator();
    const fail = (result: { getErrorString(): string }): { error: string } => ({ error: String(result.getErrorString()) });

    const packageQuery = innovator.newItem("PackageDefinition", "get");
    packageQuery.setAttribute("select", "id,name");
    packageQuery.setProperty("name", packageName);
    const packages = packageQuery.apply();
    if (packages.isError()) return fail(packages);
    const packageId = String(packages.getItemByIndex(0).getID());

    const groupQuery = innovator.newItem("PackageGroup", "get");
    groupQuery.setAttribute("select", "id,name");
    groupQuery.setProperty("source_id", packageId);
    groupQuery.setProperty("name", itemType);
    const groups = groupQuery.apply();
    let groupId: string;
    if (!groups.isError() && Number(groups.getItemCount()) > 0) {
      groupId = String(groups.getItemByIndex(0).getID());
    } else {
      const created = innovator.newItem("PackageGroup", "add");
      created.setProperty("source_id", packageId);
      created.setProperty("name", itemType);
      const made = created.apply();
      if (made.isError()) return fail(made);
      groupId = String(made.getID());
    }

    const existing = innovator.newItem("PackageElement", "get");
    existing.setAttribute("select", "id");
    existing.setProperty("source_id", groupId);
    existing.setProperty("element_id", elementId);
    const there = existing.apply();
    if (!there.isError() && Number(there.getItemCount()) > 0) return { ok: true, already: true };

    const element = innovator.newItem("PackageElement", "add");
    element.setProperty("source_id", groupId);
    element.setProperty("element_type", itemType);
    element.setProperty("element_id", elementId);
    element.setProperty("name", itemName);
    const added = element.apply();
    if (added.isError()) return fail(added);
    return { ok: true, already: false };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Whether the selected Aras tab has finished opening: its document and every frame inside it report `complete`, and nothing in it is
 * showing an endless animation (Aras's loading spinner; the short fade-ins of a loaded page are not it). A tab that is still loading
 * is greyed out and its item may be half there.
 */
export function isSelectedTabLoaded(): boolean {
  // biome-ignore lint/suspicious/noExplicitAny: the page's window has no declarations.
  const page: any = window;
  const selected: unknown = page.arasTabs?.selectedTab;
  if (typeof selected !== "string" || selected === "") return false;
  const frame = document.getElementById(selected) as HTMLIFrameElement | null;
  if (frame?.contentWindow === null || frame === null) return false;
  const settled = (win: Window, depth: number): boolean => {
    try {
      const doc = win.document;
      if (doc.readyState !== "complete") return false;
      for (const animation of doc.getAnimations()) {
        const target = (animation.effect as KeyframeEffect | null)?.target ?? null;
        if (animation.playState === "running" && animation.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY && target !== null && target.getClientRects().length > 0) {
          return false;
        }
      }
      if (depth >= 3) return true;
      for (const inner of Array.from(doc.querySelectorAll("iframe, frame"))) {
        const innerWindow = (inner as HTMLIFrameElement).contentWindow;
        if (innerWindow !== null && !settled(innerWindow, depth + 1)) return false;
      }
      return true;
    } catch {
      return true; // a frame that cannot be read cannot be waited for
    }
  };
  return settled(frame.contentWindow as Window, 0);
}
