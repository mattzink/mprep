#!/usr/bin/env node
// Acceptance harness: boots the built server against a scratch copy of the
// synthetic fixtures and drives the write path end to end — analysis, command
// validation, real ffmpeg conversion through the job queue, counter-resolved
// output names, captured logs, cancellation, and temp-file cleanup — then
// verifies produced media with ffprobe. Never touches the user's real library.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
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

const port = await new Promise((resolve, reject) => {
  const srv = net.createServer()
  srv.on('error', reject)
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port
    srv.close(() => resolve(p))
  })
})
const base = `http://127.0.0.1:${port}`
const server = spawn(SERVER_BIN, ['--root', MEDIA, '--host', '127.0.0.1', '--port', String(port)], {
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
  for (const asset of ['/styles.css', '/app.js']) {
    const res = await fetch(base + asset)
    check(res.status === 200, `${asset} is served`)
  }
  for (const old of ['/ui', '/ui/']) {
    const oldUi = await fetch(base + old)
    check(oldUi.status === 404, `${old} route is removed`)
  }
  info('files listing and UI routes')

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
    check(streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'), 'output carries the copied h264 video')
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
  info('default conversion, logs, ffprobe verification, cleanup')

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

  // 2. A requested existing name gets a counter; nothing is overwritten.
  const clash = { ...mapping, output: 'movie.mkv' }
  const clashWrite = await post('/api/write', { file: 'movie.mkv', mapping: clash })
  check(clashWrite.ok && clashWrite.output === 'movie-2.mkv', `existing name resolved to movie-2.mkv, got ${clashWrite.output}`)
  const clashJob = await waitJob(clashWrite.job)
  check(clashJob.state === 'done' && existsSync(join(MEDIA, 'movie-2.mkv')), 'counter-resolved output written')
  info('output name counter resolution')

  // 3. Invalid mapping is rejected before any job starts.
  const badMap = { ...mapping, output: 'bad.mp4' }
  const badWrite = await post('/api/write', { file: 'movie.mkv', mapping: badMap })
  check(!badWrite.ok && badWrite.error.includes('cannot be copied into MP4'), `invalid mapping rejected: ${badWrite.error}`)
  check(!existsSync(join(MEDIA, 'bad.mp4')), 'rejected mapping created no output')
  check(tempArtifacts().length === 0, 'rejected mapping left no temp files')
  info('invalid mapping rejection')

  // 4. Two writes queued back-to-back both finish with distinct outputs.
  const mp4 = await post('/api/analysis', { file: 'movie.mp4' })
  const queuedA = await post('/api/write', { file: 'movie.mp4', mapping: mp4.default_mapping })
  const queuedB = await post('/api/write', { file: 'movie.mp4', mapping: mp4.default_mapping })
  check(queuedA.ok && queuedB.ok, 'both queued writes accepted')
  check(queuedA.job !== queuedB.job, 'queued writes have distinct jobs')
  check(queuedA.output !== queuedB.output, `queued outputs distinct: ${queuedA.output} / ${queuedB.output}`)
  const [jobA, jobB] = await Promise.all([waitJob(queuedA.job), waitJob(queuedB.job)])
  check(jobA.state === 'done' && jobB.state === 'done', 'both queued jobs finished done')
  check(existsSync(join(MEDIA, queuedA.output)) && existsSync(join(MEDIA, queuedB.output)), 'both queued outputs exist')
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
} catch (err) {
  failures += 1
  console.error(`FAIL: ${err?.stack ?? err}`)
} finally {
  server.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(() => { server.kill('SIGKILL'); resolve() }, 2000)
    server.on('exit', () => { clearTimeout(timer); resolve() })
  })
}

if (failures > 0) {
  console.error(`acceptance FAILED (${failures} checks)`)
  if (serverLog) console.error(`server output:\n${serverLog.slice(0, 1200)}`)
  process.exit(1)
}
console.log('acceptance ok')
