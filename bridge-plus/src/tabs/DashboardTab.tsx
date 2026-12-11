import { useEffect, useRef, useState } from "preact/hooks";
import { bpRequest, bpSend } from "../bridge";
import { updateSettings, useStore } from "../store";
import { formatTime, Seg, useT } from "../ui";

type Scope = "page" | "file";

interface Stats {
	scope: Scope;
	pageName: string;
	nodes: number;
	components: number;
	componentSets: number;
	instances: number;
	texts: number;
	collections: number;
	variables: number;
	paintStyles: number;
	textStyles: number;
	effectStyles: number;
	unboundFills: number;
	unboundSample: { id: string; name: string; type: string }[];
}

interface WatchResult {
	term: string;
	count: number;
	nodes: { id: string; name: string; page: string; preview: string }[];
}

const SCAN_TIMEOUT = 10 * 60 * 1000;

function focus(nodeId: string) {
	bpRequest("BP_FOCUS", { nodeId }).promise.catch(() => {});
}

/** One cancellable BP_ job: runs, reports, and can be stopped between chunks. */
function useJob<T>() {
	const [running, setRunning] = useState(false);
	const [error, setError] = useState("");
	const job = useRef<string | null>(null);
	useEffect(() => () => {
		if (job.current) bpSend("BP_CANCEL", { jobId: job.current });
	}, []);
	const run = async (type: string, params: Record<string, unknown>, onDone: (data: T) => void) => {
		const req = bpRequest<{ data: T }>(type, params, SCAN_TIMEOUT);
		job.current = req.id;
		setRunning(true);
		setError("");
		try {
			onDone((await req.promise).data);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (msg !== "cancelled") setError(msg);
		} finally {
			job.current = null;
			setRunning(false);
		}
	};
	const stop = () => job.current && bpSend("BP_CANCEL", { jobId: job.current });
	return { running, error, run, stop };
}

export function DashboardTab() {
	const t = useT();
	const lang = useStore((s) => s.settings.lang);
	const terms = useStore((s) => s.settings.watchTerms);
	const [scope, setScope] = useState<Scope>("page");
	const [stats, setStats] = useState<{ at: number; data: Stats } | null>(null);
	const [watch, setWatch] = useState<{ at: number; results: WatchResult[] } | null>(null);
	const [draft, setDraft] = useState(terms.join("\n"));
	const [open, setOpen] = useState<string | null>(null);
	const scan = useJob<Stats>();
	const check = useJob<{ results: WatchResult[] }>();
	const n = (v: number) => v.toLocaleString(lang === "fa" ? "fa-IR" : "en-US");

	const saveTerms = () => {
		const list = draft
			.split("\n")
			.map((s) => s.trim())
			.filter(Boolean);
		updateSettings({ watchTerms: Array.from(new Set(list)) });
		return list;
	};

	const tiles: [string, number, boolean?][] = stats
		? [
				[t.layers, stats.data.nodes],
				[t.components, stats.data.components],
				[t.componentSets, stats.data.componentSets],
				[t.instances, stats.data.instances],
				[t.textLayers, stats.data.texts],
				[t.variables, stats.data.variables],
				[t.collections, stats.data.collections],
				[t.paintStyles, stats.data.paintStyles],
				[t.textStyles, stats.data.textStyles],
				[t.effectStyles, stats.data.effectStyles],
				[t.unboundFills, stats.data.unboundFills, stats.data.unboundFills > 0],
			]
		: [];

	return (
		<>
			<div class="bp-row">
				<Seg
					label={t.tabDashboard}
					value={scope}
					onChange={setScope}
					options={[
						{ value: "page", label: t.scopePage },
						{ value: "file", label: t.scopeFile },
					]}
				/>
				<span class="bp-spacer" />
				{scan.running ? (
					<button type="button" class="bp-btn" onClick={scan.stop}>
						{t.stop}
					</button>
				) : (
					<button type="button" class="bp-btn primary" onClick={() => scan.run("BP_STATS", { scope }, (data) => setStats({ at: Date.now(), data }))}>
						{t.scan}
					</button>
				)}
			</div>

			{scan.running && <p class="bp-hint">{t.scanning}</p>}
			{scan.error && <p class="bp-hint" style={{ color: "var(--color-error, #ff455b)" }}>{scan.error}</p>}

			{!stats && !scan.running ? (
				<div class="bp-empty">{t.notScanned}</div>
			) : (
				stats && (
					<section class="bp-section">
						<p class="bp-hint">
							{t.scannedAt(t.num(formatTime(stats.at)))} · {stats.data.scope === "page" ? stats.data.pageName : t.scopeFile}
						</p>
						<div class="bp-stats">
							{tiles.map(([label, value, warn]) => (
								<div class={`bp-stat${warn ? " warn" : ""}`} key={label}>
									<span class="bp-stat-value">{n(value)}</span>
									<span class="bp-stat-label">{label}</span>
								</div>
							))}
						</div>
						{stats.data.unboundSample.length > 0 && (
							<>
								<p class="bp-hint">{t.unboundHint}</p>
								<div class="bp-list" style={{ maxHeight: "160px", overflowY: "auto" }}>
									{stats.data.unboundSample.map((node) => (
										<button type="button" class="bp-item" key={node.id} onClick={() => focus(node.id)}>
											<span class="bp-item-main">{node.name}</span>
											<span class="bp-item-meta">{node.type}</span>
										</button>
									))}
								</div>
							</>
						)}
					</section>
				)
			)}

			<section class="bp-section">
				<h2 class="bp-section-title">{t.textWatch}</h2>
				<p class="bp-hint">{t.textWatchHint}</p>
				<textarea class="bp-textarea" placeholder={t.addTerms} aria-label={t.textWatch} value={draft} onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)} />
				<div class="bp-row">
					<button type="button" class="bp-btn" onClick={saveTerms}>
						{t.saveTerms}
					</button>
					<span class="bp-spacer" />
					{check.running ? (
						<button type="button" class="bp-btn" onClick={check.stop}>
							{t.stop}
						</button>
					) : (
						<button
							type="button"
							class="bp-btn primary"
							disabled={!draft.trim()}
							onClick={() => {
								const list = saveTerms();
								check.run("BP_FIND_TEXT", { scope, terms: list }, (data) => setWatch({ at: Date.now(), results: data.results }));
							}}
						>
							{t.runWatch}
						</button>
					)}
				</div>
				{check.error && <p class="bp-hint" style={{ color: "var(--color-error, #ff455b)" }}>{check.error}</p>}
				{watch && (
					<div class="bp-list">
						{watch.results.map((r) => (
							<div key={r.term}>
								<button type="button" class="bp-item" disabled={!r.count} aria-expanded={open === r.term} onClick={() => setOpen(open === r.term ? null : r.term)}>
									<span class="bp-item-main">{r.term}</span>
									<span class={`bp-item-meta${r.count ? "" : " bp-ok"}`} style={r.count ? { color: "var(--color-waiting, #ffb700)" } : undefined}>
										{r.count ? t.found(r.count) : t.allClear}
									</span>
								</button>
								{open === r.term &&
									r.nodes.map((node) => (
										<button type="button" class="bp-item" key={node.id} style={{ paddingInlineStart: "20px" }} onClick={() => focus(node.id)}>
											<span class="bp-item-main" title={node.preview}>
												{node.preview}
											</span>
											<span class="bp-item-meta">{node.page}</span>
										</button>
									))}
							</div>
						))}
					</div>
				)}
			</section>
		</>
	);
}
