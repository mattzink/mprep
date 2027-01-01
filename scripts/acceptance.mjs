#!/usr/bin/env node
// Acceptance harness: boots the built server against a scratch copy of the
// synthetic fixtures and drives the write path end to end — analysis, command
// validation, real ffmpeg conversion through the job queue, overwrite and
// lookup counter behavior, captured logs, cancellation, and temp-file cleanup
// — then verifies produced media with ffprobe. Never touches the user's real library.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, 'tmp', 'acceptance')
const MEDIA = join(WORK, 'media')
const FIXTURES = join(ROOT, 'tmp', 'fixtures')
const SERVER_BIN = join(ROOT, 'dist', 'mprep')

let failures = 0
function check(cond, msg) {
  if (cond) return
  failures += 1
  console.error(`FAIL: ${msg}`)
}
function info(msg) {
  console.log(`ok: ${msg}`)
}

if (!existsSync(SERVER_BIN)) {
  console.error('dist/mprep is missing — run `mise run build` first')
  process.exit(1)
}
if (!existsSync(FIXTURES)) {
  console.error('tmp/fixtures is missing — run `mise run fixtures` first')
  process.exit(1)
}
if (spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status !== 0) {
  console.error('ffprobe not found on PATH — run under `mise run acceptance`')
  process.exit(1)
}

rmSync(WORK, { recursive: true, force: true })
mkdirSync(MEDIA, { recursive: true })
for (const name of readdirSync(FIXTURES)) {
  if (name.endsWith('.mkv') || name.endsWith('.mp4') || name.endsWith('.srt')) {
    cpSync(join(FIXTURES, name), join(MEDIA, name))
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}
function waitExit(child, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode })
      return
    }
    let settled = false
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, signal })
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(null, 'SIGKILL(timeout)')
    }, timeoutMs)
    child.once('exit', (code, signal) => finish(code, signal))
  })
}
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const server = spawn(SERVER_BIN, [
  '--root', MEDIA,
  '--host', '127.0.0.1',
  '--port', String(port),
  '--links', 'Homepage:http://home.test:8080/hi,Search:https://google.test/',
], {
  cwd: ROOT,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (d) => { serverLog += d })
server.stderr.on('data', (d) => { serverLog += d })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${base}/api/files`)
      if (res.ok) return true
    } catch {}
    await sleep(50)
  }
  return false
}
async function post(path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`POST ${path} answered ${res.status}`)
  return res.json()
}
async function get(path) {
  const res = await fetch(base + path)
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`)
  return res.json()
}
async function waitJob(id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = await get(`/api/jobs/${id}`)
    if (!['queued', 'running', 'cancelling'].includes(job.state)) return job
    if (Date.now() > deadline) throw new Error(`job ${id} still ${job.state}`)
    await sleep(40)
  }
}
function tempArtifacts() {
  return readdirSync(MEDIA).filter((n) => n.includes('.temp_chapters') || n.endsWith('.log'))
}
function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', '-show_chapters', file], { encoding: 'utf8' })
  if (r.status !== 0) return null
  return JSON.parse(r.stdout)
}

