# pi-rtk

A [Pi](https://pi.dev/) extension that rewrites `bash` tool commands through `rtk` before execution.

When `rtk` is available in Pi's `PATH`, the extension:

- checks `rtk --version` on startup
- shows an `rtk` footer status when available
- intercepts Pi `bash` tool calls
- runs `rtk rewrite <command>`
- replaces the bash command with RTK's rewritten command when RTK returns a changed command
- compacts large successful bash outputs after execution with RTK filters when possible

## Requirements

`rtk` must be installed and available in the environment where Pi runs.

Check from the same shell you use to start Pi:

```sh
rtk --version
```

## Install

From git:

```sh
pi install git:github.com:jeprecated/pi-rtk
```

For local development:

```sh
pi -e /home/jmo/Development/projects/pi-rtk
```

Or add it to Pi settings:

```json
{
  "packages": [
    "/home/jmo/Development/projects/pi-rtk"
  ]
}
```

## Usage

The extension runs automatically for Pi `bash` tool calls.

It also registers a command:

```text
/rtk-status
```

This reports whether RTK is available and shows a sample rewrite for `ls -la`.

## Disable

Disable the extension with either environment variable:

```sh
PI_RTK_DISABLED=1 pi
RTK_DISABLED=1 pi
```

Disable only output filtering:

```sh
PI_RTK_OUTPUT_FILTER=off pi
```

## Output filtering

Large `bash` results are compacted before they reach the model context. Failed commands are normally preserved, except for failure-aware compactors such as Bun test output.

By default the extension filters outputs of at least 12,000 characters. It first applies built-in compactors for failure-aware Bun test output, noisy `nix eval` warnings, and verbose successful Pytest output, strips common structured request logs from successful test output, then uses `rtk pipe --filter <filter>` when it can infer a filter such as `vitest`, `tsc`, `pytest`, `cargo-test`, or `go-test`.

For truncated Pi results with a saved full-output log, the extension may read the full log to produce a better compacted result, but it will not replace Pi's truncated result with a larger unfiltered log.

Configuration:

```sh
# Disable output post-processing
PI_RTK_OUTPUT_FILTER=off pi

# Force a specific RTK pipe filter instead of auto detection
PI_RTK_OUTPUT_FILTER=vitest pi

# Change the minimum output size before filtering
PI_RTK_OUTPUT_FILTER_MIN_CHARS=4000 pi

# Also filter failed bash commands. Disabled by default to preserve failure detail.
# Failed Bun test output is compacted without this because that compactor preserves failures.
PI_RTK_OUTPUT_FILTER_ERRORS=1 pi
```

The `nix eval` compactor summarizes warning lines, keeps a few warning samples, and preserves the evaluated values/labels.

## RTK rewrite behavior

The extension accepts RTK exit codes:

- `0`
- `3`

If `rtk rewrite` fails with any other exit code, returns no output, or returns the original command unchanged, Pi runs the original bash command.

## Development

```sh
npm install
npm run typecheck
npm test
pi -e ./
```

## Package manifest

This repository is a Pi package. `package.json` declares:

```json
{
  "pi": {
    "extensions": ["./extensions"]
  }
}
```

## License

MIT
