import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	compactBunTestOutput,
	compactNixEvalOutput,
	filteredOutput,
	isProbablySuccessfulTestOutput,
	outputFilterMode,
	selectPipeFilter,
	shouldFilterBashOutput,
	shouldReplaceFilteredOutput,
	stripStructuredTestNoise,
} from "./rtk-pi.ts";

afterEach(() => {
	delete process.env.PI_RTK_DISABLED;
	delete process.env.RTK_DISABLED;
	delete process.env.PI_RTK_OUTPUT_FILTER;
	delete process.env.PI_RTK_OUTPUT_FILTER_ERRORS;
	delete process.env.PI_RTK_OUTPUT_FILTER_MIN_CHARS;
});

describe("successful test detection", () => {
	it("recognizes passing Vitest output", () => {
		assert.equal(isProbablySuccessfulTestOutput("Test Files  3 passed (3)\nTests  34 passed (34)"), true);
	});

	it("does not treat failing output as successful", () => {
		assert.equal(isProbablySuccessfulTestOutput("Test Files  2 passed (3)\nCommand exited with code 1"), false);
		assert.equal(isProbablySuccessfulTestOutput("FAIL ./thing.test.ts"), false);
	});
});

describe("structured test log stripping", () => {
	it("removes common request JSON logs from successful test output", () => {
		const output = [
			'apps/server test: {"level":30,"msg":"incoming request"}',
			'apps/server test: {"level":50,"err":{"message":"Organization owner or admin role required"},"msg":"request failed"}',
			"apps/server test: Test Files  3 passed (3)",
			"apps/server test: Tests  34 passed (34)",
		].join("\n");

		const stripped = stripStructuredTestNoise(output);

		assert.match(stripped, /stripped 2 structured request log lines/);
		assert.doesNotMatch(stripped, /Organization owner or admin role required/);
		assert.match(stripped, /Test Files  3 passed/);
	});

	it("preserves logs when tests did not clearly pass", () => {
		const output = 'apps/server test: {"level":50,"msg":"request failed"}\nFAIL ./app.test.ts';
		assert.equal(stripStructuredTestNoise(output), output);
	});
});

describe("Bun test output compaction", () => {
	it("keeps failed test details while dropping passing sections", () => {
		const output = [
			"$ bun run test",
			"bun test v1.3.13 (bf2e2cec)",
			"",
			"src/core/agent.test.ts:",
			"(pass) agent context > returns null when no sidecar path is provided",
			"(pass) agent context > loads annotations",
			"",
			"src/core/jj.test.ts:",
			"(pass) jj command helpers > reports a friendly error outside a jj repository",
			"166 |         runJjText({",
			"171 |       ).toThrow(`expected message`);",
			"              ^",
			"error: expect(received).toThrow(expected)",
			"",
			"Received function did not throw",
			"(fail) jj command helpers > reports a friendly error for ambiguous change id prefixes [124.00ms]",
			"",
			"src/ui/AppHost.reload.test.tsx:",
			"An update to AppHost inside a test was not wrapped in act(...).",
			"(pass) reload stale highlight cache > r key picks up new file content [885.01ms]",
			"",
			"13 tests failed:",
			"(fail) jj command helpers > reports a friendly error for ambiguous change id prefixes [124.00ms]",
			"",
			" 797 pass",
			" 13 fail",
			"Ran 810 tests across 84 files. [146.73s]",
			"error: script \"test\" exited with code 1",
		].join("\n");

		const compacted = compactBunTestOutput("bun run test", output);

		assert.ok(compacted);
		assert.match(compacted, /compacted Bun test output/);
		assert.match(compacted, /src\/core\/jj\.test\.ts:/);
		assert.match(compacted, /Received function did not throw/);
		assert.match(compacted, /13 tests failed:/);
		assert.doesNotMatch(compacted, /src\/core\/agent\.test\.ts:/);
		assert.doesNotMatch(compacted, /An update to AppHost/);
		assert.doesNotMatch(compacted, /^\(pass\)/m);
		assert.ok(compacted.length < output.length);
	});

	it("summarizes successful Bun runs without individual passing tests", () => {
		const output = [
			"bun test v1.3.13 (bf2e2cec)",
			"",
			"src/core/agent.test.ts:",
			"(pass) agent context > returns null when no sidecar path is provided",
			"(pass) agent context > loads annotations",
			"",
			" 2 pass",
			" 0 fail",
			"Ran 2 tests across 1 file. [10.00ms]",
		].join("\n");

		const compacted = compactBunTestOutput("bun test ./src", output);

		assert.ok(compacted);
		assert.match(compacted, / 2 pass/);
		assert.match(compacted, /Ran 2 tests across 1 file/);
		assert.doesNotMatch(compacted, /^\(pass\)/m);
	});
});