let exitCode = 0
try {
  check(await waitReady(), 'server answered /api/files')
  if (failures > 0) throw new Error('server did not start: ' + serverLog.slice(0, 400))

  const files = await get('/api/files')
  check(files.includes('movie.mkv') && files.includes('movie.mp4'), 'files listing has both fixtures')
  const rootPage = await fetch(`${base}/`)
  const rootHtml = await rootPage.text()
  check(rootPage.status === 200 && rootHtml.includes('/app.js'), 'root URL serves the UI')
  check(rootPage.headers.get('cache-control') === 'no-store', 'root UI is served no-store')
  check(rootHtml.includes('id="app-version"'), 'root UI carries the version slot')
  check(rootHtml.includes('id="top-links"'), 'root UI carries the top-links container')
  const version = await get('/api/version')
  check(/^v\d+\.\d+\.\d+/.test(version.version ?? ''), `version route returns a v-prefixed version, got '${version.version}'`)
  for (const asset of ['/styles.css', '/app.js']) {
    const res = await fetch(base + asset)
    check(res.status === 200, `${asset} is served`)
    check(res.headers.get('cache-control') === 'no-store', `${asset} is served no-store`)
  }
  for (const old of ['/ui', '/ui/']) {
    const oldUi = await fetch(base + old)
    check(oldUi.status === 404, `${old} route is removed`)
  }
  const links = await get('/api/links')
  check(Array.isArray(links) && links.length === 2, 'links route returns configured links')
  check(links[0]?.label === 'Homepage' && links[0]?.url === 'http://home.test:8080/hi', 'first link matches --links')
  check(links[1]?.label === 'Search' && links[1]?.url === 'https://google.test/', 'second link matches --links')
  info('files listing, links and UI routes')

  // 1. Default write of movie.mkv: a real conversion through the job runner.
  const analysis = await post('/api/analysis', { file: 'movie.mkv' })
  const mapping = analysis.default_mapping
  const write = await post('/api/write', { file: 'movie.mkv', mapping })
  check(write.ok, `default write accepted (${write.error})`)
  check(write.output === 'movie-1.mkv', `default write resolved movie-1.mkv, got ${write.output}`)
  const job = await waitJob(write.job)
  check(job.state === 'done', `default job finished done, got ${job.state} (${job.error})`)
  check(job.exit_code === 0, 'default job exit code is 0')
  check(job.log.length > 0, 'job captured ffmpeg log lines')
  check(job.log.join('\n').includes('frame=') || job.log.join('\n').includes('Output'), 'log holds ffmpeg output')
  check(existsSync(join(MEDIA, 'movie-1.mkv')) && statSync(join(MEDIA, 'movie-1.mkv')).size > 0, 'movie-1.mkv exists and is non-empty')
  check(tempArtifacts().length === 0, `temp files cleaned, left: ${tempArtifacts().join(', ')}`)
  const outProbe = probe(join(MEDIA, 'movie-1.mkv'))
  check(outProbe !== null, 'ffprobe reads the converted file')
  if (outProbe) {
    const streams = outProbe.streams
    const videoStreams = streams.filter((s) => s.codec_type === 'video')
    check(videoStreams.some((s) => s.codec_name === 'h264'), 'output carries the copied h264 video')
    check(!videoStreams[0]?.tags?.title, 'video track has no default title')
    const audioStreams = streams.filter((s) => s.codec_type === 'audio')
    check(audioStreams.length === 1, 'output carries the mapped audio track')
    check(audioStreams[0]?.tags?.title === 'AAC Mono', 'audio track gets the codec-based title')
    check(audioStreams[0]?.tags?.language === 'eng', 'audio track keeps the eng language tag')
    const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle')
    check(subtitleStreams.length === 3, 'output carries subtitle track + two external SRTs')
    check(subtitleStreams[0]?.tags?.title === 'English', 'embedded subtitle gets the English title')
    check(subtitleStreams.map((s) => s.tags?.title).includes('English (Forced)'), 'forced SRT gets the forced title')
    check(outProbe.format.tags?.title === 'movie', 'global title metadata applied')
    check((outProbe.chapters ?? []).length === 2, 'chapters remapped into the output')
    const chapterTitles = (outProbe.chapters ?? []).map((c) => c.tags?.title)
    check(chapterTitles[0] === 'Chapter 1' && chapterTitles[1] === 'Chapter 2', `chapters use default titles, got ${chapterTitles.join(', ')}`)
  }
  await sleep(30)
  check(/mprep: job \d+ started: movie-1\.mkv/.test(serverLog), 'job start logged to stderr')
  check(/mprep: job \d+ ffmpeg: /.test(serverLog), 'ffmpeg output mirrored to stderr')
  check(/mprep: job \d+ done: movie-1\.mkv/.test(serverLog), 'job completion logged to stderr')
  info('default conversion, logs, ffmpeg journal, ffprobe verification, cleanup')

  // 1b. Custom chapter titles (for example Copy Source in the UI) are written
  // into the chapter metadata instead of the Chapter N defaults.
  const chapterMap = {
    ...mapping,
    output: 'movie-chapters.mkv',
    chapters: [
      { index: 0, title: 'Intro' },
      { index: 1, title: 'Custom Ending' },
    ],
  }
  const chapterWrite = await post('/api/write', { file: 'movie.mkv', mapping: chapterMap })
  check(chapterWrite.ok, `custom chapter write accepted (${chapterWrite.error})`)
  const chapterJob = await waitJob(chapterWrite.job)
  check(chapterJob.state === 'done', 'custom chapter job finished done')
  const customProbe = probe(join(MEDIA, chapterWrite.output))
  const customTitles = (customProbe?.chapters ?? []).map((c) => c.tags?.title)
  check(customTitles[0] === 'Intro' && customTitles[1] === 'Custom Ending', `custom chapter titles written, got ${customTitles.join(', ')}`)
  info('custom chapter titles')

  // 1b2. A video stream title override is written to the copied video track;
  // without an override the video title remains blank.
  const videoTitleMap = {
    ...mapping,
    output: 'movie-video-title.mkv',
    tracks: mapping.tracks.map((t) => t.index === 0 ? { ...t, track_title: 'Main Video' } : t),
  }
  const videoTitleWrite = await post('/api/write', { file: 'movie.mkv', mapping: videoTitleMap })
  check(videoTitleWrite.ok, `video title write accepted (${videoTitleWrite.error})`)
  const videoTitleJob = await waitJob(videoTitleWrite.job)
  check(videoTitleJob.state === 'done', 'video title job finished done')
  const videoTitleProbe = probe(join(MEDIA, videoTitleWrite.output))
  const videoTitleStream = (videoTitleProbe?.streams ?? []).find((s) => s.codec_type === 'video')
  check(videoTitleStream?.tags?.title === 'Main Video', `video title override written, got ${videoTitleStream?.tags?.title}`)
  info('video title override')

  // 1c. An external SRT title override is keyed by its analysis name and
  // written to the output subtitle track title.
  const srtMap = {
    ...mapping,
    output: 'movie-srt-title.mkv',
    srt_titles: [{ name: 'movie.srt', title: 'Custom Captions' }],
  }
  const srtWrite = await post('/api/write', { file: 'movie.mkv', mapping: srtMap })
  check(srtWrite.ok, `external SRT title write accepted (${srtWrite.error})`)
  const srtJob = await waitJob(srtWrite.job)
  check(srtJob.state === 'done', 'external SRT title job finished done')
  const srtProbe = probe(join(MEDIA, srtWrite.output))
  const srtTitles = (srtProbe?.streams ?? []).filter((s) => s.codec_type === 'subtitle').map((s) => s.tags?.title)
  check(srtTitles.includes('Custom Captions'), `external SRT title override written, got ${srtTitles.join(', ')}`)
  check(srtTitles.includes('English (Forced)'), 'other external SRT keeps its derived title')
  info('external SRT title override')

  // 1d. Skipping chapters drops chapter data from the output entirely.
  const skipChaptersMap = {
    ...mapping,
    output: 'movie-nochapters.mkv',
    chapter_action: 'skip',
  }
  const skipChaptersWrite = await post('/api/write', { file: 'movie.mkv', mapping: skipChaptersMap })
  check(skipChaptersWrite.ok, `chapter skip write accepted (${skipChaptersWrite.error})`)
  const skipChaptersJob = await waitJob(skipChaptersWrite.job)
  check(skipChaptersJob.state === 'done', 'chapter skip job finished done')
  const noChaptersProbe = probe(join(MEDIA, skipChaptersWrite.output))
  check((noChaptersProbe?.chapters ?? []).length === 0, `skipped chapters absent from output, got ${(noChaptersProbe?.chapters ?? []).length}`)
  info('chapter skip')

  // 2. A requested existing name is overwritten in place; the preview reports
  // the existing file so the UI can show its amber warning.
  const overwriteName = 'movie-chapters.mkv'
  writeFileSync(join(MEDIA, overwriteName), 'stale output')
  const clash = { ...mapping, output: overwriteName }
  const clashPreview = await post('/api/command', { analysis: analysis.analysis, mapping: clash })
  check(clashPreview.output_exists, 'preview reports the existing output file')
  const clashWrite = await post('/api/write', { file: 'movie.mkv', mapping: clash })
  check(clashWrite.ok && clashWrite.output === overwriteName, `existing path kept as ${overwriteName}, got ${clashWrite.output}`)
  const clashJob = await waitJob(clashWrite.job)
  check(clashJob.state === 'done' && statSync(join(MEDIA, overwriteName)).size > 'stale output'.length, 'existing output overwritten in place')
  check(probe(join(MEDIA, overwriteName)) !== null, 'overwritten output is valid media')
  info('existing output overwrite')

  // 2b. Missing nested output directories are reported by the preview and
  // created recursively by the write path.
  const nestedMap = { ...mapping, output: 'new/nested/movie-nested.mkv' }
  const nestedPreview = await post('/api/command', { analysis: analysis.analysis, mapping: nestedMap })
  check(nestedPreview.output_missing_dir === 'new/nested', `preview reports missing output dir, got '${nestedPreview.output_missing_dir}'`)
  const nestedWrite = await post('/api/write', { file: 'movie.mkv', mapping: nestedMap })
  check(nestedWrite.ok, `nested output write accepted (${nestedWrite.error})`)
  const nestedJob = await waitJob(nestedWrite.job)
  check(nestedJob.state === 'done', `nested output job finished done, got ${nestedJob.state}`)
  check(existsSync(join(MEDIA, 'new', 'nested', 'movie-nested.mkv')), 'nested output directories were created')
  const nestedLeft = readdirSync(join(MEDIA, 'new', 'nested')).filter((n) => n.includes('.temp_chapters') || n.endsWith('.log'))
  check(nestedLeft.length === 0, `nested job cleaned temp files, left: ${nestedLeft.join(', ')}`)
  const nestedAfter = await post('/api/command', { analysis: analysis.analysis, mapping: nestedMap })
  check(nestedAfter.output_missing_dir === '', 'existing output dir no longer reported missing')
  info('missing output directories are warned and created')

  // 2c. An output path naming the input file itself is rejected by the
  // preview and the write path before any file is touched.
  const sameMap = { ...mapping, output: 'movie.mkv' }
  const samePreview = await post('/api/command', { analysis: analysis.analysis, mapping: sameMap })
  check(!samePreview.ok, 'preview rejects output path same as input')
  check(samePreview.output_error.includes('Output path cannot be the same as the input file'), `preview flags same-input output error, got '${samePreview.output_error}'`)
  const sameWrite = await post('/api/write', { file: 'movie.mkv', mapping: sameMap })
  check(!sameWrite.ok && sameWrite.error.includes('Output path cannot be the same as the input file'), `write rejects output path same as input, got '${sameWrite.error}'`)
  check(tempArtifacts().length === 0, 'same-input rejection left no temp files')
  info('same-input output path rejected')

  // 2c2. A successful job exposes its source files and empty-directory
  // cleanup plan, while a cancelled job does not.
  const DEL_SRC = join(MEDIA, 'delete-src')
  mkdirSync(DEL_SRC, { recursive: true })
  cpSync(join(FIXTURES, 'movie.mkv'), join(DEL_SRC, 'movie.mkv'))
  cpSync(join(FIXTURES, 'movie.srt'), join(DEL_SRC, 'movie.srt'))
  const delAnalysis = await post('/api/analysis', { file: 'delete-src/movie.mkv' })
  const delMap = { ...delAnalysis.default_mapping, output: 'delete-output.mkv' }
  const delWrite = await post('/api/write', { file: 'delete-src/movie.mkv', mapping: delMap })
  check(delWrite.ok, `delete-sources test write accepted (${delWrite.error})`)
  const delJob = await waitJob(delWrite.job)
  check(delJob.state === 'done', `delete-sources test job finished done, got ${delJob.state}`)
  const delPlan = await get(`/api/jobs/${delWrite.job}/sources`)
  check(delPlan.ok, `delete-sources plan ok (${delPlan.error})`)
  check(delPlan.files.includes('delete-src/movie.mkv'), `delete sources lists input, got ${delPlan.files.join(', ')}`)
  check(delPlan.files.includes('delete-src/movie.srt'), `delete sources lists included SRT, got ${delPlan.files.join(', ')}`)
  check(delPlan.dirs.includes('delete-src'), `delete sources lists emptied directory, got ${delPlan.dirs.join(', ')}`)
  const delDone = await post(`/api/jobs/${delWrite.job}/sources/delete`, {})
  check(delDone.ok, `delete-sources request ok (${delDone.error})`)
  check(!existsSync(join(DEL_SRC, 'movie.mkv')) && !existsSync(join(DEL_SRC, 'movie.srt')), 'delete sources removed source files')
  check(!existsSync(DEL_SRC), 'delete sources removed the emptied directory')
  check(existsSync(join(MEDIA, 'delete-output.mkv')), 'delete sources kept the converted output')
  const unknownSources = await get('/api/jobs/999999/sources')
  check(!unknownSources.ok && unknownSources.error.includes('No such job'), 'unknown job source list errors')
  info('source deletion plan and execution')

  // 2d. The lookup-proposed output path avoids existing files with counters.
  const matchedBase = (await post('/api/command', { analysis: analysis.analysis, mapping })).matched_output
  check(matchedBase.endsWith('.mkv'), `matched output proposes an mkv path, got '${matchedBase}'`)
  mkdirSync(join(MEDIA, dirname(matchedBase)), { recursive: true })
  writeFileSync(join(MEDIA, matchedBase), 'existing')
  const matchedNext = (await post('/api/command', { analysis: analysis.analysis, mapping })).matched_output
  check(matchedNext === matchedBase.replace(/\.mkv$/, '-1.mkv'), `existing matched output gets -1, got '${matchedNext}'`)
  writeFileSync(join(MEDIA, matchedNext), 'existing')
  const matchedThird = (await post('/api/command', { analysis: analysis.analysis, mapping })).matched_output
  check(matchedThird === matchedBase.replace(/\.mkv$/, '-2.mkv'), `existing matched output gets -2, got '${matchedThird}'`)
  info('lookup output path avoids existing files')

  // 3. Invalid mapping is rejected before any job starts.
  const badMap = { ...mapping, output: 'bad.mp4' }
  const badWrite = await post('/api/write', { file: 'movie.mkv', mapping: badMap })
  check(!badWrite.ok && badWrite.error.includes('cannot be copied into MP4'), `invalid mapping rejected: ${badWrite.error}`)
  check(!existsSync(join(MEDIA, 'bad.mp4')), 'rejected mapping created no output')
  check(tempArtifacts().length === 0, 'rejected mapping left no temp files')
  info('invalid mapping rejection')

  // 4. Two writes queued back-to-back to the same output both finish in turn
  // with distinct temp chapter files, the later job overwriting the earlier.
  const mp4 = await post('/api/analysis', { file: 'movie.mp4' })
  const queuedA = await post('/api/write', { file: 'movie.mp4', mapping: mp4.default_mapping })
  const queuedB = await post('/api/write', { file: 'movie.mp4', mapping: mp4.default_mapping })
  check(queuedA.ok && queuedB.ok, 'both queued writes accepted')
  check(queuedA.job !== queuedB.job, 'queued writes have distinct jobs')
  check(queuedA.output === queuedB.output, `queued writes target the same output: ${queuedA.output} / ${queuedB.output}`)
  const [jobA, jobB] = await Promise.all([waitJob(queuedA.job), waitJob(queuedB.job)])
  check(jobA.state === 'done' && jobB.state === 'done', 'both queued jobs finished done')
  check(existsSync(join(MEDIA, queuedA.output)) && probe(join(MEDIA, queuedA.output)) !== null, 'overwritten queued output exists and is valid')
  check(tempArtifacts().length === 0, 'queue left no temp files')
  info('queued jobs')

  // 5. Cancellation stops an active conversion and removes its partial output.
  let cancelled = null
  for (let attempt = 0; attempt < 4 && cancelled === null; attempt++) {
    const target = `cancel-${attempt}.mkv`
    const w = await post('/api/write', { file: 'movie.mkv', mapping: { ...mapping, output: target } })
    const c = await post(`/api/jobs/${w.job}/cancel`, {})
    check(['cancelled', 'cancelling', 'queued'].includes(c.state), `cancel answered an active state (${c.state})`)
    const done = await waitJob(w.job)
    if (done.state === 'cancelled') cancelled = { id: w.job, output: w.output }
    else if (existsSync(join(MEDIA, target))) rmSync(join(MEDIA, target))
  }
  check(cancelled !== null, 'a job was cancelled')
  if (cancelled) {
    check(!existsSync(join(MEDIA, cancelled.output)), 'cancelled job left no partial output')
    check(tempArtifacts().length === 0, 'cancelled job left no temp files')
    const status = await get(`/api/jobs/${cancelled.id}`)
    check(status.state === 'cancelled', 'cancelled job keeps its final state')
    const notDone = await get(`/api/jobs/${cancelled.id}/sources`)
    check(!notDone.ok && notDone.error.includes('successful conversion'), 'cancelled job offers no source deletion')
    const unknown = await get('/api/jobs/999999')
    check(unknown.state === 'unknown', 'unknown job id answers unknown')
  }
  info('cancel and cleanup')

  // 6. Missing input degrades the request, never the service.
  const missing = await post('/api/write', { file: 'nope.mkv', mapping })
  check(!missing.ok && missing.error.length > 0, 'missing input rejected with an error')
  const stillUp = await get('/api/files')
  check(stillUp.includes('movie.mkv'), 'service still answers after rejected requests')
  info('rejected request keeps server up')

  // 7. Graceful shutdown cancels an active ffmpeg job, reaps its process
  // group, and removes partial output and temp files before exiting 0.
  const SHIM = join(WORK, 'shim')
  const SHUTDOWN_MEDIA = join(WORK, 'shutdown-media')
  mkdirSync(SHIM, { recursive: true })
  mkdirSync(SHUTDOWN_MEDIA, { recursive: true })
  cpSync(join(FIXTURES, 'movie.mkv'), join(SHUTDOWN_MEDIA, 'movie.mkv'))
  writeFileSync(join(SHUTDOWN_MEDIA, 'stale.temp_chapters.txt'), 'old')
  writeFileSync(join(SHUTDOWN_MEDIA, 'stale.temp_chapters.txt.log'), 'old')
  const realFfmpeg = spawnSync('sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).stdout.trim()
  const shim = `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "ffmetadata" ]; then
    exec "${realFfmpeg}" "$@"
  fi
done
last=""
for arg in "$@"; do
  last="$arg"
done
printf 'partial output\n' > "$last"
printf 'fake ffmpeg started\n'
printf 'frame=    1 fps=1.0\rframe=    2 fps=2.0\r'
sleep 30
`
  writeFileSync(join(SHIM, 'ffmpeg'), shim)
  chmodSync(join(SHIM, 'ffmpeg'), 0o755)
  const sPort = await freePort()
  const sBase = `http://127.0.0.1:${sPort}`
  const sServer = spawn(SERVER_BIN, ['--root', SHUTDOWN_MEDIA, '--host', '127.0.0.1', '--port', String(sPort)], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${SHIM}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let sLog = ''
  sServer.stdout.on('data', (d) => { sLog += d })
  sServer.stderr.on('data', (d) => { sLog += d })
  try {
    let ready = false
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`${sBase}/api/files`)
        if (res.ok) { ready = true; break }
      } catch {}
      await sleep(50)
    }
    check(ready, 'shutdown test server answered')
    check(!existsSync(join(SHUTDOWN_MEDIA, 'stale.temp_chapters.txt')) && !existsSync(join(SHUTDOWN_MEDIA, 'stale.temp_chapters.txt.log')), 'startup sweep removed stale temp files')
    check(sLog.includes('mprep: cleaned 2 stale temp file(s)'), 'startup sweep logged')
    const sPost = async (path, body) => {
      const res = await fetch(sBase + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error(`POST ${path} answered ${res.status}`)
      return res.json()
    }
    const sGet = async (path) => {
      const res = await fetch(sBase + path)
      if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`)
      return res.json()
    }
    const sAnalysis = await sPost('/api/analysis', { file: 'movie.mkv' })
    const sWrite = await sPost('/api/write', {
      file: 'movie.mkv',
      mapping: { ...sAnalysis.default_mapping, output: 'shutdown-test.mkv' },
    })
    check(sWrite.ok, `shutdown test write queued (${sWrite.error})`)
    let running = false
    for (let i = 0; i < 100; i++) {
      const j = await sGet(`/api/jobs/${sWrite.job}`)
      if (j.state === 'running') { running = true; break }
      await sleep(20)
    }
    check(running, 'shutdown test job reached running')
    let started = false
    for (let i = 0; i < 100; i++) {
      if (existsSync(join(SHUTDOWN_MEDIA, 'shutdown-test.mkv')) && sLog.includes('fake ffmpeg started')) {
        started = true
        break
      }
      await sleep(20)
    }
    check(started, 'fake ffmpeg produced partial output and logged')
    check(existsSync(join(SHUTDOWN_MEDIA, 'shutdown-test.temp_chapters.txt')), 'temp chapter file exists while running')
    let logReady = false
    for (let i = 0; i < 100; i++) {
      const j = await sGet(`/api/jobs/${sWrite.job}`)
      if ((j.log ?? []).some((line) => line.includes('frame=    2 fps=2.0'))) { logReady = true; break }
      await sleep(20)
    }
    check(logReady, 'progress lines reach the job log')
    const sJob = await sGet(`/api/jobs/${sWrite.job}`)
    check((sJob.log ?? []).every((line) => !line.includes('\r')), 'job log lines contain no carriage returns')
    check((sJob.log ?? []).some((line) => line === 'frame=    1 fps=1.0'), 'CR-separated progress becomes its own line')
    sServer.kill('SIGTERM')
    const sExit = await waitExit(sServer)
    check(sExit.code === 0 && sExit.signal === null, `graceful shutdown exits 0, got code ${sExit.code} signal ${sExit.signal}`)
    const sTemps = readdirSync(SHUTDOWN_MEDIA).filter((n) => n.includes('.temp_chapters') || n.endsWith('.log'))
    check(sTemps.length === 0, `graceful shutdown cleaned temp files, left: ${sTemps.join(', ')}`)
    check(!existsSync(join(SHUTDOWN_MEDIA, 'shutdown-test.mkv')), 'graceful shutdown removed partial output')
    check(sLog.includes('mprep stopping') && sLog.includes('mprep stopped'), 'shutdown lifecycle logged')
    check(/mprep: job \d+ ffmpeg: fake ffmpeg started/.test(sLog), 'ffmpeg output mirrored to stderr during job')
    check(/mprep: job \d+ cancelled: shutdown-test\.mkv/.test(sLog), 'cancelled job logged on shutdown')
    info('graceful shutdown cancels active job and cleans up')
  } finally {
    if (sServer.exitCode === null && sServer.signalCode === null) {
      sServer.kill('SIGKILL')
      await waitExit(sServer, 1000)
    }
  }

  // 8. Idle shutdown also exits cleanly with lifecycle logs.
  server.kill('SIGTERM')
  const mainExit = await waitExit(server)
  check(mainExit.code === 0 && mainExit.signal === null, `idle shutdown exits 0, got code ${mainExit.code} signal ${mainExit.signal}`)
  check(serverLog.includes('mprep stopping') && serverLog.includes('mprep stopped'), 'idle shutdown lifecycle logged')
  info('idle graceful shutdown')
} catch (err) {
  failures += 1
  console.error(`FAIL: ${err?.stack ?? err}`)
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM')
    await waitExit(server, 3000)
  }
}

if (failures > 0) {
  console.error(`acceptance FAILED (${failures} checks)`)
  if (serverLog) console.error(`server output:\n${serverLog.slice(0, 1200)}`)
  process.exit(1)
}
console.log('acceptance ok')
