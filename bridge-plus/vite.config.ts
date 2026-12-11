import { resolve } from "node:path";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

// Builds the Bridge Plus UI layer as one self-contained IIFE script + one CSS
// string. build.mjs injects both into the upstream ui.html.
export default defineConfig({
	plugins: [preact()],
	build: {
		outDir: resolve(import.meta.dirname, ".build"),
		emptyOutDir: true,
		cssCodeSplit: false,
		assetsInlineLimit: 100_000_000,
		lib: {
			entry: resolve(import.meta.dirname, "src/main.tsx"),
			name: "BridgePlus",
			formats: ["iife"],
			fileName: () => "bridge-plus.js",
		},
		rollupOptions: {
			output: { assetFileNames: "bridge-plus.[ext]" },
		},
		target: "es2019",
		minify: true,
	},
});
