/**
 * Prototype wiring in one call.
 *
 *   figma_connect_prototype  — "this → that" links (reactions) and flow starting points
 *   figma_get_prototype      — the links and flows already on a page, compactly
 *
 * Both run one generated EXECUTE_CODE script, so the Desktop Bridge needs no
 * change. Layers are given by node id or by name; "Frame/Child" finds the child
 * named Child inside the top-level frame named Frame. An ambiguous name is an
 * error that lists the candidates, never a guess.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";
import { createChildLogger } from "./logger.js";

const logger = createChildLogger({ component: "prototype-tools" });

const REF = z.string().min(1).max(500);

const TRIGGERS = ["ON_CLICK", "ON_HOVER", "ON_PRESS", "ON_DRAG", "MOUSE_ENTER", "MOUSE_LEAVE", "MOUSE_DOWN", "MOUSE_UP", "AFTER_TIMEOUT"] as const;
const ACTIONS = ["NAVIGATE", "OVERLAY", "SWAP", "SCROLL_TO", "CHANGE_TO", "BACK", "CLOSE", "URL"] as const;
const TRANSITIONS = ["INSTANT", "DISSOLVE", "SMART_ANIMATE", "MOVE_IN", "MOVE_OUT", "PUSH", "SLIDE_IN", "SLIDE_OUT"] as const;
const EASINGS = ["LINEAR", "EASE_IN", "EASE_OUT", "EASE_IN_AND_OUT", "EASE_IN_BACK", "EASE_OUT_BACK", "EASE_IN_AND_OUT_BACK", "GENTLE", "QUICK", "BOUNCY", "SLOW"] as const;

export const CONNECT_PROTOTYPE_SCHEMA = z.object({
	links: z
		.array(
			z.object({
				from: REF.describe("The hotspot: node id, a name, or 'Frame/Child'."),
				to: REF.optional().describe("Destination: a top-level frame for NAVIGATE/OVERLAY/SWAP, any layer for SCROLL_TO, a variant for CHANGE_TO. Not used by BACK, CLOSE, URL."),
				trigger: z.enum(TRIGGERS).optional().describe("Default ON_CLICK."),
				timeoutMs: z.number().int().min(0).max(600_000).optional().describe("AFTER_TIMEOUT: wait this long. Default 800."),
				action: z.enum(ACTIONS).optional().describe("Default NAVIGATE."),
				url: z.string().max(2000).optional().describe("With action URL."),
				transition: z.enum(TRANSITIONS).optional().describe("Default INSTANT (DISSOLVE for OVERLAY)."),
				direction: z.enum(["LEFT", "RIGHT", "TOP", "BOTTOM"]).optional().describe("MOVE_IN/MOVE_OUT/PUSH/SLIDE_IN/SLIDE_OUT. Default LEFT."),
				durationMs: z.number().int().min(1).max(10_000).optional().describe("Default 300."),
				easing: z.enum(EASINGS).optional().describe("Default EASE_OUT."),
				preserveScroll: z.boolean().optional(),
			}),
		)
		.max(500)
		.optional(),
	mode: z
		.enum(["replaceTrigger", "append", "replaceAll"])
		.optional()
		.describe("replaceTrigger (default): a link replaces the hotspot's existing interaction with the same trigger. append: keep existing ones. replaceAll: the hotspot keeps only the links given in this call."),
	flows: z
		.array(z.object({ name: z.string().min(1).max(200), start: REF.describe("Top-level frame: id, or name.")}))
		.max(50)
		.optional()
		.describe("Prototype starting points on the page of their frame. A flow with an existing name is moved to the new start."),
	dryRun: z.boolean().optional().describe("Resolve every layer and check every link without changing anything."),
	fileKey: z.string().optional().describe("Local Mode: run in this open file without changing the active file."),
});

export type ConnectPrototypeArgs = z.infer<typeof CONNECT_PROTOTYPE_SCHEMA>;

export const GET_PROTOTYPE_SCHEMA = z.object({
	page: z.string().max(500).optional().describe("Page id or name. Default: the current page."),
	frame: REF.optional().describe("Only links whose hotspot is inside this top-level frame (id or name)."),
	limit: z.number().int().min(1).max(2000).optional().describe("Links to list (default 300)."),
	insideInstances: z
		.boolean()
		.optional()
		.describe("Default true: also links on layers inside instances (where prototype hotspots usually are when screens are instances). false skips instance insides: several times faster on big pages."),
	fileKey: z.string().optional(),
});

// Shared by both scripts: find a layer by id, name or "Frame/Child" on the given page.
const RESOLVE_JS = `
const isId = (s) => /^(I?\\d+[:;]\\d+)([;:]\\d+)*$/.test(s);
function topFrames(page) { return page.children.filter((n) => n.type !== "SECTION").concat(...page.children.filter((n) => n.type === "SECTION").map((s) => s.children)); }
function findAllByName(root, name, limit) {
	const out = [];
	const stack = [root];
	while (stack.length && out.length < limit) {
		const n = stack.pop();
		if (n !== root && n.name === name) out.push(n);
		if ("children" in n) for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
	}
	return out;
}
async function resolveRef(ref, page, kind) {
	if (isId(ref)) {
		const n = await figma.getNodeByIdAsync(ref);
		if (!n) return { error: "No layer with id " + ref };
		return { node: n };
	}
	const slash = ref.indexOf("/");
	if (kind === "frame" || slash === -1) {
		const frames = topFrames(page).filter((n) => n.name === ref);
		if (frames.length === 1) return { node: frames[0] };
		if (frames.length > 1) return { error: "'" + ref + "' names " + frames.length + " top-level frames: " + frames.slice(0, 8).map((n) => n.id).join(", ") + ". Use an id." };
		if (kind === "frame") return { error: "No top-level frame named '" + ref + "' on page '" + page.name + "'." };
		const any = findAllByName(page, ref, 9);
		if (any.length === 1) return { node: any[0] };
		if (any.length > 1) return { error: "'" + ref + "' names several layers: " + any.slice(0, 8).map((n) => n.id + " (in " + (n.parent ? n.parent.name : "?") + ")").join(", ") + ". Use 'Frame/Layer' or an id." };
		return { error: "No layer named '" + ref + "' on page '" + page.name + "'." };
	}
	const frameName = ref.slice(0, slash), childName = ref.slice(slash + 1);
	const frames = topFrames(page).filter((n) => n.name === frameName);
	if (frames.length !== 1) return { error: frames.length ? "'" + frameName + "' names several top-level frames; use an id." : "No top-level frame named '" + frameName + "'." };
	const hits = findAllByName(frames[0], childName, 9);
	if (hits.length === 1) return { node: hits[0] };
	if (hits.length > 1) return { error: "'" + childName + "' names " + hits.length + " layers inside '" + frameName + "': " + hits.slice(0, 8).map((n) => n.id).join(", ") + ". Use an id." };
	return { error: "No layer named '" + childName + "' inside '" + frameName + "'." };
}
function pageOf(node) { let n = node; while (n && n.type !== "PAGE") n = n.parent; return n; }
function topFrameOf(node) { let n = node; while (n && n.parent && n.parent.type !== "PAGE" && n.parent.type !== "SECTION") n = n.parent; return n; }
`;

export function buildConnectPrototypeCode(args: ConnectPrototypeArgs): string {
	const params = { links: args.links ?? [], flows: args.flows ?? [], mode: args.mode ?? "replaceTrigger", dryRun: args.dryRun ?? false };
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
${RESOLVE_JS}
const page = figma.currentPage;
await page.loadAsync();

function trigger(l) {
	const t = l.trigger || "ON_CLICK";
	if (t === "AFTER_TIMEOUT") return { type: t, timeout: (l.timeoutMs == null ? 800 : l.timeoutMs) / 1000 };
	if (t === "MOUSE_ENTER" || t === "MOUSE_LEAVE" || t === "MOUSE_DOWN" || t === "MOUSE_UP") return { type: t, delay: 0 };
	return { type: t };
}
function transition(l, action) {
	const type = l.transition || (action === "OVERLAY" ? "DISSOLVE" : "INSTANT");
	if (type === "INSTANT") return null;
	const base = { type, easing: { type: l.easing || "EASE_OUT" }, duration: (l.durationMs || 300) / 1000 };
	if (["MOVE_IN", "MOVE_OUT", "PUSH", "SLIDE_IN", "SLIDE_OUT"].indexOf(type) !== -1) { base.direction = l.direction || "LEFT"; base.matchLayers = false; }
	return base;
}

const errors = [];
const planned = new Map(); // hotspot id -> { node, reactions: [] }
const report = [];
for (let i = 0; i < P.links.length; i++) {
	const l = P.links[i];
	const action = l.action || "NAVIGATE";
	const from = await resolveRef(l.from, page, "any");
	if (from.error) { errors.push("links[" + i + "].from: " + from.error); continue; }
	if (!("setReactionsAsync" in from.node)) { errors.push("links[" + i + "].from: " + from.node.type + " can't have prototype interactions."); continue; }
	const fromPage = pageOf(from.node);
	let act;
	if (action === "BACK" || action === "CLOSE") act = { type: action };
	else if (action === "URL") {
		if (!l.url) { errors.push("links[" + i + "]: action URL needs url."); continue; }
		act = { type: "URL", url: l.url };
	} else {
		if (!l.to) { errors.push("links[" + i + "]: action " + action + " needs to."); continue; }
		const to = await resolveRef(l.to, fromPage || page, action === "SCROLL_TO" || action === "CHANGE_TO" ? "any" : "frame");
		if (to.error) { errors.push("links[" + i + "].to: " + to.error); continue; }
		if (pageOf(to.node) !== fromPage) { errors.push("links[" + i + "]: '" + l.from + "' and '" + l.to + "' are on different pages; prototypes link within one page."); continue; }
		if ((action === "NAVIGATE" || action === "OVERLAY" || action === "SWAP") && !(to.node.parent && (to.node.parent.type === "PAGE" || to.node.parent.type === "SECTION"))) {
			errors.push("links[" + i + "].to: '" + to.node.name + "' isn't a top-level frame; " + action + " needs one."); continue;
		}
		if (action === "CHANGE_TO" && !(to.node.type === "COMPONENT" && to.node.parent && to.node.parent.type === "COMPONENT_SET")) {
			errors.push("links[" + i + "].to: CHANGE_TO needs a variant (a component inside a component set)."); continue;
		}
		act = { type: "NODE", destinationId: to.node.id, navigation: action, transition: transition(l, action), preserveScrollPosition: !!l.preserveScroll };
		if (action === "SCROLL_TO" || action === "OVERLAY" || action === "SWAP") act.resetScrollPosition = false;
		report.push({ from: from.node.name, to: to.node.name, action });
	}
	if (action === "BACK" || action === "CLOSE" || action === "URL") report.push({ from: from.node.name, action });
	const entry = planned.get(from.node.id) || { node: from.node, reactions: [] };
	entry.reactions.push({ trigger: trigger(l), actions: [act] });
	planned.set(from.node.id, entry);
}

const flowPlans = [];
for (let i = 0; i < P.flows.length; i++) {
	const f = P.flows[i];
	const start = await resolveRef(f.start, page, "frame");
	if (start.error) { errors.push("flows[" + i + "].start: " + start.error); continue; }
	flowPlans.push({ name: f.name, node: start.node, page: pageOf(start.node) });
}

if (errors.length) return { error: "Nothing was changed. Fix these and call again:\\n" + errors.join("\\n") };
if (P.dryRun) return { dryRun: true, hotspots: planned.size, links: report.length, flows: flowPlans.length, sample: report.slice(0, 50) };

let replaced = 0;
for (const entry of planned.values()) {
	const existing = (entry.node.reactions || []).filter((r) => r.trigger);
	let keep;
	if (P.mode === "append") keep = existing;
	else if (P.mode === "replaceAll") keep = [];
	else {
		const newTypes = new Set(entry.reactions.map((r) => r.trigger.type));
		keep = existing.filter((r) => !newTypes.has(r.trigger.type));
	}
	replaced += existing.length - keep.length;
	// Reactions read back from Figma carry a legacy "action" next to "actions"; setReactionsAsync accepts only one.
	const clean = keep.map((r) => ({ trigger: r.trigger, actions: r.actions || (r.action ? [r.action] : []) }));
	await entry.node.setReactionsAsync(clean.concat(entry.reactions));
}

for (const f of flowPlans) {
	const current = (f.page.flowStartingPoints || []).filter((p) => p.name !== f.name);
	f.page.flowStartingPoints = current.concat([{ nodeId: f.node.id, name: f.name }]);
}

return {
	hotspots: planned.size,
	links: report.length,
	replacedInteractions: replaced,
	flows: flowPlans.map((f) => ({ name: f.name, start: f.node.name })),
	sample: report.slice(0, 50),
};
`;
}

export function buildGetPrototypeCode(args: z.infer<typeof GET_PROTOTYPE_SCHEMA>): string {
	const params = { page: args.page ?? null, frame: args.frame ?? null, limit: args.limit ?? 300, insideInstances: args.insideInstances ?? true, budgetMs: 50_000 };
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
${RESOLVE_JS}
let page = figma.currentPage;
if (P.page) {
	page = figma.root.children.find((p) => p.id === P.page || p.name === P.page);
	if (!page) return { error: "No page '" + P.page + "'." };
}
await page.loadAsync();
let root = page;
if (P.frame) {
	const r = await resolveRef(P.frame, page, "frame");
	if (r.error) return { error: r.error };
	root = r.node;
}
const nameCache = new Map();
async function nameOf(id) {
	if (!nameCache.has(id)) { const n = await figma.getNodeByIdAsync(id); nameCache.set(id, n ? n.name : "(missing " + id + ")"); }
	return nameCache.get(id);
}
const links = [];
let total = 0;
const stack = [root];
let visited = 0, timedOut = false;
const t0 = Date.now();
while (stack.length) {
	const n = stack.pop();
	if (++visited % 300 === 0) {
		await new Promise((r) => setTimeout(r, 0));
		if (Date.now() - t0 > P.budgetMs) { timedOut = true; break; }
	}
	if ("children" in n && (P.insideInstances || n.type !== "INSTANCE" || n === root)) for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
	const rs = n.reactions;
	if (!rs || !rs.length) continue;
	for (const r of rs) {
		const acts = r.actions || (r.action ? [r.action] : []);
		for (const a of acts) {
			total++;
			if (links.length >= P.limit) continue;
			const item = { fromId: n.id, from: n.name, inFrame: topFrameOf(n).name, trigger: r.trigger ? r.trigger.type : null };
			if (r.trigger && r.trigger.type === "AFTER_TIMEOUT") item.timeoutMs = Math.round(r.trigger.timeout * 1000);
			if (a.type === "NODE") {
				item.action = a.navigation; item.toId = a.destinationId;
				item.to = a.destinationId ? await nameOf(a.destinationId) : null;
				if (a.transition) { item.transition = a.transition.type; item.durationMs = Math.round(a.transition.duration * 1000); if (a.transition.direction) item.direction = a.transition.direction; }
			} else { item.action = a.type; if (a.url) item.url = a.url; }
			links.push(item);
		}
	}
}
const flows = [];
for (const f of page.flowStartingPoints || []) flows.push({ name: f.name, startId: f.nodeId, start: await nameOf(f.nodeId) });
const out = { page: page.name, links, total, truncated: timedOut || total > links.length, layersScanned: visited, seconds: Math.round((Date.now() - t0) / 100) / 10, flows };
if (timedOut) out.note = "Stopped at the time limit; links found so far are listed. Narrow it with frame, or pass insideInstances: false.";
return out;
`;
}

function wrap(name: string, build: (a: any) => string, timeoutMs: number, getDesktopConnector: () => Promise<any>) {
	return async (args: any) => {
		const fail = (error: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true });
		try {
			const connector = await getDesktopConnector();
			const res = await connector.executeCodeViaUI(build(args), timeoutMs, args.fileKey);
			const raw = res && typeof res === "object" && "result" in res ? res.result : res;
			if (!raw || raw.error) return fail(raw?.error ?? res?.error ?? "The plugin didn't return a result.");
			return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...raw }) }] };
		} catch (err) {
			logger.error({ err }, `${name} failed`);
			return fail(err instanceof Error ? err.message : String(err));
		}
	};
}

export function registerPrototypeTools(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_connect_prototype",
		{
			description:
				"Wire a clickable prototype in one call: a list of links 'from (hotspot) → to (frame)' with trigger (click, hover, press, drag, mouse enter/leave, after timeout), action (navigate, overlay, swap, scroll to, change to variant, back, close, open URL) and transition (instant, dissolve, smart animate, move/push/slide with direction, duration, easing). Layers by id, name, or 'Frame/Child'. Also sets flow starting points. All links are checked first; if any fails nothing changes. Use dryRun to check, and figma_get_prototype to see what's already wired.",
			inputSchema: CONNECT_PROTOTYPE_SCHEMA,
		},
		wrap("figma_connect_prototype", buildConnectPrototypeCode, 120_000, getDesktopConnector),
	);
	server.registerTool(
		"figma_get_prototype",
		{
			description: "List the prototype links (hotspot → destination, trigger, action, transition) and flow starting points on a page, or inside one top-level frame.",
			inputSchema: GET_PROTOTYPE_SCHEMA,
		},
		wrap("figma_get_prototype", buildGetPrototypeCode, 60_000, getDesktopConnector),
	);
}
