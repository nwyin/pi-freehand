import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	decodePrintableKey,
	Editor,
	type EditorTheme,
	Key,
	Loader,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	ProcessTerminal,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type SlashCommand,
	Text,
	truncateToWidth,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { createModelRuntime, loadGlobalConfig, resolveModel } from "./auth.ts";
import { type BashBackend, createBashBackend, killAllTrackedProcesses, parseBackendSpec } from "./bash.ts";
import { exportSessionHtml } from "./export.ts";
import { formatMeterLine, runTurn } from "./loop.ts";
import { Session } from "./session.ts";
import { Snapshots } from "./snapshot.ts";
import { assert, type BackendSpec, type CacheRetentionMode, type EffortLevel, type SessionConfig } from "./types.ts";

const ansi = {
	reset: (s: string) => s,
	bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
	dim: (s: string) => `\x1b[2m${s}\x1b[22m`,
	italic: (s: string) => `\x1b[3m${s}\x1b[23m`,
	underline: (s: string) => `\x1b[4m${s}\x1b[24m`,
	strike: (s: string) => `\x1b[9m${s}\x1b[29m`,
	cyan: (s: string) => `\x1b[36m${s}\x1b[39m`,
	green: (s: string) => `\x1b[32m${s}\x1b[39m`,
	yellow: (s: string) => `\x1b[33m${s}\x1b[39m`,
	red: (s: string) => `\x1b[31m${s}\x1b[39m`,
	blue: (s: string) => `\x1b[34m${s}\x1b[39m`,
	magenta: (s: string) => `\x1b[35m${s}\x1b[39m`,
	gray: (s: string) => `\x1b[90m${s}\x1b[39m`,
};

const SELECT_THEME: SelectListTheme = {
	selectedPrefix: (s) => ansi.cyan(ansi.bold(s)),
	selectedText: (s) => ansi.cyan(ansi.bold(s)),
	description: (s) => ansi.gray(s),
	scrollInfo: (s) => ansi.gray(s),
	noMatch: (s) => ansi.yellow(s),
};

const EDITOR_THEME: EditorTheme = {
	borderColor: (s) => ansi.gray(s),
	selectList: SELECT_THEME,
};

const MD_THEME: MarkdownTheme = {
	heading: (s) => ansi.bold(ansi.cyan(s)),
	link: (s) => ansi.underline(ansi.blue(s)),
	linkUrl: (s) => ansi.gray(s),
	code: (s) => ansi.yellow(s),
	codeBlock: (s) => s,
	codeBlockBorder: (s) => ansi.gray(s),
	quote: (s) => ansi.italic(ansi.gray(s)),
	quoteBorder: (s) => ansi.gray(s),
	hr: (s) => ansi.gray(s),
	listBullet: (s) => ansi.cyan(s),
	bold: (s) => ansi.bold(s),
	italic: (s) => ansi.italic(s),
	strikethrough: (s) => ansi.strike(s),
	underline: (s) => ansi.underline(s),
};

const EFFORTS: EffortLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const SLASH_COMMANDS: SlashCommand[] = [
	{ name: "help", description: "Show shortcuts and slash commands" },
	{ name: "model", description: "Switch model (fuzzy picker or /model <provider/id>)" },
	{ name: "effort", description: "Set reasoning effort (off|minimal|low|medium|high|xhigh|max)" },
	{ name: "diff", description: "Show shadow snapshot diff (/diff all for whole session)" },
	{ name: "undo", description: "Restore files from shadow snapshot (/undo [steps])" },
	{ name: "context", description: "Show context.json stats (/context edit to open $EDITOR)" },
	{ name: "tree", description: "Inspect or switch journal branches" },
	{ name: "fork", description: "Fork current session into a new session ID" },
	{ name: "export", description: "Export current session to self-contained HTML" },
	{ name: "resume", description: "Resume a previous session" },
	{ name: "new", description: "Start a fresh session in the current directory" },
	{ name: "backend", description: "Show or switch bash backend (local|seatbelt|worktree)" },
	{ name: "status", description: "Show session, model, tokens, cost, and snapshot status" },
	{ name: "quit", description: "Exit pi-freehand" },
];

