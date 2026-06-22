import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isBashToolResult, isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "rtk";
const REWRITE_EXIT_CODES = new Set([0, 3]);
const DEFAULT_OUTPUT_FILTER_MIN_CHARS = 12_000;
const MAX_FILTER_INPUT_CHARS = 1_000_000;
const MAX_FILTER_OUTPUT_CHARS = 200_000;
const WARNING_SAMPLE_COUNT = 3;

type RtkStatus = {
	available: boolean;
	version?: string;
};

type RtkPipeResult = {
	stdout: string;
	stderr: string;
	code: number | null;
};

function rtkExtensionDisabled(): boolean {
	return process.env.PI_RTK_DISABLED === "1" || process.env.RTK_DISABLED === "1";
}

export function outputFilteringDisabled(): boolean {
	return process.env.PI_RTK_OUTPUT_FILTER === "0" || process.env.PI_RTK_OUTPUT_FILTER === "false" || process.env.PI_RTK_OUTPUT_FILTER === "off";
}

export function outputFilterMode(): string {
	return process.env.PI_RTK_OUTPUT_FILTER?.trim() || "auto";
}

export function outputFilterMinChars(): number {
	const configured = Number(process.env.PI_RTK_OUTPUT_FILTER_MIN_CHARS);
	return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_OUTPUT_FILTER_MIN_CHARS;
}

function cleanRewrite(stdout: string): string {
	return stdout.replace(/\r?\n$/, "").trim();
}

async function getRtkStatus(pi: ExtensionAPI, signal?: AbortSignal): Promise<RtkStatus> {
	if (rtkExtensionDisabled()) return { available: false };

	const result = await pi.exec("rtk", ["--version"], { signal, timeout: 5000 });
	if (result.code !== 0) return { available: false };

	return {
		available: true,
		version: result.stdout.trim() || undefined,
	};
}

async function updateStatus(pi: ExtensionAPI, ctx: ExtensionContext) {
	const status: RtkStatus = await getRtkStatus(pi).catch(() => ({ available: false }));
	ctx.ui.setStatus(STATUS_KEY, status.available ? status.version ?? "rtk: on" : undefined);
}

async function rewriteCommand(pi: ExtensionAPI, command: string, signal?: AbortSignal): Promise<string | undefined> {
	if (rtkExtensionDisabled()) return undefined;

	const result = await pi.exec("rtk", ["rewrite", command], { signal, timeout: 5000 });
	if (!REWRITE_EXIT_CODES.has(result.code)) return undefined;

	const rewritten = cleanRewrite(result.stdout);
	if (!rewritten || rewritten === command) return undefined;

	return rewritten;
}

export function isProbablySuccessfulTestOutput(output: string): boolean {
	return (
		/Test Files\s+\d+\s+passed/.test(output) ||
		/Test Suites:\s+\d+\s+passed/.test(output) ||
		/Tests:\s+\d+\s+passed/.test(output) ||
		/\bPASS\b/.test(output)
	) && !/(\bFAIL\b|Command exited with code [1-9]|Test Files\s+\d+\s+failed|Tests\s+\d+\s+failed|Test Suites:\s+\d+\s+failed)/.test(output);
}

export function stripStructuredTestNoise(output: string): string {
	if (!isProbablySuccessfulTestOutput(output)) return output;

	const lines = output.split("\n");
	let removed = 0;
	const kept = lines.filter((line) => {
		const jsonStart = line.indexOf("{");
		if (jsonStart === -1 || !line.includes('"level"')) return true;

		const jsonText = line.slice(jsonStart).trim();
		try {
			const parsed = JSON.parse(jsonText) as { msg?: unknown; req?: unknown; res?: unknown; err?: unknown };
			const msg = typeof parsed.msg === "string" ? parsed.msg : "";
			if (msg === "incoming request" || msg === "request completed" || msg === "request failed") {
				removed += 1;
				return false;
			}
		} catch {
			// Ignore non-JSON lines.
		}
		return true;
	});

	if (removed === 0) return output;
	return `[rtk] stripped ${removed} structured request log lines from successful test output\n${kept.join("\n")}`;
}

