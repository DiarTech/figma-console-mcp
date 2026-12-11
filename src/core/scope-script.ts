/**
 * Shared pieces for tools that walk part of a file in one generated script
 * (figma_replace_text, figma_query, figma_run_job).
 *
 * SCOPE_JS expects a params object P with scope, pageIds, nodeIds, budgetMs and
 * defines:
 *   roots          — [{ page, node }] to walk
 *   pageOf(node)   — the page a node is on
 *   walk(visit)    — depth-first over roots, one page at a time (page.loadAsync,
 *                    never loadAllPagesAsync), yielding to Figma every 200 nodes
 *                    and stopping at P.budgetMs. visit(node) may return "skip"
 *                    to leave a node's children out. Returns { visited, truncated }.
 * If the scope can't be resolved, the script returns { error } before any work.
 */

import { z } from "zod";

export const SCOPE_FIELDS = {
	scope: z
		.enum(["selection", "page", "pages", "file", "nodes"])
		.optional()
		.describe("selection: the selected layers and everything inside them; page (default): the current page; pages: pageIds; file: every page; nodes: nodeIds and everything inside them."),
	pageIds: z.array(z.string().max(500)).max(500).optional().describe("With scope pages (ids or names)."),
	nodeIds: z.array(z.string().max(500)).max(1000).optional().describe("With scope nodes."),
};

export interface ScopeArgs {
	scope?: "selection" | "page" | "pages" | "file" | "nodes";
	pageIds?: string[];
	nodeIds?: string[];
}

export function scopeParams(a: ScopeArgs) {
	return { scope: a.scope ?? "page", pageIds: a.pageIds ?? [], nodeIds: a.nodeIds ?? [] };
}

export function scopeArgError(a: ScopeArgs): string | null {
	if (a.scope === "pages" && !a.pageIds?.length) return "scope pages needs pageIds.";
	if (a.scope === "nodes" && !a.nodeIds?.length) return "scope nodes needs nodeIds.";
	return null;
}

export const SCOPE_JS = `
function pageOf(node) {
	let n = node;
	while (n && n.type !== "PAGE") n = n.parent;
	return n;
}
const roots = [];
if (P.scope === "selection") {
	for (const n of figma.currentPage.selection) roots.push({ page: figma.currentPage, node: n });
	if (!roots.length) return { error: "Nothing is selected. Select layers, or use scope page/pages/file/nodes." };
} else if (P.scope === "nodes") {
	for (const id of P.nodeIds) {
		const n = await figma.getNodeByIdAsync(id);
		if (!n) return { error: "Node " + id + " not found." };
		roots.push({ page: pageOf(n), node: n });
	}
	if (!roots.length) return { error: "scope nodes needs nodeIds." };
} else if (P.scope === "pages") {
	for (const id of P.pageIds) {
		const pg = figma.root.children.find((p) => p.id === id || p.name === id);
		if (!pg) return { error: "Page " + id + " not found." };
		roots.push({ page: pg, node: pg });
	}
	if (!roots.length) return { error: "scope pages needs pageIds." };
} else if (P.scope === "file") {
	for (const pg of figma.root.children) roots.push({ page: pg, node: pg });
} else {
	roots.push({ page: figma.currentPage, node: figma.currentPage });
}
const __t0 = Date.now();
async function walk(visit) {
	let visited = 0, truncated = false;
	const loadedPages = new Set();
	outer:
	for (const root of roots) {
		if (root.page && !loadedPages.has(root.page.id)) {
			if (root.page.loadAsync) await root.page.loadAsync();
			loadedPages.add(root.page.id);
		}
		const stack = [root.node];
		while (stack.length) {
			const node = stack.pop();
			visited++;
			if (visited % 200 === 0) {
				await new Promise((r) => setTimeout(r, 0));
				if (Date.now() - __t0 > P.budgetMs) { truncated = true; break outer; }
			}
			const res = await visit(node);
			if (res === "stop") break outer;
			if (res !== "skip" && "children" in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
		}
	}
	return { visited, truncated };
}
`;
