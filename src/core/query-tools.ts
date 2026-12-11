/**
 * figma_query: find layers by name, text, type or component in one call and
 * get back ids with a compact summary, instead of writing a findAll script.
 *
 * One generated EXECUTE_CODE script (no Desktop Bridge change). It walks the
 * scope page by page and yields to Figma as it goes (./scope-script), skips
 * the inside of instances unless asked (reading instance sublayers is where
 * hand-written find callbacks crashed), and uses the async API that
 * documentAccess: dynamic-page requires (getMainComponentAsync).
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";
import { createChildLogger } from "./logger.js";
import { SCOPE_FIELDS, SCOPE_JS, scopeArgError, scopeParams } from "./scope-script.js";

const logger = createChildLogger({ component: "query-tools" });

const MATCH = z.enum(["exact", "contains", "regex"]);

export const QUERY_SCHEMA = z.object({
	name: z.string().max(500).optional().describe("Layer name to match (see nameMatch)."),
	nameMatch: MATCH.optional().describe("Default contains (case-insensitive unless regex)."),
	text: z.string().max(2000).optional().describe("Only text layers whose characters match (see textMatch)."),
	textMatch: MATCH.optional().describe("Default contains (case-insensitive unless regex)."),
	types: z
		.array(z.string().max(40))
		.max(30)
		.optional()
		.describe("Node types, e.g. FRAME, TEXT, INSTANCE, COMPONENT, COMPONENT_SET, SECTION, RECTANGLE, GROUP, VECTOR."),
	component: z.string().max(500).optional().describe("Only instances whose main component (or its component set) has this name."),
	topLevelOnly: z.boolean().optional().describe("Only the direct children of pages and sections (screens/frames). Default false."),
	visible: z.boolean().optional().describe("true: only visible layers; false: only hidden ones. Default: both."),
	insideInstances: z.boolean().optional().describe("Also look inside instances. Default false."),
	...SCOPE_FIELDS,
	limit: z.number().int().min(1).max(2000).optional().describe("Results to return (default 100). total always counts every match."),
	fields: z
		.array(z.enum(["box", "text", "component", "parent", "fills", "layout"]))
		.max(6)
		.optional()
		.describe("Extra fields per result. Always: id, name, type, page, frame (top-level frame). box: x,y,w,h. text: characters (first 200). component: main component name and variant properties. parent: parent id/name. fills: style/variable binding of the first fill. layout: auto-layout mode and sizing."),
	fileKey: z.string().optional().describe("Local Mode: run in this open file without changing the active file."),
});

export type QueryArgs = z.infer<typeof QUERY_SCHEMA>;

export function buildQueryCode(args: QueryArgs, budgetMs = 100_000): string {
	const params = {
		...scopeParams(args),
		name: args.name ?? null,
		nameMatch: args.nameMatch ?? "contains",
		text: args.text ?? null,
		textMatch: args.textMatch ?? "contains",
		types: args.types?.map((t) => t.toUpperCase()) ?? null,
		component: args.component ?? null,
		topLevelOnly: args.topLevelOnly ?? false,
		visible: args.visible ?? null,
		insideInstances: args.insideInstances ?? false,
		limit: args.limit ?? 100,
		fields: args.fields ?? [],
		budgetMs,
	};
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
${SCOPE_JS}
function matcher(pattern, mode) {
	if (pattern == null) return null;
	if (mode === "regex") { const re = new RegExp(pattern); return (s) => re.test(s); }
	if (mode === "exact") return (s) => s === pattern;
	const p = pattern.toLowerCase();
	return (s) => s.toLowerCase().indexOf(p) !== -1;
}
let nameOk, textOk;
try { nameOk = matcher(P.name, P.nameMatch); textOk = matcher(P.text, P.textMatch); }
catch (e) { return { error: "Invalid regular expression: " + (e && e.message ? e.message : String(e)) }; }
const typeSet = P.types ? new Set(P.types) : null;
const want = new Set(P.fields);

function topFrameOf(node) {
	let n = node;
	while (n && n.parent && n.parent.type !== "PAGE" && n.parent.type !== "SECTION") n = n.parent;
	return n && n.type !== "PAGE" ? n : null;
}
function isTopLevel(node) { return node.parent && (node.parent.type === "PAGE" || node.parent.type === "SECTION"); }
function isVisible(node) { for (let n = node; n && n.type !== "PAGE"; n = n.parent) if (n.visible === false) return false; return true; }

async function mainOf(node) {
	if (node.type !== "INSTANCE") return null;
	const m = await node.getMainComponentAsync();
	if (!m) return null;
	const set = m.parent && m.parent.type === "COMPONENT_SET" ? m.parent : null;
	return { main: m, set };
}

const results = [];
let total = 0;
const { visited, truncated } = await walk(async (node) => {
	if (node.type === "PAGE") return;
	if (P.topLevelOnly && !isTopLevel(node)) return "skip";
	// What to do with this node's children once it is handled.
	const inside = P.topLevelOnly ? (node.type === "SECTION" ? undefined : "skip") : node.type === "INSTANCE" && !P.insideInstances ? "skip" : undefined;
	if (typeSet && !typeSet.has(node.type)) return inside;
	if (nameOk && !nameOk(node.name)) return inside;
	if (textOk && !(node.type === "TEXT" && textOk(node.characters))) return inside;
	let comp = null;
	if (P.component) {
		comp = await mainOf(node);
		if (!comp || (comp.main.name !== P.component && !(comp.set && comp.set.name === P.component))) return inside;
	}
	if (P.visible !== null && isVisible(node) !== P.visible) return inside;
	total++;
	if (results.length >= P.limit) return inside;
	const pg = pageOf(node);
	const top = topFrameOf(node);
	const r = { id: node.id, name: node.name, type: node.type, page: pg ? pg.name : "", frame: top && top !== node ? top.name : null };
	if (want.has("box") && "x" in node) { r.x = Math.round(node.x); r.y = Math.round(node.y); r.w = Math.round(node.width); r.h = Math.round(node.height); }
	if (want.has("text") && node.type === "TEXT") r.text = node.characters.slice(0, 200);
	if (want.has("component") && node.type === "INSTANCE") {
		comp = comp || await mainOf(node);
		if (comp) { r.component = comp.set ? comp.set.name : comp.main.name; if (comp.set) r.variant = comp.main.name; }
	}
	if (want.has("parent") && node.parent) { r.parentId = node.parent.id; r.parentName = node.parent.name; }
	if (want.has("fills") && "fills" in node && node.fills !== figma.mixed && node.fills && node.fills.length) {
		const f = node.fills[0];
		r.fill = { type: f.type };
		if (f.type === "SOLID") r.fill.hex = "#" + [f.color.r, f.color.g, f.color.b].map((c) => Math.round(c * 255).toString(16).padStart(2, "0")).join("");
		if (f.boundVariables && f.boundVariables.color) { const v = await figma.variables.getVariableByIdAsync(f.boundVariables.color.id); r.fill.variable = v ? v.name : f.boundVariables.color.id; }
		if (node.fillStyleId && node.fillStyleId !== figma.mixed) { const s = await figma.getStyleByIdAsync(node.fillStyleId); r.fill.style = s ? s.name : node.fillStyleId; }
	}
	if (want.has("layout") && "layoutMode" in node) {
		r.layout = { mode: node.layoutMode };
		if ("layoutSizingHorizontal" in node) { r.layout.h = node.layoutSizingHorizontal; r.layout.v = node.layoutSizingVertical; }
		if (node.layoutMode !== "NONE") { r.layout.gap = node.itemSpacing; r.layout.padding = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft]; }
	}
	results.push(r);
	return inside;
});
return { total, returned: results.length, nodesScanned: visited, truncated, results };
`;
}

export function registerQueryTool(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_query",
		{
			description:
				"Find layers in one call instead of writing a findAll script: by name, text content, node type, component (instances of X), top-level frames, visibility; in the selection, a page, some pages, the file, or under given nodes. Returns ids with page and top-level frame, plus optional fields (box, text, component/variant, parent, fill binding, layout). Skips the inside of instances unless insideInstances. Doesn't freeze Figma; truncated: true means the time limit hit.",
			inputSchema: QUERY_SCHEMA,
		},
		async (args: QueryArgs) => {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true });
			const scopeError = scopeArgError(args);
			if (scopeError) return fail(scopeError);
			try {
				const connector = await getDesktopConnector();
				const res = await connector.executeCodeViaUI(buildQueryCode(args), 130_000, args.fileKey);
				const raw = res && typeof res === "object" && "result" in res ? res.result : res;
				if (!raw || raw.error) return fail(raw?.error ?? res?.error ?? "The plugin didn't return a result.");
				return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...raw }) }] };
			} catch (err) {
				logger.error({ err }, "figma_query failed");
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	);
}
