# flagdrift

Fail CI when Markdown documentation disagrees with what your CLI actually accepts.

Requires Node 20+ (ESM, zero runtime dependencies).

## What it checks

1. **Phantom flags** — flags used in fenced shell code blocks (or untagged fences) that are missing from `<cli> --help` (or `<cli> <sub> --help`).
2. **Phantom subcommands** — subcommands used in fenced shell code blocks that are rejected by or missing from `<cli> <sub> --help`.
3. **Undocumented flags (`--strict` only)** — flags present in `--help` that never appear anywhere in the scanned Markdown (prose, tables, inline code, or fenced blocks).
4. **Runnable examples (`--run` only)** — executes matching CLI invocations from fenced shell blocks inside a temporary directory and reports non-zero exits or timeouts.

When a documented flag is missing from `--help`, `flagdrift` runs a **control probe** (`<cli> <subcommand> --flagdrift-nonexistent-xyz --help`) before probing the missing flag:

- If the control probe exits non-zero, the missing flag is probed (`<cli> <subcommand> <flag> [placeholder] --help`): exit `0` becomes `not-in-help` (non-failing, possibly hidden); non-zero or timeout becomes `phantom-flag` (failing).
- If the control probe exits `0` (the CLI short-circuits on `--help`), the missing flag is reported as **`phantom-flag` (failing)** with the note `"may be hidden; add to .flagdriftignore if intentional"`. Pass **`--lenient`** to report those as non-failing **`unverifiable`** (`No confirmed drift (N unverified)`).
- Boolean negations `--no-X` where `--X` is a boolean flag in `--help`, and subcommand-like tokens directly after an unknown/hidden flag, are reported as non-failing **`low-confidence`**.

## Quick start

```sh
npm install
npm run build
npx flagdrift --cli "./bin/mytool" --docs README.md
```

### Options

```text
flagdrift --cli <cmd> --docs <path> [--docs <path> ...] [--exclude <pattern> ...]
          [--ignore-flag <flag> ...] [--probe | --no-probe] [--lenient] [--fail-on-unverified]
          [--require-coverage] [--strict] [--run] [--timeout <ms>] [--json]
```

| Option | Description |
| --- | --- |
| `--cli <cmd>` | Target CLI executable or command (e.g. `./bin/mytool`, `rg`, or `node ./dist/cli.js`). |
| `--docs <path>` | Markdown file or directory to scan (repeatable). |
| `--exclude <pattern>` | Skip matching files or directories before analyzing the docs (repeatable). |
| `--ignore-flag <flag>` | Ignore a flag in drift checks (repeatable; also auto-reads `.flagdriftignore` in cwd). |
| `--probe` | Probe missing flags via `<cli> <sub> <flag> [placeholder] --help` (default: on). |
| `--no-probe` | Disable probing missing flags against the CLI binary. |
| `--lenient` | Report missing flags as non-failing `unverifiable` when the control probe exits `0`. |
| `--fail-on-unverified` | Exit `1` when any flag is `unverifiable` (used with `--lenient`). |
| `--require-coverage` | Exit `2` when zero CLI invocations are found in scanned docs. |
| `--strict` | Also report undocumented flags missing from all scanned Markdown. |
| `--run` | Execute matching CLI commands from fenced shell blocks inside a temp dir (hard timeout, see `--timeout`). |
| `--timeout <ms>` | Time limit for each run of the CLI (`--help`, probes and `--run` examples), in milliseconds (default: `5000`). Raise it for slow-starting CLIs. |
| `--json` | Emit machine-readable JSON on `stdout`. |
| `-h, --help` | Show usage help. |
| `-v, --version` | Show version number. |

Set `NO_COLOR=1` (or pipe stdout) for plain text output without ANSI escapes.

### Excluding historical docs

Keep old examples out of the check without ignoring the same flags in current guides.

```sh
npx flagdrift --cli "./bin/mytool" --docs . --exclude CHANGELOG.md --exclude "docs/archive/**" --exclude "**/release-*.md"
```

