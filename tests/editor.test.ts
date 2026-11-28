import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { Composer } from "@oh-my-pi/pi-coding-agent/ui/composer/index";
import type { CompletionSnapshot } from "../src/client";
import { PromptAutocompleteEditor, type PromptAutocompleteEditorOptions, type RefineState } from "../src/editor";

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const restores: Array<{ mockRestore(): void }> = [];
const cleanups: Array<() => void> = [];
const timers = new Map<NodeJS.Timeout, () => void>();
let nextTimer = -1;

beforeEach(() => {
	restores.push(spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		if (ms !== 180) return realSetTimeout(callback, ms, ...args);
		const id = nextTimer-- as unknown as NodeJS.Timeout;
		timers.set(id, () => callback(...args));
		return id;
	}) as typeof setTimeout));
	restores.push(spyOn(globalThis, "clearTimeout").mockImplementation(((id: NodeJS.Timeout) => {
		if (typeof id === "number" && id < 0) timers.delete(id);
		else realClearTimeout(id);
	}) as typeof clearTimeout));
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	for (const restore of restores.splice(0).reverse()) restore.mockRestore();
	timers.clear();
});

function createEditor(
	complete: (snapshot: CompletionSnapshot, signal: AbortSignal) => Promise<string | null>,
	options: Omit<PromptAutocompleteEditorOptions, "complete"> = {},
) {
	return createRoot(dispose => {
		const composer = new Composer();
		const term = createTestTerminal(() => ({ main: [composer.node] }), { columns: 100, rows: 12 });
		term.focus(composer.field);
		// Same bridge as ExtensionUIController, over the real composer and terminal.
		const ui = {
			getEditorText: () => composer.text(),
			setEditorText: (text: string) => composer.setText(text),
			composer: {
				observe: (listener: Parameters<Composer["observe"]>[0]) => composer.observe(listener, () => term.surface.focused() === composer.field),
				addWordCompletionProvider: composer.addWordCompletionProvider.bind(composer),
				addKeyHandler: (handler: Parameters<Composer["addKeyHandler"]>[0]) => composer.addKeyHandler(handler, { prepend: true }),
				insertText: (text: string) => composer.insertText(text),
			},
		} as unknown as ExtensionUIContext;
		const editor = new PromptAutocompleteEditor(ui, { complete, ...options });
		cleanups.push(() => { editor.dispose(); term.dispose(); dispose(); });
		return {
			editor, composer, term,
			screen: () => { term.render(); return term.screen().join("\n"); },
		};
	});
}

