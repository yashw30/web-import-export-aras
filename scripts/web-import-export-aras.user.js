// ==UserScript==
// @name         Aras - Web Import Export (Main)
// @namespace    power-tools
// @match        *://*/*Client/*
// @noframes
// @grant        none
// @version      1.3
// @author       Yash Warunkshe
// @description  Export and import Aras packages straight from the Aras page you are signed in to. No URL, database or password to type.
// @key          Ctrl+Shift+P — open/close the Import/Export drawer
// @usage        Press Ctrl+Shift+P on any Aras page (or click the blue tab on the right edge) to open the drawer. It connects by itself.
// @usage        Export: tick whole packages, or open a package to pick an item type or single items. Save as a zip (Downloads) or to a folder. The export name box sets the zip or folder name.
// @usage        Add from an open item: with the drawer open, each tab you select offers "Add to export" (or "Add to package…" if no package holds the item). Selections accumulate.
// @usage        Import: select the .mf manifest (or a zip / folder), tick the packages, optionally merge, then Import selected packages.
// @usage        Errors show as a card with the real cause on one line; the full server text is one click away.
// @badge        Recommended
// @group        Packages
// @groupOrder   2
// @order        1
// ==/UserScript==

// Installing this once is enough: the tool itself is fetched from the repo each time an Aras page opens.
// Only the top window of a page starts it (Aras's tabs, grids and forms are frames, and a second copy there would add a second button).
// It asks GitHub for the newest commit and fetches the tool as it is at that commit, so the version shown at the bottom of the tool is
// exactly the code that is running (and the cache cannot serve an older copy). If GitHub's API cannot be reached it falls back to `main`.
const REPO = "yashw30/web-import-export-aras";
setTimeout(() => {
	if (window.top !== window || !window.aras) return;
	fetch(`https://api.github.com/repos/${REPO}/commits/main`, { headers: { Accept: "application/vnd.github.sha" } })
		.then((response) => (response.ok ? response.text() : ""))
		.catch(() => "")
		.then((sha) => {
			const commit = /^[0-9a-f]{40}$/.test(sha.trim()) ? sha.trim() : "";
			window.__wieaBuild = { commit: commit ? commit.slice(0, 7) : "main (unpinned)" };
			return fetch(`https://raw.githubusercontent.com/${REPO}/${commit || "main"}/output/compiled.js`, { cache: "no-cache" });
		})
		.then((response) => response.text())
		// indirect eval keeps the code in the page, where the Aras client (`window.aras`) lives
		.then((source) => (0, eval)(source))
		.catch((error) => console.log(error));
}, 1000);
