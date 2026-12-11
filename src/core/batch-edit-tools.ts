/**
 * Batch edits that were hand-written figma_execute scripts again and again:
 *
 *   figma_rename_bulk       — rename layers by find/replace rules over a scope.
 *   figma_set_layout_batch  — set auto-layout, padding, gap, alignment and sizing
 *                             on many nodes in one call.
 *   figma_clone_frame       — copy a frame beside itself at another size and/or
 *                             with other variable modes (mobile, dark, RTL…).
 *
 * Each is one generated EXECUTE_CODE script (no Desktop Bridge change).
 * Layout and clone are all-or-nothing: everything is checked before anything
 * changes, and every problem is reported at once.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";
import { createChildLogger } from "./logger.js";
import { SCOPE_FIELDS, SCOPE_JS, scopeArgError, scopeParams } from "./scope-script.js";

const logger = createChildLogger({ component: "batch-edit-tools" });

type Connector = { executeCodeViaUI(code: string, timeoutMs: number, fileKey?: string): Promise<any> };

async function runScript(getDesktopConnector: () => Promise<Connector>, code: string, timeoutMs: number, fileKey: string | undefined, tool: string) {
	const fail = (error: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true });
	try {
		const connector = await getDesktopConnector();
		const res = await connector.executeCodeViaUI(code, timeoutMs, fileKey);
		const raw = res && typeof res === "object" && "result" in res ? res.result : res;
		if (!raw || raw.error) return fail(raw?.error ?? res?.error ?? "The plugin didn't return a result.");
		return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...raw }) }] };
	} catch (err) {
		logger.error({ err }, `${tool} failed`);
		return fail(err instanceof Error ? err.message : String(err));
	}
}

// --- figma_rename_bulk ---------------------------------------------------------------

export const RENAME_SCHEMA = z.object({
	rules: z
		.array(
			z.object({
				find: z.string().min(1).max(500).describe("Text (or regex with regex: true) to find in layer names."),
				replace: z.string().max(500).describe("Replacement. With regex, $1… refer to groups."),
			}),
		)
		.min(1)
		.max(100)
		.describe("Applied in order to each layer name."),
	regex: z.boolean().optional().describe("Treat find as a regular expression. Default false."),
	matchCase: z.boolean().optional().describe("Default true."),
	wholeName: z.boolean().optional().describe("Only rename when the whole name equals find (or the regex matches it fully). Default false."),
	types: z.array(z.string().max(40)).max(30).optional().describe("Only these node types, e.g. FRAME, TEXT, INSTANCE."),
	insideInstances: z.boolean().optional().describe("Also rename layers inside instances. Default false."),
	...SCOPE_FIELDS,
	dryRun: z.boolean().optional().describe("Report what would change without renaming."),
	sample: z.number().int().min(0).max(500).optional().describe("Renames to list in the result (default 30)."),
	fileKey: z.string().optional(),
});
export type RenameArgs = z.infer<typeof RENAME_SCHEMA>;

export function buildRenameCode(args: RenameArgs, budgetMs = 100_000): string {
	const params = {
		...scopeParams(args),
		rules: args.rules,
		regex: args.regex ?? false,
		matchCase: args.matchCase ?? true,
		wholeName: args.wholeName ?? false,
		types: args.types?.map((t) => t.toUpperCase()) ?? null,
		insideInstances: args.insideInstances ?? false,
		dryRun: args.dryRun ?? false,
		sample: args.sample ?? 30,
		budgetMs,
	};
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
${SCOPE_JS}
function esc(s) { return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&"); }
let rules;
try {
	rules = P.rules.map((r) => {
		let src = P.regex ? r.find : esc(r.find);
		if (P.wholeName) src = "^(?:" + src + ")$";
		return { re: new RegExp(src, P.matchCase ? "g" : "gi"), replace: P.regex ? r.replace : r.replace.replace(/\\$/g, "$$$$") };
	});
} catch (e) { return { error: "Invalid regular expression: " + (e && e.message ? e.message : String(e)) }; }
const typeSet = P.types ? new Set(P.types) : null;
let renamed = 0, failed = 0;
const sample = [], errors = [];
const { visited, truncated } = await walk((node) => {
	if (node.type === "PAGE") return;
	const inside = node.type === "INSTANCE" && !P.insideInstances ? "skip" : undefined;
	if (typeSet && !typeSet.has(node.type)) return inside;
	let name = node.name;
	for (const r of rules) { r.re.lastIndex = 0; name = name.replace(r.re, r.replace); }
	if (name === node.name) return inside;
	const from = node.name;
	if (!P.dryRun) {
		try { node.name = name; } catch (e) { failed++; if (errors.length < 10) errors.push({ id: node.id, error: e && e.message ? e.message : String(e) }); return inside; }
	}
	renamed++;
	if (sample.length < P.sample) sample.push({ id: node.id, from, to: name });
	return inside;
});
return { dryRun: P.dryRun, renamed, failed, nodesScanned: visited, truncated, sample, errors: errors.length ? errors : undefined };
`;
}

// --- figma_set_layout_batch ------------------------------------------------------------

const SIZING = z.enum(["FIXED", "HUG", "FILL"]);
const LAYOUT_ITEM = z.object({
	nodeIds: z.array(z.string().max(200)).min(1).max(500),
	mode: z.enum(["HORIZONTAL", "VERTICAL", "NONE"]).optional().describe("Auto-layout direction; NONE removes auto-layout."),
	wrap: z.boolean().optional().describe("Horizontal auto-layout wraps."),
	gap: z.number().min(-1000).max(10000).optional().describe("itemSpacing."),
	counterGap: z.number().min(0).max(10000).optional().describe("Gap between wrapped rows."),
	padding: z
		.union([z.number().min(0).max(10000), z.array(z.number().min(0).max(10000)).length(4)])
		.optional()
		.describe("All sides, or [top, right, bottom, left]."),
	paddingX: z.number().min(0).max(10000).optional(),
	paddingY: z.number().min(0).max(10000).optional(),
	align: z.enum(["MIN", "CENTER", "MAX", "SPACE_BETWEEN"]).optional().describe("primaryAxisAlignItems."),
	counterAlign: z.enum(["MIN", "CENTER", "MAX", "BASELINE"]).optional().describe("counterAxisAlignItems."),
	sizingH: SIZING.optional().describe("layoutSizingHorizontal. FILL needs an auto-layout parent; HUG needs auto-layout (or text)."),
	sizingV: SIZING.optional(),
	width: z.number().min(0.01).max(100000).optional(),
	height: z.number().min(0.01).max(100000).optional(),
	minWidth: z.number().min(0).max(100000).nullable().optional(),
	maxWidth: z.number().min(0).max(100000).nullable().optional(),
	clip: z.boolean().optional().describe("clipsContent."),
	absolute: z.boolean().optional().describe("layoutPositioning ABSOLUTE (true) or AUTO (false) inside an auto-layout parent."),
	reverseZ: z.boolean().optional().describe("itemReverseZIndex (first item on top)."),
	strokesIncluded: z.boolean().optional().describe("strokesIncludedInLayout."),
});

export const LAYOUT_SCHEMA = z.object({
	items: z.array(LAYOUT_ITEM).min(1).max(200).describe("Each item applies its settings to every node in nodeIds, in this order: mode, wrap, gaps, padding, alignment, size, sizing, the rest."),
	dryRun: z.boolean().optional().describe("Only check: report problems and what would change."),
	fileKey: z.string().optional(),
});
export type LayoutArgs = z.infer<typeof LAYOUT_SCHEMA>;

export function buildLayoutCode(args: LayoutArgs): string {
	const params = { items: args.items, dryRun: args.dryRun ?? false };
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
const problems = [];
const plan = [];
const CONTAINERS = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE"]);
for (let i = 0; i < P.items.length; i++) {
	const it = P.items[i];
	for (const id of it.nodeIds) {
		const node = await figma.getNodeByIdAsync(id);
		const where = "items[" + i + "] " + id;
		if (!node) { problems.push(where + ": not found"); continue; }
		const page = (() => { let n = node; while (n && n.type !== "PAGE") n = n.parent; return n; })();
		if (page && page.loadAsync) await page.loadAsync();
		const willBeAuto = it.mode ? it.mode !== "NONE" : ("layoutMode" in node && node.layoutMode !== "NONE");
		const needsContainer = it.mode || it.wrap !== undefined || it.gap !== undefined || it.counterGap !== undefined || it.padding !== undefined || it.paddingX !== undefined || it.paddingY !== undefined || it.align || it.counterAlign || it.clip !== undefined || it.reverseZ !== undefined || it.strokesIncluded !== undefined;
		if (needsContainer && !CONTAINERS.has(node.type)) { problems.push(where + " (" + node.name + "): a " + node.type + " can't have auto-layout settings"); continue; }
		if ((it.gap !== undefined || it.padding !== undefined || it.paddingX !== undefined || it.paddingY !== undefined || it.align || it.counterAlign || it.wrap !== undefined) && !willBeAuto) problems.push(where + " (" + node.name + "): gap/padding/alignment need auto-layout; add mode");
		if (it.wrap && (it.mode || node.layoutMode) !== "HORIZONTAL") problems.push(where + " (" + node.name + "): wrap needs mode HORIZONTAL");
		const parentAuto = node.parent && "layoutMode" in node.parent && node.parent.layoutMode !== "NONE";
		for (const axis of ["sizingH", "sizingV"]) {
			const v = it[axis];
			if (v === "FILL" && !parentAuto) problems.push(where + " (" + node.name + "): " + axis + " FILL needs an auto-layout parent");
			if (v === "HUG" && !willBeAuto && node.type !== "TEXT") problems.push(where + " (" + node.name + "): " + axis + " HUG needs auto-layout on the node");
		}
		if (it.absolute !== undefined && !parentAuto) problems.push(where + " (" + node.name + "): absolute needs an auto-layout parent");
		if (instanceSublayer(node) && (it.mode || it.width !== undefined || it.height !== undefined)) problems.push(where + " (" + node.name + "): inside an instance; change the main component instead");
		plan.push({ node, it });
	}
}
function instanceSublayer(node) { for (let n = node.parent; n && n.type !== "PAGE"; n = n.parent) if (n.type === "INSTANCE") return true; return false; }
if (problems.length) return { error: "Nothing was changed. Fix these and call again:\\n- " + problems.slice(0, 40).join("\\n- ") + (problems.length > 40 ? "\\n…and " + (problems.length - 40) + " more" : "") };
if (P.dryRun) return { dryRun: true, nodes: plan.length, problems: [] };
let changed = 0;
const failed = [];
for (const { node, it } of plan) {
	try {
		if (it.mode) node.layoutMode = it.mode;
		if (it.wrap !== undefined) node.layoutWrap = it.wrap ? "WRAP" : "NO_WRAP";
		if (it.gap !== undefined) node.itemSpacing = it.gap;
		if (it.counterGap !== undefined) node.counterAxisSpacing = it.counterGap;
		if (it.padding !== undefined) {
			const p = Array.isArray(it.padding) ? it.padding : [it.padding, it.padding, it.padding, it.padding];
			node.paddingTop = p[0]; node.paddingRight = p[1]; node.paddingBottom = p[2]; node.paddingLeft = p[3];
		}
		if (it.paddingX !== undefined) { node.paddingLeft = it.paddingX; node.paddingRight = it.paddingX; }
		if (it.paddingY !== undefined) { node.paddingTop = it.paddingY; node.paddingBottom = it.paddingY; }
		if (it.align) node.primaryAxisAlignItems = it.align;
		if (it.counterAlign) node.counterAxisAlignItems = it.counterAlign;
		if (it.width !== undefined || it.height !== undefined) node.resize(it.width !== undefined ? it.width : node.width, it.height !== undefined ? it.height : node.height);
		if (it.sizingH) node.layoutSizingHorizontal = it.sizingH;
		if (it.sizingV) node.layoutSizingVertical = it.sizingV;
		if (it.minWidth !== undefined) node.minWidth = it.minWidth;
		if (it.maxWidth !== undefined) node.maxWidth = it.maxWidth;
		if (it.clip !== undefined) node.clipsContent = it.clip;
		if (it.absolute !== undefined) node.layoutPositioning = it.absolute ? "ABSOLUTE" : "AUTO";
		if (it.reverseZ !== undefined) node.itemReverseZIndex = it.reverseZ;
		if (it.strokesIncluded !== undefined) node.strokesIncludedInLayout = it.strokesIncluded;
		changed++;
	} catch (e) { failed.push({ id: node.id, name: node.name, error: e && e.message ? e.message : String(e) }); }
}
return { changed, failed: failed.length ? failed : undefined };
`;
}

// --- figma_clone_frame -------------------------------------------------------------------

export const CLONE_SCHEMA = z.object({
	nodeId: z.string().max(200).describe("The frame (or component, section, instance) to copy."),
	copies: z
		.array(
			z.object({
				name: z.string().max(300).optional().describe("Default: original name + ' / ' + width or mode names."),
				width: z.number().min(1).max(100000).optional().describe("New width. Auto-layout children set to FILL follow it."),
				height: z.number().min(1).max(100000).optional().describe("New height. Leave out to keep it (or hug, if the frame hugs)."),
				modes: z
					.record(z.string().max(200), z.string().max(200))
					.optional()
					.describe('Variable modes to set on the copy: { "Collection name": "Mode name" }, e.g. { "Theme": "Dark", "Direction": "RTL" }.'),
				x: z.number().optional(),
				y: z.number().optional(),
			}),
		)
		.min(1)
		.max(20),
	placement: z.enum(["right", "below"]).optional().describe("Where copies go when x/y aren't given. Default right."),
	gap: z.number().min(0).max(10000).optional().describe("Space between the original and each copy. Default 80."),
	dryRun: z.boolean().optional(),
	fileKey: z.string().optional(),
});
export type CloneArgs = z.infer<typeof CLONE_SCHEMA>;

export function buildCloneCode(args: CloneArgs): string {
	const params = { nodeId: args.nodeId, copies: args.copies, placement: args.placement ?? "right", gap: args.gap ?? 80, dryRun: args.dryRun ?? false };
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
const src = await figma.getNodeByIdAsync(P.nodeId);
if (!src) return { error: "Node " + P.nodeId + " not found." };
if (!("clone" in src) || src.type === "PAGE" || src.type === "DOCUMENT") return { error: src.name + " (" + src.type + ") can't be cloned." };
const collections = await figma.variables.getLocalVariableCollectionsAsync();
const problems = [];
const resolved = P.copies.map((c, i) => {
	const modes = [];
	for (const [colName, modeName] of Object.entries(c.modes || {})) {
		const col = collections.find((k) => k.name === colName || k.id === colName);
		if (!col) { problems.push("copies[" + i + "]: collection '" + colName + "' not found (local: " + collections.map((k) => k.name).join(", ") + ")"); continue; }
		const mode = col.modes.find((m) => m.name === modeName || m.modeId === modeName);
		if (!mode) { problems.push("copies[" + i + "]: mode '" + modeName + "' not in " + col.name + " (" + col.modes.map((m) => m.name).join(", ") + ")"); continue; }
		modes.push({ col, mode });
	}
	if ((c.width !== undefined || c.height !== undefined) && !("resize" in src)) problems.push("copies[" + i + "]: " + src.type + " can't be resized");
	return { c, modes };
});
if (problems.length) return { error: "Nothing was changed. Fix these and call again:\\n- " + problems.join("\\n- ") };
if (P.dryRun) return { dryRun: true, copies: resolved.length };
const parent = src.parent;
const created = [];
let cursorX = src.x + src.width + P.gap, cursorY = src.y + src.height + P.gap;
for (const { c, modes } of resolved) {
	const copy = src.clone();
	if (parent && copy.parent !== parent) parent.appendChild(copy);
	if (c.width !== undefined || c.height !== undefined) {
		const hugsV = "layoutSizingVertical" in copy && copy.layoutSizingVertical === "HUG";
		copy.resize(c.width !== undefined ? c.width : copy.width, c.height !== undefined ? c.height : copy.height);
		if (hugsV && c.height === undefined) copy.layoutSizingVertical = "HUG";
	}
	for (const { col, mode } of modes) copy.setExplicitVariableModeForCollection(col, mode.modeId);
	const label = [c.width !== undefined ? String(c.width) : null].concat(modes.map((m) => m.mode.name)).filter(Boolean).join(" · ");
	copy.name = c.name || (label ? src.name + " / " + label : src.name + " copy");
	if (c.x !== undefined || c.y !== undefined) { copy.x = c.x !== undefined ? c.x : src.x; copy.y = c.y !== undefined ? c.y : src.y; }
	else if (P.placement === "below") { copy.x = src.x; copy.y = cursorY; cursorY += copy.height + P.gap; }
	else { copy.x = cursorX; copy.y = src.y; cursorX += copy.width + P.gap; }
	created.push({ id: copy.id, name: copy.name, x: Math.round(copy.x), y: Math.round(copy.y), w: Math.round(copy.width), h: Math.round(copy.height) });
}
return { created };
`;
}

export function registerBatchEditTools(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_rename_bulk",
		{
			description:
				"Rename many layers in one call with find/replace rules (plain or regex, $1 groups) over the selection, a page, pages, the file or given nodes; filter by node type. Skips the inside of instances unless insideInstances. dryRun shows the renames first. Doesn't freeze Figma.",
			inputSchema: RENAME_SCHEMA,
		},
		async (args: RenameArgs) => {
			const scopeError = scopeArgError(args);
			if (scopeError) return { content: [{ type: "text" as const, text: JSON.stringify({ error: scopeError }) }], isError: true };
			return runScript(getDesktopConnector, buildRenameCode(args), 130_000, args.fileKey, "figma_rename_bulk");
		},
	);
	server.registerTool(
		"figma_set_layout_batch",
		{
			description:
				"Set auto-layout on many nodes in one call: direction, wrap, gap, padding, alignment, size, sizing (FIXED/HUG/FILL), min/max width, clip, absolute position. Everything is checked first (FILL needs an auto-layout parent, gap needs auto-layout, instance sublayers…); if anything is wrong nothing changes and every problem is listed.",
			inputSchema: LAYOUT_SCHEMA,
		},
		async (args: LayoutArgs) => runScript(getDesktopConnector, buildLayoutCode(args), 60_000, args.fileKey, "figma_set_layout_batch"),
	);
	server.registerTool(
		"figma_clone_frame",
		{
			description:
				"Copy a frame beside itself, once per copy, at another width/height and/or with other variable modes (e.g. a 390px mobile copy, a Dark copy, an RTL copy). Copies are placed in a row to the right (or below) with a gap and named after what changed. Collections and modes are checked first.",
			inputSchema: CLONE_SCHEMA,
		},
		async (args: CloneArgs) => runScript(getDesktopConnector, buildCloneCode(args), 60_000, args.fileKey, "figma_clone_frame"),
	);
}
