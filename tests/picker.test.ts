import { expect, test } from "bun:test";
import type { KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import { type PickerResult, type RefinePickerOptions, RefinePicker } from "../src/picker";

const OPTIONS = [
	{ label: "Polish", description: "fix wording" },
	{ label: "Make it concise" },
	{ label: "Translate to English" },
];

/** A key press as the driver would decode it. */
function key(id: string, text?: string): KeyEvent {
	return { id, kind: "press", raw: text ?? "", ...(text === undefined ? {} : { text }) };
}

/** Resolved props as plain fields: `props()` unions every kind's props, so no field reads directly. */
function propsOf(node: UiNode): Readonly<Record<string, unknown>> {
	return node.props() as Readonly<Record<string, unknown>>;
}

/** A picker plus helpers that drive it exactly as a host does: through the root node's handlers. */
function picker(initialIndex = 0, options: Partial<RefinePickerOptions> = {}) {
	const results: PickerResult[] = [];
	const component = new RefinePicker({
		options: OPTIONS,
		initialIndex,
		draft: "pls fix\nteh bug",
		done: result => results.push(result),
		...options,
	});
	const onKey = component.node.handlers.onKey!;
	const press = (press: KeyEvent) => onKey(press);
	const type = (text: string) => {
		for (const ch of text) press(key(ch, ch));
	};
	return { component, results, press, type };
}

test("Enter on an empty field takes the highlighted preset, arrows wrap", () => {
	const { component, results, press } = picker(1);
	press(key("down"));
	expect(component.selectedIndex).toBe(2);
	press(key("down"));
	expect(component.selectedIndex).toBe(0);
	press(key("up"));
	expect(component.selectedIndex).toBe(2);
	press(key("enter"));
	expect(results).toEqual([{ kind: "option", label: "Translate to English" }]);
});

test("typed text wins over the highlighted preset and closes only once", () => {
	const { component, results, press, type } = picker();
	type("  keep it in Thai ");
	expect(component.value).toBe("  keep it in Thai ");
	press(key("enter"));
	press(key("enter"));
	expect(results).toEqual([{ kind: "custom", text: "keep it in Thai" }]);
});

test("Tab seeds the field with the highlighted preset for editing", () => {
	const { component, results, press, type } = picker();
	press(key("down"));
	press(key("tab"));
	expect(component.value).toBe("Make it concise ");
	type("and polite");
	press(key("enter"));
	expect(results).toEqual([{ kind: "custom", text: "Make it concise and polite" }]);
});

test("Escape and Ctrl+C cancel", () => {
	{
		const { results, press } = picker();
		press(key("escape"));
		expect(results).toEqual([undefined]);
	}
	{
		const { results, press } = picker();
		press(key("ctrl+c"));
		expect(results).toEqual([undefined]);
	}
});

test("typing edits through the real input field widget, Unicode included", () => {
	const { component, press, type } = picker();
	type("héllo 你");
	expect(component.value).toBe("héllo 你");
	press(key("backspace"));
	expect(component.value).toBe("héllo ");
	press(key("left"));
	press(key("left"));
	type("w");
	expect(component.value).toBe("héllwo ");
	press(key("super+a"));
	type("x");
	expect(component.value).toBe("x");
	// Bracketed pastes land whole; the field widget turns newlines into spaces.
	expect(component.node.handlers.onPaste?.({ text: "a\nb" })).toBe(true);
	expect(component.value).toBe("xa b");
	// A key nothing takes is not consumed.
	expect(press(key("f5"))).toBe(false);
});

test("renders a real input node with the draft reminder, presets and hints", () => {
	const { component, type } = picker();
	const children = component.node.children();
	expect(component.node.kind).toBe("col");
	expect(children.map(node => node.kind)).toEqual(["rule", "text", "input", "list", "text"]);
	const [rule, draftText, input, list, hint] = children;
	expect(propsOf(rule!)).toMatchObject({ label: [{ s: "accent", t: "Refine prompt" }] });
	expect(propsOf(draftText!)).toMatchObject({
		spans: [{ s: "muted", t: "draft: pls fix teh bug" }],
		truncate: "end",
	});
	expect(propsOf(input!)).toMatchObject({
		text: "",
		cursor: 0,
		sendable: false,
		prompt: [{ s: "accent", t: "› " }],
	});
	const items = list!.children();
	expect(items.map(item => item.key())).toEqual(["0", "1", "2"]);
	expect(items.map(item => propsOf(item).label)).toEqual(["Polish", "Make it concise", "Translate to English"]);
	expect(propsOf(items[0]!).detail).toBe("fix wording");
	expect(propsOf(list!).selected).toBe("0");
	expect(propsOf(hint!)).toMatchObject({
		spans: [{ s: "dim", t: "↑↓ pick · Enter refine · Tab edit preset · Esc cancel" }],
		truncate: "end",
	});
	type("x");
	expect(propsOf(input!).text).toBe("x");
	expect(propsOf(items[0]!).tone).toBe("muted");
	expect(propsOf(hint!)).toMatchObject({
		spans: [{ s: "dim", t: "Enter refine with your instruction · Esc cancel" }],
	});
});

test("follows the host's select keybindings when given", () => {
	const kb = {
		matches: (key: KeyEvent, action: string) =>
			(action === "tui.select.up" && key.id === "w") ||
			(action === "tui.select.down" && key.id === "s") ||
			(action === "tui.select.confirm" && key.id === "ctrl+enter") ||
			(action === "tui.select.cancel" && key.id === "ctrl+x"),
	};
	const make = () => picker(0, { keybindings: kb });

	const a = make();
	a.press(key("s"));
	a.press(key("w"));
	expect(a.component.selectedIndex).toBe(0);
	a.press(key("ctrl+enter"));
	expect(a.results).toEqual([{ kind: "option", label: "Polish" }]);

	// Escape no longer cancels; the rebound cancel does.
	const b = make();
	b.press(key("escape"));
	expect(b.results).toEqual([]);
	b.press(key("ctrl+x"));
	expect(b.results).toEqual([undefined]);

	// Plain keys still edit through the field widget.
	const c = make();
	c.press(key("x", "x"));
	expect(c.component.value).toBe("x");
});

test("clamps the initial selected index and defaults to the first option", () => {
	const of = (initialIndex?: number) =>
		new RefinePicker({ options: OPTIONS, initialIndex, draft: "", done: () => {} }).selectedIndex;
	expect(of()).toBe(0);
	expect(of(2)).toBe(2);
	expect(of(99)).toBe(2);
	expect(new RefinePicker({ options: [], initialIndex: 5, draft: "", done: () => {} }).selectedIndex).toBe(0);
});

test("Enter with no options and a blank field chooses nothing", () => {
	const results: PickerResult[] = [];
	const component = new RefinePicker({ options: [], draft: "", done: result => results.push(result) });
	component.node.handlers.onKey?.(key("enter"));
	expect(results).toEqual([]);
});

