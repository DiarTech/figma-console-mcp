import { buildReplaceTextCode, type ReplaceTextArgs } from "../src/core/text-replace-tools";

// A minimal stand-in for the Figma plugin API: text layers keep one font per character,
// so the tests can check that only the matched characters change and styling survives.
class FakeText {
	type = "TEXT";
	hasMissingFont = false;
	parent: any = null;
	fonts: string[];
	constructor(
		public id: string,
		public name: string,
		public characters: string,
		font = "Inter/Regular",
	) {
		this.fonts = [...characters].map(() => font);
	}
	get fontName() {
		const [family, style] = this.fonts[0].split("/");
		return { family, style };
	}
	getStyledTextSegments() {
		return [...new Set(this.fonts)].map((f) => {
			const [family, style] = f.split("/");
			return { fontName: { family, style } };
		});
	}
	insertCharacters(at: number, text: string, use: "BEFORE" | "AFTER") {
		const f = this.fonts[use === "BEFORE" ? Math.max(0, at - 1) : at] ?? this.fonts[0];
		this.characters = this.characters.slice(0, at) + text + this.characters.slice(at);
		this.fonts.splice(at, 0, ...[...text].map(() => f));
	}
	deleteCharacters(s: number, e: number) {
		this.characters = this.characters.slice(0, s) + this.characters.slice(e);
		this.fonts.splice(s, e - s);
	}
}

function container(type: string, id: string, children: any[]) {
	const node: any = { type, id, name: id, children };
	for (const c of children) c.parent = node;
	return node;
}

async function run(args: Partial<ReplaceTextArgs>, page: any, loads: string[] = []) {
	const figma = {
		mixed: Symbol("mixed"),
		currentPage: page,
		root: { children: [page] },
		loadFontAsync: async (f: { family: string; style: string }) => {
			loads.push(`${f.family}/${f.style}`);
		},
		getNodeByIdAsync: async (id: string) => {
			const stack = [page];
			while (stack.length) {
				const n = stack.pop();
				if (n.id === id) return n;
				if (n.children) stack.push(...n.children);
			}
			return null;
		},
	};
	const code = buildReplaceTextCode({ replacements: [], ...args } as ReplaceTextArgs);
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	return new AsyncFunction("figma", code)(figma);
}

