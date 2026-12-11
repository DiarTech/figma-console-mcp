import { useEffect, useRef } from "preact/hooks";
import { resizeWindow } from "./bridge";
import { type Tab, updateSettings, useStore } from "./store";
import { ActivityTab } from "./tabs/ActivityTab";
import { DashboardTab } from "./tabs/DashboardTab";
import { ProcessesTab } from "./tabs/ProcessesTab";
import { SettingsTab } from "./tabs/SettingsTab";
import { StatusTab } from "./tabs/StatusTab";
import { Icon, useT } from "./ui";

const BAR = { width: 280, height: 40 };
const MIN = { width: 300, height: 280 };
const MAX = { width: 900, height: 1200 };

function applySize(expanded: boolean, width: number, height: number) {
	if (expanded) resizeWindow(width, height);
	else resizeWindow(BAR.width, BAR.height);
}

function Bar() {
	const t = useT();
	const expanded = useStore((s) => s.settings.expanded);
	const status = useStore((s) => s.status);
	const connections = useStore((s) => s.connections.length);
	const running = useStore((s) => s.running.length);
	const busy = useStore((s) => s.busySince !== null);
	const label =
		status.state === "active" ? t.stateActive : status.state === "loading" ? t.stateLoading : status.state === "error" ? t.stateError : status.state === "paused" ? t.statePaused : t.stateUnknown;

	return (
		<div class="bp-bar" onClick={() => !expanded && updateSettings({ expanded: true })} style={{ cursor: expanded ? "default" : "pointer" }}>
			<span class={`bp-dot ${status.state}`} aria-hidden="true" />
			<span class="bp-bar-text" role="status">
				{label}
				{status.state === "active" && connections > 1 && <small>×{t.num(connections)}</small>}
			</span>
			{busy ? (
				<span class="bp-badge busy">{t.figmaBusy}</span>
			) : (
				running > 0 && <span class="bp-badge">{t.num(running)}</span>
			)}
			<button
				type="button"
				class="bp-icon-btn"
				aria-label={expanded ? t.collapse : t.expand}
				title={expanded ? t.collapse : t.expand}
				onClick={(e) => {
					e.stopPropagation();
					updateSettings({ expanded: !expanded });
				}}
			>
				<Icon name={expanded ? "collapse" : "expand"} />
			</button>
		</div>
	);
}

function Tabs() {
	const t = useT();
	const tab = useStore((s) => s.settings.tab);
	const running = useStore((s) => s.running.length);
	const errors = useStore((s) => s.history.filter((h) => !h.ok).length);
	const tabs: { id: Tab; label: string; count?: number; alert?: boolean }[] = [
		{ id: "status", label: t.tabStatus },
		{ id: "processes", label: t.tabProcesses, count: running || errors || undefined, alert: !running && errors > 0 },
		{ id: "activity", label: t.tabActivity },
		{ id: "dashboard", label: t.tabDashboard },
		{ id: "settings", label: t.tabSettings },
	];
	return (
		<div class="bp-tabs" role="tablist">
			{tabs.map((x) => (
				<button type="button" role="tab" key={x.id} aria-selected={tab === x.id} class="bp-tab" onClick={() => updateSettings({ tab: x.id })}>
					{x.label}
					{x.count !== undefined && <span class={`bp-count${x.alert ? " alert" : ""}`}>{t.num(x.count)}</span>}
				</button>
			))}
		</div>
	);
}

/** Drag the corner to resize; the size is saved on release. */
function Grip() {
	const drag = useRef<{ x: number; y: number; w: number; h: number; last: { w: number; h: number } } | null>(null);
	const onMove = (e: PointerEvent) => {
		const d = drag.current;
		if (!d) return;
		const w = Math.min(MAX.width, Math.max(MIN.width, Math.round(d.w + e.screenX - d.x)));
		const h = Math.min(MAX.height, Math.max(MIN.height, Math.round(d.h + e.screenY - d.y)));
		if (w !== d.last.w || h !== d.last.h) {
			d.last = { w, h };
			resizeWindow(w, h);
		}
	};
	const onUp = (e: PointerEvent) => {
		const d = drag.current;
		(e.target as Element).releasePointerCapture?.(e.pointerId);
		drag.current = null;
		if (d) updateSettings({ width: d.last.w, height: d.last.h });
	};
	return (
		<div
			class="bp-grip"
			aria-hidden="true"
			onPointerDown={(e) => {
				(e.target as Element).setPointerCapture(e.pointerId);
				const w = window.innerWidth;
				const h = window.innerHeight;
				drag.current = { x: e.screenX, y: e.screenY, w, h, last: { w, h } };
			}}
			onPointerMove={onMove}
			onPointerUp={onUp}
			onPointerCancel={onUp}
		>
			<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
				<path d="M10 14L14 10M6 14L14 6" />
			</svg>
		</div>
	);
}

export function App() {
	const ready = useStore((s) => s.ready);
	const s = useStore((st) => st.settings);

	// Upstream's ResizeObserver may still post its own size once after load, so
	// re-assert ours a few times; after that only our own changes resize.
	useEffect(() => {
		if (!ready) return;
		applySize(s.expanded, s.width, s.height);
		const timers = [120, 400, 1200].map((ms) => setTimeout(() => applySize(s.expanded, s.width, s.height), ms));
		return () => timers.forEach(clearTimeout);
	}, [ready, s.expanded]);

	if (!ready) return null;
	const dir = s.lang === "fa" ? "rtl" : "ltr";
	const root = document.getElementById("bp-root");
	if (root) {
		root.setAttribute("dir", dir);
		root.setAttribute("lang", s.lang);
		root.classList.toggle("bp-expanded", s.expanded);
	}

	return (
		<>
			<Bar />
			{s.expanded && (
				<>
					<Tabs />
					<div class="bp-body" role="tabpanel">
						<div hidden={s.tab !== "status"} style={{ display: s.tab === "status" ? "contents" : "none" }}>
							<StatusTab />
						</div>
						<div hidden={s.tab !== "processes"} style={{ display: s.tab === "processes" ? "contents" : "none" }}>
							<ProcessesTab />
						</div>
						<div hidden={s.tab !== "activity"} style={{ display: s.tab === "activity" ? "contents" : "none" }}>
							<ActivityTab />
						</div>
						<div hidden={s.tab !== "dashboard"} style={{ display: s.tab === "dashboard" ? "contents" : "none" }}>
							<DashboardTab />
						</div>
						<div hidden={s.tab !== "settings"} style={{ display: s.tab === "settings" ? "contents" : "none" }}>
							<SettingsTab />
						</div>
					</div>
					<Grip />
				</>
			)}
		</>
	);
}
