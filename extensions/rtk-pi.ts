import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "rtk";
const REWRITE_EXIT_CODES = new Set([0, 3]);

type RtkStatus = {
	available: boolean;
	version?: string;
};

function rtkExtensionDisabled(): boolean {
	return process.env.PI_RTK_DISABLED === "1" || process.env.RTK_DISABLED === "1";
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

	pi.registerCommand("rtk-status", {
		description: "Show whether Pi can find RTK and sample bash rewrites",
		handler: async (_args, ctx) => {
			const status: RtkStatus = await getRtkStatus(pi, ctx.signal).catch(() => ({ available: false }));
			if (!status.available) {
				ctx.ui.notify("RTK is not available in Pi's PATH. Rebuild/switch Home Manager after enabling mynix.terminal-misc.rtk.", "warning");
				return;
			}

			const sample = await rewriteCommand(pi, "ls -la", ctx.signal).catch(() => undefined);
			ctx.ui.notify(`${status.version ?? "rtk"}; sample rewrite: ${sample ?? "no rewrite"}`, "info");
		},
	});
}
