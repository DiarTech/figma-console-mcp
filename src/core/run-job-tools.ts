/**
 * figma_run_job: run one script over many parts of a file (pages, sections or
 * top-level frames), one part per plugin call, instead of one huge
 * figma_execute that locks the plugin until it times out.
 *
 * What it handles for the caller:
 *  - splits the scope into units and runs the script once per unit, each call
 *    with its own timeout, so no single call holds the plugin for minutes;
 *  - when the plugin is still busy with an earlier call (a timed-out script
 *    keeps running inside Figma), waits for it instead of failing;
 *  - carries a JSON `state` object from unit to unit;
 *  - stops after maxErrors failed units, at its own time budget, or when the
 *    MCP request is cancelled, and returns `resume.startAt` to continue later;
 *  - in Local Mode, writes every unit's result to outFile so big results stay
 *    out of the conversation.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";
import { createChildLogger } from "./logger.js";
import { SCOPE_FIELDS, SCOPE_JS, scopeArgError, scopeParams } from "./scope-script.js";

const logger = createChildLogger({ component: "run-job-tools" });

const MAX_UNITS = 2000;
const RESULT_CHARS_INLINE = 24_000;

export const RUN_JOB_SCHEMA = z.object({
	script: z
		.string()
		.min(1)
		.max(100_000)
		.describe(
			"Body of an async function run once per unit, with these in scope: unit (the page, section or frame node), page (its page, already loaded), params (your params), state (a JSON object kept from unit to unit; change it in place), yieldNow() (await it inside long loops so Figma stays responsive). return a JSON-able value; it is collected per unit.",
		),
	unit: z
		.enum(["page", "section", "frame"])
		.optional()
		.describe("What one run covers: page, section (sections of the pages in scope; pages without sections count as one unit), or frame (top-level frames and sections' frames). Default frame."),
	...SCOPE_FIELDS,
	params: z.record(z.string(), z.unknown()).optional().describe("JSON passed to every run as params."),
	state: z.record(z.string(), z.unknown()).optional().describe("Initial state (or the state returned by a previous call, to resume)."),
	startAt: z.number().int().min(0).optional().describe("Skip the first startAt units (resume.startAt from a previous call)."),
	maxUnits: z.number().int().min(1).max(MAX_UNITS).optional().describe("Units to run in this call. Default: all."),
	unitTimeoutMs: z.number().int().min(1000).max(280_000).optional().describe("Timeout per unit. Default 30000."),
	maxErrors: z.number().int().min(1).max(100).optional().describe("Stop after this many failed units. Default 3."),
	budgetMs: z.number().int().min(10_000).max(1_800_000).optional().describe("Stop starting new units after this long. Default 600000 (10 min)."),
	outFile: z.string().max(4096).optional().describe("Local Mode: absolute path of a JSON file to write every unit's result to; the response then carries only a summary."),
	dryRun: z.boolean().optional().describe("List the units without running the script."),
	fileKey: z.string().optional().describe("Local Mode: run in this open file without changing the active file."),
});

export type RunJobArgs = z.infer<typeof RUN_JOB_SCHEMA>;

export function buildListUnitsCode(args: RunJobArgs): string {
	const params = { ...scopeParams(args), unit: args.unit ?? "frame", budgetMs: 60_000 };
	return `
const P = ${sandboxSafeJson(JSON.stringify(params))};
${SCOPE_JS}
const units = [];
const seen = new Set();
const add = (n) => { if (!seen.has(n.id)) { seen.add(n.id); units.push({ id: n.id, name: n.name, type: n.type, page: (pageOf(n) || {}).name || "" }); } };
for (const root of roots) {
	const node = root.node;
	if (root.page && root.page.loadAsync) await root.page.loadAsync();
	if (P.unit === "page") { add(root.page || node); continue; }
	const kids = node.type === "PAGE" ? node.children : [node];
	if (P.unit === "section") {
		const sections = kids.filter((k) => k.type === "SECTION");
		if (node.type === "PAGE" && sections.length === 0) add(node);
		// A page with sections: each section is a unit, and so is each frame left outside them.
		else for (const k of kids) add(k);
		continue;
	}
	for (const k of kids) {
		if (k.type === "SECTION") for (const c of k.children) add(c);
		else add(k);
	}
}
return { units };
`;
}

export function buildUnitCode(unitId: string, script: string, params: unknown, state: unknown): string {
	const env = sandboxSafeJson(JSON.stringify({ unitId, params: params ?? {}, state: state ?? {} }));
	return `
const __E = ${env};
const unit = await figma.getNodeByIdAsync(__E.unitId);
if (!unit) return { __bpError: "unit " + __E.unitId + " no longer exists" };
let page = unit;
while (page && page.type !== "PAGE") page = page.parent;
if (page && page.loadAsync) await page.loadAsync();
const yieldNow = () => new Promise((r) => setTimeout(r, 0));
const state = __E.state;
const __result = await (async (unit, page, params, state, yieldNow) => {
${script}
})(unit, page, __E.params, state, yieldNow);
return { __bpResult: __result === undefined ? null : __result, __bpState: state };
`;
}

interface Connector {
	executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string): Promise<any>;
}

export interface RunJobDeps {
	getDesktopConnector: () => Promise<unknown>;
	/** Local Mode only: write a file. Absent in Cloud Mode. */
	writeFile?: (path: string, data: string) => Promise<void>;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

const isBusy = (msg: string) => /still busy|was not sent|queued behind/i.test(msg);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function unwrap(res: any): any {
	if (res && typeof res === "object" && "result" in res) return res.result;
	return res;
}

