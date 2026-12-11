/**
 * figma_replace_text: find and replace text across a selection, a page, some
 * pages or the whole file in one call.
 *
 * One generated EXECUTE_CODE script, so the Desktop Bridge needs no change.
 * The script:
 *  - walks pages one at a time (page.loadAsync, never loadAllPagesAsync) and
 *    yields to Figma every 200 nodes (./scope-script), so the editor stays responsive;
 *  - stops itself at a time budget and reports truncated, so a big file comes
 *    back with partial results instead of a timeout (call again to continue:
 *    replaced text no longer matches);
 *  - edits only the matched ranges (insertCharacters + deleteCharacters), so
 *    mixed styling inside a text layer is kept;
 *  - loads each font with a fresh { family, style } object (loading a fontName
 *    read straight off a node can hang) and skips layers with missing fonts;
 *  - with componentProps, rewrites TEXT component property defaults and
 *    instance TEXT property values, and leaves the text layers bound to those
 *    properties to them (editing such a layer directly fails or unlinks it).
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";
import { createChildLogger } from "./logger.js";
import { SCOPE_FIELDS, SCOPE_JS, scopeArgError, scopeParams } from "./scope-script.js";

const logger = createChildLogger({ component: "text-replace-tools" });

const MAX_RULES = 200;
const EXEC_TIMEOUT_MS = 150_000;
const SCRIPT_BUDGET_MS = 120_000;

export const REPLACE_TEXT_SCHEMA = z.object({
	replacements: z
		.array(
			z.object({
				find: z.string().min(1).max(2000),
				replace: z.string().max(5000),
			}),
		)
		.max(MAX_RULES)
		.optional()
		.describe("Applied in order to every text in scope. replace may be empty (deletes the match)."),
	digits: z
		.enum(["fa", "en"])
		.optional()
		.describe("After the replacements, convert every digit in the touched texts: fa = Latin/Arabic → Persian ۰-۹, en = Persian/Arabic → 0-9. With no replacements, converts the digits of every text in scope."),
	rtlAlign: z
		.boolean()
		.optional()
		.describe("Right-align changed text layers whose new text has Persian/Arabic letters and that are left-aligned now. Default false."),
	componentProps: z
		.boolean()
		.optional()
		.describe("Also rewrite TEXT component property defaults (components in scope) and instance TEXT property values (instances in scope); text layers bound to a property are changed through it. Default true."),
	...SCOPE_FIELDS,
	matchCase: z.boolean().optional().describe("Default true."),
	wholeWord: z.boolean().optional().describe("Match only when not inside a longer word (Latin and Persian/Arabic letters). Default false."),
	regex: z.boolean().optional().describe("Treat find as a JavaScript regular expression; replace may use $1, $2… Default false."),
	normalizePersian: z
		.boolean()
		.optional()
		.describe("Treat Arabic ي/ك and Persian ی/ک as the same letter when matching (the text written is replace as given). Default false."),
	skipInstances: z.boolean().optional().describe("Leave everything inside component instances alone (edit the main component instead). Default false."),
	dryRun: z.boolean().optional().describe("Count and sample the matches without changing anything. Default false."),
	sample: z.number().int().min(0).max(200).optional().describe("Changed texts to list in the result (default 30)."),
	fileKey: z.string().optional().describe("Local Mode: run in this open file without changing the active file."),
});

export type ReplaceTextArgs = z.infer<typeof REPLACE_TEXT_SCHEMA>;

export function buildReplaceTextCode(args: ReplaceTextArgs, budgetMs = SCRIPT_BUDGET_MS): string {
	const params = {
		rules: args.replacements ?? [],
		digits: args.digits ?? null,
		rtlAlign: args.rtlAlign ?? false,
		componentProps: args.componentProps ?? true,
		...scopeParams(args),
		matchCase: args.matchCase ?? true,
		wholeWord: args.wholeWord ?? false,
		regex: args.regex ?? false,
		normalizePersian: args.normalizePersian ?? false,
		skipInstances: args.skipInstances ?? false,
		dryRun: args.dryRun ?? false,
		sample: args.sample ?? 30,
		budgetMs,
	};
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
const t0 = Date.now();
const WORD = /[A-Za-z0-9_\\u00C0-\\u024F\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF]/;
const ARABIC_SCRIPT = /[\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF]/;
const FA_DIGITS = "\\u06F0\\u06F1\\u06F2\\u06F3\\u06F4\\u06F5\\u06F6\\u06F7\\u06F8\\u06F9";
const norm = (s) => P.normalizePersian ? s.replace(/\\u064A/g, "\\u06CC").replace(/\\u0643/g, "\\u06A9") : s;
const esc = (s) => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");

let rules;
try {
	rules = P.rules.map((r) => ({
		re: new RegExp(P.regex ? norm(r.find) : esc(norm(r.find)), "g" + (P.matchCase ? "" : "i")),
		replace: r.replace,
		find: r.find,
		matches: 0,
		texts: 0,
	}));
} catch (e) {
	return { error: "Invalid regular expression: " + (e && e.message ? e.message : String(e)) };
}
// Digit conversion runs as a last rule, matching one digit at a time.
if (P.digits) {
	rules.push({
		re: P.digits === "fa" ? /[0-9\\u0660-\\u0669]/g : /[\\u06F0-\\u06F9\\u0660-\\u0669]/g,
		digitRule: true,
		find: "digits:" + P.digits,
		matches: 0,
		texts: 0,
	});
}
if (!rules.length) return { error: "Give replacements, digits, or both." };

function digitOut(ch) {
	const c = ch.charCodeAt(0);
	if (P.digits === "fa") return FA_DIGITS[c >= 0x0660 ? c - 0x0660 : c - 48];
	return String(c >= 0x06F0 ? c - 0x06F0 : c - 0x0660);
}

function matchesIn(text, rule) {
	const hay = norm(text);
	const out = [];
	rule.re.lastIndex = 0;
	let m;
	while ((m = rule.re.exec(hay)) !== null) {
		if (m[0].length === 0) { rule.re.lastIndex++; continue; }
		const s = m.index, e = s + m[0].length;
		if (!rule.digitRule && P.wholeWord && ((s > 0 && WORD.test(hay[s - 1])) || (e < hay.length && WORD.test(hay[e])))) continue;
		const rep = rule.digitRule ? digitOut(m[0])
			: P.regex ? m[0].replace(new RegExp(rule.re.source, rule.re.flags.replace("g", "")), rule.replace)
			: rule.replace;
		out.push({ s, e, rep });
	}
	return out;
}

/** Runs every rule over text; returns the new text, the match count and which rules hit. */
function simulate(text) {
	let cur = text, count = 0;
	const hits = [];
	for (const rule of rules) {
		const ms = matchesIn(cur, rule);
		if (!ms.length) continue;
		hits.push({ rule, n: ms.length });
		count += ms.length;
		let next = "", at = 0;
		for (const m of ms) { next += cur.slice(at, m.s) + m.rep; at = m.e; }
		cur = next + cur.slice(at);
	}
	return { text: cur, count, hits };
}

