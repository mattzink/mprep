# AGENTS.md

This file provides guidance to agents when working in this repository.

## Stack

Blood (pinned in [`mise.toml`](mise.toml); pre-alpha, no backward compatibility
before 1.0). The goal is `mprep`, a self-hosted web service for media preparation: pick a
video from the service's media library, inspect its streams read-only, shape
the output track mapping (copy / transcode / skip per stream, with baseline
defaults), and click Convert to run ffmpeg. See
the **`docs/` triad** — `design.md` (design and *why*), `futures.md`
(potential work), `testing.md` (how to verify) — read them before implementing
anything and keep them current as work progresses.

- `src/server` — the native service: `pkg/http` API (`@derive(http.Api)`),
  probe, command preview, job runner. Binds 127.0.0.1 by default; `--host`
  opts into an external IPv4 bind.
- `src/mapping` — pure package: defaults, presets, validation and ffmpeg argv
  generation. The server exposes it to the frontend (`/api/analysis` carries
  the default mapping, `/api/command` builds the preview argv) so the UI
  preview and the Write path cannot drift.
- `web` — the plain HTML/CSS/JS frontend (`index.html`, `styles.css`,
  `app.js`), served directly at `/` and the root asset paths by the server's static layer; no npm,
  no build step.

Toolchain is managed by `mise.toml`: Blood pinned through
`github:anomalyco/blood`, ffmpeg through the conda backend (ships ffprobe),
clang + conda lld for native links, node for the fixture and acceptance
harnesses. Blood's
inner loop is `blood test`; the finish gate is `blood check` plus
`blood lint` (plus `blood build` for binaries).

**The version-matched Blood skill is the reference for Blood itself.** Every
compiler archive bundles `share/skill/` (SKILL.md syntax tables, exact
`std.sig`/`pkg.sig` dumps, examples, references) next to the binary, kept in
sync with each release upstream. `mise run skill` prints its path. Read it
before writing Blood, and re-read it after every version bump — a vendored
copy in this repo would go stale silently.

## Commands

- **First-time setup**: `mise trust && mise install && mise run setup`.
- Build: `mise run build`. Test: `mise run test`. Serve: `mise run serve`
  (http://127.0.0.1:8080/, UI at `/`). Full gate:
  `mise run build && mise run test`.
- Inner loop: `blood test` (selected tests plus what they reach). Finish gate
  once at the end: `blood check` + `blood lint`.
- Fixtures: `mise run fixtures` regenerates `tmp/fixtures` before the harnesses on a fresh checkout or CI.
- Write-path acceptance: `mise run acceptance` after `mise run build` (and fixtures; boots the built server against a scratch fixture copy on a free port).
- Release archive: `mise run archive` packages `dist/mprep-linux-x64.tar.zst` (needs `zstd`).
- The frontend needs no build: edit `web` and reload the browser page.

## Critical Patterns

- **The server stays up (house pattern).** A runtime trap in a `pkg/http`
  handler exits the whole server process (status 101, connections closed).
  Handlers use recoverable failures only (`fails` types, checked operations);
  any ffmpeg failure, bad path or malformed request degrades that job, never
  the service.
- **Pure, testable core + DI (house pattern).** The mapping package is pure
  functions over probe data; HTTP layers, the job runner and the UI shell are
  thin wiring. Tests never touch the network, the filesystem or a real ffmpeg.
- **Rules on the server, rendering in the browser.** The frontend holds only
  rendering state: defaults come from `/api/analysis` and the preview argv
  from `/api/command`, both built by the Blood `mapping` package. Never
  reimplement defaults, validation or argv rules in JavaScript.
- **Shared rules, one source of truth.** The UI's command preview (via
  `/api/command`) and the server's Write path call the same `mapping` package;
  golden tests pin the rules so preview and Write cannot drift.
- **Loopback by default.** `http.serve` binds 127.0.0.1 unless the user passes
  `--host`; TLS is unaudited pre-alpha and never used here, and there is no
  authentication before the write UI.
- **Code comments are self-contained (house pattern):** source comments must
  not reference docs or other files — a comment has to make sense at the point
  of use. Explanations belong in the docs, which may cite the code freely.
- **Generated and scratch state stays out of git:** `dist/`, `tmp/`, `.blood/`.

## Agent Rules

### Git

- **Git mutations happen only with explicit, per-instance permission.** Agents
  may run `git commit`, `git push`, `git tag`, `git rebase`, or any other
  history-mutating git command only when the user has explicitly permitted
  that specific action — permission never carries over between instances.
  Without it, make the changes and tell the user exactly what to commit and
  push.

### Environment boundaries

- Scratch and test state goes under the git-ignored `tmp/` (and `dist/`), never
  in tracked directories.
- Never run Write (or any ffmpeg invocation that creates files) against the
  user's real media library without the user's go-ahead — verification uses
  synthetic fixtures under `tmp/` until told otherwise.
- Local services bind loopback unless the user explicitly opts into external
  binding (for example with `--host 0.0.0.0`).

### Local environment (git-ignored)

- `docs/local.md` is an optional, git-ignored file holding this machine's local
  dev-environment specifics (the conda sysroot link-script repair, spike ports,
  scratch clone tags). If it exists, read it before any work that touches
  machine-specific values, and keep it current when such facts change. Record
  stable layout and purpose, not volatile state. Never commit it.

### Documentation updates

- **Docs are not notepads.** Every doc has one purpose; all doc changes land in
  the doc whose purpose covers the content, written in its register. House
  style is prose: no checkboxes, no strikethrough, and no exact test counts
  (describe the suites and what they cover, not a total).
- **No observation/verification dates.** A fact learned from debugging,
  research, or live verification is stated in the present tense with no date
  attached — in docs and source-code comments alike. A date that is itself the
  fact (an upstream release's published date) is different and stays.
- **Machine-specific facts live only in `docs/local.md`** — hostnames, ports,
  absolute paths, hardware specs never appear in committed files; committed
  text names *roles*, not *instances*.
- The docs are the `docs/` triad: `design.md` (current design and *why*),
  `futures.md` (potential work only), `testing.md` (how to verify — open
  checklists deleted wholesale when done); user-facing behavior updates
  `README.md`. These rules govern all of them.

### Test execution

- After ANY code change, run `mise run test`. Tests MUST pass — debug and fix
  root causes; never finish with failing tests.
- Changes to the server's write path or job runner additionally run the
  acceptance harness (`mise run acceptance`); changes to the frontend are
  checked in a browser against `mise run serve` (the static files are served
  directly, no build step).

### Library validation

- Validate third-party library/framework/SDK usage with the **context7** tool
  before implementing. Never assume API signatures — verify against
  up-to-date documentation. Blood itself is too new for doc indexes: validate
  against the bundled version-matched skill and its own tooling (`blood guide`,
  `blood show`, `blood map`).