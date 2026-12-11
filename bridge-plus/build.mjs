// Builds the Bridge Plus plugin into bridge-plus/dist.
//
//   dist/ui.html  = upstream figma-desktop-bridge/ui.html, untouched, plus the
//                   Bridge Plus layer (CSS, root element, script) injected.
//   dist/code.js  = upstream figma-desktop-bridge/code.js, untouched, plus
//                   code/bp-code.js appended.
//
// The upstream transport (WebSocket pool, port discovery, cloud relay, command
// relay) keeps running exactly as shipped; the Bridge Plus layer reads its
// globals and hides its original markup.

import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import subsetFont from "subset-font";
import { build } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const upstreamDir = resolve(here, "../figma-desktop-bridge");
const distDir = resolve(here, "dist");
const require = createRequire(import.meta.url);

// Persian + Arabic letters, Persian/Arabic/Latin digits, Latin, punctuation.
function fontCharset() {
	let s = "";
	for (let c = 0x20; c <= 0x7e; c++) s += String.fromCharCode(c);
	for (let c = 0x0600; c <= 0x06ff; c++) s += String.fromCharCode(c);
	s += "‌‍«»–—…•×→←✓";
	return s;
}

let fontCss = null;
async function buildFontCss() {
	if (fontCss) return fontCss;
	const pkgDir = dirname(require.resolve("vazirmatn/package.json"));
	const faces = [
		{ file: "Vazirmatn-Regular.woff2", weight: 400 },
		{ file: "Vazirmatn-Medium.woff2", weight: 500 },
		{ file: "Vazirmatn-SemiBold.woff2", weight: 600 },
	];
	const parts = [];
	for (const face of faces) {
		const src = findFile(pkgDir, face.file);
		const subset = await subsetFont(readFileSync(src), fontCharset(), { targetFormat: "woff2" });
		parts.push(
			`@font-face{font-family:"BP Vazirmatn";font-weight:${face.weight};font-display:block;` +
				`src:url(data:font/woff2;base64,${Buffer.from(subset).toString("base64")}) format("woff2")}`,
		);
	}
	fontCss = parts.join("");
	return fontCss;
}

function findFile(root, name) {
	const candidates = [
		join(root, "fonts/webfonts", name),
		join(root, "fonts", name),
		join(root, "misc/UI/fonts/webfonts", name),
	];
	for (const c of candidates) if (existsSync(c)) return c;
	throw new Error(`Font ${name} not found under ${root}`);
}

function inject(html, marker, insert, where) {
	const i = where === "last" ? html.lastIndexOf(marker) : html.indexOf(marker);
	if (i === -1) throw new Error(`Marker ${marker} not found in upstream ui.html`);
	return html.slice(0, i) + insert + html.slice(i);
}

async function run() {
	const started = Date.now();
	await build({ configFile: resolve(here, "vite.config.ts"), logLevel: "warn" });

	const js = readFileSync(resolve(here, ".build/bridge-plus.js"), "utf8").replace(/<\/script/gi, "<\\/script");
	const cssPath = resolve(here, ".build/bridge-plus.css");
	const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
	const font = await buildFontCss();

	let ui = readFileSync(join(upstreamDir, "ui.html"), "utf8");
	// The upstream markup stays in the DOM (its script reads and writes those
	// elements) but is never shown.
	const hideUpstream = "body>.wrap{display:none!important}";
	ui = inject(ui, "</head>", `<style id="bp-style">${font}${hideUpstream}${css}</style>\n`);
	ui = ui.replace(/<body[^>]*>/, (m) => `${m}\n  <div id="bp-root"></div>`);
	ui = inject(ui, "</body>", `<script id="bp-script">${js}</script>\n`, "last");

	const code = `${readFileSync(join(upstreamDir, "code.js"), "utf8")}\n\n${readFileSync(resolve(here, "code/bp-code.js"), "utf8")}`;

	mkdirSync(distDir, { recursive: true });
	writeFileSync(join(distDir, "ui.html"), ui);
	writeFileSync(join(distDir, "code.js"), code);
	const kb = (s) => `${Math.round(Buffer.byteLength(s) / 1024)} KB`;
	console.log(`Bridge Plus built in ${Date.now() - started} ms — ui.html ${kb(ui)}, code.js ${kb(code)}`);
}

await run();

if (process.argv.includes("--watch")) {
	let timer = null;
	const rebuild = () => {
		clearTimeout(timer);
		timer = setTimeout(() => run().catch((e) => console.error(e.message)), 150);
	};
	for (const dir of [resolve(here, "src"), resolve(here, "code"), upstreamDir]) {
		watch(dir, { recursive: true }, rebuild);
	}
	console.log("Watching for changes…");
}