function tally(hits) {
	for (const h of hits) { h.rule.matches += h.n; h.rule.texts++; }
}

const loaded = new Set();
async function loadFonts(node) {
	if (node.hasMissingFont) return false;
	const fonts = node.characters.length === 0 ? [node.fontName] : node.getStyledTextSegments(["fontName"]).map((seg) => seg.fontName);
	for (const f of fonts) {
		if (!f || f === figma.mixed) continue;
		const key = f.family + "\\u0000" + f.style;
		if (loaded.has(key)) continue;
		await figma.loadFontAsync({ family: f.family, style: f.style });
		loaded.add(key);
	}
	return true;
}

function insideInstance(node) {
	for (let n = node.parent; n && n.type !== "PAGE"; n = n.parent) if (n.type === "INSTANCE") return true;
	return false;
}

function boundToProperty(node) {
	const refs = node.componentPropertyReferences;
	return !!(refs && refs.characters);
}

/** Text layers inside root whose characters come from the named property. */
function boundTexts(root, propName) {
	const out = [];
	const stack = [root];
	while (stack.length) {
		const n = stack.pop();
		if (n.type === "TEXT" && n.componentPropertyReferences && n.componentPropertyReferences.characters === propName) out.push(n);
		if ("children" in n && n !== root && n.type === "INSTANCE") continue; // a nested instance has its own properties
		if ("children" in n) for (const c of n.children) stack.push(c);
	}
	return out;
}