async function settle() {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function debounce() {
	const scheduled = [...timers.values()];
	timers.clear();
	for (const callback of scheduled) callback();
	await settle();
}

function deferred() {
	return Promise.withResolvers<string | null>();
}

test("a completed request paints ghost text without changing the draft; native Tab accepts it", async () => {
	const { composer, term, screen } = createEditor(async () => "the failure path");
	composer.setText("Explain ");
	await debounce();
	expect(screen()).toContain("the failure path");
	expect(composer.text()).toBe("Explain ");
	term.press("tab");
	expect(composer.text()).toBe("Explain the failure path ");
});

test("right arrow inserts a code suffix without a trailing space", async () => {
	const { composer, term } = createEditor(async () => "value.map(transform);");
	composer.setText("```ts\nreturn ");
	await debounce();
	term.press("right");
	expect(composer.text()).toBe("```ts\nreturn value.map(transform);");
});

test("Escape dismisses a ghost and cancels a debounced request", async () => {
	let calls = 0;
	const { composer, term, screen } = createEditor(async () => { calls++; return "the edge cases"; });
	composer.setText("Cover ");
	term.press("escape");
	await debounce();
	expect(calls).toBe(0);
	composer.setText("Describe ");
	await debounce();
	expect(screen()).toContain("the edge cases");
	term.press("escape");
	expect(screen()).not.toContain("the edge cases");
	expect(composer.text()).toBe("Describe ");
});

test("Escape aborts inference and a backend that ignores abort cannot revive its result", async () => {
	const result = deferred();
	let signal!: AbortSignal;
	const { composer, term, screen } = createEditor(async (_snapshot, requestSignal) => { signal = requestSignal; return result.promise; });
	composer.setText("Describe ");
	await debounce();
	term.press("escape");
	expect(signal.aborted).toBe(true);
	result.resolve("a stale response");
	await settle();
	expect(screen()).not.toContain("a stale response");
});

test("moving the cursor or replacing the draft invalidates in-flight completion", async () => {
	for (const action of ["cursor", "replacement"] as const) {
		const result = deferred();
		let signal!: AbortSignal;
		const { composer, term, screen } = createEditor(async (_snapshot, requestSignal) => { signal = requestSignal; return result.promise; });
		composer.setText("Explain");
		await debounce();
		if (action === "cursor") term.press("left");
		else composer.setText("Replacement ");
		expect(signal.aborted).toBe(true);
		result.resolve("this stale phrase");
		await settle();
		expect(screen()).not.toContain("this stale phrase");
		term.press("right");
		expect(composer.text()).toBe(action === "cursor" ? "Explain" : "Replacement ");
	}
});

test("blur, disabling, and disposal cancel work without disabling native editing", async () => {
	for (const action of ["blur", "disable", "dispose"] as const) {
		const result = deferred();
		let signal!: AbortSignal;
		const { editor, composer, term, screen } = createEditor(async (_snapshot, requestSignal) => { signal = requestSignal; return result.promise; });
		composer.setText("Explain ");
		await debounce();
		if (action === "blur") term.focus(null);
		else if (action === "disable") editor.setAutocompleteEnabled(false);
		else editor.dispose();
		expect(signal.aborted).toBe(true);
		result.resolve("stale suggestion");
		await settle();
		expect(screen()).not.toContain("stale suggestion");
		term.focus(composer.field);
		term.type("x");
		expect(composer.text()).toBe("Explain x");
	}
});

test("reenabling completion requests a fresh result for the unchanged draft", async () => {
	const { editor, composer, screen } = createEditor(async () => "the actual fix");
	composer.setText("Describe ");
	editor.setAutocompleteEnabled(false);
	await debounce();
	expect(screen()).not.toContain("the actual fix");
	editor.setAutocompleteEnabled(true);
	await debounce();
	expect(screen()).toContain("the actual fix");
});

test("commands, shell drafts, mentions, and paths never start AI requests", async () => {
	let calls = 0;
	const { composer } = createEditor(async () => { calls++; return "unexpected"; });
	for (const draft of ["", "   ", "/model gem", "  !git status", "$print(1)", "?aside", "Read @src", "Ask ^gemma", "Read ./src", "Read src/file", "Read C:\\src", "Use /skill"]) {
		composer.setText(draft);
		await debounce();
	}
	expect(calls).toBe(0);
});

test("snapshots preserve later lines and whitespace-ending fenced code", async () => {
	const snapshots: CompletionSnapshot[] = [];
	const { composer } = createEditor(async snapshot => { snapshots.push(snapshot); return "next"; });
	const prefix = "Explain this:\n```ts\nconst result = ";
	composer.setText(`${prefix}\n\`\`\`\nThen summarize.`);
	composer.setCursor(prefix.length);
	await debounce();
	expect(snapshots).toEqual([{ prefix, suffix: "\n```\nThen summarize." }]);
});

test("native inline hints suppress AI completion", async () => {
	let calls = 0;
	const { composer, screen } = createEditor(async () => { calls++; return "a local phrase"; });
	composer.setAutocomplete({
		getSuggestions: async () => null,
		applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		getInlineHint: () => "native hint",
	});
	composer.setText("Explain ");
	await debounce();
	expect(screen()).toContain("native hint");
	expect(calls).toBe(0);
});

test("a native replacement popup cancels pending AI work and keeps Tab precedence", async () => {
	const result = deferred();
	let signal!: AbortSignal;
	const { composer, term, screen } = createEditor(async (_snapshot, requestSignal) => { signal = requestSignal; return result.promise; });
	composer.setText("teh");
	await debounce();
	composer.showReplacements(0, 3, ["the"]);
	expect(signal.aborted).toBe(true);
	result.resolve(" ghost");
	await settle();
	expect(screen()).not.toContain(" ghost");
	term.press("tab");
	expect(composer.text()).toBe("the");
});

test("Ctrl+Right accepts Unicode words one at a time without refetching", async () => {
	let calls = 0;
	const { composer, term, screen } = createEditor(async () => { calls++; return "led API requests."; });
	composer.setText("Please add error handling for fai");
	await debounce();
	term.press("ctrl+right");
	expect(composer.text()).toBe("Please add error handling for failed");
	expect(screen()).toContain(" API requests.");
	term.press("ctrl+right");
	term.press("ctrl+right");
	expect(composer.text()).toBe("Please add error handling for failed API requests.");
	expect(calls).toBe(1);
	const thai = createEditor(async () => "แก้บั๊กในไฟล์นี้");
	thai.composer.setText("ช่วย");
	await debounce();
	thai.term.press("ctrl+right");
	const accepted = thai.composer.text().slice("ช่วย".length);
	expect(accepted.length).toBeGreaterThan(0);
	expect("แก้บั๊กในไฟล์นี้".startsWith(accepted)).toBe(true);
	expect(accepted).not.toBe("แก้บั๊กในไฟล์นี้");
});

test("Escape and undo restore a refined draft without submitting it", () => {
	for (const key of ["escape", "ctrl+-"]) {
		const states: RefineState["kind"][] = [];
		const { editor, composer, term } = createEditor(async () => null, { onRefineStateChange: state => states.push(state.kind) });
		editor.setAutocompleteEnabled(false);
		composer.setText("pls fix teh bug");
		const job = editor.beginRefine()!;
		expect(job.apply("Please fix the bug.")).toBe(true);
		term.press(key);
		expect(composer.text()).toBe("pls fix teh bug");
		expect(states).toEqual(["refining", "refined", "idle"]);
	}
});

test("a rewrite and its unedited result suppress ghost work until the user edits", async () => {
	let calls = 0;
	const { editor, composer, term, screen } = createEditor(async () => { calls++; return " ghost"; });
	composer.setText("draft");
	const job = editor.beginRefine()!;
	await debounce();
	expect(calls).toBe(0);
	job.apply("Rewritten draft");
	await debounce();
	expect(screen()).not.toContain(" ghost");
	expect(calls).toBe(0);
	term.type("!");
	expect(editor.refineState.kind).toBe("idle");
	term.press("ctrl+-");
	expect(composer.text()).toBe("Rewritten draft");
});

test("Escape, typing, sending, or disposal cancel a rewrite; late replies never clobber input", () => {
	for (const action of ["escape", "typing", "send", "dispose"] as const) {
		const { editor, composer, term } = createEditor(async () => null);
		const sent: string[] = [];
		composer.onSubmit = text => sent.push(text);
		composer.setText("Ship it");
		const job = editor.beginRefine()!;
		if (action === "escape") term.press("escape");
		else if (action === "typing") term.type("!");
		else if (action === "send") term.press("enter");
		else editor.dispose();
		expect(job.signal.aborted).toBe(true);
		expect(job.apply("Please ship it.")).toBe(false);
		expect(composer.text()).toBe(action === "send" ? "" : action === "typing" ? "Ship it!" : "Ship it");
		expect(sent).toEqual(action === "send" ? ["Ship it"] : []);
	}
});

test("refinement protects real paste and model chips and preserves their expansions on send", () => {
	const { editor, composer, term } = createEditor(async () => null);
	composer.setText("Summarize ");
	const pasted = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
	composer.insertTextAttachment(pasted);
	composer.insertAtom("^researcher", "anthropic/researcher");
	const original = composer.text();
	const tokens = editor.beginRefine()!.protectedTokens;
	expect(tokens).toEqual([composer.chipLabel("paste", 1), "^researcher"]);
	const job = editor.beginRefine()!;
	job.apply(`Please ${original}`);
	const sent: string[] = [];
	composer.onSubmit = text => sent.push(text);
	term.press("enter");
	expect(sent).toEqual([`Please Summarize ${pasted} anthropic/researcher `]);
});

test("an empty draft cannot start a rewrite", () => {
	const { editor, composer } = createEditor(async () => null);
	composer.setText("   ");
	expect(editor.beginRefine()).toBeUndefined();
	expect(editor.refineState.kind).toBe("idle");
});