export interface TuiOptions {
	workdir: string;
	model?: string;
	effort?: EffortLevel;
	backend?: string;
	worktree?: boolean;
	continueLatest?: boolean;
	resumeId?: string;
	sessionDir?: string;
	sessionId?: string;
	appendSystemPrompt?: string;
	noSkills?: boolean;
	noContextFiles?: boolean;
	snapshots?: boolean;
	bashTimeoutS?: number;
	streamIdleTimeoutS?: number;
	cacheRetention?: CacheRetentionMode;
	readonlyPaths?: string[];
	writablePaths?: string[];
	denyReadPaths?: string[];
}

interface ToolBlock {
	command: string;
	timeoutS: number;
	output: string;
	exitCode?: number;
	durationMs?: number;
	fullOutputPath?: string;
	component: Text;
}

export async function runTui(opts: TuiOptions): Promise<number> {
	const models: MutableModels = createModelRuntime();
	const gcfg = loadGlobalConfig();
	const baseWorkdir = resolve(opts.workdir);

	let backendSpec: BackendSpec = opts.worktree
		? { kind: "worktree" }
		: opts.backend
			? parseBackendSpec(opts.backend)
			: gcfg.backend ?? { kind: "local" };
	if (backendSpec.kind === "seatbelt") {
		backendSpec = {
			...backendSpec,
			...(opts.readonlyPaths?.length ? { readonlyPaths: opts.readonlyPaths } : {}),
			...(opts.writablePaths?.length ? { writablePaths: opts.writablePaths } : {}),
			...(opts.denyReadPaths?.length ? { denyReadPaths: opts.denyReadPaths } : {}),
		};
	}

	const explicitModel = opts.model ? await resolveModel(models, opts.model) : undefined;
	const fallbackModel = explicitModel ?? (await resolveModel(models));

	let { session } = Session.openOrCreate(makeConfig(fallbackModel, baseWorkdir, backendSpec, opts, gcfg), {
		sessionDir: opts.sessionDir,
		sessionId: opts.sessionId,
		continueLatest: opts.continueLatest,
		resumeId: opts.resumeId,
	});

	let model: Model<Api> = explicitModel
		? explicitModel
		: await resolveModel(models, `${session.config.provider}/${session.config.model}`).catch(() => fallbackModel);

	if (opts.model) {
		session.config.provider = model.provider;
		session.config.model = model.id;
	}
	if (opts.effort) session.config.reasoning = opts.effort;
	if (opts.bashTimeoutS !== undefined) session.config.bashTimeoutS = opts.bashTimeoutS;
	if (opts.streamIdleTimeoutS !== undefined) session.config.streamIdleTimeoutMs = opts.streamIdleTimeoutS * 1000;
	if (opts.cacheRetention) session.config.cacheRetention = opts.cacheRetention;
	if (opts.snapshots !== undefined) session.config.snapshots = opts.snapshots;
	if (opts.appendSystemPrompt !== undefined) session.config.appendSystemPrompt = opts.appendSystemPrompt;
	if (opts.noSkills !== undefined) session.config.noSkills = opts.noSkills;
	if (opts.noContextFiles !== undefined) session.config.noContextFiles = opts.noContextFiles;
	if (opts.worktree || opts.backend) session.config.backend = backendSpec;
	session.saveConfig();

	let backend: BashBackend = createBashBackend(session.config.backend, session.config.workdir, session.dir, session.id);
	let snapshots = session.config.snapshots ? new Snapshots(session.dir, backend.workdir) : undefined;

	const terminal = new ProcessTerminal();
	const tui = new TuiMainScreen(terminal);

	const header = new Text("", 1, 0);
	const chatLog = new Container();
	const statusHolder = new Container();
	const editor = new Editor(tui, EDITOR_THEME, { paddingX: 1, autocompleteMaxVisible: 8 });
	editor.setAutocompleteProvider(new CombinedAutocompleteProvider(SLASH_COMMANDS, backend.workdir));
	let footerText = "";
	const footer = {
		render: (width: number) => [truncateToWidth(` ${footerText}`, width)],
		invalidate: () => {},
	};

	tui.addChild(header);
	tui.addChild(chatLog);
	tui.addChild(statusHolder);
	tui.addChild(editor);
	tui.addChild(footer);
	tui.setFocus(editor);

	let running = false;
	let activeAbort: AbortController | null = null;
	let showExpandedTools = false;
	let showThinking = false;
	let sharedShellOutput: string[] = [];
	let lastCtrlCAt = 0;
	const toolBlocks: ToolBlock[] = [];

	const updateHeaderAndFooter = () => {
		const shortId = session.id.slice(0, 8);
		header.setText(
			ansi.bold(ansi.cyan("pi-freehand")) +
				ansi.gray(` · ${model.provider}/${model.id} (${session.config.reasoning}) · ${backend.label} · session ${shortId}`),
		);
		const m = session.meta.metrics;
		let diffCount = 0;
		if (snapshots && !snapshots.disabledReason) {
			try {
				diffCount = snapshots.diff(false).filesChanged;
			} catch {
				diffCount = 0;
			}
		}
		const diffStr = diffCount > 0 ? ansi.yellow(` · Δ${diffCount} file${diffCount === 1 ? "" : "s"}`) : "";
		const win = model.contextWindow || 0;
		const pct = win > 0 ? `${Math.round((m.lastContextTokens / win) * 100)}%` : "-";
		footerText =
			ansi.gray(
				`${model.id} (${session.config.reasoning}) · ${backend.spec.kind} · ctx ${Math.round(m.lastContextTokens / 1000)}k (${pct}) · cache ${m.lastCacheHitPct}% · $${m.costUsd.toFixed(4)}`,
			) + diffStr;
		tui.requestRender();
	};

	const appendInfo = (msg: string, color: (s: string) => string = ansi.gray) => {
		chatLog.addChild(new Text(color(msg), 1, 0));
		tui.requestRender();
	};

	const renderToolBlockText = (tb: ToolBlock): string => {
		const cmdOneLine = tb.command.replace(/\s+/g, " ").trim().slice(0, 90);
		const status =
			tb.exitCode === undefined
				? ansi.yellow(`running (timeout ${tb.timeoutS}s)...`)
				: tb.exitCode === 0
					? ansi.green(`exit 0 · ${((tb.durationMs ?? 0) / 1000).toFixed(2)}s`)
					: ansi.red(`exit ${tb.exitCode} · ${((tb.durationMs ?? 0) / 1000).toFixed(2)}s`);
		const head = `${ansi.cyan("$")} ${ansi.bold(cmdOneLine)}  ${status}`;
		if (!showExpandedTools && (tb.exitCode === undefined || tb.exitCode === 0)) {
			return head;
		}
		const preview = tb.output.trimEnd();
		if (!preview) return head;
		const lines = preview.split("\n");
		const clipped = showExpandedTools ? lines.slice(-60) : lines.slice(-8);
		const body = clipped.map((l) => `  ${ansi.gray(l)}`).join("\n");
		const truncNote =
			lines.length > clipped.length
				? `\n  ${ansi.dim(`… (${lines.length - clipped.length} earlier lines; Ctrl+O to toggle)`)}`
				: "";
		return `${head}${truncNote}\n${body}`;
	};

	const refreshAllToolBlocks = () => {
		for (const tb of toolBlocks) {
			tb.component.setText(renderToolBlockText(tb));
		}
		tui.requestRender();
	};

	const hydrateExistingMessages = () => {
		const msgs = session.loadMessages(model);
		for (const m of msgs) {
			if (m.role === "user") {
				const txt =
					typeof m.content === "string"
						? m.content
						: m.content.map((p) => (p.type === "text" ? p.text : "[image]")).join(" ");
				chatLog.addChild(new Text(`\n${ansi.bold(ansi.green("you ›"))} ${txt.slice(0, 500)}`, 1, 0));
			} else if (m.role === "assistant") {
				const txt = m.content.filter((p) => p.type === "text").map((p) => p.text).join("");
				if (txt.trim()) {
					chatLog.addChild(new Markdown(txt, 1, 0, MD_THEME));
				}
			}
		}
	};

	const openPicker = (title: string, items: SelectItem[], onPick: (item: SelectItem) => void) => {
		if (items.length === 0) {
			appendInfo(`${title}: no items available.`, ansi.yellow);
			return;
		}
		const close = () => {
			tui.hideOverlay();
			tui.setFocus(editor);
			tui.requestRender();
		};
		const picker = new Picker(title, items, (item) => {
			close();
			onPick(item);
		}, close);
		tui.showOverlay(picker, { anchor: "center", width: "80%", maxHeight: "70%" });
		assert(tui.hasOverlay(), "picker overlay must be visible after showOverlay");
	};

	const handleSlashCommand = async (raw: string): Promise<boolean> => {
		const trimmed = raw.trim();
		const space = trimmed.indexOf(" ");
		const cmd = (space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)).toLowerCase();
		const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();

		if (cmd === "quit" || cmd === "exit") {
			return false;
		}

		if (cmd === "help") {
			const helpMd = [
				"**Shortcuts**",
				"- `Enter` send · `Alt+Enter` newline · `Esc` abort turn · `Ctrl+C` abort (x2 quit)",
				"- `Ctrl+O` toggle full bash output · `Ctrl+T` toggle thinking · `Alt+P` pick model",
				"- `!cmd` run locally & attach output to next message · `!!cmd` run locally only",
				"",
				"**Commands**",
				...SLASH_COMMANDS.map((c) => `- \`/${c.name}\` — ${c.description}`),
			].join("\n");
			chatLog.addChild(new Markdown(helpMd, 1, 1, MD_THEME));
			tui.requestRender();
			return true;
		}

		if (cmd === "status") {
			const m = session.meta.metrics;
			const entries = snapshots && !snapshots.disabledReason ? snapshots.entries().length : 0;
			const statusLines = [
				`session: ${session.id} (${session.dir})`,
				`model: ${model.provider}/${model.id} (reasoning=${session.config.reasoning})`,
				`backend: ${backend.label}`,
				`workdir: ${backend.workdir}`,
				`meter: ${formatMeterLine(m, model.contextWindow)}`,
				`snapshots: ${!snapshots ? "disabled" : snapshots.disabledReason ?? `${entries} checkpoint(s)`}`,
			];
			appendInfo(statusLines.join("\n"), ansi.cyan);
			return true;
		}

		if (cmd === "model") {
			if (arg) {
				try {
					model = await resolveModel(models, arg);
					session.config.provider = model.provider;
					session.config.model = model.id;
					session.saveConfig();
					session.append({ type: "model_switch", provider: model.provider, model: model.id, reasoning: session.config.reasoning });
					session.saveMeta();
					appendInfo(`Switched model to ${model.provider}/${model.id}`, ansi.green);
					updateHeaderAndFooter();
				} catch (err) {
					appendInfo(err instanceof Error ? err.message : String(err), ansi.red);
				}
				return true;
			}
			const avail = await models.getAvailable();
			const items: SelectItem[] = avail.map((m) => ({
				value: `${m.provider}/${m.id}`,
				label: `${m.provider}/${m.id}`,
				description: `ctx ${Math.round((m.contextWindow || 0) / 1000)}k`,
			}));
			openPicker("Select Model", items, async (item) => {
				model = await resolveModel(models, item.value);
				session.config.provider = model.provider;
				session.config.model = model.id;
				session.saveConfig();
				session.append({ type: "model_switch", provider: model.provider, model: model.id, reasoning: session.config.reasoning });
				session.saveMeta();
				appendInfo(`Switched model to ${model.provider}/${model.id}`, ansi.green);
				updateHeaderAndFooter();
			});
			return true;
		}

		if (cmd === "effort") {
			if (arg && EFFORTS.includes(arg as EffortLevel)) {
				session.config.reasoning = arg as EffortLevel;
				session.saveConfig();
				appendInfo(`Reasoning effort set to ${arg}`, ansi.green);
				updateHeaderAndFooter();
				return true;
			}
			openPicker(
				"Select Reasoning Effort",
				EFFORTS.map((e) => ({ value: e, label: e })),
				(item) => {
					session.config.reasoning = item.value as EffortLevel;
					session.saveConfig();
					appendInfo(`Reasoning effort set to ${item.value}`, ansi.green);
					updateHeaderAndFooter();
				},
			);
			return true;
		}

		if (cmd === "diff") {
			if (!snapshots) {
				appendInfo("Snapshots are disabled for this session.", ansi.yellow);
				return true;
			}
			if (snapshots.disabledReason) {
				appendInfo(snapshots.disabledReason, ansi.yellow);
				return true;
			}
			const d = snapshots.diff(arg === "all");
			if (!d.stat) {
				appendInfo("Working tree matches snapshot (no changes).", ansi.gray);
			} else {
				const clippedPatch = d.patch.split("\n").slice(0, 80).join("\n");
				appendInfo(`${d.stat}\n\n${clippedPatch}`, ansi.cyan);
			}
			return true;
		}

		if (cmd === "undo") {
			if (!snapshots) {
				appendInfo("Snapshots are disabled for this session.", ansi.yellow);
				return true;
			}
			if (snapshots.disabledReason) {
				appendInfo(snapshots.disabledReason, ansi.yellow);
				return true;
			}
			try {
				const steps = arg ? Math.max(1, Number.parseInt(arg, 10) || 1) : 1;
				const res = snapshots.undo(steps);
				appendInfo(
					`Restored ${res.restored.length} file(s), removed ${res.removed.length} new file(s) (target: ${res.targetLabel})`,
					ansi.green,
				);
				updateHeaderAndFooter();
			} catch (err) {
				appendInfo(err instanceof Error ? err.message : String(err), ansi.red);
			}
			return true;
		}

		if (cmd === "context") {
			if (arg === "edit") {
				const editorCmd = process.env.VISUAL || process.env.EDITOR || "vi";
				const beforeMtime = statSync(session.context.contextPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
				tui.stop();
				spawnSync(editorCmd, [session.context.contextPath], { stdio: "inherit" });
				tui.start();
				tui.requestRender(true);
				const afterMtime = statSync(session.context.contextPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
				appendInfo(
					afterMtime !== beforeMtime
						? `Updated ${session.context.contextPath} (adopted before next model call).`
						: `Closed editor without modifying ${session.context.contextPath}.`,
					ansi.cyan,
				);
				return true;
			}
			const msgs = session.loadMessages(model);
			const bytes = statSync(session.context.contextPath, { throwIfNoEntry: false })?.size ?? 0;
			appendInfo(`context.json: ${msgs.length} messages, ${bytes} bytes (${session.context.contextPath}). Use \`/context edit\` to open in $EDITOR.`, ansi.cyan);
			return true;
		}

		if (cmd === "tree") {
			const nodes = session.getTree();
			const items: SelectItem[] = nodes
				.slice()
				.reverse()
				.map((n) => ({
					value: n.id,
					label: `${n.isHead ? "* " : "  "}${n.preview}`,
					description: new Date(n.ts).toLocaleTimeString(),
				}));
			openPicker("Journal Tree (select node to switch branch)", items, (item) => {
				session.switchBranch(item.value, model);
				chatLog.clear();
				hydrateExistingMessages();
				appendInfo(`Switched head to ${item.value.slice(0, 8)}`, ansi.green);
				updateHeaderAndFooter();
			});
			return true;
		}

		if (cmd === "fork") {
			const forked = session.fork(model);
			session = forked;
			snapshots = session.config.snapshots ? new Snapshots(session.dir, backend.workdir) : undefined;
			appendInfo(`Forked into new session ${session.id}`, ansi.green);
			updateHeaderAndFooter();
			return true;
		}

		if (cmd === "export") {
			const dest = exportSessionHtml(session.dir, arg || undefined);
			appendInfo(`Exported HTML transcript to ${dest}`, ansi.green);
			return true;
		}

		if (cmd === "new") {
			await backend.cleanup();
			session = Session.create(makeConfig(model, baseWorkdir, session.config.backend, opts, gcfg));
			backend = createBashBackend(session.config.backend, session.config.workdir, session.dir, session.id);
			snapshots = session.config.snapshots ? new Snapshots(session.dir, backend.workdir) : undefined;
			chatLog.clear();
			toolBlocks.length = 0;
			appendInfo(`Started new session ${session.id}`, ansi.green);
			updateHeaderAndFooter();
			return true;
		}

		if (cmd === "resume") {
			const list = Session.list(baseWorkdir);
			const items: SelectItem[] = list.map((s) => ({
				value: s.id,
				label: `${s.id.slice(0, 8)} · ${s.provider}/${s.model} · ${s.turns} turns`,
				description: `$${s.costUsd.toFixed(4)} · ${new Date(s.updatedAt).toLocaleString()}`,
			}));
			openPicker("Resume Session", items, async (item) => {
				await backend.cleanup();
				session = Session.open(item.value);
				model = await resolveModel(models, `${session.config.provider}/${session.config.model}`).catch(() => model);
				backend = createBashBackend(session.config.backend, session.config.workdir, session.dir, session.id);
				snapshots = session.config.snapshots ? new Snapshots(session.dir, backend.workdir) : undefined;
				chatLog.clear();
				toolBlocks.length = 0;
				hydrateExistingMessages();
				appendInfo(`Resumed session ${session.id}`, ansi.green);
				updateHeaderAndFooter();
			});
			return true;
		}

		if (cmd === "backend") {
			if (!arg) {
				appendInfo(`Current backend: ${backend.label}. Usage: /backend local | seatbelt | worktree`, ansi.cyan);
				return true;
			}
			try {
				const nextSpec = parseBackendSpec(arg);
				await backend.cleanup();
				session.config.backend = nextSpec;
				session.saveConfig();
				backend = createBashBackend(nextSpec, session.config.workdir, session.dir, session.id);
				snapshots = session.config.snapshots ? new Snapshots(session.dir, backend.workdir) : undefined;
				appendInfo(`Switched backend to ${backend.label}`, ansi.green);
				updateHeaderAndFooter();
			} catch (err) {
				appendInfo(err instanceof Error ? err.message : String(err), ansi.red);
			}
			return true;
		}

		appendInfo(`Unknown command "/${cmd}". Type /help for available commands.`, ansi.yellow);
		return true;
	};

	const runShellEscape = async (raw: string) => {
		const share = !raw.startsWith("!!");
		const command = (share ? raw.slice(1) : raw.slice(2)).trim();
		if (!command) return;
		appendInfo(`$ ${command} (${share ? "shared" : "local only"})`, ansi.cyan);
		const res = await backend.exec(command, { timeoutS: session.config.bashTimeoutS });
		const out = res.rawOutput.trimEnd();
		if (out) appendInfo(out, ansi.gray);
		appendInfo(`exit ${res.exitCode}`, res.exitCode === 0 ? ansi.green : ansi.red);
		if (share) {
			sharedShellOutput.push(`$ ${command}\n${res.modelOutput}`);
		}
	};

	const runPromptTurn = async (text: string) => {
		running = true;
		editor.disableSubmit = true;
		activeAbort = new AbortController();

		const loader = new Loader(tui, ansi.cyan, ansi.gray, "Thinking...");
		statusHolder.addChild(loader);
		loader.start();

		let thinkingText = "";
		let replyText = "";
		let thinkingComp: Text | null = null;
		let replyComp: Markdown | null = null;
		const activeToolByCallId = new Map<string, ToolBlock>();

		const fullInput = sharedShellOutput.length > 0 ? `[user shell output]\n${sharedShellOutput.splice(0).join("\n\n")}\n\n${text}` : text;

		try {
			const res = await runTurn({
				session,
				models,
				model,
				backend,
				snapshots,
				userText: fullInput,
				interactive: true,
				signal: activeAbort.signal,
				onEvent: (ev) => {
					if (ev.type === "turn_start") {
						thinkingText = "";
						replyText = "";
						thinkingComp = null;
						replyComp = null;
						loader.setMessage(`Turn ${ev.turn} · thinking...`);
					} else if (ev.type === "thinking_delta") {
						thinkingText += ev.delta;
						if (showThinking) {
							if (!thinkingComp) {
								thinkingComp = new Text("", 1, 0);
								chatLog.addChild(thinkingComp);
							}
							thinkingComp.setText(ansi.dim(ansi.italic(thinkingText)));
						}
					} else if (ev.type === "text_delta") {
						replyText += ev.delta;
						if (!replyComp) {
							replyComp = new Markdown("", 1, 1, MD_THEME);
							chatLog.addChild(replyComp);
							loader.setMessage("Writing...");
						}
						replyComp.setText(replyText);
					} else if (ev.type === "tool_start") {
						loader.setMessage(`Running: ${ev.command.replace(/\s+/g, " ").slice(0, 50)} (timeout ${ev.timeoutS}s)`);
						const comp = new Text("", 1, 0);
						const tb: ToolBlock = {
							command: ev.command,
							timeoutS: ev.timeoutS,
							output: "",
							component: comp,
						};
						toolBlocks.push(tb);
						activeToolByCallId.set(ev.callId, tb);
						chatLog.addChild(comp);
						comp.setText(renderToolBlockText(tb));
					} else if (ev.type === "tool_output") {
						const tb = activeToolByCallId.get(ev.callId);
						if (tb) {
							tb.output += ev.chunk;
							if (showExpandedTools) tb.component.setText(renderToolBlockText(tb));
						}
					} else if (ev.type === "tool_end") {
						const tb = activeToolByCallId.get(ev.callId);
						if (tb) {
							tb.exitCode = ev.exitCode;
							tb.durationMs = ev.durationMs;
							tb.fullOutputPath = ev.fullOutputPath;
							tb.component.setText(renderToolBlockText(tb));
						}
					} else if (ev.type === "context_edit") {
						appendInfo(
							`── context.json edited (${ev.when}): ${ev.itemsBefore} -> ${ev.itemsAfter} items (${ev.bytesBefore} -> ${ev.bytesAfter} B) ──`,
							ansi.magenta,
						);
					} else if (ev.type === "context_revert") {
						appendInfo(`── context.json reverted: ${ev.reason} ──`, ansi.yellow);
					} else if (ev.type === "retry") {
						appendInfo(`── retry ${ev.attempt}/${ev.maxAttempts} (${ev.delayMs}ms): ${ev.reason} ──`, ansi.yellow);
					} else if (ev.type === "meter") {
						updateHeaderAndFooter();
					} else if (ev.type === "error") {
						appendInfo(`Error: ${ev.message}`, ansi.red);
					}
					tui.requestRender();
				},
			});

			if (res.status === "aborted") {
				appendInfo("[turn aborted]", ansi.yellow);
			}
		} finally {
			loader.stop();
			statusHolder.clear();
			running = false;
			activeAbort = null;
			editor.disableSubmit = false;
			updateHeaderAndFooter();
		}
	};

	let resolveExit!: (code: number) => void;
	const exitPromise = new Promise<number>((r) => {
		resolveExit = r;
	});

	const shutdown = async (code = 0) => {
		activeAbort?.abort();
		killAllTrackedProcesses();
		tui.stop();
		await backend.cleanup();
		resolveExit(code);
	};

	tui.addInputListener((data) => {
		if (matchesKey(data, Key.ctrl("c"))) {
			if (running && activeAbort) {
				activeAbort.abort();
				return { consume: true };
			}
			const now = Date.now();
			if (editor.getText().length > 0) {
				editor.setText("");
				tui.requestRender();
				return { consume: true };
			}
			if (now - lastCtrlCAt < 1500) {
				void shutdown(0);
				return { consume: true };
			}
			lastCtrlCAt = now;
			appendInfo("Press Ctrl+C again to quit.", ansi.gray);
			return { consume: true };
		}
		if (matchesKey(data, Key.escape) && running && activeAbort && !tui.hasOverlay()) {
			activeAbort.abort();
			return { consume: true };
		}
		if (matchesKey(data, Key.ctrl("d")) && !running && editor.getText().length === 0 && !tui.hasOverlay()) {
			void shutdown(0);
			return { consume: true };
		}
		if (matchesKey(data, Key.ctrl("o")) && !tui.hasOverlay()) {
			showExpandedTools = !showExpandedTools;
			refreshAllToolBlocks();
			appendInfo(`Bash output ${showExpandedTools ? "expanded" : "collapsed"}`, ansi.gray);
			return { consume: true };
		}
		if (matchesKey(data, Key.ctrl("t")) && !tui.hasOverlay()) {
			showThinking = !showThinking;
			appendInfo(`Thinking display ${showThinking ? "on" : "off"}`, ansi.gray);
			return { consume: true };
		}
		if (matchesKey(data, Key.alt("p")) && !running && !tui.hasOverlay()) {
			void handleSlashCommand("/model");
			return { consume: true };
		}
		return undefined;
	});

	editor.onSubmit = (rawText) => {
		const text = rawText.trim();
		if (!text || running) return;
		editor.addToHistory(text);
		editor.setText("");

		if (text.startsWith("/")) {
			void handleSlashCommand(text).then((keepRunning) => {
				if (!keepRunning) void shutdown(0);
			});
			return;
		}
		if (text.startsWith("!")) {
			void runShellEscape(text);
			return;
		}
		chatLog.addChild(new Text(`\n${ansi.bold(ansi.green("you ›"))} ${text}`, 1, 0));
		tui.requestRender();
		void runPromptTurn(text);
	};

	hydrateExistingMessages();
	updateHeaderAndFooter();
	tui.start();
	tui.requestRender(true);

	return exitPromise;
}

/**
 * Overlay picker: title + type-to-filter line + SelectList.
 * The overlay focuses this component, so it must own handleInput and route keys to the list.
 */
class Picker implements Component {
	readonly capturesViewportInput = true;
	private filter = "";
	private list: SelectList;
	private matchCount: number;

	constructor(
		private readonly title: string,
		private readonly items: SelectItem[],
		private readonly onPick: (item: SelectItem) => void,
		private readonly onCancel: () => void,
	) {
		assert(items.length > 0, "Picker requires at least one item");
		this.list = this.buildList(items);
		this.matchCount = items.length;
	}

	private buildList(items: SelectItem[]): SelectList {
		const list = new SelectList(items, Math.min(12, Math.max(1, items.length)), SELECT_THEME, {
			maxPrimaryColumnWidth: 64,
		});
		list.onSelect = (item) => this.onPick(item);
		list.onCancel = () => this.onCancel();
		return list;
	}

	private refilter(): void {
		const needle = this.filter.toLowerCase();
		const terms = needle.split(/\s+/).filter(Boolean);
		const matched = this.items.filter((it) => {
			const hay = `${it.label} ${it.value}`.toLowerCase();
			return terms.every((t) => hay.includes(t));
		});
		this.list = this.buildList(matched);
		this.matchCount = matched.length;
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			if (this.filter) {
				this.filter = "";
				this.refilter();
				return;
			}
			this.onCancel();
			return;
		}
		if (matchesKey(data, Key.backspace)) {
			if (this.filter) {
				this.filter = this.filter.slice(0, -1);
				this.refilter();
			}
			return;
		}
		// Kitty/modifyOtherKeys-encoded char, or plain printable bytes (single key or pasted burst).
		const ch = decodePrintableKey(data) ?? (/^[^\x00-\x1f\x7f]+$/.test(data) ? data : undefined);
		if (ch !== undefined && ch.length > 0) {
			this.filter += ch;
			this.refilter();
			return;
		}
		this.list.handleInput(data);
	}

	render(width: number): string[] {
		const hint = ansi.gray("  (type to filter, ↑/↓ pick, Enter confirm, Esc cancel)");
		const filterLine = this.filter ? `${ansi.yellow("filter›")} ${this.filter}` : ansi.dim("filter› (type to search)");
		return [
			truncateToWidth(` ${ansi.bold(ansi.cyan(this.title))}${hint}`, width),
			truncateToWidth(` ${filterLine}`, width),
			...(this.matchCount > 0 ? this.list.render(width) : [ansi.gray(`  No matches for "${this.filter}"`)]),
		];
	}

	invalidate(): void {
		this.list.invalidate();
	}
}