export async function handleRunJob(deps: RunJobDeps, args: RunJobArgs, signal?: AbortSignal) {
	const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	const now = deps.now ?? Date.now;
	const t0 = now();
	const scopeError = scopeArgError(args);
	if (scopeError) return { error: scopeError };
	if (args.outFile && !deps.writeFile) return { error: "outFile needs Local Mode (Cloud Mode has no filesystem)." };
	if (args.outFile && !/^([a-zA-Z]:[\\/]|\/)/.test(args.outFile)) return { error: "outFile must be an absolute path." };

	const connector = (await deps.getDesktopConnector()) as Connector;
	const listed = unwrap(await connector.executeCodeViaUI(buildListUnitsCode(args), 60_000, args.fileKey));
	if (!listed || listed.error) return { error: listed?.error ?? "Couldn't list the units." };
	const all: Array<{ id: string; name: string; type: string; page: string }> = listed.units ?? [];
	if (all.length > MAX_UNITS) return { error: `The scope has ${all.length} units; the limit is ${MAX_UNITS}. Narrow the scope or use a coarser unit.` };
	const startAt = args.startAt ?? 0;
	const slice = all.slice(startAt, args.maxUnits ? startAt + args.maxUnits : undefined);
	if (args.dryRun) return { dryRun: true, totalUnits: all.length, units: slice.slice(0, 300) };

	const timeoutMs = args.unitTimeoutMs ?? 30_000;
	const maxErrors = args.maxErrors ?? 3;
	const budgetMs = args.budgetMs ?? 600_000;
	let state: unknown = args.state ?? {};
	const results: Array<{ unit: string; name: string; page: string; ok: boolean; ms: number; result?: unknown; error?: string }> = [];
	let errors = 0;
	let stopReason: string | null = null;
	let index = startAt;

	for (const u of slice) {
		if (signal?.aborted) { stopReason = "cancelled"; break; }
		if (now() - t0 > budgetMs) { stopReason = "time budget reached"; break; }
		const started = now();
		let entry: (typeof results)[number];
		for (let attempt = 0; ; attempt++) {
			try {
				const raw = unwrap(await connector.executeCodeViaUI(buildUnitCode(u.id, args.script, args.params, state), timeoutMs, args.fileKey));
				if (raw && raw.__bpError) entry = { unit: u.id, name: u.name, page: u.page, ok: false, ms: now() - started, error: raw.__bpError };
				else if (raw && typeof raw === "object" && "__bpResult" in raw) {
					state = raw.__bpState ?? state;
					entry = { unit: u.id, name: u.name, page: u.page, ok: true, ms: now() - started, result: raw.__bpResult };
				} else {
					const error = raw?.error ?? (raw === undefined ? "no result" : "unexpected result");
					entry = { unit: u.id, name: u.name, page: u.page, ok: false, ms: now() - started, error: String(error) };
				}
				break;
			} catch (e) {
				const msg = errText(e);
				// A timed-out script keeps running inside Figma; the server refuses new commands until it ends.
				if (isBusy(msg) && attempt < 30 && !signal?.aborted) {
					await sleep(2000);
					continue;
				}
				entry = { unit: u.id, name: u.name, page: u.page, ok: false, ms: now() - started, error: msg };
				break;
			}
		}
		results.push(entry);
		index++;
		if (!entry.ok && ++errors >= maxErrors) { stopReason = `${errors} units failed`; break; }
	}

	const done = index - startAt;
	const summary = {
		totalUnits: all.length,
		ran: done,
		ok: results.filter((r) => r.ok).length,
		failed: results.filter((r) => !r.ok).map((r) => ({ unit: r.unit, name: r.name, error: r.error })),
		seconds: Math.round((now() - t0) / 100) / 10,
		...(index < all.length ? { resume: { startAt: index, state, reason: stopReason ?? "maxUnits reached" } } : { finished: true }),
	};

	if (args.outFile && deps.writeFile) {
		await deps.writeFile(args.outFile, JSON.stringify({ summary, results }, null, 1));
		return { ...summary, outFile: args.outFile, state };
	}
	let inline = JSON.stringify(results);
	let cut = false;
	while (inline.length > RESULT_CHARS_INLINE && results.length > 1) {
		results.splice(Math.ceil(results.length / 2));
		inline = JSON.stringify(results);
		cut = true;
	}
	return { ...summary, state, results, ...(cut ? { note: "Results were cut to fit; pass outFile (Local Mode) to keep them all." } : {}) };
}

export function registerRunJobTool(server: McpServer, deps: RunJobDeps): void {
	server.registerTool(
		"figma_run_job",
		{
			description:
				"Run one script over many pages, sections or top-level frames, one plugin call per unit, instead of a single long figma_execute that freezes Figma and times out. Waits out a busy plugin, carries a state object between units, stops after maxErrors, returns resume.startAt to continue, and (Local Mode) writes results to outFile. Use for bulk edits and audits across a big file. The script can await yieldNow() inside long loops.",
			inputSchema: RUN_JOB_SCHEMA,
		},
		async (args: RunJobArgs, extra: any) => {
			try {
				const out = await handleRunJob(deps, args, extra?.signal);
				const isError = "error" in out;
				return { content: [{ type: "text" as const, text: JSON.stringify(isError ? out : { success: true, ...out }) }], ...(isError ? { isError: true } : {}) };
			} catch (err) {
				logger.error({ err }, "figma_run_job failed");
				return { content: [{ type: "text" as const, text: JSON.stringify({ error: errText(err) }) }], isError: true };
			}
		},
	);
}
