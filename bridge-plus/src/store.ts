// One small store for the whole panel. Components read it with useStore and
// re-render when the part they read changes.

import { useEffect, useState } from "preact/hooks";
import {
	type CommandEvent,
	type ConnectionInfo,
	bpRequest,
	commandEnded,
	commandStarted,
	isPaused,
	isScanning,
	pluginMessage,
	readCloudStatus,
	readConnections,
	readUpstreamStatus,
	storageGet,
	storageSet,
	upstreamUpdateAvailable,
} from "./bridge";
import type { Lang } from "./i18n";

export type Tab = "status" | "processes" | "activity" | "dashboard" | "settings";

export interface Settings {
	lang: Lang;
	expanded: boolean;
	tab: Tab;
	width: number;
	height: number;
	watchdogMs: number;
	slowMs: number;
	watchTerms: string[];
}

export interface LogEntry {
	id: number;
	ts: number;
	kind: "command" | "console" | "system";
	level: "info" | "success" | "warn" | "error";
	text: string;
	ms?: number;
	cmdId?: number;
}

export interface Finished extends CommandEvent {
	ms: number;
}

export interface State {
	ready: boolean;
	settings: Settings;
	log: LogEntry[];
	running: CommandEvent[];
	history: Finished[];
	busySince: number | null;
	lastPong: number;
	status: ReturnType<typeof readUpstreamStatus>;
	connections: ConnectionInfo[];
	paused: boolean;
	scanning: boolean;
	updateAvailable: boolean;
	cloudStatus: string;
}

export const DEFAULT_SETTINGS: Settings = {
	lang: "en",
	expanded: false,
	tab: "status",
	width: 380,
	height: 560,
	watchdogMs: 4000,
	slowMs: 3000,
	watchTerms: [],
};

const LOG_MAX = 500;
const HISTORY_MAX = 100;

let state: State = {
	ready: false,
	settings: DEFAULT_SETTINGS,
	log: [],
	running: [],
	history: [],
	busySince: null,
	lastPong: Date.now(),
	status: { state: "unknown", text: "" },
	connections: [],
	paused: false,
	scanning: false,
	updateAvailable: false,
	cloudStatus: "",
};

const listeners = new Set<() => void>();

export function getState() {
	return state;
}

function set(patch: Partial<State>) {
	state = { ...state, ...patch };
	for (const fn of listeners) fn();
}

export function useStore<T>(select: (s: State) => T): T {
	const [value, setValue] = useState(() => select(state));
	useEffect(() => {
		const update = () => setValue(() => select(state));
		listeners.add(update);
		update();
		return () => {
			listeners.delete(update);
		};
	}, []);
	return value;
}

// --- settings -------------------------------------------------------------------

export function updateSettings(patch: Partial<Settings>) {
	const settings = { ...state.settings, ...patch };
	set({ settings });
	storageSet("settings", settings);
}

// --- log --------------------------------------------------------------------------

let logSeq = 0;
function pushLog(entry: Omit<LogEntry, "id" | "ts"> & { ts?: number }) {
	const e: LogEntry = { id: ++logSeq, ts: entry.ts ?? Date.now(), ...entry } as LogEntry;
	const log = state.log.length >= LOG_MAX ? state.log.slice(state.log.length - LOG_MAX + 1) : state.log.slice();
	log.push(e);
	set({ log });
}

export function clearLog() {
	set({ log: [] });
}

export function clearHistory() {
	set({ history: [] });
}

// --- wiring -------------------------------------------------------------------------

function refreshConnection() {
	set({
		status: readUpstreamStatus(),
		connections: readConnections(),
		paused: isPaused(),
		scanning: isScanning(),
		updateAvailable: upstreamUpdateAvailable(),
		cloudStatus: readCloudStatus(),
	});
}

let pinging = false;
async function ping() {
	if (pinging) return;
	pinging = true;
	try {
		await bpRequest("BP_PING", {}, 60 * 60 * 1000).promise;
		set({ lastPong: Date.now(), busySince: null });
	} catch {
		/* the long timeout only ends when the plugin is gone */
	} finally {
		pinging = false;
	}
}

function watchdogTick() {
	const now = Date.now();
	// A ping that hasn't come back within watchdogMs means the main thread is stuck.
	if (pinging && now - state.lastPong > state.settings.watchdogMs) {
		if (state.busySince === null) set({ busySince: state.lastPong });
	} else if (!pinging) {
		void ping();
	}
}

export async function initStore() {
	const saved = await storageGet<Partial<Settings>>("settings", {});
	set({ settings: { ...DEFAULT_SETTINGS, ...saved }, ready: true });

	commandStarted.on((ev) => {
		set({ running: [...state.running, ev] });
		pushLog({ kind: "command", level: "info", text: ev.summary, cmdId: ev.id });
	});

	commandEnded.on((ev) => {
		const ms = (ev.endedAt ?? Date.now()) - ev.startedAt;
		const running = state.running.filter((r) => r.id !== ev.id);
		const patch: Partial<State> = { running };
		if (!ev.ok || ms >= state.settings.slowMs) {
			const history = [{ ...ev, ms }, ...state.history].slice(0, HISTORY_MAX);
			patch.history = history;
		}
		// Update the command's log line in place with its outcome and duration.
		patch.log = state.log.map((e) =>
			e.cmdId === ev.id ? { ...e, ms, level: ev.ok ? "success" : "error", text: ev.ok ? e.text : `${e.text} — ${ev.error ?? "failed"}` } : e,
		);
		set(patch);
	});

	pluginMessage.on((msg) => {
		if (msg.type === "CONSOLE_CAPTURE") {
			const level = msg.level === "error" ? "error" : msg.level === "warn" ? "warn" : "info";
			pushLog({ kind: "console", level, text: String(msg.message ?? ""), ts: msg.timestamp });
		} else if (msg.type === "ERROR") {
			pushLog({ kind: "system", level: "error", text: String(msg.error ?? "Plugin error") });
		}
	});

	refreshConnection();
	setInterval(refreshConnection, 1000);
	setInterval(watchdogTick, 1000);
	void ping();
}
