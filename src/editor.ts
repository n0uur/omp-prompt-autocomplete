import {
	getKeybindings,
	type ExtensionComposerSnapshot,
	type ExtensionUIContext,
	type ExtensionWordCompletionHandle,
} from "@oh-my-pi/pi-coding-agent";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { CompletionSnapshot } from "./client";
import { type CompletionErrorHandler, CompletionController, type CompletionRequest } from "./controller";
import { nextWordOf } from "./next-word";

/**
 * Where the prompt-refinement feature stands, reported through `onRefineStateChange`:
 * `refining` while a rewrite is in flight for `draft`; `refined` while the editor still shows
 * the unedited rewrite, which Escape (or the undo key) reverts to `original`.
 */
export type RefineState =
	| { kind: "idle" }
	| { kind: "refining"; draft: string }
	| { kind: "refined"; original: string; refined: string };

/** One in-flight rewrite, handed out by {@link PromptAutocompleteEditor.beginRefine}. */
export interface RefineJob {
	/** Draft text at the start, placeholders collapsed exactly as the editor stores them. */
	readonly draft: string;
	/** Placeholders the rewrite must keep verbatim. */
	readonly protectedTokens: readonly string[];
	/** Aborted by Escape, by editing or sending the draft, or by a newer job. */
	readonly signal: AbortSignal;
	/**
	 * Replace the draft with `text`. Returns false (and changes nothing) when the job was
	 * cancelled or the draft changed meanwhile, so a late rewrite never clobbers newer input.
	 */
	apply(text: string): boolean;
	/** End the job without applying anything (failure path). */
	finish(): void;
}

export interface PromptAutocompleteEditorOptions {
	complete: CompletionRequest;
	onError?: CompletionErrorHandler;
	onRefineStateChange?: (state: RefineState) => void;
}

interface ActiveRefine {
	readonly draft: string;
	readonly controller: AbortController;
}

/** Supply AI word completion without replacing omp's native composer. */
export class PromptAutocompleteEditor {
	readonly #ui: ExtensionUIContext;
	readonly #controller: CompletionController;
	readonly #onRefineStateChange: ((state: RefineState) => void) | undefined;
	readonly #removeObserver: () => void;
	readonly #removeKeyHandler: () => void;
	#words: ExtensionWordCompletionHandle | undefined;
	#state: ExtensionComposerSnapshot | undefined;
	#enabled = true;
	#disposed = false;
	#refining: ActiveRefine | null = null;
	#refined: { original: string; refined: string } | null = null;

