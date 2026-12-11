import { useState } from "preact/hooks";
import { bpSend } from "../bridge";
import { clearHistory, useStore } from "../store";
import { Dialog, formatTime, useNow, useT } from "../ui";

export function ProcessesTab() {
	const t = useT();
	const running = useStore((s) => s.running);
	const history = useStore((s) => s.history);
	const busySince = useStore((s) => s.busySince);
	const now = useNow(1000, running.length > 0 || busySince !== null);
	const [confirmClose, setConfirmClose] = useState(false);
	const oldest = running[0];

	return (
		<>
			{busySince !== null ? (
				<div class="bp-banner" role="alert">
					<div>
						<strong>{t.figmaBusy}</strong>
						<br />
						{oldest ? t.figmaBusyFor(oldest.summary, Math.round((now - oldest.startedAt) / 1000)) : t.figmaSilent(Math.round((now - busySince) / 1000))}
					</div>
				</div>
			) : (
				<p class="bp-hint bp-ok">● {t.figmaResponsive}</p>
			)}

			<section class="bp-section">
				<h2 class="bp-section-title">{t.running}</h2>
				{running.length === 0 ? (
					<div class="bp-empty">{t.nothingRunning}</div>
				) : (
					<div class="bp-list">
						{running.map((r) => (
							<div class="bp-item" key={r.id}>
								<span class="bp-item-main" title={r.summary}>
									{r.summary}
								</span>
								<span class="bp-item-meta">{t.seconds(Math.max(0, Math.round((now - r.startedAt) / 1000)))}</span>
							</div>
						))}
					</div>
				)}
			</section>

			<section class="bp-section">
				<h2 class="bp-section-title">
					{t.slowHistory}
					{history.length > 0 && (
						<button type="button" class="bp-btn" onClick={clearHistory}>
							{t.clear}
						</button>
					)}
				</h2>
				{history.length === 0 ? (
					<div class="bp-empty">{t.noSlow}</div>
				) : (
					<div class="bp-list">
						{history.map((h) => (
							<div class="bp-item" key={h.id} title={h.error ?? h.summary}>
								<span class="bp-log-time">{t.num(formatTime(h.startedAt))}</span>
								<span class="bp-item-main">
									{h.summary}
									{h.error && <span class="bp-item-meta"> — {h.error}</span>}
								</span>
								<span class="bp-item-meta" style={{ color: h.ok ? "var(--color-waiting, #ffb700)" : "var(--color-error, #ff455b)" }}>
									{h.ok ? t.slow : t.failed} · {t.ms(h.ms)}
								</span>
							</div>
						))}
					</div>
				)}
			</section>

			<section class="bp-section">
				<div class="bp-card">
					<div class="bp-row">
						<button type="button" class="bp-btn" onClick={() => bpSend("RELOAD_UI", { requestId: `bp_reload_${Date.now()}` })}>
							{t.reloadUi}
						</button>
					</div>
					<p class="bp-hint">{t.reloadUiHint}</p>
				</div>
				<div class="bp-card">
					<div class="bp-row">
						<button type="button" class="bp-btn danger" onClick={() => setConfirmClose(true)}>
							{t.restartPlugin}
						</button>
					</div>
					<p class="bp-hint">{t.restartPluginHint}</p>
				</div>
			</section>

			{confirmClose && (
				<Dialog onClose={() => setConfirmClose(false)}>
					<p>{t.confirmClose}</p>
					<div class="bp-row">
						<button type="button" class="bp-btn" onClick={() => setConfirmClose(false)}>
							{t.cancel}
						</button>
						<button type="button" class="bp-btn primary" onClick={() => bpSend("BP_CLOSE")}>
							{t.closeNow}
						</button>
					</div>
				</Dialog>
			)}
		</>
	);
}
