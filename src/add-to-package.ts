import { type OpenItem, addItemToPackage, createPackage, listPackages } from "./page-bridge.js";

/**
 * "Add this item to a package": a small form (a searchable package list that stays inside the drawer, Add and Cancel, and a way to
 * create a new package) used both by the suggestion that appears when a tab with an unpackaged item opens, and by the drawer's
 * open-item box.
 */

export const ADD_CSS = `
.atp { display: grid; gap: 6px; }
.atp label { word-break: break-word; }
.atp input { width: 100%; box-sizing: border-box; font: inherit; padding: 5px 8px; border: 1px solid var(--border, #888); border-radius: 6px; background: transparent; color: inherit; }
.atp .atp-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.atp button { font: inherit; padding: 5px 12px; border: 1px solid var(--border, #888); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
.atp button.primary { background: #1a5fb4; border-color: #1a5fb4; color: #fff; }
.atp button:disabled { opacity: 0.5; cursor: default; }
.atp .atp-msg { font-size: 12px; word-break: break-word; }
.atp .atp-msg.bad { color: #c01c28; }
.atp .atp-list { max-height: 170px; overflow-y: auto; border: 1px solid var(--border, #888); border-radius: 6px; }
.atp .atp-list[hidden] { display: none; }
.atp .atp-row { padding: 4px 8px; cursor: pointer; font-size: 12px; word-break: break-all; }
.atp .atp-row:hover { background: rgba(26, 95, 180, 0.35); }
.atp .atp-row.new { font-weight: 600; }
.atp .atp-empty { padding: 4px 8px; font-size: 12px; opacity: 0.7; }
`;

const LAST_KEY = "web-import-export-aras:last-package";
const MAX_ROWS = 200;

/** Renders the form into `container`. `done` gets the package the item was added to, or `undefined` when cancelled. */
export function addToPackageFlow(container: HTMLElement, item: OpenItem, done: (addedTo: string | undefined) => void): void {
  const wrap = document.createElement("div");
  wrap.className = "atp";

  const label = document.createElement("label");
  const input = document.createElement("input");
  input.autocomplete = "off";
  const list = document.createElement("div");
  list.className = "atp-list";
  list.hidden = true;

  const actions = document.createElement("div");
  actions.className = "atp-actions";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "primary";
  add.disabled = true;
  const toggle = document.createElement("button");
  toggle.type = "button";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  actions.append(add, toggle, cancel);
  const message = document.createElement("div");
  message.className = "atp-msg";
  wrap.append(label, input, list, actions, message);
  container.replaceChildren(wrap);

  const answer = listPackages();
  const names = answer !== null && "names" in answer ? answer.names : [];
  if (answer === null || "error" in answer) {
    message.className = "atp-msg bad";
    message.textContent = `Could not read the packages${answer !== null && "error" in answer ? `: ${answer.error}` : "."}`;
  }
  const lower = new Set(names.map((name) => name.toLowerCase()));

  /** false: pick an existing package. true: type the name of a package to create. */
  let creating = false;

  const refresh = (): void => {
    const text = input.value.trim();
    add.textContent = creating ? "Create and add" : "Add";
    toggle.textContent = creating ? "Pick existing" : "New package…";
    label.textContent = creating
      ? `Add ${item.type} "${item.name}" to a new package:`
      : `Add ${item.type} "${item.name}" to package:`;
    input.placeholder = creating ? "Name of the new package" : "Type to search packages";
    add.disabled = creating ? text === "" || lower.has(text.toLowerCase()) : !names.includes(text);
    if (creating && text !== "" && lower.has(text.toLowerCase())) {
      message.className = "atp-msg bad";
      message.textContent = "A package with this name already exists.";
    } else if (message.textContent === "A package with this name already exists.") {
      message.textContent = "";
      message.className = "atp-msg";
    }
  };

  const renderList = (): void => {
    list.replaceChildren();
    if (creating) {
      list.hidden = true;
      return;
    }
    const text = input.value.trim().toLowerCase();
    const matches = names.filter((name) => name.toLowerCase().includes(text));
    for (const name of matches.slice(0, MAX_ROWS)) {
      const row = document.createElement("div");
      row.className = "atp-row";
      row.textContent = name;
      // mousedown, so the pick happens before the input loses focus
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        input.value = name;
        list.hidden = true;
        refresh();
      });
      list.append(row);
    }
    if (matches.length > MAX_ROWS) {
      const more = document.createElement("div");
      more.className = "atp-empty";
      more.textContent = `${matches.length - MAX_ROWS} more: type to narrow the list.`;
      list.append(more);
    }
    if (matches.length === 0) {
      const none = document.createElement("div");
      none.className = "atp-empty";
      none.textContent = names.length === 0 ? "No packages." : "No package matches. Use New package… to create one.";
      list.append(none);
    }
    list.hidden = false;
  };

  try {
    const last = localStorage.getItem(LAST_KEY);
    if (last !== null && names.includes(last)) input.value = last;
  } catch {
    // remembering the last package is a convenience only
  }
  refresh();
  input.addEventListener("input", () => {
    refresh();
    renderList();
  });
  input.addEventListener("focus", renderList);
  input.addEventListener("blur", () => {
    list.hidden = true;
  });
  input.focus();

  toggle.addEventListener("click", () => {
    creating = !creating;
    input.value = creating ? "" : (() => {
      try {
        const last = localStorage.getItem(LAST_KEY);
        return last !== null && names.includes(last) ? last : "";
      } catch {
        return "";
      }
    })();
    refresh();
    renderList();
    input.focus();
  });

  cancel.addEventListener("click", () => done(undefined));
  add.addEventListener("click", () => {
    const target = input.value.trim();
    const makeIt = creating;
    add.disabled = true;
    cancel.disabled = true;
    toggle.disabled = true;
    input.disabled = true;
    list.hidden = true;
    message.className = "atp-msg";
    message.textContent = makeIt ? "Creating the package and adding…" : "Adding…";
    // let the browser paint the message before the (synchronous) client calls
    setTimeout(() => {
      const unlock = (): void => {
        cancel.disabled = false;
        toggle.disabled = false;
        input.disabled = false;
        refresh();
      };
      const fail = (text: string): void => {
        message.className = "atp-msg bad";
        message.textContent = text.length > 300 ? `${text.slice(0, 150)} … ${text.slice(-150)}` : text;
        unlock();
      };
      if (makeIt) {
        const made = createPackage(target);
        if (made === null) return fail("No Aras client to ask.");
        if ("error" in made) return fail(made.error);
        names.push(target);
        lower.add(target.toLowerCase());
      }
      const result = addItemToPackage(target, item.type, item.configId, item.name);
      if (result === null || "error" in result) {
        fail(result === null ? "No Aras client to ask." : result.error);
        if (makeIt) {
          // the package exists now: carry on with picking it instead of creating it again
          creating = false;
          input.value = target;
          refresh();
        }
        return;
      }
      try {
        localStorage.setItem(LAST_KEY, target);
      } catch {
        // not saved
      }
      message.textContent = result.already ? `Already in ${target}.` : makeIt ? `Created ${target} and added.` : `Added to ${target}.`;
      setTimeout(() => done(target), 1200);
    }, 30);
  });
}