describe("figma_replace_text script", () => {
	it("replaces across a page and keeps per-character fonts", async () => {
		const a = new FakeText("1:1", "a", "Tamin Plus store");
		a.fonts[0] = "Inter/Bold"; // "T" is bold
		const b = new FakeText("1:2", "b", "Nothing here");
		const page = container("PAGE", "0:1", [container("FRAME", "1:0", [a, b])]);
		page.selection = [];
		const loads: string[] = [];
		const res = await run({ replacements: [{ find: "Tamin Plus", replace: "Kimia Kala" }] }, page, loads);
		expect(res.matches).toBe(1);
		expect(res.layersChanged).toBe(1);
		expect(a.characters).toBe("Kimia Kala store");
		expect(b.characters).toBe("Nothing here");
		expect(a.fonts.slice(-6)).toEqual(Array(6).fill("Inter/Regular"));
		expect(loads.sort()).toEqual(["Inter/Bold", "Inter/Regular"]);
	});

	it("dryRun counts without changing", async () => {
		const a = new FakeText("1:1", "a", "foo foo");
		const page = container("PAGE", "0:1", [a]);
		const res = await run({ replacements: [{ find: "foo", replace: "bar" }], dryRun: true }, page);
		expect(res.matches).toBe(2);
		expect(a.characters).toBe("foo foo");
	});

	it("applies rules in order and supports deletion", async () => {
		const a = new FakeText("1:1", "a", "red green");
		const page = container("PAGE", "0:1", [a]);
		await run({ replacements: [{ find: "red", replace: "blue" }, { find: "blue ", replace: "" }] }, page);
		expect(a.characters).toBe("green");
	});

	it("wholeWord respects Persian letters and normalizePersian matches Arabic yeh/kaf", async () => {
		const a = new FakeText("1:1", "a", "كالا كالاها");
		const page = container("PAGE", "0:1", [a]);
		const res = await run({ replacements: [{ find: "کالا", replace: "محصول" }], wholeWord: true, normalizePersian: true }, page);
		expect(res.matches).toBe(1);
		expect(a.characters).toBe("محصول كالاها");
	});

	it("regex with groups, case-insensitive", async () => {
		const a = new FakeText("1:1", "a", "Price: 100 USD");
		const page = container("PAGE", "0:1", [a]);
		await run({ replacements: [{ find: "(\\d+) usd", replace: "$1 تومان" }], regex: true, matchCase: false }, page);
		expect(a.characters).toBe("Price: 100 تومان");
	});

	it("skips instances when asked, and missing fonts always", async () => {
		const inInstance = new FakeText("2:1", "i", "foo");
		const missing = new FakeText("2:2", "m", "foo");
		missing.hasMissingFont = true;
		const page = container("PAGE", "0:1", [container("INSTANCE", "2:0", [inInstance]), missing]);
		const res = await run({ replacements: [{ find: "foo", replace: "bar" }], skipInstances: true }, page);
		expect(inInstance.characters).toBe("foo");
		expect(missing.characters).toBe("foo");
		expect(res.layersChanged).toBe(0);
		expect(res.skippedInstance).toHaveLength(1);
		expect(res.skippedMissingFont).toHaveLength(1);
	});

	it("converts digits to Persian on their own and right-aligns Persian text", async () => {
		const a = new FakeText("1:1", "a", "Price 1250");
		(a as any).textAlignHorizontal = "LEFT";
		const b = new FakeText("1:2", "b", "no digits");
		const page = container("PAGE", "0:1", [a, b]);
		const res = await run({ replacements: [{ find: "Price", replace: "قیمت" }], digits: "fa", rtlAlign: true }, page);
		expect(a.characters).toBe("قیمت ۱۲۵۰");
		expect((a as any).textAlignHorizontal).toBe("RIGHT");
		expect(res.rightAligned).toBe(1);
		expect(b.characters).toBe("no digits");
		const back = await run({ digits: "en" }, page);
		expect(a.characters).toBe("قیمت 1250");
		expect(back.byRule[0].matches).toBe(4);
	});

	it("rewrites component property defaults and instance text properties, not their bound layers", async () => {
		const bound = new FakeText("3:2", "label", "Tamin Plus");
		(bound as any).componentPropertyReferences = { characters: "Label#1:0" };
		const comp: any = container("COMPONENT", "3:1", [bound]);
		comp.componentPropertyDefinitions = { "Label#1:0": { type: "TEXT", defaultValue: "Tamin Plus" } };
		comp.editComponentProperty = (name: string, v: { defaultValue: string }) => {
			comp.componentPropertyDefinitions[name].defaultValue = v.defaultValue;
		};
		const instText = new FakeText("I4:1;3:2", "label", "Buy at Tamin Plus");
		(instText as any).componentPropertyReferences = { characters: "Label#1:0" };
		const inst: any = container("INSTANCE", "4:1", [instText]);
		inst.componentProperties = { "Label#1:0": { type: "TEXT", value: "Buy at Tamin Plus" } };
		let set: any = null;
		inst.setProperties = (u: any) => {
			set = u;
		};
		const page = container("PAGE", "0:1", [comp, inst]);
		const res = await run({ replacements: [{ find: "Tamin Plus", replace: "Kimia Kala" }] }, page);
		expect(comp.componentPropertyDefinitions["Label#1:0"].defaultValue).toBe("Kimia Kala");
		expect(set).toEqual({ "Label#1:0": "Buy at Kimia Kala" });
		expect(bound.characters).toBe("Tamin Plus"); // left to the property
		expect(res.propertiesChanged).toBe(2);
		expect(res.layersChanged).toBe(0);
	});

	it("reports a bad regex instead of throwing", async () => {
		const page = container("PAGE", "0:1", []);
		const res = await run({ replacements: [{ find: "(", replace: "" }], regex: true }, page);
		expect(res.error).toContain("Invalid regular expression");
	});
});
