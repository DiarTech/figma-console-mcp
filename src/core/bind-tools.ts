/**
 * figma_bind: bind layers to variables and styles by NAME in one call.
 *
 * Hand-written scripts kept fetching every local variable to build a
 * name → variable map, then failed on lookups and on the sync setters that
 * documentAccess: dynamic-page refuses. This resolves every name first
 * (nothing changes if one is missing or ambiguous), then applies with the
 * async API, yielding to Figma as it goes.
 *
 * Variables: "brand/navy", or "Collection/brand/navy" when the same name
 * exists in two collections. Styles: their full name, e.g. "Heading/H1".
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";
import { createChildLogger } from "./logger.js";

const logger = createChildLogger({ component: "bind-tools" });

const NAME = z.string().min(1).max(300);

const BINDING = z.object({
	nodeIds: z.array(z.string().min(1).max(500)).min(1).max(1000),
	fill: NAME.optional().describe("Color variable for every solid fill (adds one if the layer has no fill)."),
	stroke: NAME.optional().describe("Color variable for every solid stroke (adds one if none)."),
	fillStyle: NAME.optional(),
	strokeStyle: NAME.optional(),
	textStyle: NAME.optional().describe("Text style (text layers only); fonts are loaded first."),
	effectStyle: NAME.optional(),
	gap: NAME.optional().describe("Number variable for auto-layout item spacing."),
	padding: NAME.optional().describe("Number variable for all four paddings."),
	paddingX: NAME.optional(),
	paddingY: NAME.optional(),
	radius: NAME.optional().describe("Number variable for all four corner radii."),
	width: NAME.optional(),
	height: NAME.optional(),
	opacity: NAME.optional(),
	strokeWeight: NAME.optional(),
	unbind: z
		.array(z.enum(["fill", "stroke", "gap", "padding", "radius", "width", "height", "opacity", "strokeWeight"]))
		.optional()
		.describe("Remove these variable bindings (keeps the current values)."),
});

export const BIND_SCHEMA = z.object({
	bindings: z.array(BINDING).min(1).max(200).describe("Each entry applies its fields to its nodeIds. Find ids with figma_query."),
	dryRun: z.boolean().optional().describe("Resolve every name and check every layer without changing anything."),
	fileKey: z.string().optional(),
});

export type BindArgs = z.infer<typeof BIND_SCHEMA>;

export function buildBindCode(args: BindArgs): string {
	const params = { bindings: args.bindings, dryRun: args.dryRun ?? false };
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
const collections = await figma.variables.getLocalVariableCollectionsAsync();
const collName = new Map(collections.map((c) => [c.id, c.name]));
const vars = await figma.variables.getLocalVariablesAsync();
const byName = new Map();
for (const v of vars) {
	for (const key of [v.name, (collName.get(v.variableCollectionId) || "") + "/" + v.name]) {
		const list = byName.get(key) || [];
		list.push(v);
		byName.set(key, list);
	}
}
const styleLists = {
	paint: await figma.getLocalPaintStylesAsync(),
	text: await figma.getLocalTextStylesAsync(),
	effect: await figma.getLocalEffectStylesAsync(),
};
const errors = [];
function variable(name, type, where) {
	const list = byName.get(name) || [];
	if (list.length === 0) { errors.push(where + ": no variable named '" + name + "'"); return null; }
	if (list.length > 1) { errors.push(where + ": '" + name + "' is in several collections (" + list.map((v) => collName.get(v.variableCollectionId)).join(", ") + "); write 'Collection/" + name + "'"); return null; }
	if (type && list[0].resolvedType !== type) { errors.push(where + ": '" + name + "' is a " + list[0].resolvedType + " variable, " + type + " needed"); return null; }
	return list[0];
}
function style(name, kind, where) {
	const s = styleLists[kind].filter((x) => x.name === name);
	if (s.length === 0) { errors.push(where + ": no " + kind + " style named '" + name + "'"); return null; }
	if (s.length > 1) { errors.push(where + ": " + s.length + " " + kind + " styles are named '" + name + "'"); return null; }
	return s[0];
}

const COLOR = ["fill", "stroke"];
const NUM = { gap: ["itemSpacing"], padding: ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"], paddingX: ["paddingLeft", "paddingRight"], paddingY: ["paddingTop", "paddingBottom"], radius: ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"], width: ["width"], height: ["height"], opacity: ["opacity"], strokeWeight: ["strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight"] };
const plans = [];
for (let i = 0; i < P.bindings.length; i++) {
	const b = P.bindings[i];
	const where = "bindings[" + i + "]";
	const plan = { b, nodes: [], vars: {}, styles: {} };
	for (const k of COLOR) if (b[k]) plan.vars[k] = variable(b[k], "COLOR", where + "." + k);
	for (const k in NUM) if (b[k]) plan.vars[k] = variable(b[k], "FLOAT", where + "." + k);
	if (b.fillStyle) plan.styles.fillStyle = style(b.fillStyle, "paint", where + ".fillStyle");
	if (b.strokeStyle) plan.styles.strokeStyle = style(b.strokeStyle, "paint", where + ".strokeStyle");
	if (b.textStyle) plan.styles.textStyle = style(b.textStyle, "text", where + ".textStyle");
	if (b.effectStyle) plan.styles.effectStyle = style(b.effectStyle, "effect", where + ".effectStyle");
	for (const id of b.nodeIds) {
		const n = await figma.getNodeByIdAsync(id);
		if (!n) { errors.push(where + ": no layer " + id); continue; }
		if (b.textStyle && n.type !== "TEXT") { errors.push(where + ": textStyle on " + n.type + " '" + n.name + "'"); continue; }
		if ((b.gap || b.padding || b.paddingX || b.paddingY) && !("layoutMode" in n && n.layoutMode !== "NONE")) { errors.push(where + ": gap/padding on '" + n.name + "', which has no auto layout"); continue; }
		plan.nodes.push(n);
	}
	plans.push(plan);
}
if (errors.length) return { error: "Nothing was changed. Fix these and call again:\\n" + errors.slice(0, 60).join("\\n") + (errors.length > 60 ? "\\n…and " + (errors.length - 60) + " more" : "") };
const layers = plans.reduce((a, p) => a + p.nodes.length, 0);
if (P.dryRun) return { dryRun: true, layers, bindings: plans.length };

function bindPaints(paints, v) {
	const list = paints && paints !== figma.mixed && paints.length ? paints.slice() : [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
	let any = false;
	const out = list.map((p) => { if (p.type !== "SOLID") return p; any = true; return figma.variables.setBoundVariableForPaint(p, "color", v); });
	return any ? out : out.concat([figma.variables.setBoundVariableForPaint({ type: "SOLID", color: { r: 1, g: 1, b: 1 } }, "color", v)]);
}
function unbindPaints(paints) {
	if (!paints || paints === figma.mixed) return paints;
	return paints.map((p) => (p.type === "SOLID" && p.boundVariables && p.boundVariables.color ? figma.variables.setBoundVariableForPaint(p, "color", null) : p));
}

let ops = 0;
const failed = [];
for (const plan of plans) {
	const b = plan.b;
	for (const n of plan.nodes) {
		try {
			if (plan.vars.fill && "fills" in n) n.fills = bindPaints(n.fills, plan.vars.fill);
			if (plan.vars.stroke && "strokes" in n) n.strokes = bindPaints(n.strokes, plan.vars.stroke);
			for (const k in NUM) {
				const v = plan.vars[k];
				if (!v) continue;
				for (const field of NUM[k]) if (field in n) n.setBoundVariable(field, v);
			}
			if (plan.styles.fillStyle) await n.setFillStyleIdAsync(plan.styles.fillStyle.id);
			if (plan.styles.strokeStyle) await n.setStrokeStyleIdAsync(plan.styles.strokeStyle.id);
			if (plan.styles.effectStyle) await n.setEffectStyleIdAsync(plan.styles.effectStyle.id);
			if (plan.styles.textStyle) {
				const f = plan.styles.textStyle.fontName;
				await figma.loadFontAsync({ family: f.family, style: f.style });
				if (n.characters.length) for (const seg of n.getStyledTextSegments(["fontName"])) await figma.loadFontAsync({ family: seg.fontName.family, style: seg.fontName.style });
				await n.setTextStyleIdAsync(plan.styles.textStyle.id);
			}
			for (const k of b.unbind || []) {
				if (k === "fill" && "fills" in n) n.fills = unbindPaints(n.fills);
				else if (k === "stroke" && "strokes" in n) n.strokes = unbindPaints(n.strokes);
				else if (NUM[k]) for (const field of NUM[k]) if (field in n) n.setBoundVariable(field, null);
			}
			ops++;
		} catch (e) {
			if (failed.length < 50) failed.push({ id: n.id, name: n.name, error: e && e.message ? e.message : String(e) });
		}
		if (ops % 100 === 0) await new Promise((r) => setTimeout(r, 0));
	}
}
return { layers: ops, ...(failed.length ? { failed } : {}) };
`;
}

export function registerBindTool(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_bind",
		{
			description:
				"Bind layers to variables and styles by name in one call: fill/stroke color variables, fill/stroke/text/effect styles, and number variables for gap, padding, radius, width, height, opacity, stroke weight; or unbind. Names are resolved first ('brand/navy', or 'Collection/brand/navy' if ambiguous) and nothing changes if any is missing. Uses the async setters dynamic-page files need. Get ids from figma_query.",
			inputSchema: BIND_SCHEMA,
		},
		async (args: BindArgs) => {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true });
			try {
				const connector = await getDesktopConnector();
				const res = await connector.executeCodeViaUI(buildBindCode(args), 120_000, args.fileKey);
				const raw = res && typeof res === "object" && "result" in res ? res.result : res;
				if (!raw || raw.error) return fail(raw?.error ?? res?.error ?? "The plugin didn't return a result.");
				return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...raw }) }] };
			} catch (err) {
				logger.error({ err }, "figma_bind failed");
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	);
}