describe("Nix eval output compaction", () => {
	it("summarizes repeated warnings while preserving evaluated values", () => {
		const output = [
			"bootstrap openssh ports: warning: Git tree '/repo' is dirty",
			...Array.from({ length: 20 }, () => "warning: setting 'narinfo-cache-negative-ttl' is deprecated"),
			"[22]",
			"",
			"bootstrap PermitRootLogin: yes",
			"bootstrap firewall allowed ports: warning: Git tree '/repo' is dirty",
			"[22]",
		].join("\n");

		const compacted = compactNixEvalOutput("nix eval --json path:.#nixosConfigurations.tay-bootstrap.config.services.openssh.ports", output);

		assert.ok(compacted);
		assert.match(compacted, /compacted nix eval output; omitted 22 warning lines/);
		assert.match(compacted, /warning samples:/);
		assert.match(compacted, /bootstrap openssh ports:/);
		assert.match(compacted, /bootstrap PermitRootLogin: yes/);
		assert.match(compacted, /\[22\]/);
		assert.doesNotMatch(compacted, /^warning:/m);
		assert.ok(compacted.length < output.length);
	});

	it("ignores non-nix-eval output", () => {
		assert.equal(compactNixEvalOutput("nix build .#thing", "warning: keep me"), undefined);
	});
});

describe("RTK pipe filter selection", () => {
	it("detects command-specific filters", () => {
		assert.equal(selectPipeFilter("corepack pnpm exec vitest run", ""), "vitest");
		assert.equal(selectPipeFilter("npm run typecheck", ""), "tsc");
		assert.equal(selectPipeFilter("pytest", ""), "pytest");
	});

	it("detects Vitest output but avoids mixed Jest output", () => {
		assert.equal(selectPipeFilter("corepack pnpm test", "Test Files  3 passed (3)"), "vitest");
		assert.equal(selectPipeFilter("corepack pnpm test", "Test Files  3 passed (3)\nTest Suites: 6 passed"), undefined);
	});

	it("allows forcing a filter with PI_RTK_OUTPUT_FILTER", () => {
		process.env.PI_RTK_OUTPUT_FILTER = "vitest";
		assert.equal(outputFilterMode(), "vitest");
		assert.equal(selectPipeFilter("unknown command", "unknown output"), "vitest");
	});
});

describe("output filtering guard", () => {
	it("filters only large outputs by default", () => {
		assert.equal(shouldFilterBashOutput("pnpm test", "x".repeat(11_999), false), false);
		assert.equal(shouldFilterBashOutput("pnpm test", "x".repeat(12_000), false), true);
	});

	it("does not filter failed commands unless explicitly enabled", () => {
		assert.equal(shouldFilterBashOutput("pnpm test", "x".repeat(20_000), true), false);
		process.env.PI_RTK_OUTPUT_FILTER_ERRORS = "1";
		assert.equal(shouldFilterBashOutput("pnpm test", "x".repeat(20_000), true), true);
	});

	it("filters failed Bun test output because compaction is failure-aware", () => {
		const output = `bun test v1.3.13\n${"x".repeat(20_000)}`;
		assert.equal(shouldFilterBashOutput("bun run test", output, true), true);
	});

	it("honors disable and threshold environment variables", () => {
		process.env.PI_RTK_OUTPUT_FILTER = "off";
		assert.equal(shouldFilterBashOutput("pnpm test", "x".repeat(20_000), false), false);

		process.env.PI_RTK_OUTPUT_FILTER = "auto";
		process.env.PI_RTK_OUTPUT_FILTER_MIN_CHARS = "4";
		assert.equal(shouldFilterBashOutput("pnpm test", "xxxx", false), true);
	});
});

describe("filtered output selection", () => {
	it("does not replace Pi's truncated output with a larger full log", () => {
		const currentOutput = "last 50KB plus full-output note";
		const originalOutput = `${currentOutput}\n${"warning: repeated\n".repeat(1000)}`;

		assert.equal(shouldReplaceFilteredOutput(currentOutput, originalOutput, originalOutput), false);
		assert.equal(shouldReplaceFilteredOutput(currentOutput, originalOutput, "small compacted result"), true);
	});

	it("uses shorter non-empty RTK output", () => {
		assert.equal(filteredOutput("long original", "long stripped", "short", "vitest"), "[rtk] compacted bash output with rtk pipe --filter vitest\nshort");
	});

	it("falls back to stripped output when RTK output is empty or longer", () => {
		assert.equal(filteredOutput("original", "stripped", "", "vitest"), "stripped");
		assert.equal(filteredOutput("original", "stripped", "much longer than stripped", "vitest"), "stripped");
	});
});
