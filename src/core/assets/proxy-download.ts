/**
 * Local Mode image download through a proxy, for figma_import_image's url.
 *
 * Node's fetch can't use a SOCKS proxy, and some image CDNs answer 403 to
 * direct requests from some networks. When FIGMA_IMAGE_PROXY (or, failing
 * that, ALL_PROXY / HTTPS_PROXY) is set, the download goes through curl, which
 * ships with Windows 10+, macOS and most Linux systems and speaks http(s),
 * socks5 and socks5h proxies.
 *
 *   FIGMA_IMAGE_PROXY=socks5h://127.0.0.1:10808
 */

import { spawn } from "node:child_process";
import { URL_FETCH_TIMEOUT_MS, URL_MAX_BYTES } from "./image-url.js";

export function imageProxyFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
	return env.FIGMA_IMAGE_PROXY || env.ALL_PROXY || env.all_proxy || env.HTTPS_PROXY || env.https_proxy || null;
}

export function curlArgs(url: string, proxy: string): string[] {
	return [
		"--silent",
		"--show-error",
		"--fail",
		"--location",
		"--max-redirs",
		"5",
		"--max-time",
		String(Math.round(URL_FETCH_TIMEOUT_MS / 1000)),
		"--max-filesize",
		String(URL_MAX_BYTES),
		"--proxy",
		proxy,
		"--header",
		"Accept: image/png,image/jpeg,image/gif;q=0.9,image/*;q=0.2",
		"--user-agent",
		"figma-console-mcp (image import)",
		"--",
		url,
	];
}

export function curlDownload(url: string, proxy: string): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		// Arguments go to curl directly (no shell), so the URL can't inject anything.
		const child = spawn("curl", curlArgs(url, proxy), { windowsHide: true });
		const chunks: Buffer[] = [];
		let size = 0;
		let stderr = "";
		child.stdout.on("data", (b: Buffer) => {
			size += b.length;
			if (size > URL_MAX_BYTES) {
				child.kill();
				reject(new Error(`is over the ${URL_MAX_BYTES / 1048576} MB limit`));
				return;
			}
			chunks.push(b);
		});
		child.stderr.on("data", (b: Buffer) => {
			stderr += b.toString();
		});
		child.on("error", (e) => reject(new Error(`couldn't run curl for the proxy download (${e.message})`)));
		child.on("close", (code) => {
			if (code === 0) resolve(new Uint8Array(Buffer.concat(chunks)));
			else reject(new Error(`failed through the proxy: ${stderr.trim().slice(0, 300) || `curl exit ${code}`}`));
		});
	});
}

/** The download function for AssetToolsOptions.download, or undefined when no proxy is set. */
export function createProxyDownloader(env: NodeJS.ProcessEnv = process.env): ((url: string) => Promise<Uint8Array>) | undefined {
	const proxy = imageProxyFromEnv(env);
	if (!proxy) return undefined;
	return (url) => curlDownload(url, proxy);
}