export function selectPipeFilter(command: string, output: string): string | undefined {
	const mode = outputFilterMode();
	if (mode !== "auto") return mode;

	if (/\b(vitest|vitest\s+run)\b/.test(command)) return "vitest";
	if (/Test Files\s+\d+\s+(passed|failed)/.test(output) && !/(Jest|Test Suites:)/.test(output)) return "vitest";
	if (/\b(tsc|tsc\s+--noEmit|typecheck)\b/.test(command)) return "tsc";
	if (/\b(ruff\s+check)\b/.test(command)) return "ruff-check";
	if (/\b(prettier)\b/.test(command)) return "prettier";
	if (/\b(mypy)\b/.test(command)) return "mypy";
	if (isPytestOutput(command, output)) return "pytest";
	if (/\b(cargo\s+test)\b/.test(command)) return "cargo-test";
	if (/\b(go\s+test)\b/.test(command)) return "go-test";

	return undefined;
}

export function isBunTestOutput(command: string, output: string): boolean {
	return /\bbun\s+(?:run\s+)?test\b/.test(command) || /\bbun test v\d+\.\d+\.\d+\b/.test(output);
}

function isBunTestFileHeader(line: string): boolean {
	return /^[^\s].*\.(?:test|spec)\.[^:\s]+:\s*$/.test(line);
}

function isBunSummaryStart(line: string): boolean {
	return /^\d+\s+tests?\s+failed:/.test(line) || /^\s*\d+\s+(?:pass|fail|error)s?\b/.test(line) || /^Ran \d+ tests?\b/.test(line);
}

function compactBunTestBlock(lines: string[]): { lines: string[]; omittedPasses: number } | undefined {
	const hasFailure = lines.some((line) => /^\(fail\)\s+/.test(line) || line === "# Unhandled error between tests");
	const omittedPasses = lines.filter((line) => /^\(pass\)\s+/.test(line)).length;
	if (!hasFailure) return { lines: [], omittedPasses };

	return {
		lines: lines.filter((line) => !/^\(pass\)\s+/.test(line)),
		omittedPasses,
	};
}

export function compactBunTestOutput(command: string, output: string): string | undefined {
	if (!isBunTestOutput(command, output)) return undefined;

	const lines = output.split("\n");
	const preamble: string[] = [];
	const keptBlocks: string[][] = [];
	let tail: string[] = [];
	let currentBlock: string[] | undefined;
	let omittedPasses = 0;
	let omittedFiles = 0;

	const finishBlock = () => {
		if (!currentBlock) return;
		const compacted = compactBunTestBlock(currentBlock);
		if (compacted) {
			omittedPasses += compacted.omittedPasses;
			if (compacted.lines.length === 0) omittedFiles += 1;
			else keptBlocks.push(compacted.lines);
		}
		currentBlock = undefined;
	};

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];

		if (isBunSummaryStart(line)) {
			finishBlock();
			tail = lines.slice(index);
			break;
		}

		if (isBunTestFileHeader(line)) {
			finishBlock();
			currentBlock = [line];
			continue;
		}

		if (currentBlock) currentBlock.push(line);
		else preamble.push(line);
	}
	finishBlock();

	if (omittedPasses === 0 && omittedFiles === 0) return undefined;

	const summary = `[rtk] compacted Bun test output; omitted ${omittedPasses} passing test lines and ${omittedFiles} passing file sections`;
	const compacted = [summary, ...preamble, ...keptBlocks.flatMap((block) => ["", ...block]), ...(tail.length > 0 ? ["", ...tail] : [])]
		.join("\n")
		.trimEnd();

	return compacted.length < output.length ? compacted : undefined;
}