	constructor(ui: ExtensionUIContext, options: PromptAutocompleteEditorOptions) {
		const composer = ui.composer;
		if (!composer?.observe || !composer.addWordCompletionProvider) {
			throw new Error("Prompt autocomplete requires omp's composer observation and word-completion extension APIs. Install an omp build with these APIs before loading this plugin.");
		}
		this.#ui = ui;
		this.#onRefineStateChange = options.onRefineStateChange;
		this.#controller = new CompletionController({
			complete: options.complete,
			onError: options.onError,
			onUpdate: () => this.#words?.invalidate(),
		});
		this.#words = composer.addWordCompletionProvider({
			getWordCompletion: () => {
				const snapshot = this.#snapshot();
				return snapshot ? this.#controller.getSuggestion(snapshot) : null;
			},
			wordCompletionFeedback: () => {
				const snapshot = this.#snapshot();
				if (snapshot) this.#controller.dismiss(snapshot);
			},
		});
		this.#removeObserver = composer.observe(state => {
			this.#state = state;
			this.#trackRefineDraft();
			this.#sync();
		});
		this.#removeKeyHandler = composer.addKeyHandler(key => this.#handleKey(key));
	}

	getText(): string {
		return this.#ui.getEditorText();
	}

	setAutocompleteEnabled(enabled: boolean): void {
		if (this.#disposed) return;
		this.#enabled = enabled;
		this.#controller.setEnabled(enabled);
		this.#sync();
		this.#words?.invalidate();
	}

	get refineState(): RefineState {
		if (this.#refining) return { kind: "refining", draft: this.#refining.draft };
		if (this.#refined) return { kind: "refined", ...this.#refined };
		return { kind: "idle" };
	}

	/** Start a rewrite while retaining the native draft, chips, and undo history. */
	beginRefine(): RefineJob | undefined {
		if (this.#disposed) return undefined;
		const draft = this.getText();
		if (!draft.trim()) return undefined;
		this.cancelRefine();
		const active: ActiveRefine = { draft, controller: new AbortController() };
		this.#refining = active;
		this.#refined = null;
		this.#emitRefineState();
		this.#sync();
		const end = (): boolean => {
			if (this.#refining !== active) return false;
			this.#refining = null;
			return true;
		};
		return {
			draft,
			protectedTokens: this.#state?.protectedTokens ?? [],
			signal: active.controller.signal,
			apply: text => {
				if (!end()) return false;
				if (this.#disposed || this.getText() !== draft) {
					this.#emitRefineState();
					return false;
				}
				this.#ui.setEditorText(text);
				this.#refined = { original: draft, refined: this.getText() };
				this.#emitRefineState();
				this.#sync();
				this.#words?.invalidate();
				return true;
			},
			finish: () => {
				if (end()) {
					this.#emitRefineState();
					this.#sync();
				}
			},
		};
	}

	cancelRefine(): boolean {
		const active = this.#refining;
		if (!active) return false;
		this.#refining = null;
		active.controller.abort();
		this.#emitRefineState();
		this.#sync();
		return true;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.cancelRefine();
		this.#refined = null;
		this.#removeObserver();
		this.#removeKeyHandler();
		this.#controller.dispose();
		this.#words?.dispose();
		this.#emitRefineState();
	}

	#handleKey(key: KeyEvent): boolean {
		if (this.#disposed || key.kind === "release") return false;
		this.#trackRefineDraft();
		if (this.#refining && key.id === "escape") {
			this.cancelRefine();
			return true;
		}
		const bindings = getKeybindings();
		if (this.#refining && bindings.matches(key, "tui.input.submit")) this.cancelRefine();
		if (
			this.#refined && this.getText() === this.#refined.refined &&
			(key.id === "escape" || bindings.matches(key, "tui.editor.undo"))
		) {
			const { original } = this.#refined;
			this.#refined = null;
			this.#ui.setEditorText(original);
			this.#emitRefineState();
			this.#sync();
			this.#words?.invalidate();
			return true;
		}
		const snapshot = this.#snapshot();
		if (!snapshot) return false;
		if (key.id === "escape" && this.#controller.dismiss(snapshot)) return true;
		if (bindings.matches(key, "tui.editor.cursorWordRight")) {
			const ghost = this.#controller.getSuggestion(snapshot);
			if (ghost) {
				this.#ui.composer!.insertText(nextWordOf(ghost));
				return true;
			}
		}
		return false;
	}

	#trackRefineDraft(): void {
		if (this.#refining && this.getText() !== this.#refining.draft) this.cancelRefine();
		if (this.#refined && this.getText() !== this.#refined.refined) {
			this.#refined = null;
			this.#emitRefineState();
		}
	}

	#emitRefineState(): void {
		this.#onRefineStateChange?.(this.refineState);
	}

	#sync(): void {
		this.#controller.update(this.#snapshot());
	}

	#snapshot(): CompletionSnapshot | null {
		const state = this.#state;
		if (
			!state || this.#disposed || !this.#enabled || this.#refining || this.#refined ||
			!state.focused || state.completing || (state.vimMode !== null && state.vimMode !== "insert") ||
			state.inlineHint || state.text !== this.getText()
		) return null;
		const { text, cursor } = state;
		if (cursor !== text.length && text[cursor] !== "\n") return null;
		if (!text.trim() || /^[\/!$?]/.test(text.trimStart())) return null;
		const prefix = text.slice(0, cursor);
		if (!prefix.trim()) return null;
		const token = /(?:^|\s)(\S+)$/.exec(prefix)?.[1] ?? "";
		if (/^[@^]/.test(token)) return null;
		let fence: string | undefined;
		for (const line of prefix.split("\n")) {
			const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
			if (!marker) continue;
			if (!fence) fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
		}
		if (!fence && /[\\/]/.test(token)) return null;
		return { prefix, suffix: text.slice(cursor) };
	}
}
