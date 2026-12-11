// The seam between Bridge Plus and the upstream Desktop Bridge UI script.
//
// Everything here reads upstream globals or wraps window.sendPluginCommand; no
// upstream line is edited. If upstream renames one of these globals, the
// affected feature degrades (shows "unknown") instead of breaking the bridge.

type AnyFn = (...args: any[]) => any;
const w = window as unknown as Record<string, any>;

export interface CommandEvent {
	id: number;
	type: string;
	summary: string;
	startedAt: number;
	endedAt?: number;
	ok?: boolean;
	error?: string;
}

export interface ConnectionInfo {
	port: number | null;
	serverVersion: string | null;
	kind: "local" | "cloud";
}

type Listener<T> = (value: T) => void;

class Emitter<T> {
	private listeners = new Set<Listener<T>>();
	on(fn: Listener<T>) {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
	emit(v: T) {
		for (const fn of this.listeners) {
			try {
				fn(v);
			} catch (e) {
				console.error("[Bridge Plus] listener failed", e);
			}
		}
	}
}

export const commandStarted = new Emitter<CommandEvent>();
export const commandEnded = new Emitter<CommandEvent>();
export const pluginMessage = new Emitter<any>();

let seq = 0;

/** Wraps upstream's (already logging) sendPluginCommand so every bridge command is observed. */
export function installCommandTap() {
	const upstream = w.sendPluginCommand as AnyFn | undefined;
	if (typeof upstream !== "function" || (upstream as any).__bpTapped) return;
	const tapped = function (this: unknown, type: string, params: any, timeoutMs?: number) {
		const summarise = w.summariseCommand as AnyFn | undefined;
		let summary = type;
		try {
			if (typeof summarise === "function") summary = summarise(type, params) || type;
		} catch {
			/* keep the type */
		}
		const ev: CommandEvent = { id: ++seq, type, summary, startedAt: Date.now() };
		commandStarted.emit(ev);
		const done = (ok: boolean, error?: string) => commandEnded.emit({ ...ev, endedAt: Date.now(), ok, error });
		return Promise.resolve(upstream.call(this, type, params, timeoutMs)).then(
			(result: any) => {
				if (result && result.success === false) done(false, String(result.error ?? "failed"));
				else done(true);
				return result;
			},
			(err: unknown) => {
				done(false, err instanceof Error ? err.message : String(err));
				throw err;
			},
		);
	};
	(tapped as any).__bpTapped = true;
	w.sendPluginCommand = tapped;
}

export function installMessageTap() {
	window.addEventListener("message", (event) => {
		const msg = (event.data as any)?.pluginMessage;
		if (msg && typeof msg.type === "string") pluginMessage.emit(msg);
	});
}

// --- Talking to bp-code.js (main thread) ------------------------------------

let bpSeq = 0;
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number }>();

pluginMessage.on((msg) => {
	if (typeof msg.type !== "string" || !msg.type.startsWith("BP_") || !msg.requestId) return;
	const p = pending.get(msg.requestId);
	if (!p) return;
	pending.delete(msg.requestId);
	clearTimeout(p.timer);
	if (msg.success === false) p.reject(new Error(msg.error || "failed"));
	else p.resolve(msg);
});

function post(message: Record<string, unknown>) {
	parent.postMessage({ pluginMessage: message }, "*");
}

export function bpRequest<T = any>(type: string, params: Record<string, unknown> = {}, timeoutMs = 15000): { id: string; promise: Promise<T> } {
	const id = `bp_${++bpSeq}_${Date.now()}`;
	const promise = new Promise<T>((resolve, reject) => {
		const timer = window.setTimeout(() => {
			pending.delete(id);
			reject(new Error("timeout"));
		}, timeoutMs);
		pending.set(id, { resolve, reject, timer });
		post({ type, requestId: id, ...params });
	});
	return { id, promise };
}

export function bpSend(type: string, params: Record<string, unknown> = {}) {
	post({ type, ...params });
}

export async function storageGet<T>(key: string, fallback: T): Promise<T> {
	try {
		const res = await bpRequest("BP_STORAGE_GET", { key }, 3000).promise;
		return res.value === null || res.value === undefined ? fallback : (res.value as T);
	} catch {
		return fallback;
	}
}

export function storageSet(key: string, value: unknown) {
	bpRequest("BP_STORAGE_SET", { key, value }, 3000).promise.catch(() => {});
}

export function resizeWindow(width: number, height: number) {
	bpSend("BP_RESIZE", { width, height });
}

// --- Upstream connection state ------------------------------------------------

export function readConnections(): ConnectionInfo[] {
	const get = w.__wsGetActiveConnections as AnyFn | undefined;
	if (typeof get !== "function") return [];
	try {
		return (get() as any[]).map((c) => ({
			port: typeof c.port === "number" ? c.port : null,
			serverVersion: c.serverVersion ?? c.serverInfo?.serverVersion ?? null,
			// Upstream stores a cloud connection with its label (a string) in the port slot.
			kind: typeof c.port === "string" ? "cloud" : "local",
		}));
	} catch {
		return [];
	}
}

export const isPaused = (): boolean => (typeof w.__wsIsPaused === "function" ? !!w.__wsIsPaused() : false);
export const isScanning = (): boolean => (typeof w.__wsIsScanning === "function" ? !!w.__wsIsScanning() : false);

/** The upstream status pill, read from its (hidden) DOM: the single source of truth upstream keeps. */
export function readUpstreamStatus(): { state: "loading" | "active" | "error" | "paused" | "unknown"; text: string } {
	const dot = document.getElementById("status-dot");
	const text = document.getElementById("status-state")?.textContent?.trim() ?? "";
	const cls = dot?.className ?? "";
	const state = /\bactive\b/.test(cls) ? "active" : /\berror\b/.test(cls) ? "error" : /\bpaused\b/.test(cls) ? "paused" : /\bloading\b/.test(cls) ? "loading" : "unknown";
	return { state, text };
}

export function upstreamUpdateAvailable(): boolean {
	const el = document.getElementById("update-banner");
	return !!el && getComputedStyle(el).display !== "none";
}

export function readCloudStatus(): string {
	return document.getElementById("cloud-status")?.textContent?.trim() ?? "";
}

export function call(name: string, ...args: unknown[]) {
	const fn = w[name] as AnyFn | undefined;
	if (typeof fn === "function") return fn(...args);
	console.warn(`[Bridge Plus] upstream ${name} is missing`);
}

/** Pairs with the cloud relay through upstream's own flow (it reads #cloud-code). */
export function cloudPair(code: string) {
	const input = document.getElementById("cloud-code") as HTMLInputElement | null;
	if (input) input.value = code;
	call("cloudConnect");
}

/** Upstream auto-sizes the window to its own markup; Bridge Plus owns the size instead. */
export function silenceUpstreamResize() {
	w.sendResize = () => {};
	w.autoResize = () => {};
}