function stripAnsi(line: string): string {
	return line.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function isNixEvalCommand(command: string): boolean {
	return /\bnix\s+eval\b/.test(command);
}

function nixWarningStartIndex(line: string): number {
	const directIndex = line.search(/(?:trace:\s+)?warning:/);
	if (directIndex !== -1) return directIndex;

	const clean = stripAnsi(line);
	const warningIndex = clean.indexOf("warning:");
	const traceWarningIndex = clean.indexOf("trace: warning:");
	if (traceWarningIndex !== -1) return traceWarningIndex;
	return warningIndex;
}

export function compactNixEvalOutput(command: string, output: string): string | undefined {
	if (!isNixEvalCommand(command)) return undefined;

	const lines = output.split("\n");
	const kept: string[] = [];
	const samples: string[] = [];
	let omitted = 0;

	for (const line of lines) {
		const warningIndex = nixWarningStartIndex(line);
		if (warningIndex === -1) {
			kept.push(line);
			continue;
		}

		const prefix = line.slice(0, warningIndex).trimEnd();
		if (prefix) kept.push(prefix);

		omitted += 1;
		if (samples.length < WARNING_SAMPLE_COUNT) {
			const sample = stripAnsi(line.slice(warningIndex)).trim();
			if (sample) samples.push(sample);
		}
	}

	if (omitted === 0) return undefined;

	const summary = [`[rtk] compacted nix eval output; omitted ${omitted} warning line${omitted === 1 ? "" : "s"}`];
	if (samples.length > 0) {
		summary.push("[rtk] warning samples:", ...samples.map((sample) => `[rtk] - ${sample}`));
	}

	const compacted = [...summary, ...kept].join("\n").trimEnd();
	return compacted.length < output.length ? compacted : undefined;
}

function isPytestOutput(command: string, output: string): boolean {
	return /\bpytest\b/.test(command) || /pytest-\d/.test(output) || /^=+\s+test session starts\s+=+$/m.test(output);
}

function pytestSummaryText(line: string): string | undefined {
	const match = stripAnsi(line).trim().match(/^=+\s+(.+?)\s+=+$/);
	if (!match) return undefined;

	const text = match[1].trim();
	if (/^(?:test session starts|warnings summary|short test summary info)$/i.test(text)) return undefined;
	if (!/\b(?:passed|failed|skipped|warnings?|errors?|xfailed|xpassed|deselected|rerun|no tests ran)\b/.test(text)) return undefined;

	return text;
}

function isPytestItemProgressLine(line: string): boolean {
	return /^[^\s].*\.py::.*\s(?:PASSED|SKIPPED|FAILED|ERROR|XFAIL|XPASS|XFAILED|XPASSED|RERUN)\b/.test(stripAnsi(line));
}

function isCommonShellBoilerplateLine(line: string): boolean {
	const clean = stripAnsi(line).trim();
	return (
		clean === "" ||
		clean.startsWith("• ") ||
		clean.startsWith("✓ ") ||
		clean.startsWith("evaluating file ") ||
		clean.startsWith("warning: ignoring the client-specified setting ") ||
		clean === "💡 The dotenv file '.env' was not found." ||
		clean.endsWith("devenv active. Run 'sd' for monorepo commands.")
	);
}

export function compactPytestOutput(command: string, output: string): string | undefined {
	if (!isPytestOutput(command, output)) return undefined;

	const lines = output.split("\n");
	const finalSummary = [...lines].reverse().map(pytestSummaryText).find((text): text is string => Boolean(text));
	if (!finalSummary) return undefined;
	if (/\b\d+\s+(?:failed|errors?)\b/.test(finalSummary)) return undefined;

	const pytestStartIndex = lines.findIndex((line) => /^=+\s+test session starts\s+=+$/.test(stripAnsi(line).trim()));
	const firstPytestLine = pytestStartIndex === -1 ? 0 : pytestStartIndex;
	const preamble = lines.slice(0, firstPytestLine).filter((line) => !isCommonShellBoilerplateLine(line));
	const detailLines = lines.slice(firstPytestLine).filter((line) => {
		const clean = stripAnsi(line).trim();
		if (!clean) return false;
		return pytestSummaryText(line) !== finalSummary;
	});
	const itemLines = detailLines.filter(isPytestItemProgressLine).length;

	const itemLineSummary = itemLines > 0 ? ` (${itemLines} item progress line${itemLines === 1 ? "" : "s"})` : "";
	const compacted = [
		`[rtk] compacted pytest output; omitted ${detailLines.length} pytest detail line${detailLines.length === 1 ? "" : "s"}${itemLineSummary}`,
		...preamble,
		`Pytest: ${finalSummary}`,
	]
		.join("\n")
		.trimEnd();

	return compacted.length < output.length ? compacted : undefined;
}

export function shouldFilterBashOutput(command: string, output: string, isError: boolean): boolean {
	if (rtkExtensionDisabled() || outputFilteringDisabled()) return false;
	if (command.startsWith("rtk ")) return false;
	if (isError && process.env.PI_RTK_OUTPUT_FILTER_ERRORS !== "1" && !isBunTestOutput(command, output)) return false;
	return output.length >= outputFilterMinChars();
}

async function runRtkPipe(input: string, filter: string, signal?: AbortSignal): Promise<RtkPipeResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("rtk", ["pipe", "--filter", filter], { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;

		const timeout = setTimeout(() => {
			child.kill("SIGTERM");
		}, 5000);

		const abort = () => {
			child.kill("SIGTERM");
		};
		signal?.addEventListener("abort", abort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length < MAX_FILTER_OUTPUT_CHARS) stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < MAX_FILTER_OUTPUT_CHARS) stderr += chunk;
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
			reject(error);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
			resolve({ stdout, stderr, code });
		});

		child.stdin.end(input.slice(0, MAX_FILTER_INPUT_CHARS));
	});
}

