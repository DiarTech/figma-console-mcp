import { useState } from "preact/hooks";
import { call, cloudPair } from "../bridge";
import { useStore } from "../store";
import { useT } from "../ui";

export function StatusTab() {
	const t = useT();
	const status = useStore((s) => s.status);
	const connections = useStore((s) => s.connections);
	const paused = useStore((s) => s.paused);
	const scanning = useStore((s) => s.scanning);
	const update = useStore((s) => s.updateAvailable);
	const cloudStatus = useStore((s) => s.cloudStatus);
	const [code, setCode] = useState("");

	return (
		<>
			{update && (
				<div class="bp-banner" role="status">
					{t.updateAvailable}
				</div>
			)}

			<section class="bp-section">
				<h2 class="bp-section-title">
					{t.connections}
					<span class="bp-row">
						<button type="button" class="bp-btn" disabled={scanning} onClick={() => call("__wsManualScan")}>
							{t.scanNow}
						</button>
						<button type="button" class="bp-btn" onClick={() => call("toggleLocalConnection")}>
							{paused ? t.resume : t.pause}
						</button>
					</span>
				</h2>
				{status.text && <p class="bp-hint">{status.text}</p>}
				{connections.length === 0 ? (
					<div class="bp-empty">{t.noConnections}</div>
				) : (
					<div class="bp-list">
						{connections.map((c, i) => (
							<div class="bp-item" key={i}>
								<span class="bp-item-main">
									{c.kind === "cloud" ? t.cloud : t.local}
									{c.port !== null && (
										<span class="bp-item-meta">
											{" "}
											· {t.port} {c.port}
										</span>
									)}
								</span>
								{c.serverVersion && <span class="bp-item-meta bp-mono">v{c.serverVersion}</span>}
							</div>
						))}
					</div>
				)}
			</section>

			<section class="bp-section">
				<h2 class="bp-section-title">{t.cloudPairing}</h2>
				<p class="bp-hint">{t.cloudHelp}</p>
				<form
					class="bp-row"
					onSubmit={(e) => {
						e.preventDefault();
						if (code.trim()) cloudPair(code.trim().toUpperCase());
					}}
				>
					<input
						class="bp-input bp-mono"
						style={{ flex: 1, textTransform: "uppercase", letterSpacing: "2px", direction: "ltr" }}
						maxLength={6}
						aria-label={t.pairingCode}
						placeholder={t.pairingCode}
						value={code}
						onInput={(e) => setCode((e.target as HTMLInputElement).value)}
					/>
					<button type="submit" class="bp-btn primary" disabled={code.trim().length < 6}>
						{t.connect}
					</button>
				</form>
				{cloudStatus && <p class="bp-hint">{cloudStatus}</p>}
			</section>
		</>
	);
}
