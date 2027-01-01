# testing

How to verify mprep: what to run for what change, and where the harnesses live
as they land.

## Gates

- Any code change: `mise run test` (`blood test` — the selected tests plus
  what they reach). It must pass; fix root causes, never finish red.
- Finish gate before calling work done: `blood check` + `blood lint`, plus
  `blood build` for binaries (`mise run build` covers all three).
- Fresh checkout and CI setup: `mise trust && mise install && mise run setup`
  (setup runs `scripts/fix-conda-sysroot.sh`, the idempotent multiarch repair
  for the conda clang sysroot link scripts); `mise run fixtures` regenerates
  `tmp/fixtures` before `mise run acceptance`.
- CI (`.github/workflows/ci.yml`) runs setup, build, test, fixtures and
  acceptance on pushes and pull requests; the scheduled release
  workflow (`.github/workflows/release.yml`) runs the same gate before
  `mise run archive` packages and publishes `mprep-linux-x64.tar.zst`.
- The server package's HTTP behavior is covered through `http.Call.Loopback`
  (derived client straight into the layer, no sockets) against a stub layer —
  the file list, the links reply, the analysis reply with its default mapping,
  the command endpoint for both a built preview and a rejected mapping, and
  the lookup route; the CLI parser accepts `--links` pairs and rejects
  malformed or non-http(s) entries; the lookup module's title/file cleaning
  (including dirty embedded tags, release-group tags after the year, manual
  title/year overrides, and the file-name and year-less query fallbacks),
  fuzzy ranking,
  disambiguator stripping, year and synopsis extraction and its live
  two-step Wikipedia fetch over a stub HTTP client are unit-tested; the mapping package's parsers, chapter
  cleaner, defaults, `preview_command`, extension-selected container variants
  (MKV / MP4 subtitle codecs and output extension checks), output-path
  existence resolution over an in-memory filesystem, directory picks, and the lookup
  match output naming (title/year folder, standard-or-actual resolution from
  either video dimension, first mapped audio compact codec name with optional
  `Atmos` suffix without the channel suffix, overrides and container
  extension), filename sanitization (smart
  replacements such as `:` → ` - `, dropped `?*<>`, `"` → `'`), illegal
  filename character validation, and chapter title rewriting (default
  `Chapter N`, custom/Copy Source titles, missing title insertion) are
  unit-tested over embedded fixture text; source-deletion planning (cascading
  empty directories, directories kept for other files, traversal/missing
  paths ignored, actual file/directory removal) is unit-tested over an
  in-memory filesystem.

## Frontend verification

- No build step: the server serves `web` directly at `/` and the root assets, so a
  frontend edit is visible after a browser reload.
- Acceptance harness: `mise run acceptance` (`node scripts/acceptance.mjs`
  after `mise run build` and `mise run fixtures`) boots `dist/mprep` on a free loopback port against
  a scratch copy of `tmp/fixtures` under `tmp/acceptance/` and drives the
  write path end to end: file listing and analysis, the `/api/version` reply
  and version slot in the served page, the configured `/api/links`
  reply and top-links container, a default conversion
  through the job queue with ffmpeg log capture, an existing output path
  overwritten in place after the preview flags it, a nested missing output
  directory reported by the preview and created recursively by the write path,
  the input file's own path rejected as an output by both preview and write, a
  lookup-proposed output path incremented past existing files, a successful
  job's source deletion plan (input, included SRT and emptied directory)
  executed while a cancelled job offers none, an invalid mapping
  rejected before any job, two queued writes targeting the same output
  completing in turn, cancellation of an active job
  removing its partial output, temp chapter/log cleanup on every path, job
  start/done/failed/cancelled summaries, CR-normalized job log lines and
  mirrored `ffmpeg` lines on stderr,
  startup sweep of stale temp files, and graceful `SIGTERM` shutdown of a
  running fake-`ffmpeg` job (and of an idle server) exiting 0 after removing
  the active job's temp files and partial output; produced media is checked
  with ffprobe (copied video with no default title, mapped audio with its
  codec-based track title and `eng` language, a video title override written
  to the video stream, subtitle tracks with their
  English/forced/SDH titles, a custom external-SRT title override, title
  metadata, custom chapter titles, default `Chapter N` chapter titles, and a
  chapter-skip output with no chapters). Rejected requests leave the server
  answering, and a missing input degrades the call.