${SCOPE_JS}
let textLayers = 0, changedLayers = 0, changedProps = 0, totalMatches = 0, aligned = 0;
const skippedMissingFont = [];
const skippedInstance = [];
const failed = [];
const sample = [];
const note = (arr, item) => { if (arr.length < 50) arr.push(item); };
const addSample = (item) => { if (sample.length < P.sample) sample.push(item); };

async function handleComponentDefaults(node) {
	const defs = node.componentPropertyDefinitions || {};
	for (const name in defs) {
		const def = defs[name];
		if (def.type !== "TEXT" || typeof def.defaultValue !== "string") continue;
		const r = simulate(def.defaultValue);
		if (!r.count) continue;
		tally(r.hits);
		totalMatches += r.count;
		changedProps++;
		if (!P.dryRun) {
			try {
				const targets = node.type === "COMPONENT_SET" ? node.children : [node];
				for (const t of targets) for (const tx of boundTexts(t, name)) if (!(await loadFonts(tx))) throw new Error("missing font in " + tx.name);
				node.editComponentProperty(name, { defaultValue: r.text });
			} catch (e) {
				changedProps--; totalMatches -= r.count;
				note(failed, { id: node.id, name: node.name, property: name, error: e && e.message ? e.message : String(e) });
				continue;
			}
		}
		addSample({ id: node.id, name: node.name, property: name.split("#")[0], page: (pageOf(node) || {}).name || "", matches: r.count, before: def.defaultValue.slice(0, 120), after: r.text.slice(0, 120) });
	}
}

async function handleInstanceProps(node) {
	const props = node.componentProperties || {};
	const updates = {};
	let count = 0;
	const allHits = [];
	const before = {};
	for (const name in props) {
		const p = props[name];
		if (p.type !== "TEXT" || typeof p.value !== "string") continue;
		const r = simulate(p.value);
		if (!r.count) continue;
		updates[name] = r.text;
		before[name] = p.value;
		count += r.count;
		allHits.push(...r.hits);
	}
	const names = Object.keys(updates);
	if (!names.length) return;
	tally(allHits);
	totalMatches += count;
	changedProps += names.length;
	if (!P.dryRun) {
		try {
			for (const name of names) for (const tx of boundTexts(node, name)) if (!(await loadFonts(tx))) throw new Error("missing font in " + tx.name);
			node.setProperties(updates);
		} catch (e) {
			changedProps -= names.length; totalMatches -= count;
			note(failed, { id: node.id, name: node.name, error: e && e.message ? e.message : String(e) });
			return;
		}
	}
	for (const name of names) addSample({ id: node.id, name: node.name, property: name.split("#")[0], page: (pageOf(node) || {}).name || "", before: before[name].slice(0, 120), after: updates[name].slice(0, 120) });
}

