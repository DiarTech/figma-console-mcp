/**
 * images[].url for figma_import_image: the server downloads the image and
 * hands it on as base64, so the model never has to fetch or encode anything.
 *
 * Runs before argument normalization: an image given by url leaves here as an
 * image given by data, and every later rule (formats, sizes, chunks) applies
 * unchanged. The download happens in Node, so browser CORS rules don't apply.
 * With FIGMA_IMAGE_PROXY / ALL_PROXY / HTTPS_PROXY set, Local Mode downloads
 * through curl instead (./proxy-download), which also speaks SOCKS.
 */

import { encodeBase64, type ImageInputArg, type ImportImageArgs } from "./image-plan.js";

export const URL_FETCH_TIMEOUT_MS = 30_000;
export const URL_MAX_BYTES = 8 * 1024 * 1024;
const MAX_URLS_PER_CALL = 50;
const URL_CONCURRENCY = 4;

// Ask for formats Figma can read; content-negotiating CDNs then skip WebP/AVIF.
const ACCEPT = "image/png,image/jpeg,image/gif;q=0.9,image/*;q=0.2";

export interface UrlFetchOutcome {
	args: ImportImageArgs;
	error?: string;
	hint?: string;
}

type Fetcher = typeof fetch;

/** "https://x.com/a/photo-1.jpg?w=2" → "photo-1". */
export function nameFromUrl(url: string): string | undefined {
	try {
		const last = new URL(url).pathname.split("/").filter(Boolean).pop();
		if (!last) return undefined;
		const stem = decodeURIComponent(last).replace(/\.[a-z0-9]{2,5}$/i, "");
		return stem.slice(0, 200) || undefined;
	} catch {
		return undefined;
	}
}

export function sniffImage(bytes: Uint8Array): "png" | "jpeg" | "gif" | "webp" | "avif" | "svg" | null {
	const b = bytes;
	if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
	if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif";
	if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
	if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 && b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69) return "avif";
	const head = new TextDecoder().decode(b.subarray(0, 256)).trimStart().toLowerCase();
	if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "svg";
	return null;
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
	const declared = Number(res.headers.get("content-length") ?? "0");
	if (declared > max) throw new Error(`is ${(declared / 1048576).toFixed(1)} MB; the limit is ${max / 1048576} MB`);
	if (!res.body) return new Uint8Array(await res.arrayBuffer());
	const reader = res.body.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel();
			throw new Error(`is over the ${max / 1048576} MB limit`);
		}
		parts.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}

/** Throws a reason unless bytes are a PNG, JPEG or GIF Figma can read. */
export function checkImageBytes(bytes: Uint8Array, contentType?: string | null): Uint8Array {
	const kind = sniffImage(bytes);
	if (kind === "webp" || kind === "avif") throw new Error(`is ${kind.toUpperCase()}, which Figma can't read; use a PNG/JPEG link`);
	if (kind === "svg") throw new Error("is an SVG; use figma_import_svg");
	if (!kind) throw new Error(`is not a PNG, JPEG or GIF image${contentType ? ` (content-type ${contentType})` : ""}`);
	return bytes;
}

export async function downloadImage(url: string, fetcher: Fetcher = fetch): Promise<Uint8Array> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("is not a valid URL");
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("must start with http:// or https://");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), URL_FETCH_TIMEOUT_MS);
	try {
		const res = await fetcher(parsed.href, {
			headers: { accept: ACCEPT, "user-agent": "figma-console-mcp (image import)" },
			redirect: "follow",
			signal: controller.signal,
		});
		if (!res.ok) throw new Error(`answered HTTP ${res.status}`);
		return checkImageBytes(await readCapped(res, URL_MAX_BYTES), res.headers.get("content-type"));
	} catch (e) {
		if (controller.signal.aborted) throw new Error(`timed out after ${URL_FETCH_TIMEOUT_MS / 1000}s`);
		throw e;
	} finally {
		clearTimeout(timer);
	}
}

/** Replaces every images[].url with images[].data. Leaves args untouched when no url is given. */
export async function resolveImageUrls(
	args: ImportImageArgs,
	fetcher: Fetcher = fetch,
	/** Local Mode proxy downloader (./proxy-download); its bytes are checked the same way. */
	download?: (url: string) => Promise<Uint8Array>,
): Promise<UrlFetchOutcome> {
	const images = args.images ?? [];
	const withUrl = images.map((img, i) => ({ img, i })).filter(({ img }) => img.url !== undefined);
	if (withUrl.length === 0) return { args };
	if (withUrl.length > MAX_URLS_PER_CALL) {
		return { args, error: `Up to ${MAX_URLS_PER_CALL} image URLs per call; ${withUrl.length} were given.`, hint: "Split them into several calls." };
	}
	for (const { img, i } of withUrl) {
		if (img.data !== undefined || img.path !== undefined) {
			return { args, error: `images[${i}] needs one of url, data or path, not several.` };
		}
	}

	const out: ImageInputArg[] = images.map((img) => ({ ...img }));
	const failures: string[] = [];
	let next = 0;
	const worker = async () => {
		while (next < withUrl.length) {
			const { img, i } = withUrl[next++];
			try {
				const url = img.url as string;
				if (download && !/^https?:\/\//i.test(url)) throw new Error("must start with http:// or https://");
				const bytes = download ? checkImageBytes(await download(url)) : await downloadImage(url, fetcher);
				out[i] = { ...img, url: undefined, data: encodeBase64(bytes), name: img.name ?? nameFromUrl(img.url as string) };
			} catch (e) {
				failures.push(`images[${i}] (${String(img.url).slice(0, 200)}) ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(URL_CONCURRENCY, withUrl.length) }, worker));

	if (failures.length) {
		return {
			args,
			error: `Couldn't download ${failures.length} of ${withUrl.length} image URL(s):\n${failures.join("\n")}`,
			hint: "Nothing was imported. Fix or drop those URLs and call again. If a site blocks direct downloads, set FIGMA_IMAGE_PROXY (e.g. socks5h://127.0.0.1:10808) for the server (Local Mode).",
		};
	}
	return { args: { ...args, images: out.map(({ url: _u, ...rest }) => rest) } };
}
