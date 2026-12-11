/**
 * Makes figma_execute scripts safe to run on big files.
 *
 * Figma can't interrupt plugin code, so a long loop freezes the editor and keeps
 * running after the server has given up on it. Before the code is sent, it is
 * parsed (acorn) and every loop gets a tick at the start of its body:
 *
 *   - in an async context (the script's top level, async functions):
 *       await __bpTick();   hands Figma a turn about every 40 ms and stops the
 *                           script once it runs past its timeout;
 *   - anywhere else (sync callbacks, plain functions):
 *       __bpCheck();        can't yield, but still stops the script at the
 *                           timeout instead of letting it run on.
 *
 * It also flags calls that block Figma in one go (figma.root.findAll,
 * loadAllPagesAsync, findAll over a whole page), and adds H, a few helpers that
 * yield on their own (H.walk, H.find, H.loadFonts, H.setText, H.page).
 *
 * All added code goes on the script's first line and loop ticks never add a
 * line, so line numbers in error messages stay the same. Code that doesn't
 * parse is sent unchanged, so Figma reports the syntax error as before.
 */

import { parse } from "acorn";

export interface GuardResult {
	code: string;
	/** Whether the code parsed (and so was instrumented). */
	parsed: boolean;
	/** Loops that got a tick. */
	loops: number;
	/** Whether H was added (it isn't when the script declares its own H). */
	helpers: boolean;
	warnings: string[];
}

const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const FIND_CALLS = new Set(["findAll", "findAllWithCriteria", "findOne"]);

/** One line, no comments: it is put in front of the script's first line. */
export function guardPrelude(timeoutMs: number, helpers: boolean): string {
	const core = [
		`const __bpT0 = Date.now(), __bpLimit = ${Math.max(1000, Math.round(timeoutMs))};`,
		"let __bpN = 0, __bpLast = __bpT0;",
		'function __bpStop() { throw new Error("Stopped after " + Math.round((Date.now() - __bpT0) / 1000) + "s: the script ran past its timeout inside a loop and was stopped so Figma stays usable. Split the work (figma_run_job), use H.walk/H.find or figma_query, or raise timeout."); }',
		"function __bpTick() { if ((++__bpN & 63) !== 0) return; const now = Date.now(); if (now - __bpT0 > __bpLimit) __bpStop(); if (now - __bpLast > 40) { __bpLast = now; return new Promise((r) => setTimeout(r, 0)); } }",
		"function __bpCheck() { if ((++__bpN & 255) === 0 && Date.now() - __bpT0 > __bpLimit) __bpStop(); }",
	];
	if (helpers) {
		core.push(
			"const H = {",
			"yield() { return new Promise((r) => setTimeout(r, 0)); },",
			"async walk(root, visit, opts) { opts = opts || {}; if (root.type === 'PAGE' && root.loadAsync) await root.loadAsync(); const stack = [root]; let n = 0; while (stack.length) { const node = stack.pop(); if (++n % 200 === 0) { await H.yield(); if (Date.now() - __bpT0 > __bpLimit) __bpStop(); } const r = await visit(node); if (r === 'stop') break; if (r !== 'skip' && node.children && !(node !== root && node.type === 'INSTANCE' && !opts.insideInstances)) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]); } return n; },",
			"async find(root, pred, opts) { opts = opts || {}; const out = []; const limit = opts.limit || Infinity; await H.walk(root, async (n) => { if (n !== root && await pred(n)) { out.push(n); if (out.length >= limit) return 'stop'; } }, opts); return out; },",
			"async findOne(root, pred, opts) { const r = await H.find(root, pred, Object.assign({}, opts, { limit: 1 })); return r[0] || null; },",
			"async loadFonts(node) { if (!node || node.type !== 'TEXT') return; const fonts = node.characters.length ? node.getRangeAllFontNames(0, node.characters.length) : [node.fontName]; for (const f of fonts) if (f && f !== figma.mixed) await figma.loadFontAsync({ family: f.family, style: f.style }); },",
			"async setText(node, text) { await H.loadFonts(node); node.characters = String(text); return node; },",
			"async page(nameOrId) { const p = figma.root.children.find((x) => x.id === nameOrId || x.name === nameOrId); if (!p) throw new Error('Page ' + nameOrId + ' not found'); await p.loadAsync(); return p; },",
			"};",
		);
	}
	return core.join(" ");
}