async function handleText(node) {
	textLayers++;
	const original = node.characters;
	const r = simulate(original);
	if (!r.count) return;
	if (P.skipInstances && insideInstance(node)) { note(skippedInstance, { id: node.id, name: node.name }); return; }
	if (!P.dryRun) {
		try {
			if (!(await loadFonts(node))) { note(skippedMissingFont, { id: node.id, name: node.name }); return; }
			// Each rule's matches are found on the text the rules before it left, so apply rule by rule;
			// inside one rule, go from the last match backwards so earlier offsets stay valid.
			for (const h of r.hits) {
				const ms = matchesIn(node.characters, h.rule);
				for (let k = ms.length - 1; k >= 0; k--) {
					const m = ms[k];
					if (m.rep.length) node.insertCharacters(m.e, m.rep, "BEFORE");
					node.deleteCharacters(m.s, m.e);
				}
			}
			if (P.rtlAlign && ARABIC_SCRIPT.test(r.text) && node.textAlignHorizontal === "LEFT") { node.textAlignHorizontal = "RIGHT"; aligned++; }
		} catch (e) {
			note(failed, { id: node.id, name: node.name, error: e && e.message ? e.message : String(e) });
			return;
		}
	}
	tally(r.hits);
	totalMatches += r.count;
	changedLayers++;
	addSample({ id: node.id, name: node.name, page: (pageOf(node) || {}).name || "", matches: r.count, before: original.slice(0, 120), after: r.text.slice(0, 120) });
}

const { visited, truncated } = await walk(async (node) => {
	if (P.componentProps && (node.type === "COMPONENT_SET" || (node.type === "COMPONENT" && !(node.parent && node.parent.type === "COMPONENT_SET")))) await handleComponentDefaults(node);
	else if (P.componentProps && node.type === "INSTANCE" && !P.skipInstances) await handleInstanceProps(node);
	if (node.type !== "TEXT") return;
	if (P.componentProps && boundToProperty(node)) return;
	await handleText(node);
});

return {
	dryRun: P.dryRun,
	scope: P.scope,
	matches: totalMatches,
	layersChanged: changedLayers,
	propertiesChanged: changedProps,
	...(P.rtlAlign ? { rightAligned: aligned } : {}),
	textLayersScanned: textLayers,
	nodesScanned: visited,
	seconds: Math.round((Date.now() - t0) / 100) / 10,
	truncated,
	byRule: rules.map((r) => ({ find: r.find, matches: r.matches, texts: r.texts })),
	sample,
	...(skippedMissingFont.length ? { skippedMissingFont } : {}),
	...(skippedInstance.length ? { skippedInstance } : {}),
	...(failed.length ? { failed } : {}),
};
`;
}

export function registerReplaceTextTool(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_replace_text",
		{
			description:
				"Find and replace text in the selection, the current page, some pages or the whole file, in one call: text layers, TEXT component property defaults and instance text properties. Keeps mixed styling (only matched characters change), loads fonts itself, skips missing fonts, yields to Figma so it doesn't freeze. Options: matchCase, wholeWord (Persian-aware), regex, normalizePersian (ي/ك = ی/ک), digits (fa/en), rtlAlign, skipInstances. dryRun first on a big scope. If truncated is true, call again with the same arguments.",
			inputSchema: REPLACE_TEXT_SCHEMA,
		},
		async (args: ReplaceTextArgs) => {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true });
			if (!args.replacements?.length && !args.digits) return fail("Give replacements, digits, or both.");
			const scopeError = scopeArgError(args);
			if (scopeError) return fail(scopeError);
			try {
				const connector = await getDesktopConnector();
				const res = await connector.executeCodeViaUI(buildReplaceTextCode(args), EXEC_TIMEOUT_MS, args.fileKey);
				const raw = res && typeof res === "object" && "result" in res ? res.result : res;
				if (!raw || raw.error) return fail(raw?.error ?? res?.error ?? "The plugin didn't return a result.");
				const notes: string[] = [];
				if (raw.truncated) notes.push("Stopped at the time limit; the counts cover what was scanned. Call again with the same arguments to continue.");
				if (raw.skippedMissingFont) notes.push("Some layers use fonts that aren't installed and were left unchanged (skippedMissingFont).");
				if (!raw.dryRun && raw.layersChanged + raw.propertiesChanged > 0) notes.push("Check the result with figma_capture_screenshot.");
				return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...raw, ...(notes.length ? { notes } : {}) }) }] };
			} catch (err) {
				logger.error({ err }, "figma_replace_text failed");
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	);
}