function makeConfig(
	model: Model<Api>,
	workdir: string,
	backend: BackendSpec,
	opts: TuiOptions,
	gcfg: ReturnType<typeof loadGlobalConfig>,
): SessionConfig {
	return {
		provider: model.provider,
		model: model.id,
		reasoning: opts.effort ?? gcfg.reasoning ?? "high",
		workdir,
		backend,
		bashTimeoutS: opts.bashTimeoutS ?? gcfg.bashTimeoutS ?? 120,
		toolOutputMaxChars: gcfg.toolOutputMaxChars ?? 40_000,
		maxTurns: gcfg.maxTurns ?? 1000,
		maxCostUsd: gcfg.maxCostUsd ?? null,
		statusLine: gcfg.statusLine ?? true,
		snapshots: opts.snapshots ?? gcfg.snapshots ?? true,
		streamIdleTimeoutMs: opts.streamIdleTimeoutS ? opts.streamIdleTimeoutS * 1000 : gcfg.streamIdleTimeoutMs ?? 300_000,
		cacheRetention: opts.cacheRetention ?? gcfg.cacheRetention ?? "short",
		appendSystemPrompt: opts.appendSystemPrompt,
		noSkills: opts.noSkills,
		noContextFiles: opts.noContextFiles,
	};
}
