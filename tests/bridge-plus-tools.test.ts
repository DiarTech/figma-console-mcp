import { buildBindCode } from "../src/core/bind-tools";
import { buildConnectPrototypeCode, buildGetPrototypeCode } from "../src/core/prototype-tools";
import { buildQueryCode } from "../src/core/query-tools";
import { handleRunJob } from "../src/core/run-job-tools";

// --- a small fake of the plugin API --------------------------------------------

let seq = 0;
function node(type: string, name: string, props: Record<string, any> = {}, children?: any[]): any {
	const n: any = { id: props.id ?? `${++seq}:1`, type, name, visible: true, parent: null, ...props };
	if (children) {
		n.children = children;
		for (const c of children) c.parent = n;
	}
	if (type === "PAGE") n.loadAsync = async () => {};
	if (type !== "PAGE" && type !== "DOCUMENT") {
		n.reactions = [];
		n.setReactionsAsync = async (r: any[]) => {
			n.reactions = r;
		};
	}
	return n;
}

function makeFigma(pages: any[], extra: Record<string, any> = {}) {
	const root = node("DOCUMENT", "doc", {}, pages);
	const all = () => {
		const out: any[] = [];
		const stack = [root];
		while (stack.length) {
			const n = stack.pop();
			out.push(n);
			if (n.children) stack.push(...n.children);
		}
		return out;
	};
	return {
		mixed: Symbol("mixed"),
		root,
		currentPage: pages[0],
		getNodeByIdAsync: async (id: string) => all().find((n) => n.id === id) ?? null,
		...extra,
	};
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const exec = (code: string, figma: any) => new AsyncFunction("figma", code)(figma);

// --- prototype ---------------------------------------------------------------

describe("figma_connect_prototype", () => {
	function screens() {
		const buy = node("FRAME", "Buy button");
		const home = node("FRAME", "Home", {}, [buy]);
		const cart = node("FRAME", "Cart", {}, [node("FRAME", "Back")]);
		const page = node("PAGE", "Flows", {}, [home, cart]);
		page.flowStartingPoints = [];
		return { buy, home, cart, page, figma: makeFigma([page]) };
	}

	it("links by name with trigger, transition and a flow", async () => {
		const s = screens();
		const res = await exec(
			buildConnectPrototypeCode({
				links: [
					{ from: "Home/Buy button", to: "Cart", transition: "SLIDE_IN", direction: "LEFT", durationMs: 250 },
					{ from: "Cart/Back", action: "BACK" },
				],
				flows: [{ name: "Checkout", start: "Home" }],
			}),
			s.figma,
		);
		expect(res.error).toBeUndefined();
		expect(s.buy.reactions).toEqual([
			{
				trigger: { type: "ON_CLICK" },
				actions: [
					{
						type: "NODE",
						destinationId: s.cart.id,
						navigation: "NAVIGATE",
						transition: { type: "SLIDE_IN", easing: { type: "EASE_OUT" }, duration: 0.25, direction: "LEFT", matchLayers: false },
						preserveScrollPosition: false,
					},
				],
			},
		]);
		expect(s.cart.children[0].reactions[0].actions[0]).toEqual({ type: "BACK" });
		expect(s.page.flowStartingPoints).toEqual([{ nodeId: s.home.id, name: "Checkout" }]);
	});

	it("replaces an interaction with the same trigger and keeps others", async () => {
		const s = screens();
		s.buy.reactions = [
			{ trigger: { type: "ON_CLICK" }, actions: [{ type: "BACK" }] },
			{ trigger: { type: "ON_HOVER" }, actions: [{ type: "BACK" }] },
		];
		const res = await exec(buildConnectPrototypeCode({ links: [{ from: s.buy.id, to: "Cart" }] }), s.figma);
		expect(res.replacedInteractions).toBe(1);
		expect(s.buy.reactions.map((r: any) => r.trigger.type)).toEqual(["ON_HOVER", "ON_CLICK"]);
	});

	it("changes nothing when one link is wrong", async () => {
		const s = screens();
		const res = await exec(
			buildConnectPrototypeCode({ links: [{ from: "Home/Buy button", to: "Cart" }, { from: "Home/Buy button", to: "Buy button" }] }),
			s.figma,
		);
		expect(res.error).toContain("Nothing was changed");
		expect(res.error).toContain("No top-level frame named 'Buy button'");
		expect(s.buy.reactions).toEqual([]);
	});

	it("lists what is wired", async () => {
		const s = screens();
		await exec(buildConnectPrototypeCode({ links: [{ from: "Home/Buy button", to: "Cart", trigger: "AFTER_TIMEOUT", timeoutMs: 1500 }] }), s.figma);
		const res = await exec(buildGetPrototypeCode({}), s.figma);
		expect(res.links).toEqual([{ fromId: s.buy.id, from: "Buy button", inFrame: "Home", trigger: "AFTER_TIMEOUT", timeoutMs: 1500, action: "NAVIGATE", toId: s.cart.id, to: "Cart" }]);
	});
});

// --- query -------------------------------------------------------------------

describe("figma_query", () => {
	function file() {
		const title = node("TEXT", "Title", { characters: "Kimia Kala" });
		const inst = node("INSTANCE", "Button", { getMainComponentAsync: async () => ({ name: "Size=L", parent: { type: "COMPONENT_SET", name: "Button" } }) }, [
			node("TEXT", "Label", { characters: "Buy" }),
		]);
		const hidden = node("FRAME", "Promo banner", { visible: false });
		const home = node("FRAME", "Home", {}, [title, inst, hidden]);
		const section = node("SECTION", "Mobile", {}, [node("FRAME", "Home mobile")]);
		const page = node("PAGE", "Design", {}, [home, section]);
		return { page, title, inst, figma: makeFigma([page]) };
	}

	it("finds by name and skips instance internals", async () => {
		const f = file();
		const res = await exec(buildQueryCode({ name: "home", fields: ["parent"] }), f.figma);
		expect(res.results.map((r: any) => r.name).sort()).toEqual(["Home", "Home mobile"]);
		const labels = await exec(buildQueryCode({ name: "Label" }), f.figma);
		expect(labels.total).toBe(0);
		const inside = await exec(buildQueryCode({ name: "Label", insideInstances: true }), f.figma);
		expect(inside.total).toBe(1);
	});

	it("finds text, instances of a component, top-level frames and hidden layers", async () => {
		const f = file();
		expect((await exec(buildQueryCode({ text: "kimia" }), f.figma)).results[0].id).toBe(f.title.id);
		const btn = await exec(buildQueryCode({ component: "Button", fields: ["component"] }), f.figma);
		expect(btn.results[0]).toMatchObject({ id: f.inst.id, component: "Button", variant: "Size=L", frame: "Home" });
		const top = await exec(buildQueryCode({ topLevelOnly: true, types: ["FRAME"] }), f.figma);
		expect(top.results.map((r: any) => r.name).sort()).toEqual(["Home", "Home mobile"]);
		const hidden = await exec(buildQueryCode({ visible: false }), f.figma);
		expect(hidden.results.map((r: any) => r.name)).toEqual(["Promo banner"]);
	});
});

// --- run job -----------------------------------------------------------------

describe("figma_run_job", () => {
	function setup() {
		const page = node("PAGE", "P", {}, [node("FRAME", "A"), node("FRAME", "B"), node("FRAME", "C")]);
		const figma = makeFigma([page]);
		let busyOnce = true;
		const calls: string[] = [];
		const connector = {
			async executeCodeViaUI(code: string) {
				calls.push(code.includes("__E.unitId") ? "unit" : "list");
				if (code.includes("__E.unitId") && code.includes("BUSY") && busyOnce) {
					busyOnce = false;
					throw new Error("The Desktop Bridge plugin is still busy with EXECUTE_CODE, sent 3s ago, so EXECUTE_CODE was not sent.");
				}
				try {
					return { success: true, result: await exec(code, figma) };
				} catch (e: any) {
					return { success: false, error: e.message };
				}
			},
		};
		return { figma, connector, calls };
	}

	it("runs once per frame, carries state, and finishes", async () => {
		const { connector } = setup();
		const out: any = await handleRunJob(
			{ getDesktopConnector: async () => connector, sleep: async () => {} },
			{ script: "state.seen = (state.seen || 0) + 1; return unit.name + '@' + page.name;" },
		);
		expect(out.finished).toBe(true);
		expect(out.results.map((r: any) => r.result)).toEqual(["A@P", "B@P", "C@P"]);
		expect(out.state).toEqual({ seen: 3 });
	});

	it("waits out a busy plugin instead of failing", async () => {
		const { connector } = setup();
		const out: any = await handleRunJob({ getDesktopConnector: async () => connector, sleep: async () => {} }, { script: "/* BUSY */ return 1;" });
		expect(out.ok).toBe(3);
	});

	it("stops after maxErrors and says where to resume", async () => {
		const { connector } = setup();
		const out: any = await handleRunJob(
			{ getDesktopConnector: async () => connector, sleep: async () => {} },
			{ script: "throw new Error('boom ' + unit.name);", maxErrors: 2 },
		);
		expect(out.failed.map((f: any) => f.error)).toEqual(["boom A", "boom B"]);
		expect(out.resume).toMatchObject({ startAt: 2, reason: "2 units failed" });
		const rest: any = await handleRunJob({ getDesktopConnector: async () => connector, sleep: async () => {} }, { script: "return unit.name;", startAt: 2 });
		expect(rest.results.map((r: any) => r.result)).toEqual(["C"]);
	});

	it("dryRun lists units without running", async () => {
		const { connector, calls } = setup();
		const out: any = await handleRunJob({ getDesktopConnector: async () => connector }, { script: "return 1", dryRun: true });
		expect(out.units.map((u: any) => u.name)).toEqual(["A", "B", "C"]);
		expect(calls).toEqual(["list"]);
	});
});

// --- bind ----------------------------------------------------------------------

describe("figma_bind", () => {
	function setup() {
		const vars = [
			{ id: "V1", name: "brand/navy", resolvedType: "COLOR", variableCollectionId: "C1" },
			{ id: "V2", name: "space/md", resolvedType: "FLOAT", variableCollectionId: "C1" },
			{ id: "V3", name: "brand/navy", resolvedType: "COLOR", variableCollectionId: "C2" },
		];
		const bound: any[] = [];
		const card = node("FRAME", "Card", { layoutMode: "VERTICAL", itemSpacing: 8, fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }] });
		card.setBoundVariable = (field: string, v: any) => bound.push([card.id, field, v?.id ?? null]);
		const plain = node("RECTANGLE", "Box", { fills: [] });
		const page = node("PAGE", "P", {}, [card, plain]);
		const figma = makeFigma([page], {
			variables: {
				getLocalVariableCollectionsAsync: async () => [
					{ id: "C1", name: "Color" },
					{ id: "C2", name: "Legacy" },
				],
				getLocalVariablesAsync: async () => vars,
				setBoundVariableForPaint: (p: any, _f: string, v: any) => ({ ...p, boundVariables: v ? { color: { id: v.id } } : {} }),
			},
			getLocalPaintStylesAsync: async () => [],
			getLocalTextStylesAsync: async () => [],
			getLocalEffectStylesAsync: async () => [],
		});
		return { figma, card, plain, bound };
	}

	it("refuses an ambiguous name and changes nothing", async () => {
		const s = setup();
		const res = await exec(buildBindCode({ bindings: [{ nodeIds: [s.card.id], fill: "brand/navy" }] }), s.figma);
		expect(res.error).toContain("several collections (Color, Legacy)");
		expect(s.card.fills[0].boundVariables).toBeUndefined();
	});

	it("binds fills by Collection/name, adds a fill when there is none, and binds gap", async () => {
		const s = setup();
		const res = await exec(
			buildBindCode({ bindings: [{ nodeIds: [s.card.id], fill: "Color/brand/navy", gap: "space/md" }, { nodeIds: [s.plain.id], fill: "Color/brand/navy" }] }),
			s.figma,
		);
		expect(res).toEqual({ layers: 2 });
		expect(s.card.fills[0].boundVariables.color.id).toBe("V1");
		expect(s.plain.fills).toHaveLength(1);
		expect(s.plain.fills[0].boundVariables.color.id).toBe("V1");
		expect(s.bound).toEqual([[s.card.id, "itemSpacing", "V2"]]);
	});

	it("rejects padding on a layer without auto layout", async () => {
		const s = setup();
		const res = await exec(buildBindCode({ bindings: [{ nodeIds: [s.plain.id], padding: "space/md" }] }), s.figma);
		expect(res.error).toContain("has no auto layout");
	});
});