async function bashOutputForFiltering(currentOutput: string, fullOutputPath?: string): Promise<string> {
	if (!fullOutputPath) return currentOutput;
	const fullOutput = await readFile(fullOutputPath, "utf8").catch(() => undefined);
	return fullOutput ?? currentOutput;
}

export function filteredOutput(original: string, stripped: string, piped?: string, filter?: string): string {
	if (piped && piped.trim() && piped.trim() !== original.trim() && piped.length < stripped.length) {
		return `[rtk] compacted bash output with rtk pipe --filter ${filter}\n${piped.trimEnd()}`;
	}
	return stripped;
}

export function shouldReplaceFilteredOutput(currentOutput: string, originalOutput: string, nextOutput: string): boolean {
	if (nextOutput.trim() === currentOutput.trim()) return false;
	if (originalOutput !== currentOutput && nextOutput.length >= currentOutput.length) return false;
	return true;
}

export default function rtkPiExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		await updateStatus(pi, ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const rewritten = await rewriteCommand(pi, event.input.command, ctx.signal).catch(() => undefined);
		if (rewritten) {
			event.input.command = rewritten;
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!isBashToolResult(event)) return;

		const content = event.content[0];
		if (content?.type !== "text") return;

		const command = typeof event.input.command === "string" ? event.input.command : "";
		if (!shouldFilterBashOutput(command, content.text, event.isError)) return;

		const original = await bashOutputForFiltering(content.text, event.details?.fullOutputPath);
		const bunCompacted = compactBunTestOutput(command, original);
		const nixCompacted = bunCompacted ? undefined : compactNixEvalOutput(command, original);
		const pytestCompacted = bunCompacted || nixCompacted ? undefined : compactPytestOutput(command, original);
		const stripped = bunCompacted ?? nixCompacted ?? pytestCompacted ?? stripStructuredTestNoise(original);
		const filter = bunCompacted || nixCompacted || pytestCompacted ? undefined : selectPipeFilter(command, stripped);
		const piped = filter ? await runRtkPipe(stripped, filter, ctx.signal).catch(() => undefined) : undefined;
		const nextText = bunCompacted ?? nixCompacted ?? pytestCompacted ?? filteredOutput(original, stripped, piped?.code === 0 ? piped.stdout : undefined, filter);

		if (!shouldReplaceFilteredOutput(content.text, original, nextText)) return;

		return {
			content: [{ type: "text" as const, text: nextText }],
			details: event.details,
			isError: event.isError,
		};
	});

	pi.registerCommand("rtk-status", {
		description: "Show whether Pi can find RTK and sample bash rewrites",
		handler: async (_args, ctx) => {
			const status: RtkStatus = await getRtkStatus(pi, ctx.signal).catch(() => ({ available: false }));
			if (!status.available) {
				ctx.ui.notify("RTK is not available in Pi's PATH. Rebuild/switch Home Manager after enabling mynix.terminal-misc.rtk.", "warning");
				return;
			}

			const sample = await rewriteCommand(pi, "ls -la", ctx.signal).catch(() => undefined);
			ctx.ui.notify(`${status.version ?? "rtk"}; output filter: ${outputFilterMode()}; sample rewrite: ${sample ?? "no rewrite"}`, "info");
		},
	});
}