- A name such as `CHANGELOG.md` or `archive` matches a file or directory at any depth. A trailing slash selects directories only.
- Paths such as `docs/archive/**` match relative to the working directory or any `--docs` directory. Absolute paths work too. Use `/` or `\` as separators and quote patterns so your shell passes them unchanged.
- Matching is case-sensitive. `*` matches zero or more characters within a name, `?` matches one, and a whole `**` segment spans zero or more directories. Other characters are literal.

Any matching pattern skips the path, even if it is also passed explicitly. Excluded directories are skipped as a whole. The report lists skipped paths (`excludedPaths` in JSON) only when there are matches. If no files remain, flagdrift exits with code `2`.

### Exit codes

- `0` — Clean (no confirmed drift; if zero invocations were found, prints `Nothing to check: no CLI invocations found in docs`).
- `1` — Drift found, failed `--run` example, or `--lenient --fail-on-unverified` with unverified flags.
- `2` — Usage/runtime error, or `--require-coverage` with zero CLI invocations found.

### Real-repo demos (`NO_COLOR=1`)

**Clean run (`ripgrep 15.2.0`):**

```text
flagdrift  rg  (FAQ.md, GUIDE.md, README.md)
Checked 65 flags in 62 examples.
ok  No drift found.  (examples skipped; pass --run to execute)
```

**One injected phantom flag (`ripgrep 15.2.0`):**

```text
flagdrift  rg  (README.md)

Phantom flags (1)
  - [<root>] --bogus-flag  Flag --bogus-flag is documented in fenced code blocks but missing from --help.
      README.md:5  rg --bogus-flag foo
      | rg: unrecognized flag --bogus-flag

----------------------------------------------------------------
Checked 3 flags in 2 examples.
Drift summary: 1 issue, 0 phantom subcommands, 1 phantom flag, 1 verifiable.
Example execution skipped; pass --run to execute.
```

**With `.flagdriftignore` containing `--bogus-flag`:**

```text
flagdrift  rg  (README.md)
Checked 3 flags in 2 examples.
ok  No drift found. (1 ignored)  (examples skipped; pass --run to execute)
```

## GitHub Action

This repository ships a composite action at [action.yml](./action.yml) with inputs `cli`, `docs`, `strict`, `lenient`, `fail-on-unverified`, `require-coverage`, and `timeout`. It intentionally does **not** expose `--run`.

```yaml
name: Doc Drift Check
on:
  pull_request:
  push:
    branches: [main]

jobs:
  flagdrift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci && npm run build
      - uses: Dewolf1/flagdrift@v0.1.0
        with:
          cli: ./bin/mytool
          docs: |
            README.md
            docs
          require-coverage: 'true'
