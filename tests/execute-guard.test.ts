import { guardExecuteCode, screenshotTarget } from "../src/core/execute-guard";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const run = (code: string, figma: any = {}) => new AsyncFunction("figma", code)(figma);
const lines = (s: string) => s.split("\n").length;

describe("guardExecuteCode: instrumentation", () => {
	it("ticks every loop: await in async code, a check in sync callbacks", () => {
		const g = guardExecuteCode(
			["for (let i = 0; i < 3; i++) x(i);", "items.forEach((n) => { while (n.next) n = n.next; });", "async function f() { for (const a of b) { await a; } }", "do y(); while (z);"].join("\n"),
			5000,
		);
		expect(g.parsed).toBe(true);
		expect(g.loops).toBe(4);
		expect(g.code).toContain("for (let i = 0; i < 3; i++) { await __bpTick(); x(i); }");
		expect(g.code).toContain("while (n.next) { __bpCheck(); n = n.next; }");
		expect(g.code).toContain("for (const a of b) { await __bpTick(); await a; }");
		expect(g.code).toContain("do { await __bpTick(); y(); } while (z);");
	});

	it("keeps line numbers: everything added goes on existing lines", () => {
		const src = "const a = 1;\nfor (const x of [1, 2]) {\n  a + x;\n}\nreturn a;";
		const g = guardExecuteCode(src, 5000);
		expect(lines(g.code)).toBe(lines(src));
		expect(g.code.split("\n")[4]).toBe("return a;");
	});

	it("leaves code that doesn't parse unchanged", () => {
		const g = guardExecuteCode("for (let i = 0; i < ; i++) {", 5000);
		expect(g).toEqual({ code: "for (let i = 0; i < ; i++) {", parsed: false, loops: 0, helpers: false, warnings: [] });
	});

	it("warns about calls that block Figma in one go", () => {
		const g = guardExecuteCode("await figma.loadAllPagesAsync(); const all = figma.root.findAll(n => n.type === 'TEXT'); figma.currentPage.findOne(n => true);", 5000);
		expect(g.warnings).toHaveLength(3);
		expect(g.warnings.join(" ")).toMatch(/loadAllPagesAsync.*figma\.root\.findAll.*figma\.currentPage\.findOne/s);
	});

	it("skips H when the script declares its own", () => {
		const g = guardExecuteCode("const H = 5; return H;", 5000);
		expect(g.helpers).toBe(false);
		expect(g.code).not.toContain("const H = {");
	});
});

describe("guardExecuteCode: running", () => {
	it("returns the script's value and keeps labels, break and continue working", async () => {
		const g = guardExecuteCode(
			"let n = 0; outer: for (let i = 0; i < 5; i++) { for (let j = 0; j < 5; j++) { if (j === 2) continue outer; if (i === 4) break outer; n++; } } return n;",
			5000,
		);
		await expect(run(g.code)).resolves.toBe(8);
	});

	it("stops an endless loop at the timeout and lets other work run meanwhile", async () => {
		let fired = 0;
		const timer = setInterval(() => fired++, 20);
		const g = guardExecuteCode("let i = 0; while (true) { i++; }", 1000);
		const t0 = Date.now();
		await expect(run(g.code)).rejects.toThrow(/Stopped after 1s: the script ran past its timeout/);
		clearInterval(timer);
		expect(Date.now() - t0).toBeLessThan(3000);
		expect(fired).toBeGreaterThan(5);
	});

	it("stops an endless loop inside a sync callback too", async () => {
		const g = guardExecuteCode("[1].forEach(() => { let i = 0; for (;;) i++; }); return 'never';", 1000);
		await expect(run(g.code)).rejects.toThrow(/Stopped after/);
	});

	it("H.find walks a page, yields, skips instance insides, honours limit", async () => {
		let seq = 0;
		const mk = (type: string, name: string, children?: any[]) => ({ id: `${++seq}:1`, type, name, children });
		const deep = mk("TEXT", "Inside instance");
		const page: any = mk("PAGE", "Home", [
			mk("FRAME", "Card", [mk("TEXT", "Title"), mk("TEXT", "Price")]),
			mk("INSTANCE", "Button", [deep]),
			...Array.from({ length: 500 }, (_, i) => mk("TEXT", `t${i}`)),
		]);
		let loaded = false;
		page.loadAsync = async () => {
			loaded = true;
		};
		const figma = { root: { children: [page] }, mixed: Symbol() };
		const g = guardExecuteCode(
			"const p = await H.page('Home'); const texts = await H.find(p, (n) => n.type === 'TEXT'); const two = await H.find(p, (n) => n.type === 'TEXT', { limit: 2 }); const one = await H.findOne(p, (n) => n.name === 'Price'); return [texts.length, two.length, one.name, texts.some((t) => t.name === 'Inside instance')];",
			5000,
		);
		await expect(run(g.code, figma)).resolves.toEqual([502, 2, "Price", false]);
		expect(loaded).toBe(true);
	});

	it("H.setText loads every font of the text with fresh objects", async () => {
		const loadedFonts: any[] = [];
		const fontA = { family: "Vazirmatn", style: "Bold" };
		const text: any = { type: "TEXT", characters: "سلام", getRangeAllFontNames: () => [fontA, { family: "Inter", style: "Regular" }] };
		const figma = { mixed: Symbol(), loadFontAsync: async (f: any) => loadedFonts.push(f) };
		const g = guardExecuteCode("await H.setText(t, 'درود'); return t.characters;".replace("t,", "figma.t,").replace("t.characters", "figma.t.characters"), 5000);
		await expect(run(g.code, { ...figma, t: text })).resolves.toBe("درود");
		expect(loadedFonts).toEqual([fontA, { family: "Inter", style: "Regular" }]);
		expect(loadedFonts[0]).not.toBe(fontA);
	});
});

describe("screenshotTarget", () => {
	it("prefers parentId, then ids the script returns", () => {
		expect(screenshotTarget({ id: "1:2" }, "9:9")).toBe("9:9");
		expect(screenshotTarget({ id: "1:2" })).toBe("1:2");
		expect(screenshotTarget({ created: [{ id: "3:4" }] })).toBe("3:4");
		expect(screenshotTarget("5:6")).toBe("5:6");
		expect(screenshotTarget({ count: 3 })).toBeNull();
	});
});
