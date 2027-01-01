# mprep

media prep — a self-hosted web service for preparing video files. Pick a video
from the service's media library, inspect its streams, chapters and metadata
read-only on the left, shape the output mapping on the right (per-stream copy /
transcode / skip with baseline defaults), then click **Convert** to have the
service run ffmpeg and report the result.

The server is written in [Blood](https://blood-lang.org): a native HTTP service
(`pkg/http`), ffprobe/ffmpeg plumbing and the shared command-mapping core. The
frontend is plain HTML, CSS and vanilla JavaScript served by that server — no
npm, no build step. All tooling is managed by [mise](https://mise.jdx.dev).

## Status

The plain HTML frontend serves at `/` — the header shows `mprep` with the
service version beneath it (e.g. `v0.1.7`), and an optional `--links` list
adds link shortcuts to the top-right — a FILE section
first (input path with a media-file dropdown picker and an editable output
path whose `.mkv`/`.mp4` extension selects the container), then the input analysis grouped
into Title / Video / Audio / Chapters / Subtitles sections, every stream one
row: the stream's common line reads once across the split in yellow
(`Stream 1`, `Stream 2`, …; external SRT rows say `File 'name'`), alternating
rows wear a zebra tint, the two sides use the same components —
read-only Title / Codec / Language boxes on the left, a mirrored right side
that swaps them for native controls by state: a title override on Copy
(audio/subtitle placeholders show computed defaults; the video target title
starts blank because video metadata is stripped), language on audio/subtitles,
codec select on Transcode, nothing on Skip — a Title-section Look up button
that fills title, year and synopsis from online search (with a match chooser
when several films arise; manually entered right-side Title/Year override the
search values) and updates the output path to
`<Title> (<Year>)/<Title> (<Year>) <VRes>p <Audio>.mkv` (smart-replacing
illegal filename characters, e.g. `:` → ` - `, and adding a `-1`/`-2` suffix
when the generated name already exists, while typed output names with
illegal characters show a red error), with server-computed default audio and
subtitle track titles shown as field placeholders and `und` languages
defaulting to `eng`, and a single-row Chapters editor with time-span-keyed
entries, per-chapter output titles (defaulting to `Chapter N`), shared Copy
Source / Use Default header buttons, and a middle Copy/Skip button spanning
the row that drops chapter data from the output — and one symbol cycle button per
row in the middle column walking Copy / Transcode / Skip with a hover chip
naming it (external SRTs are rows too, with editable target Title boxes).
Over a natively scrolling panel region;
the full built command — produced by the shared mapping package via the server
API — sits in a readonly textarea drawer behind the footer's Show config
button (natively selectable and copyable, shell-quoted so arguments with
spaces paste safely); errors are red and disable the
Convert button (including an output path that names the input file itself;
an existing output file is an amber warning and Convert overwrites it; a
missing output directory is an amber warning and is created recursively during
Convert); pressing Convert runs ffmpeg through a one-at-a-time job queue
with live log capture, Cancel, and temp-file cleanup; a successful conversion offers ⚠️ Delete Sources beside
Dismiss, opens a confirmation listing the source files and directories that
would become empty, permanently removes them on confirmation, and shows
`Sources deleted` in the job drawer and flags the deleted active input path as
missing, after a reminder to verify the output; switching to another input
file dismisses the job drawer, and an acceptance
harness verifies the write path end
to end. Under it sit the probe pipeline (media listing, per-file analysis with
default mappings, command preview) and the command builder pinned by golden
tests. CI runs the full build, test, fixtures and acceptance gate on pushes and
pull requests, and a scheduled release
workflow publishes the `mprep-linux-x64.tar.zst` archive. See `docs/design.md`
for the current design.

## Quickstart

```sh
mise trust && mise install && mise run setup
mise run build && mise run test
mise run fixtures       # regenerate synthetic media under tmp/fixtures
mise run acceptance     # write-path acceptance harness (scratch fixtures, free port)
mise run serve          # http://127.0.0.1:8080/ (UI at /); media root: cwd unless --root
```

The service binds to loopback (`127.0.0.1`) by default. Pass `--host 0.0.0.0`
(or a specific IPv4 address) to expose it on other interfaces. There is no
authentication and TLS is deliberately not used (Blood's crypto is unaudited
pre-alpha), so external exposure should be firewalled or placed behind a
trusted reverse proxy.

## Releases

A daily scheduled workflow (also runnable manually) publishes a GitHub release
when commits have landed since the last release tag, using the major.minor from
`VERSION` and the next patch past the highest existing `v<base>.*` tag. The
same build, test, fixtures and acceptance gate runs before packaging
`mprep-linux-x64.tar.zst`; the archive holds the `mprep` binary, the `web`
frontend, `README.md` and `LICENSE`. The Linux binary targets glibc 2.35+.
Unpack it, run from the extracted directory so the server finds `web`, and
point it at a media library (`ffmpeg`/`ffprobe` must be on `PATH`):

```sh
mkdir -p mprep
curl -fsSL https://github.com/mattzink/mprep/releases/latest/download/mprep-linux-x64.tar.zst \
  | tar --zstd -xf - -C mprep
cd mprep
./mprep --root /path/to/media
```

`mise run archive` builds the same archive locally at
`dist/mprep-linux-x64.tar.zst` (needs `zstd`).

## Install as a systemd service

This example unpacks mprep into `/opt/mprep` and serves `/srv/media` on port
80 as a dedicated `shared` user and group. Adjust the paths as needed.

```sh
sudo groupadd --system shared
sudo useradd --system --gid shared \
  --home-dir /var/lib/mprep --shell /usr/sbin/nologin shared

sudo mkdir -p /opt/mprep
curl -fsSL https://github.com/mattzink/mprep/releases/latest/download/mprep-linux-x64.tar.zst \
  | sudo tar --no-same-owner --zstd -xf - -C /opt/mprep
sudo chmod 755 /opt/mprep /opt/mprep/mprep
sudo chmod -R a+rX /opt/mprep

sudo mkdir -p /srv/media
sudo chown -R shared:shared /srv/media

sudo apt install ffmpeg
```

Create `/etc/systemd/system/mprep.service`:

```ini
[Unit]
Description=mprep media preparation web service
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
User=shared
Group=shared
WorkingDirectory=/opt/mprep
ExecStart=/opt/mprep/mprep --root /srv/media --host 0.0.0.0 --port 80
Restart=on-failure
RestartSec=2

# Allow the non-root service to bind port 80
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

# Hardening; keep the media root writable for outputs and temp files
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/media
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Then enable and start it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mprep.service
systemctl status mprep.service
curl http://127.0.0.1/api/files
```

`Type=exec` marks the service started once the binary has executed while the
long-running server stays in the foreground for its lifetime. On
`SIGTERM`/`SIGINT`, mprep drains in-flight HTTP connections, cancels queued and
active conversions, removes their temp and partial files, and exits 0. Job
start/end/cancel summaries and `ffmpeg` output are mirrored to stderr, so
`journalctl -u mprep` carries the operational log.

`WorkingDirectory` must contain the extracted `web/` directory so the server
can serve the frontend, and the service account needs write access to the
media root for outputs and temp chapter/log files. Add `--links 'Label:URL,…'`
to `ExecStart` for top-right header links. Port 80 needs the
`CAP_NET_BIND_SERVICE` capability shown above. mprep has no authentication or
TLS, so restrict port 80 with a firewall or keep `--host 127.0.0.1` behind a
TLS reverse proxy.

## Command-line options

The server binary takes its configuration from CLI options only. Run `mprep
--help` for the option list.

- `--root DIR` — media root directory (default: current working directory).
- `--host ADDR` (alias `--bind ADDR`) — IPv4 listen address (default:
  `127.0.0.1`; use `0.0.0.0` for all interfaces).
- `--port PORT` — port from 1 to 65535 (default: 8080).
- `--output-format FORMAT` (alias `--path-format FORMAT`) — template applied
  when a lookup match updates the output path. Placeholders: `<Title>`,
  `<Year>`, `<VRes>`, `<Audio>`, `<Ext>`. The default is
  `<Title> (<Year>)/<Title> (<Year>) <VRes>p <Audio>.<Ext>`, e.g.
  `The Matrix (1999)/The Matrix (1999) 1080p TrueHD Atmos.mkv` (`<VRes>`
  returns the standard vertical size 2160/1440/1080/720/480 when either video
  dimension matches one of those formats, otherwise the actual height;
  `<Audio>` is the audio track-title override or a compact codec name
  (`AAC`, `AC3`, `EAC3`, `TrueHD`, `DTS`, `DTSHD`, `DTSHD-MA`, etc., with
  `Atmos` appended when applicable) without the channel suffix; default track
  titles still use the full names and channel suffix, e.g.
  `Dolby TrueHD Atmos 7.1`).
  Empty formats, absolute/traversal paths, and unknown or unclosed
  placeholders are rejected at startup.
- `--links LIST` — comma-separated `Label:URL` links shown at the top-right
  of the web UI with a `🔗` icon, opened in a new tab. Each URL must start
  with `http://` or `https://`; malformed entries are rejected at startup.
  Example:
  `--links 'Homepage:http://home.com:8080/hi,Search:https://google.com'`.

```sh
./mprep --root /path/to/media --host 0.0.0.0 --output-format '<Title> (<Year>)/<Title> - <VRes>p.<Ext>' \
  --links 'Homepage:http://home.com:8080/hi,Search:https://google.com'
```

## Layout

- `src/server` — the native Blood service (HTTP API, command preview, probe, job runner)
- `src/mapping` — pure Blood package: analysis types and parsers, defaults, command builder
- `web` — the plain HTML/CSS/JS frontend (`index.html`, `styles.css`, `app.js`)
- `docs/` — design triad (`design.md`, `futures.md`, `testing.md`); machine-local
  facts live in the git-ignored `docs/local.md`
- `scripts/` — fixture generator and acceptance harness
- `.github/workflows/` — `ci.yml` (build, tests, harnesses) and `release.yml` (archive releases)
- `tmp/`, `dist/`, `.blood/` — git-ignored scratch, build output, Blood store

MIT licensed, matching the sibling projects.