type AnyNode = { type: string; start: number; end: number; [k: string]: any };

function isFigmaMember(n: AnyNode | undefined, prop: string) {
	return n?.type === "MemberExpression" && n.object?.type === "Identifier" && n.object.name === "figma" && !n.computed && n.property?.name === prop;
}

function declaresTopLevelH(program: AnyNode) {
	for (const s of program.body as AnyNode[]) {
		if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id?.name === "H") return true;
		if (s.type === "VariableDeclaration" && s.declarations.some((d: AnyNode) => d.id?.type === "Identifier" && d.id.name === "H")) return true;
	}
	return false;
}

export function guardExecuteCode(code: string, timeoutMs: number, opts: { helpers?: boolean } = {}): GuardResult {
	let program: AnyNode;
	try {
		program = parse(code, {
			ecmaVersion: "latest",
			sourceType: "script",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
		}) as unknown as AnyNode;
	} catch {
		return { code, parsed: false, loops: 0, helpers: false, warnings: [] };
	}

	const inserts: { pos: number; text: string }[] = [];
	const warnings = new Set<string>();
	let loops = 0;

	const visit = (node: AnyNode, asyncCtx: boolean) => {
		if (FUNCTIONS.has(node.type)) asyncCtx = !!node.async;
		else if (node.type === "StaticBlock" || node.type === "PropertyDefinition") asyncCtx = false;

		if (LOOPS.has(node.type)) {
			loops++;
			const tick = asyncCtx ? "await __bpTick();" : "__bpCheck();";
			const body = node.body as AnyNode;
			if (body.type === "BlockStatement") inserts.push({ pos: body.start + 1, text: ` ${tick}` });
			else {
				inserts.push({ pos: body.start, text: `{ ${tick} ` });
				inserts.push({ pos: body.end, text: " }" });
			}
		}

		if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && !node.callee.computed) {
			const name = node.callee.property?.name;
			const obj = node.callee.object as AnyNode;
			if (name === "loadAllPagesAsync" && obj?.type === "Identifier" && obj.name === "figma")
				warnings.add("loadAllPagesAsync loads every page; on a big file that alone can take minutes. Load only the pages you need (page.loadAsync / H.page).");
			if (FIND_CALLS.has(name) && isFigmaMember(obj, "root"))
				warnings.add(`figma.root.${name} scans the whole file in one blocking call and freezes Figma until it ends. Use figma_query, H.find per page, or figma_run_job.`);
			if (FIND_CALLS.has(name) && isFigmaMember(obj, "currentPage"))
				warnings.add(`figma.currentPage.${name} scans the whole page in one blocking call; on big pages use H.find (yields) or figma_query.`);
		}

		for (const key of Object.keys(node)) {
			if (key === "type" || key === "start" || key === "end") continue;
			const v = node[key];
			if (Array.isArray(v)) {
				for (const c of v) if (c && typeof c.type === "string") visit(c, asyncCtx);
			} else if (v && typeof v === "object" && typeof v.type === "string") visit(v, asyncCtx);
		}
	};
	visit(program, true);

	// Apply from the end so earlier positions stay valid. Inserts at one
	// position are only ever closing braces, so their order doesn't matter.
	inserts.sort((a, b) => b.pos - a.pos);
	let out = code;
	for (const ins of inserts) out = out.slice(0, ins.pos) + ins.text + out.slice(ins.pos);

	const helpers = opts.helpers !== false && !declaresTopLevelH(program);
	return { code: guardPrelude(timeoutMs, helpers) + " " + out, parsed: true, loops, helpers, warnings: [...warnings] };
}

/** The node a screenshot after the script should show, if the caller didn't name one. */
export function screenshotTarget(result: unknown, parentId?: string): string | null {
	if (parentId) return parentId;
	if (result && typeof result === "object") {
		const r = result as Record<string, any>;
		for (const k of ["id", "nodeId", "frameId"]) if (typeof r[k] === "string" && /^[\w-]+:[\w-]+/.test(r[k])) return r[k];
		for (const k of ["created", "nodes"]) if (Array.isArray(r[k]) && typeof r[k][0]?.id === "string") return r[k][0].id;
	}
	if (typeof result === "string" && /^\d+:\d+$/.test(result)) return result;
	return null;
}
