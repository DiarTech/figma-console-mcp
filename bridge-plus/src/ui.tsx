// Small shared pieces: icons, hooks, segmented control, dialog.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { dictionaries } from "./i18n";
import { useStore } from "./store";

export function useT() {
	const lang = useStore((s) => s.settings.lang);
	return dictionaries[lang];
}

/** Re-renders every `ms` while `active`, for elapsed-time readouts. */
export function useNow(ms = 1000, active = true) {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (!active) return;
		const id = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(id);
	}, [ms, active]);
	return now;
}

export function formatTime(ts: number) {
	const d = new Date(ts);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const paths = {
	expand: "M4 6l4 4 4-4",
	collapse: "M4 10l4-4 4 4",
	close: "M4 4l8 8M12 4l-8 8",
	grip: "M10 14L14 10M6 14L14 6",
	copy: "M5 5V3h8v8h-2M3 5h8v8H3z",
	trash: "M3 4h10M6 4V3h4v1M5 4l1 9h4l1-9",
} as const;

export function Icon({ name }: { name: keyof typeof paths }) {
	return (
		<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
			<path d={paths[name]} />
		</svg>
	);
}

export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
	return (
		<div class="bp-seg" role="group" aria-label={label}>
			{options.map((o) => (
				<button type="button" key={o.value} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
					{o.label}
				</button>
			))}
		</div>
	);
}

export function Dialog({ children, onClose }: { children: ComponentChildren; onClose: () => void }) {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div class="bp-dialog-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
			<div class="bp-dialog" role="alertdialog" aria-modal="true">
				{children}
			</div>
		</div>
	);
}

/** Clipboard API is often blocked in plugin iframes; fall back to execCommand. */
export function copyText(text: string): boolean {
	const ta = document.createElement("textarea");
	ta.value = text;
	ta.setAttribute("readonly", "");
	ta.style.position = "fixed";
	ta.style.opacity = "0";
	document.body.appendChild(ta);
	ta.select();
	let ok = false;
	try {
		ok = document.execCommand("copy");
	} catch {
		ok = false;
	}
	ta.remove();
	return ok;
}
