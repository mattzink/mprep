#!/usr/bin/env node
// Regenerates the synthetic media fixtures under tmp/fixtures with the local
// ffmpeg/ffprobe. The fixtures are disposable scratch (tmp/ is git-ignored),
// so CI and fresh checkouts run this before the acceptance harness. Nothing
// here touches the user's media library.
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = join(ROOT, 'tmp', 'fixtures')
const BUILD = join(ROOT, 'tmp', 'fixtures-build')

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts })
  if (r.error) {
    console.error(`${cmd} failed to start: ${r.error.message}`)
    process.exit(1)
  }
  if (r.status !== 0) {
    console.error(`${cmd} ${args.join(' ')} failed (${r.status})\n${r.stderr || r.stdout}`)
    process.exit(1)
  }
  return r.stdout
}

rmSync(BUILD, { recursive: true, force: true })
mkdirSync(FIXTURES, { recursive: true })
mkdirSync(BUILD, { recursive: true })

const chapters = [
  ';FFMETADATA1',
  '[CHAPTER]',
  'TIMEBASE=1/1000',
  'START=0',
  'END=2000',
  'title=Intro',
  '[CHAPTER]',
  'TIMEBASE=1/1000',
  'START=2000',
  'END=4000',
  'title=End',
  '',
].join('\n')
writeFileSync(join(BUILD, 'chapt.txt'), chapters)
writeFileSync(join(FIXTURES, 'chapt.txt'), chapters)

writeFileSync(
  join(FIXTURES, 'movie.srt'),
  '1\n00:00:01,000 --> 00:00:02,000\nHello from external\n\n2\n00:00:02,500 --> 00:00:03,500\nSecond line\n',
)
writeFileSync(
  join(FIXTURES, 'movie.forced.srt'),
  '1\n00:00:01,000 --> 00:00:02,000\nBonjour\n',
)
const embeddedSrt = join(BUILD, 'embedded.srt')
writeFileSync(embeddedSrt, '1\n00:00:00,500 --> 00:00:01,500\nEmbedded subtitle\n')

// Base: h264 video, English + French AAC mono audio, English SRT subtitle.
const base = join(BUILD, 'base.mkv')
run('ffmpeg', [
  '-y', '-v', 'error',
  '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15:duration=4',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4',
  '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=4',
  '-i', embeddedSrt,
  '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0',
  '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
  '-c:s', 'srt',
  '-metadata:s:a:0', 'language=eng',
  '-metadata:s:a:1', 'language=fre',
  '-metadata:s:s:0', 'language=eng',
  base,
])

// MKV: the base streams plus the two titled chapters.
const mkv = join(FIXTURES, 'movie.mkv')
run('ffmpeg', [
  '-y', '-v', 'error',
  '-i', base,
  '-f', 'ffmetadata', '-i', join(BUILD, 'chapt.txt'),
  '-map', '0', '-map_chapters', '1',
  '-c', 'copy',
  mkv,
])

// MP4: the same streams with a mov_text subtitle and no chapters.
const mp4 = join(FIXTURES, 'movie.mp4')
run('ffmpeg', [
  '-y', '-v', 'error',
  '-i', base,
  '-map', '0',
  '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text',
  '-map_chapters', '-1',
  mp4,
])

// Ground-truth captures kept beside the fixtures for inspection.
writeFileSync(
  join(FIXTURES, 'probe.json'),
  run('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', mkv]),
)
run('ffmpeg', ['-v', 'quiet', '-i', mkv, '-f', 'ffmetadata', join(FIXTURES, 'extracted-chapters.txt'), '-y'])

rmSync(BUILD, { recursive: true, force: true })
console.log(`fixtures regenerated under ${FIXTURES}`)
