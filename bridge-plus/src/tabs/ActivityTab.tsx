import { useMemo, useState } from "preact/hooks";
import { clearLog, type LogEntry, useStore } from "../store";
import { copyText, formatTime, Seg, useT } from "../ui";

type Filter = "all" | "errors" | "commands" | "console";

function matches(e: LogEntry, filter: Filter, q: string) {
	if (filter === "errors" && e.level !== "error") return false;
	if (filter === "commands" && e.kind !== "command") return false;
	if (filter === "console" && e.kind !== "console") return false;
	return !q || e.text.toLowerCase().includes(q);
}

export function ActivityTab() {
	const t = useT();
	const log = useStore((s) => s.log);
	const [filter, setFilter] = useState<Filter>("all");
	const [query, setQuery] = useState("");
	const [copied, setCopied] = useState(false);
	const q = query.trim().toLowerCase();
	const shown = useMemo(() => log.filter((e) => matches(e, filter, q)).reverse(), [log, filter, q]);

	const copy = () => {
		if (copyText(JSON.stringify(shown, null, 2))) {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		}
	};

	return (
		<>
			<div class="bp-row">
				<Seg
					label={t.tabActivity}
					value={filter}
					onChange={setFilter}
					options={[
						{ value: "all", label: t.filterAll },
						{ value: "errors", label: t.filterErrors },
						{ value: "commands", label: t.filterCommands },
						{ value: "console", label: t.filterConsole },
					]}
				/>
				<input class="bp-input" style={{ flex: 1, minWidth: "80px" }} placeholder={t.searchLog} aria-label={t.searchLog} value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
			</div>
			<div class="bp-row">
				<span class="bp-hint">{shown.length.toLocaleString()}</span>
				<span class="bp-spacer" />
				<button type="button" class="bp-btn" disabled={!shown.length} onClick={copy}>
					{copied ? t.copied : t.copyJson}
				</button>
				<button type="button" class="bp-btn" disabled={!log.length} onClick={clearLog}>
					{t.clear}
				</button>
			</div>
			{shown.length === 0 ? (
				<div class="bp-empty">{t.emptyLog}</div>
			) : (
				<div class="bp-log" role="log">
					{shown.map((e) => (
						<div key={e.id} class={`bp-log-line ${e.level} ${e.kind}`}>
							<span class="bp-log-time">{formatTime(e.ts)}</span>
							<span class="bp-log-text">{e.text}</span>
							{e.ms !== undefined && <span class="bp-log-ms">{t.ms(e.ms)}</span>}
						</div>
					))}
				</div>
			)}
		</>
	);
}