- Live browser check: `mise run serve -- --root tmp/fixtures --links
  'Homepage:http://home.com:8080/hi,Search:https://google.com'`, open
  `http://127.0.0.1:8080/`, and drive it — the header shows `mprep` with the
  version beneath it (`v0.1.7` on the current release) and its top-right
  shows the configured `Homepage` and `Search` links prefixed with `🔗`
  (opening in new tabs; without `--links` the nav is hidden), a `Scanning
  media…` spinner shows
  while the initial listing loads (visible on a large library or a delayed
  `/api/files`), then the status line names the selected file, the FILE
  section comes first: its left Path box shows the
  input path and its attached button opens a dropdown of the media files
  recursively under the root, most recently modified first (picking one
  loads its analysis; typing a path and pressing Enter does too; as you type,
  an unknown path shows a red error border and a `⚠ No media file at this
  path` note directly under the input, clearing once the path names a media file,
  and a failed load keeps that treatment), its right Path box names the
  output file and edits flow into the preview (a fresh input seeds a free
  name such as `movie-1.mkv`; as you type, a name that does not end in
  `.mkv` or `.mp4` turns the box red with `⚠ Output needs an .mkv or .mp4
  file name`, with `⚠ Output path cannot contain ':' in a file or folder
  name` when a filename character is illegal, or with `⚠ Output path cannot
  be the same as the input file` when it names the input itself (disabling
  Convert), under its own input, another existing path such as
  `movie-1.mkv` turns it amber with `⚠ This output file already exists`
  while Convert remains enabled and overwrites that file; typing a path with a missing directory such as
  `new/nested/movie.mkv` turns it amber with `⚠ Output directory 'new/nested'
  does not exist and will be created` while Convert stays enabled and the
  conversion creates the directories recursively, and both notes can show at
  once; red errors — bad input path, bad output name, rejected mapping —
  disable the footer's Convert button, and a
  mapping rejection with no path box of its own shows in red beside it). The
  output extension chooses the container and subtitle codec target
  (`mov_text` for `.mp4`, SRT for `.mkv`; typing `.mp4` updates the transcode
  target label and copying a non-`mov_text` subtitle into an MP4 output shows
  the rejection reason until it is transcoded); there is no separate
  Container row or selector. Sections group File /
  Title / Video / Audio / Chapters / Subtitles, alternating rows wear the
  zebra tint with the common line in yellow across the split (1-based
  `Stream N` labels, external SRT bands reading `File 'name' · SRT`), the
  Title band carries the duration, the left mirror shows the input's Title / Codec
  / Language boxes and the right side swaps them for native controls by
  state (Copy: track-title input whose placeholder shows the server-computed
  default like `AAC Stereo` / `English SDH`, and language select defaulting
  `und` to `eng`; video rows have an editable Title starting blank with
  read-only Codec/Language boxes and an override writes the video title;
  Transcode: codec select too; Skip: right side disappears
  entirely), the Chapters section is one row whose left/right
  sides stack every chapter entry keyed by its time span, with the input
  title on the left and an editable Title box on the right defaulting to
  `Chapter 1`, `Chapter 2`, …, plus one shared Copy Source / Use Default
  button pair in the section header and a Copy/Skip cycle button in the
  middle column spanning the row's height (Copy/Skip applies to the whole
  chapter row, drops chapter data with `-map_chapters -1` on Skip, hides the
  right-side title fields and header title buttons on Skip, and tints the row;
  the Copy Source / Use Default buttons are plain actions that never stay
  highlighted, custom typing remains allowed), external SRT rows
  show their derived Title as the placeholder of an editable target Title box
  on Copy (right side disappears on Skip), the Title
  section's Look up button is disabled (with a hover hint) while the Path box
  is invalid, edited-but-unloaded or loading, and otherwise either fills
  title/year/comment directly when one candidate matches (with the `(film)`
  disambiguator stripped) or lists the candidates (title, year, synopsis
  excerpt) for the user to pick or cancel, with a red note when nothing
  matches or the lookup fails; selecting a match also updates the FILE
  output path to `<Title> (<Year>)/<Title> (<Year>) <VRes>p <Audio>.mkv`
  (or `-1.mkv`, `-2.mkv`, … when that name already exists)
  using the first non-skipped audio stream's title (or the current output
  path's `.mp4` extension), with illegal filename characters smart-replaced
  (`Movie: Part 2` → `Movie - Part 2`), the cycle
  button walks its actions with a hover chip naming each, external SRTs are
  rows with their own cycle, and the panels scroll natively inside the page
  frame while footer stays put. The Show config button reveals and hides the
  drawer above the footer whose readonly textarea shows the full one-line
  command from `/api/command` (natively selectable and copyable, shell-quoted
  for arguments with spaces, capped in height so a rich command scrolls
  inside it), the preview follows every
  edit, a rejected mapping shows its reason in the drawer and in red beside
  the disabled Convert button; pressing Convert runs a real conversion into
  the job drawer (Queued → Running… → Done, command and ffmpeg log lines, the
  FILE output box showing the queued output path, Cancel while active,
  Dismiss when done), the output lands under the media root with its temp
  chapter/log files cleaned up, and after completion the preview refreshes so
  an existing output shows its amber warning; converting again overwrites that
  output file. Only a Done job shows Delete Sources
  left of Dismiss; pressing it opens the confirmation dialog listing source
  files and directories that would become empty, Cancel leaves everything in
  place, and Delete Permanently removes them, hides the button, shows
  `Sources deleted` in the button's right-side slot, and marks the deleted
  active input Path with `⚠ No media file at this path`; the dialog carries
  the reminder to verify the output first. Loading another input file
  automatically dismisses the job drawer.

