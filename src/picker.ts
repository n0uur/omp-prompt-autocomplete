/**
 * The refine instruction picker: a one-line instruction field over a list of presets, shown in
 * place of the prompt editor. Typing writes a custom instruction; with the field empty, Enter
 * takes the highlighted preset. OMP's ask dialog cannot be used here: it deliberately refuses
 * focus while the prompt has a draft, and refining always has one.
 *
 * The picker is a reactive omp19 view: {@link RefinePicker.node} is its root node (a
 * `ctx.ui.custom` factory returns it). The host focuses the root, whose `onKey` answers the
 * picker's keys — selection, Tab, Enter, Escape, by the host's `tui.select.*` bindings when a
 * keymap is given — and hands every other key and every paste to the real pi-tui field widget
 * of the child `input` node. Editing therefore keeps full Unicode text, caret motion,
 * selection, kill/yank and undo behaviour without a reduced text editor of its own.
 */
import { jsx, signal, untrack, type KeyEvent, type PasteEvent, type TextEdit, type UiNode } from "@oh-my-pi/pi-tui";
import { type WidgetContext, widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
// The `input` kind's field widget (a no-op import where the host already registered it).
import "@oh-my-pi/pi-tui/term/widgets/input";

export interface PickerOption {
	label: string;
	description?: string;
}

export type PickerResult = { kind: "option"; label: string } | { kind: "custom"; text: string } | undefined;


/** The keybinding surface the picker reads; the host's keybinding manager satisfies it. */
export interface PickerKeybindings {
	/** Whether `key` answers to `action` (`tui.select.up`, `.down`, `.confirm`, `.cancel`). */
	matches(key: KeyEvent, action: string): boolean;
}

export interface RefinePickerOptions {
	options: readonly PickerOption[];
	initialIndex?: number;
	/** Current draft, shown as a one-line reminder of what will be rewritten. */
	draft: string;
	done: (result: PickerResult) => void;
	/** The host keymap (the `ctx.ui.custom` factory's third argument): rebinds the picker keys. */
	keybindings?: PickerKeybindings;
}

/** The field's text and its UTF-16 caret. */
interface Line {
	readonly text: string;
	readonly cursor: number;
}

/** `edit` applied to `line`; undefined when the edit is stale (it was made against other text). */
function applyEdit(line: Line, edit: TextEdit): Line | undefined {
	if (edit.len !== line.text.length) return undefined;
	return {
		text: `${line.text.slice(0, edit.from)}${edit.text}${line.text.slice(edit.to)}`,
		cursor: edit.cursor,
	};
}

export class RefinePicker {
	/** The picker's root node: what a `ctx.ui.custom` factory returns. */
	readonly node: UiNode;
	readonly #input: UiNode;
	readonly #fieldContext: WidgetContext;
	readonly #options: readonly PickerOption[];
	readonly #draft: string;
	readonly #done: (result: PickerResult) => void;
	readonly #keybindings: PickerKeybindings | undefined;
	readonly #line = signal<Line>({ text: "", cursor: 0 });
	readonly #selected = signal(0);
	#closed = false;

	constructor(options: RefinePickerOptions) {
		this.#options = options.options;
		this.#draft = options.draft.replace(/\s+/g, " ").trim();
		this.#done = options.done;
		this.#keybindings = options.keybindings;
		this.#selected.set(Math.min(Math.max(0, options.initialIndex ?? 0), Math.max(0, this.#options.length - 1)));

		/** Whether the field holds a non-blank instruction. */
		const typed = () => this.#line().text.trim().length > 0;

		this.#input = jsx("input", {
			grow: 1,
			text: () => this.#line().text,
			cursor: () => this.#line().cursor,
			prompt: [{ s: "accent", t: "› " }],
			placeholder: () => (typed() ? undefined : [{ s: "dim", t: "type an instruction, or pick one below" }]),
			sendable: false,
			onEdit: (edit: TextEdit) => {
				const next = applyEdit(untrack(this.#line), edit);
				if (next) this.#line.set(next);
			},
		}) as UiNode;
		this.#fieldContext = widgetContext([this.#input], { focus: () => {}, pageRows: 24 });

		const items = this.#options.map((option, index) =>
			jsx(
				"item",
				{
					label: option.label,
					...(option.description === undefined ? {} : { detail: option.description }),
					tone: () => (typed() ? "muted" : undefined),
				},
				String(index),
			),
		);

		this.node = jsx("col", {
			gap: "sm",
			onKey: (key: KeyEvent) => this.#handleKey(key),
			onPaste: (paste: PasteEvent) => this.#feed({ paste }),
			children: [
				jsx("rule", { label: [{ s: "accent", t: "Refine prompt" }] }),
				jsx("text", { spans: [{ s: "muted", t: `draft: ${this.#draft}` }], truncate: "end" }),
				this.#input,
				jsx("list", {
					selected: () => String(this.#selected()),
					onSelect: (item: string) => this.#select(item),
					onActivate: (item: string) => this.#activate(item),
					children: items,
				}),
				jsx("text", {
					spans: () =>
						typed()
							? [{ s: "dim", t: "Enter refine with your instruction · Esc cancel" }]
							: [{ s: "dim", t: "↑↓ pick · Enter refine · Tab edit preset · Esc cancel" }],
					truncate: "end",
				}),
			],
		}) as UiNode;
	}

	/** Index of the highlighted preset. */
	get selectedIndex(): number {
		return this.#selected.peek();
	}

	/** The typed instruction. */
	get value(): string {
		return this.#line.peek().text;
	}

	/** One key: the picker's keys first, everything else to the real field widget. */
	#handleKey(key: KeyEvent): boolean {
		if (this.#closed || key.kind === "release") return false;
		const kb = this.#keybindings;
		const bound = (action: string) => kb !== undefined && kb.matches(key, action);
		if (bound("tui.select.cancel") || (kb === undefined && (key.id === "escape" || key.id === "ctrl+c"))) {
			this.#close(undefined);
			return true;
		}
		const count = this.#options.length;
		if (count > 0) {
			const up = bound("tui.select.up") || (kb === undefined && key.id === "up");
			const down = bound("tui.select.down") || (kb === undefined && key.id === "down");
			if (up || down) {
				this.#selected.update(index => (index + (up ? count - 1 : 1)) % count);
				return true;
			}
			if (key.id === "tab") {
				// Start a custom instruction from the highlighted preset.
				const option = this.#options[this.#selected()];
				if (option) this.#line.set({ text: `${option.label} `, cursor: option.label.length + 1 });
				return true;
			}
		}
		if (bound("tui.select.confirm") || (kb === undefined && key.id === "enter")) {
			this.#submit();
			return true;
		}
		return this.#feed({ key });
	}

	/** Hand a key or paste the picker did not take to the `input` node's field widget. */
	#feed(input: { readonly key: KeyEvent } | { readonly paste: PasteEvent }): boolean {
		if (this.#closed) return false;
		const widget = widgetFor(this.#input);
		if (!widget) return false;
		return "key" in input
			? widget.key?.(this.#input, input.key, this.#fieldContext) ?? false
			: widget.paste?.(this.#input, input.paste, this.#fieldContext) ?? false;
	}

	/** Enter: the typed instruction, or the highlighted preset when the field is blank. */
	#submit(): void {
		const text = this.#line().text.trim();
		if (text) this.#close({ kind: "custom", text });
		else {
			const option = this.#options[this.#selected()];
			if (option) this.#close({ kind: "option", label: option.label });
		}
	}

	/** A pointer moved the list selection to the item whose key is `item`. */
	#select(item: string): void {
		const index = Number(item);
		if (Number.isInteger(index) && index >= 0 && index < this.#options.length) this.#selected.set(index);
	}

	/** A native pick of the item whose key is `item` (a second click on a row). */
	#activate(item: string): void {
		const index = Number(item);
		const option = Number.isInteger(index) ? this.#options[index] : undefined;
		if (option) this.#close({ kind: "option", label: option.label });
	}

	#close(result: PickerResult): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#done(result);
	}
}
