import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	filteredOutput,
	isProbablySuccessfulTestOutput,
	outputFilterMode,
	selectPipeFilter,
	shouldFilterBashOutput,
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

	it("honors disable and threshold environment variables", () => {
		process.env.PI_RTK_OUTPUT_FILTER = "off";
		assert.equal(shouldFilterBashOutput("pnpm test", "x".repeat(20_000), false), false);

		process.env.PI_RTK_OUTPUT_FILTER = "auto";
		process.env.PI_RTK_OUTPUT_FILTER_MIN_CHARS = "4";
		assert.equal(shouldFilterBashOutput("pnpm test", "xxxx", false), true);
	});
});

describe("filtered output selection", () => {
	it("uses shorter non-empty RTK output", () => {
		assert.equal(filteredOutput("long original", "long stripped", "short", "vitest"), "[rtk] compacted bash output with rtk pipe --filter vitest\nshort");
	});

	it("falls back to stripped output when RTK output is empty or longer", () => {
		assert.equal(filteredOutput("original", "stripped", "", "vitest"), "stripped");
		assert.equal(filteredOutput("original", "stripped", "much longer than stripped", "vitest"), "stripped");
	});
});