## Live service

- Point the service at a fixture directory and drive the real routes:
  `mise run serve -- --root tmp/fixtures`, then `curl
  http://127.0.0.1:8080/api/files` lists the media files under the root
  (recursively, most recently modified first), and
  `curl -X POST http://127.0.0.1:8080/api/analysis -H 'Content-Type:
  application/json' -d '{"file":"movie.mkv"}'` returns `{ analysis,
  default_mapping }` — streams with kind, codec, language and dispositions,
  chapters in milliseconds, container format, duration, the external SRTs
  next to the input, and the default mapping (title seeded to the file
  stem, free `.mkv` output path beside the input). Posting
  `{ analysis, mapping }` to `POST /api/command` returns `{ ok, args, reason,
  output_error, output_exists, output_missing_dir, matched_output }`: the
  built preview argv, the validation reason when the mapping is rejected, a
  bad output-name reason, whether the output path already names a file under
  the media root, the missing output directory when one must be created, and
  the lookup match's proposed title/year output path. Posting
  `{ file, mapping }` to `POST /api/write` queues a job and returns
  `{ ok, job, output, argv }`; `GET /api/jobs/{id}` reports its state, log
  lines, exit code and error until it reaches done/failed/cancelled;
  `POST /api/jobs/{id}/cancel` cancels a queued or running job; for a done job
  `GET /api/jobs/{id}/sources` lists existing source files and directories
  that would become empty and `POST /api/jobs/{id}/sources/delete` removes
  that plan (non-done jobs answer `ok: false`). The binary
  accepts `--root DIR`, `--host ADDR` (alias `--bind ADDR`; IPv4, default
  `127.0.0.1`), `--port PORT` (1-65535), `--output-format FORMAT`
  (alias `--path-format FORMAT`) with `<Title>`,
  `<Year>`, `<VRes>`, `<Audio>` and `<Ext>` placeholders, and `--links
  LIST` (`Label:URL` pairs); `--help` exits 0, bad options or placeholders
  exit 2, and a server started with a custom format answers `/api/command`
  with `matched_output` in that shape and one started with `--links
  'Homepage:http://home.test:8080/hi,Search:https://google.test/'` answers
  `/api/links` with those entries. Posting
  `{ title, year, file }` to `POST /api/lookup` searches Wikipedia for film
  candidates (for example `The.Matrix.1999.1080p.mkv` ranks The Matrix first
  with its 1999 year and intro synopsis; a manual right-side Title/Year
  overrides the embedded tag and file-derived year); outside the network it answers
  `{ ok: false, matches: [], error: … }` rather than failing the request.
- Error paths degrade the call: a traversal attempt and an unknown file both
  come back 404 without touching the service.

## Fixtures

- `mise run fixtures` (`node scripts/make-fixtures.mjs`) regenerates
  `tmp/fixtures/` from synthetic ffmpeg lavfi sources. The library holds
  `movie.mkv` (h264, eng/fre AAC, an embedded English subtitle, two chapters)
  and `movie.mp4` (mov_text subtitle, no chapters), with `movie.srt` and
  `movie.forced.srt` as external picks, `chapt.txt` as the chapter source, and
  the ground-truth `probe.json` and `extracted-chapters.txt` captures.
- The generator adds the chapters with the chapter file as a real input (`-f
  ffmetadata -i chapt.txt` alongside `-map_chapters 1`) — without the `-i`,
  ffmpeg reads it as a second output and the chapter mapping fails. Matroska
  rescales chapter times to 1/1000000000 on the way in, so the captures double
  as parser ground truth for a non-millisecond timebase.

## Release archive

- `mise run archive` packages `dist/mprep-linux-x64.tar.zst` from the built
  `dist/mprep`: `tar --zstd -tf` lists `mprep`, `web/index.html`,
  `web/styles.css`, `web/app.js`, `README.md` and `LICENSE`. Unpack it
  into a scratch directory, run `./mprep --root <media> --port <port>` from
  that directory, and check `/api/files`, `/`, and `/ui/` returns 404. `--host 0.0.0.0`
  makes the listener visible on all IPv4 interfaces (`ss -ltnp` shows
  `0.0.0.0:<port>`). The archived binary needs `ffmpeg`/`ffprobe` on `PATH`;
  release builds run on Ubuntu 22.04 and verify the highest `GLIBC_*` symbol
  requirement stays at or below 2.35.

