import { nameFromUrl, resolveImageUrls, sniffImage } from "../src/core/assets/image-url";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

function fakeFetch(map: Record<string, { status?: number; body: Uint8Array; type?: string }>) {
	return (async (url: string) => {
		const hit = map[url];
		if (!hit) return new Response("nope", { status: 404 });
		return new Response(hit.body, { status: hit.status ?? 200, headers: { "content-type": hit.type ?? "image/png" } });
	}) as unknown as typeof fetch;
}

describe("image url import", () => {
	it("names the layer after the URL file", () => {
		expect(nameFromUrl("https://cdn.x.com/a/photo-1.jpg?w=2")).toBe("photo-1");
		expect(nameFromUrl("https://cdn.x.com/")).toBeUndefined();
	});

	it("sniffs formats", () => {
		expect(sniffImage(PNG)).toBe("png");
		expect(sniffImage(WEBP)).toBe("webp");
		expect(sniffImage(new TextEncoder().encode("<svg xmlns=''></svg>"))).toBe("svg");
	});

	it("turns urls into base64 data and keeps the other fields", async () => {
		const out = await resolveImageUrls(
			{ images: [{ url: "https://x.com/logo.png", nodeIds: ["1:2"] }, { data: "AAAA" }], scaleMode: "FIT" },
			fakeFetch({ "https://x.com/logo.png": { body: PNG } }),
		);
		expect(out.error).toBeUndefined();
		expect(out.args.images?.[0]).toEqual({ data: Buffer.from(PNG).toString("base64"), name: "logo", nodeIds: ["1:2"] });
		expect(out.args.images?.[1]).toEqual({ data: "AAAA" });
		expect(out.args.scaleMode).toBe("FIT");
	});

	it("fails the whole call, naming each bad url", async () => {
		const out = await resolveImageUrls(
			{ images: [{ url: "https://x.com/a.webp" }, { url: "https://x.com/missing.png" }, { url: "ftp://x" }] },
			fakeFetch({ "https://x.com/a.webp": { body: WEBP } }),
		);
		expect(out.error).toContain("3 of 3");
		expect(out.error).toContain("WEBP");
		expect(out.error).toContain("HTTP 404");
		expect(out.error).toContain("http:// or https://");
	});

	it("refuses url together with data", async () => {
		const out = await resolveImageUrls({ images: [{ url: "https://x.com/a.png", data: "AAAA" }] }, fakeFetch({}));
		expect(out.error).toContain("not several");
	});

	it("leaves args alone when no url is given", async () => {
		const args = { images: [{ data: "AAAA" }] };
		expect((await resolveImageUrls(args, fakeFetch({}))).args).toBe(args);
	});
});