```

> **Fork PR warning:** Never run `flagdrift --run` on pull requests from forks or untrusted repositories.

## What it can't detect

- **Hidden flags** — flags marked hidden (e.g. clap `hide = true` or hidden aliases) do not appear in `--help`. When the CLI rejects the control probe, `--probe` classifies them as non-failing `not-in-help`; on short-circuiting CLIs, add intentional hidden flags to `.flagdriftignore`.
- **Catch-all positionals** — CLIs whose help declares variadic positionals alongside subcommands (e.g. `vitest`'s `[...filters]` or `bat`'s `[FILE]...`) accept arbitrary bare tokens as positional args, so renamed subcommands are by-design undetectable.
- **CLIs that exit `0` on unknown flags with `--help`** — frameworks like `argparse`, `commander`, `minimist`, and `cac` short-circuit on `--help` before rejecting unknown flags, so `--probe` cannot distinguish a hidden flag from a nonexistent one. Default mode flags them as `phantom-flag`; `--lenient` downgrades them to `unverifiable`.
- **Flags documented only outside scanned Markdown** — flags that live solely on external websites, man pages, or `.rst` files are invisible unless exported to scanned `.md` files.

## Security note (`--probe` and `--run`)

- **`--probe` (default on):** invokes `<cli> <subcommand> <flag> [placeholder] --help` directly with `shell: false`, `stdin: 'ignore'`, a 1 MiB output cap, and a hard timeout (5 seconds unless `--timeout` sets another) with POSIX process-group cleanup (`SIGTERM` → `SIGKILL`). Pass `--no-probe` if your target CLI performs side effects even when `--help` is passed.
- **`--run` is NOT a sandbox:** `--run` executes matching CLI commands from your Markdown docs directly on the host with the invoking user's OS permissions. Although `flagdrift` uses `shell: false`, redirects `HOME`/`TMPDIR`/`XDG_*` into a temporary directory, blocks dangerous environment overrides (`PATH`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, etc.), and enforces a hard timeout (`--timeout`, 5 seconds by default), it is **not** a container, VM, or seccomp sandbox. **Never run `flagdrift --run` on untrusted pull requests or untrusted repositories.**

## Benchmark summary (Rounds 3–6)

All measurements ran against tag-matched binary/doc pairs:

- **Precision (before `--probe`):**
  - Round 3, 12 pinned CLIs (836 Markdown docs; `eslint`, `prettier`, `vitest`, `black`, `fd`, `ripgrep`, `uv`, `gh`, `jq`, `pnpm`, `ruff`, `bat`): first-run precision was **1 / 24 (4.2%)** (`1` real: `vitest --shuffle`, `9` parser false positives, `14` hidden/alias/implicit flags). After parser fixes and the generic `--no-X` rule, precision was **1 / 16 (6.3%)** (0 parser false positives on visible `--help` flags; remaining 15 were hidden/alias/implicit flags or cascaded `auth-helper`).
  - Round 4, fresh holdout of 15 CLIs (500–5,000 GitHub stars; 3 each of `clap`, `cobra`, `click`, `commander`, `argparse`; 184 matched commands, 199 flags checked; 5 READMEs had 0 matched invocations): first-run precision was **0 / 1 (0.0%)** (single false positive: `vultr-cli` untagged pasted `--help` prose, fixed by skipping untagged blocks with `Usage:`/`Available Commands`/`Flags:`).
- **Recall (Round 6 seeded mutation benchmark, seed `20261219`, 17 CLIs, 200 mutations — 50 each of `renamed-flag`, `removed-help-entry`, `renamed-subcommand`, `fake-flag`; 50/50 removed-help-entry shims self-tested live):**
  - **Strict recall (failing):** `135 / 200` (**67.5%**)
  - **Surfaced recall (failing + unverifiable):** `179 / 200` (**89.5%**)
  - **By-design-undetectable (catch-all positional):** `20` (`vitest` `[...filters]` ×10, `bat` `[FILE]...` ×10)
  - **Other (`low-confidence`):** `1` (`uv init --no-package` matched boolean `--package`)
  - **Silent misses:** `0 / 180` (**0.0%**)
  - **Per style (strict / surfaced / by-design):** `optionator` `11/11` / `11/11` / `0` · `click` `23/23` / `23/23` / `0` · `cobra` `15/15` / `15/15` / `0` · `custom (rg)` `10/10` / `10/10` / `0` · `clap` `76/87` / `76/87` / `10` · `argparse` `0/9` / `9/9` / `0` · `commander` `0/12` / `12/12` / `0` · `custom (minimist)` `0/12` / `12/12` / `0` · `cac` `0/21` / `11/21` / `10`.
  - *(Limit: recall numbers reflect the 17 open-source CLIs tested; short-circuiting frameworks `argparse`/`commander`/`minimist`/`cac` rely on the default failing control-probe behavior or `--lenient` + `.flagdriftignore`, and `renamed-subcommand` cannot be detected on CLIs with catch-all positionals.)*

## Development

```sh
npm run typecheck
npm test
npm run build
```

## License

MIT — see [LICENSE](./LICENSE).
