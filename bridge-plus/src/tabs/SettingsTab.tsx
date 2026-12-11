import { updateSettings, useStore } from "../store";
import { Seg, useT } from "../ui";

const WATCHDOG = [2000, 4000, 8000, 15000];
const SLOW = [1000, 3000, 5000, 10000];

export function SettingsTab() {
	const t = useT();
	const s = useStore((st) => st.settings);

	return (
		<>
			<section class="bp-section">
				<div class="bp-field">
					<span>{t.language}</span>
					<Seg
						label={t.language}
						value={s.lang}
						onChange={(lang) => updateSettings({ lang })}
						options={[
							{ value: "en", label: "English" },
							{ value: "fa", label: "فارسی" },
						]}
					/>
				</div>
				<label class="bp-field">
					<span>{t.watchdog}</span>
					<select class="bp-select" value={String(s.watchdogMs)} onChange={(e) => updateSettings({ watchdogMs: Number((e.target as HTMLSelectElement).value) })}>
						{WATCHDOG.map((ms) => (
							<option key={ms} value={String(ms)}>
								{t.ms(ms)}
							</option>
						))}
					</select>
				</label>
				<label class="bp-field">
					<span>{t.slowThreshold}</span>
					<select class="bp-select" value={String(s.slowMs)} onChange={(e) => updateSettings({ slowMs: Number((e.target as HTMLSelectElement).value) })}>
						{SLOW.map((ms) => (
							<option key={ms} value={String(ms)}>
								{t.ms(ms)}
							</option>
						))}
					</select>
				</label>
			</section>

			<section class="bp-section">
				<h2 class="bp-section-title">{t.about}</h2>
				<p class="bp-hint">{t.aboutText}</p>
			</section>
		</>
	);
}
