// mprep UI: plain HTML/CSS/JS over the Blood server API. The server owns the
// mapping rules — /api/analysis returns the analysis plus the default
// mapping, and /api/command builds the preview argv with the same mapping
// package the Write path will use — so this file only renders state and
// forwards edits. No build step, no npm.

const LANGS = ['und', 'eng', 'fre', 'ger', 'spa', 'ita', 'por', 'rus', 'jpn', 'chi', 'kor', 'dut'];
const PRESETS = [
  { value: '', label: 'Auto — E-AC-3 256k/768k CBR' },
  { value: 'aac', label: 'AAC — 256k CBR' },
  { value: 'opus', label: 'Opus — 192k VBR' },
  { value: 'eac3', label: 'E-AC-3 — 640k CBR' },
];
const state = {
  files: [],
  filesLoading: true,
  current: null,
  pendingPath: null,
  pathIssue: null,
  pickerOpen: false,
  analysis: null,
  mapping: null,
  defaultOutput: '',
  preview: {
    ok: true, args: [], reason: '', output_error: '', output_exists: false,
    output_missing_dir: '', audio_titles: [], subtitle_titles: [], srt_titles: [],
  },
  lookup: { loading: false, matches: [], error: '' },
  titleEdited: false,
  yearEdited: false,
  job: null,
  writing: false,
  writeError: '',
  showConfig: false,
  steadyStatus: 'Opening mprep…',
  statusError: false,
};
let previewSeq = 0;
let lookupSeq = 0;
let previewTimer = 0;
let flashTimer = 0;
let uid = 0;

const $ = (id) => document.getElementById(id);
const nextId = (prefix) => `${prefix}-${++uid}`;

// Small DOM builder: attributes, dataset, event handlers (onclick etc.),
// flattened children, and `value` applied after children so inputs keep it.
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  let deferredValue;
  const ds = attrs.dataset;
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'dataset' || k === 'value') continue;
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  if (ds) {
    for (const [k, v] of Object.entries(ds)) {
      if (v !== undefined && v !== null) el.dataset[k] = String(v);
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  if ('value' in attrs) deferredValue = attrs.value;
  if (deferredValue !== undefined) el.value = deferredValue;
  return el;
}

// --- status line

function showStatus(text, isError) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', !!isError);
}

function setStatus(text, isError = false) {
  state.steadyStatus = text;
  state.statusError = isError;
  showStatus(text, isError);
}

function flashStatus(text) {
  showStatus(text, false);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => showStatus(state.steadyStatus, state.statusError), 1800);
}

// --- formatting helpers

// Quote one argv element for a POSIX shell so the displayed command can be
// pasted into a terminal. The actual job execution still uses the argv array.
function shellQuote(arg) {
  const s = String(arg);
  if (s.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function shellJoin(argv) {
  return argv.map(shellQuote).join(' ');
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

// Milliseconds as clock time — m:ss, or h:mm:ss past an hour.
function clock(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  if (h === 0) return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
  return `${h}:${pad2(Math.floor((total % 3600) / 60))}:${pad2(total % 60)}`;
}

function codecLabel(s) {
  return s.codec_long && s.codec_long.length > 0 ? s.codec_long : s.codec;
}

// The output path's extension names the container; the server owns the
// validation and codec rules, this only chooses the read-only target label.
function isMp4Output(name) {
  return String(name || '').toLowerCase().endsWith('.mp4');
}

// The row's common line: 1-based stream label, kind, geometry or channels,
// flags. Codec, language and title live in the row's components.
function detailText(s) {
  const parts = [`Stream ${s.index + 1}`, s.kind];
  if (s.kind === 'video' && s.width > 0) parts.push(`${s.width}×${s.height}`);
  else if (s.kind === 'audio' && s.channels > 0) parts.push(`${s.channels} ch`);
  if (s.forced) parts.push('forced');
  if (s.hearing_impaired) parts.push('SDH');
  return parts.join(' · ');
}

function actionEmoji(act) {
  return act === 'copy' ? '→' : act === 'transcode' ? '🔁' : '⛔';
}

function actionTip(act) {
  if (act === 'copy') return 'Copy — keep the stream as-is';
  if (act === 'transcode') return 'Transcode — re-encode with a preset';
  return 'Skip — leave the stream out of the output';
}

// Video rows cycle two values (validation never lets video transcode); audio
// and embedded subtitles cycle all three.
function nextAction(kind, act) {
  if (kind === 'video') return act === 'copy' ? 'skip' : 'copy';
  if (act === 'copy') return 'transcode';
  if (act === 'transcode') return 'skip';
  return 'copy';
}

// --- mapping helpers (the rules themselves live in the Blood mapping package)

function normalizeMapping(m) {
  const out = {
    tracks: [],
    title: m?.title ?? '',
    year: m?.year ?? '',
    comment: m?.comment ?? '',
    skip_srts: Array.isArray(m?.skip_srts) ? m.skip_srts.slice() : [],
    srt_titles: (m?.srt_titles ?? []).map((s) => ({ name: s.name ?? '', title: s.title ?? '' })),
    chapters: (m?.chapters ?? []).map((c) => ({ index: c.index, title: c.title ?? '' })),
    chapter_action: m?.chapter_action === 'skip' ? 'skip' : 'copy',
    output: m?.output ?? '',
  };
  for (const t of m?.tracks ?? []) {
    out.tracks.push({
      index: t.index,
      action: t.action ?? 'skip',
      preset: t.preset ?? '',
      track_title: t.track_title ?? '',
      language: t.language ?? '',
    });
  }
  return out;
}

function trackOf(index) {
  let t = state.mapping.tracks.find((x) => x.index === index);
  if (!t) {
    t = { index, action: 'copy', preset: '', track_title: '', language: '' };
    state.mapping.tracks.push(t);
  }
  return t;
}

function srtChoiceOf(name) {
  let s = (state.mapping.srt_titles || []).find((x) => x.name === name);
  if (!s) {
    if (!state.mapping.srt_titles) state.mapping.srt_titles = [];
    s = { name, title: '' };
    state.mapping.srt_titles.push(s);
  }
  return s;
}

function chapterOf(index) {
  let c = (state.mapping.chapters || []).find((x) => x.index === index);
  if (!c) {
    if (!state.mapping.chapters) state.mapping.chapters = [];
    c = { index, title: `Chapter ${index + 1}` };
    state.mapping.chapters.push(c);
  }
  return c;
}

function toggleSrt(name) {
  const skip = state.mapping.skip_srts;
  state.mapping.skip_srts = skip.includes(name) ? skip.filter((x) => x !== name) : [...skip, name];
  renderPanels();
  schedulePreview(0);
}

function setOutputName(value) {
  const wasMp4 = isMp4Output(state.mapping.output);
  state.mapping.output = value;
  if (isMp4Output(value) !== wasMp4) renderPanels();
  schedulePreview();
}

// --- online title lookup

function resetLookup() {
  lookupSeq += 1;
  state.lookup = { loading: false, matches: [], error: '' };
}

async function lookupTitle() {
  if (!state.analysis || state.lookup.loading || state.pathIssue || state.pendingPath) return;
  const a = state.analysis;
  const manualTitle = String(state.mapping?.title ?? '').trim();
  const manualYear = String(state.mapping?.year ?? '').trim();
  const searchTitle = state.titleEdited ? manualTitle : (a.input_title || '');
  const searchYear = state.yearEdited ? manualYear : '';
  const seq = ++lookupSeq;
  state.lookup = { loading: true, matches: [], error: '' };
  renderPanels();
  try {
    const res = await fetch('/api/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: searchTitle, year: searchYear, file: a.file || '' }),
    });
    if (!res.ok) throw new Error(`lookup failed (${res.status})`);
    const reply = await res.json();
    if (seq !== lookupSeq) return;
    if (!reply.ok) {
      state.lookup = { loading: false, matches: [], error: reply.error || 'No matching titles found' };
      renderPanels();
      return;
    }
    const matches = reply.matches ?? [];
    if (matches.length === 1) {
      await applyLookupMatch(matches[0]);
      flashStatus(`Title metadata filled from "${matches[0].title}"`);
      return;
    }
    state.lookup = { loading: false, matches, error: '' };
    renderPanels();
  } catch (err) {
    if (seq !== lookupSeq) return;
    state.lookup = { loading: false, matches: [], error: String(err?.message ?? err) };
    renderPanels();
  }
}

async function applyLookupMatch(m) {
  if (!state.mapping) return;
  state.mapping.title = m.title || '';
  state.mapping.year = m.year || '';
  state.mapping.comment = m.comment || '';
  state.titleEdited = true;
  state.yearEdited = true;
  resetLookup();
  renderPanels();
  // The server builds the proposed path from the mapping rules; ask it for
  // the matched naming before refreshing the preview.
  const seq = ++previewSeq;
  try {
    const reply = await fetchCommandReply();
    if (seq !== previewSeq || !state.mapping) return;
    if (reply.matched_output) {
      state.mapping.output = reply.matched_output;
    }
  } catch {
    // Leave the current output path when the preview request fails.
  }
  renderPanels();
  schedulePreview(0);
}

function cancelLookup() {
  resetLookup();
  renderPanels();
}

function lookupPanel() {
  if (state.lookup.error) {
    return h('div', { class: 'lookup-panel' },
      h('div', { class: 'file-note error', role: 'alert' }, `⚠ ${state.lookup.error}`));
  }
  const matches = state.lookup.matches;
  if (matches.length === 0) return null;
  const panel = h('div', { class: 'lookup-panel', role: 'group', 'aria-label': 'Lookup matches' });
  panel.append(h('div', { class: 'lookup-head' }, 'Choose the matching title:'));
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    panel.append(h('button', {
      type: 'button',
      class: 'lookup-option',
      dataset: { key: `lookup:opt:${i}` },
      onclick: () => applyLookupMatch(m),
    },
      h('span', { class: 'lookup-option-head' },
        h('span', { class: 'lookup-match-title' }, m.title),
        m.year ? h('span', { class: 'lookup-match-year' }, m.year) : null),
      m.comment ? h('span', { class: 'lookup-match-comment' }, m.comment) : null));
  }
  panel.append(h('button', {
    type: 'button',
    class: 'btn ghost small',
    dataset: { key: 'lookup:cancel' },
    onclick: cancelLookup,
  }, 'Cancel'));
  return panel;
}

// --- conversion jobs (write path)

let jobPollTimer = 0;

function isActiveJob(stateName) {
  return stateName === 'queued' || stateName === 'running' || stateName === 'cancelling';
}

function stopJobPolling() {
  clearTimeout(jobPollTimer);
  jobPollTimer = 0;
}

function jobFromReply(reply) {
  return {
    id: reply.id,
    state: reply.state || 'unknown',
    output: reply.output || '',
    argv: reply.argv || [],
    log: reply.log || [],
    error: reply.error || '',
    exit_code: reply.exit_code ?? 0,
  };
}

async function startConvert() {
  if (!state.analysis || state.writing) return;
  if (state.pendingPath || state.pathIssue || !state.preview.ok || state.preview.output_error
      || state.preview.args.length === 0) {
    return;
  }
  state.writing = true;
  state.writeError = '';
  updateActionState();
  try {
    const res = await fetch('/api/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: state.analysis.file || state.current, mapping: state.mapping }),
    });
    if (!res.ok) throw new Error(`write request failed (${res.status})`);
    const reply = await res.json();
    state.writing = false;
    updateActionState();
    if (!reply.ok) {
      state.writeError = reply.error || 'The conversion could not start';
      updateActionState();
      return;
    }
    // Reflect the output path the server actually queued.
    if (reply.output && reply.output !== state.mapping.output) {
      state.mapping.output = reply.output;
      state.defaultOutput = reply.output;
      renderPanels();
    }
    state.job = {
      id: reply.job,
      state: 'queued',
      output: reply.output || '',
      argv: reply.argv || [],
      log: [],
      error: '',
      exit_code: 0,
      sourcesDeleted: false,
    };
    renderJob();
    pollJob(reply.job);
  } catch (err) {
    state.writing = false;
    state.writeError = String(err?.message ?? err);
    updateActionState();
  }
}

async function pollJob(id) {
  stopJobPolling();
  try {
    const res = await fetch(`/api/jobs/${id}`);
    if (!res.ok) throw new Error(`job status failed (${res.status})`);
    const reply = await res.json();
    if (!state.job || state.job.id !== id) return;
    const wasActive = isActiveJob(state.job.state);
    state.job = jobFromReply(reply);
    renderJob();
    if (isActiveJob(state.job.state)) {
      jobPollTimer = setTimeout(() => pollJob(id), 250);
    } else if (wasActive) {
      // The output file may now exist: refresh the preview's warning state.
      schedulePreview(0);
    }
  } catch (err) {
    if (state.job && state.job.id === id) {
      state.job.error = String(err?.message ?? err);
      renderJob();
      jobPollTimer = setTimeout(() => pollJob(id), 500);
    }
  }
}

async function cancelJob() {
  if (!state.job || !isActiveJob(state.job.state)) return;
  const id = state.job.id;
  try {
    const res = await fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });
    if (!res.ok) throw new Error(`cancel failed (${res.status})`);
    const reply = await res.json();
    if (!state.job || state.job.id !== id) return;
    state.job = jobFromReply(reply);
    renderJob();
    if (isActiveJob(state.job.state)) {
      pollJob(id);
    } else {
      schedulePreview(0);
    }
  } catch (err) {
    if (state.job && state.job.id === id) {
      state.job.error = String(err?.message ?? err);
      renderJob();
    }
  }
}

function dismissJob() {
  stopJobPolling();
  state.job = null;
  renderJob();
}

function renderJob() {
  const drawer = $('job-drawer');
  const job = state.job;
  if (!job) {
    drawer.hidden = true;
    return;
  }
  drawer.hidden = false;
  const stateEl = $('job-state');
  let label = 'Queued';
  if (job.state === 'running') label = 'Running…';
  else if (job.state === 'cancelling') label = 'Cancelling…';
  else if (job.state === 'done') label = 'Done';
  else if (job.state === 'failed') label = `Failed: ${job.error || 'ffmpeg exited with an error'}`;
  else if (job.state === 'cancelled') label = job.error ? `Cancelled: ${job.error}` : 'Cancelled';
  else if (job.state === 'unknown') label = job.error || 'Job not found';
  stateEl.textContent = label;
  stateEl.className = `job-state ${job.state || ''}`;
  $('job-output').textContent = job.output ? `→ ${job.output}` : '';
  const noteEl = $('job-note');
  if (noteEl) {
    noteEl.hidden = !job.sourcesDeleted;
    noteEl.textContent = job.sourcesDeleted ? 'Sources deleted' : '';
  }
  const lines = [];
  if (job.argv && job.argv.length > 0) lines.push(`$ ffmpeg ${shellJoin(job.argv)}`);
  for (const line of job.log || []) lines.push(line);
  const logEl = $('job-log');
  logEl.textContent = lines.join('\n');
  logEl.scrollTop = logEl.scrollHeight;
  $('job-cancel').hidden = !isActiveJob(job.state);
  const deleteBtn = $('job-delete-sources');
  if (deleteBtn) deleteBtn.hidden = !(job.state === 'done' && !job.sourcesDeleted);
  $('job-dismiss').hidden = false;
}

// --- post-conversion source deletion

let deleteDialogJob = 0;
let deleteDialogBusy = false;

function setDeleteError(message) {
  const el = $('delete-dialog-error');
  if (!el) return;
  el.hidden = !message;
  el.textContent = message ? `⚠ ${message}` : '';
}

function renderDeletePlan(files, dirs) {
  const body = $('delete-dialog-body');
  if (!body) return 0;
  body.replaceChildren();
  if (files.length === 0 && dirs.length === 0) return 0;
  if (files.length > 0) {
    body.append(h('h3', { class: 'delete-heading' }, 'Source files'));
    body.append(h('ul', { class: 'delete-list' },
      ...files.map((name) => h('li', {}, name))));
  }
  if (dirs.length > 0) {
    body.append(h('h3', { class: 'delete-heading' }, 'Directories that will become empty'));
    body.append(h('ul', { class: 'delete-list' },
      ...dirs.map((name) => h('li', { class: 'dir' }, `${name}/`))));
  }
  return files.length + dirs.length;
}

async function openDeleteSources() {
  if (!state.job || state.job.state !== 'done' || state.job.sourcesDeleted) return;
  const id = state.job.id;
  deleteDialogJob = id;
  deleteDialogBusy = false;
  const dialog = $('delete-dialog');
  const body = $('delete-dialog-body');
  const confirm = $('delete-confirm');
  setDeleteError('');
  $('delete-dialog-text').textContent = 'The following source files and directories will be permanently deleted. This cannot be undone.';
  body.replaceChildren(h('p', { class: 'modal-text' }, 'Loading source files…'));
  confirm.disabled = true;
  confirm.textContent = 'Delete Permanently';
  if (!dialog.open) dialog.showModal();
  try {
    const res = await fetch(`/api/jobs/${id}/sources`);
    if (!res.ok) throw new Error(`source list failed (${res.status})`);
    const reply = await res.json();
    if (deleteDialogJob !== id) return;
    if (!reply.ok) {
      body.replaceChildren();
      setDeleteError(reply.error || 'Could not list source files');
      return;
    }
    const files = Array.isArray(reply.files) ? reply.files : [];
    const dirs = Array.isArray(reply.dirs) ? reply.dirs : [];
    const count = renderDeletePlan(files, dirs);
    if (count === 0) {
      $('delete-dialog-text').textContent = 'There are no source files or empty directories left to delete.';
      confirm.disabled = true;
    } else {
      confirm.disabled = false;
    }
  } catch (err) {
    if (deleteDialogJob !== id) return;
    body.replaceChildren();
    setDeleteError(String(err?.message ?? err));
  }
}

async function confirmDeleteSources() {
  const id = deleteDialogJob;
  if (!id || deleteDialogBusy) return;
  if (!state.job || state.job.id !== id || state.job.state !== 'done') return;
  deleteDialogBusy = true;
  const confirm = $('delete-confirm');
  confirm.disabled = true;
  confirm.textContent = 'Deleting…';
  setDeleteError('');
  try {
    const res = await fetch(`/api/jobs/${id}/sources/delete`, { method: 'POST' });
    if (!res.ok) throw new Error(`delete request failed (${res.status})`);
    const reply = await res.json();
    if (!reply.ok) {
      deleteDialogBusy = false;
      confirm.disabled = false;
      confirm.textContent = 'Delete Permanently';
      setDeleteError(reply.error || 'Could not delete source files');
      return;
    }
    deleteDialogBusy = false;
    $('delete-dialog').close();
    const removedFiles = Array.isArray(reply.files) ? reply.files : [];
    if (removedFiles.length > 0) {
      state.files = state.files.filter((f) => !removedFiles.includes(f));
    }
    const activeFile = state.current || state.analysis?.file || '';
    const activeDeleted = !!activeFile && removedFiles.some((f) => f === activeFile)
      || (!!state.current && removedFiles.includes(state.current));
    if (activeDeleted && state.current) {
      state.pathIssue = { path: state.current, message: 'No media file at this path' };
    }
    if (state.job && state.job.id === id) {
      state.job.sourcesDeleted = true;
      renderJob();
    }
    if (activeDeleted) {
      renderPanels();
    }
    flashStatus('Sources deleted');
  } catch (err) {
    deleteDialogBusy = false;
    confirm.disabled = false;
    confirm.textContent = 'Delete Permanently';
    setDeleteError(String(err?.message ?? err));
  }
}

// --- preview

function schedulePreview(delay = 80) {
  state.writeError = '';
  clearTimeout(previewTimer);
  previewTimer = setTimeout(requestPreview, delay);
}

async function fetchCommandReply() {
  const res = await fetch('/api/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ analysis: state.analysis, mapping: state.mapping }),
  });
  if (!res.ok) throw new Error(`command preview failed (${res.status})`);
  return res.json();
}

async function requestPreview() {
  if (!state.analysis || !state.mapping) return;
  const seq = ++previewSeq;
  try {
    const reply = await fetchCommandReply();
    if (seq !== previewSeq) return;
    state.preview = {
      ok: !!reply.ok,
      args: reply.args ?? [],
      reason: reply.reason ?? '',
      output_error: reply.output_error ?? '',
      output_exists: !!reply.output_exists,
      output_missing_dir: reply.output_missing_dir ?? '',
      audio_titles: reply.audio_titles ?? [],
      subtitle_titles: reply.subtitle_titles ?? [],
      srt_titles: reply.srt_titles ?? [],
    };
  } catch (err) {
    if (seq !== previewSeq) return;
    state.preview = {
      ok: false,
      args: [],
      reason: String(err?.message ?? err),
      output_error: '',
      output_exists: false,
      output_missing_dir: '',
      audio_titles: [],
      subtitle_titles: [],
      srt_titles: [],
    };
  }
  updateConfig();
  updateOutputWarning();
  updateTrackTitles();
}

function defaultAudioTitle(index) {
  const hit = (state.preview.audio_titles || []).find((t) => t.index === index);
  return hit ? hit.title : '';
}

function defaultSubtitleTitle(index) {
  const hit = (state.preview.subtitle_titles || []).find((t) => t.index === index);
  return hit ? hit.title : '';
}

function defaultSrtTitle(name) {
  const hit = (state.preview.srt_titles || []).find((t) => t.name === name);
  return hit ? hit.title : '';
}

function updateTrackTitles() {
  if (!state.analysis) return;
  for (const s of state.analysis.streams) {
    if (s.kind === 'audio') {
      const input = document.querySelector(`input[data-key="ttl:a:${s.index}"]`);
      if (input) input.placeholder = defaultAudioTitle(s.index) || s.title || '';
    } else if (s.kind === 'subtitle') {
      const input = document.querySelector(`input[data-key="ttl:s:${s.index}"]`);
      if (input) input.placeholder = defaultSubtitleTitle(s.index) || s.title || '';
    }
  }
  const srts = state.analysis.external_srt || [];
  for (let i = 0; i < srts.length; i++) {
    const input = document.querySelector(`input[data-key="ttl:srt:${i}"]`);
    if (input) input.placeholder = defaultSrtTitle(srts[i]) || input.placeholder;
  }
}

// Both path boxes carry an inline note while they have a problem: the input
// while the typed path is not a media file in the library (checked as you
// type against /api/files), the output while the name does not fit the
// container (a red error) or already exists (an amber warning that Convert
// will overwrite). The Convert button stays disabled until every error is clear.
function updatePathWarning() {
  const issue = state.pathIssue;
  const input = document.querySelector('[data-key="file:path"]');
  if (input) {
    input.classList.toggle('error', !!issue);
    if (issue) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  const el = document.querySelector('[data-warn="path"]');
  if (el) {
    el.hidden = !issue;
    el.textContent = issue ? `⚠ ${issue.message}` : '';
  }
  updateActionState();
}

function updateOutputWarning() {
  const error = state.preview.output_error;
  const exists = !error && state.preview.output_exists;
  const missingDir = !error && !exists ? state.preview.output_missing_dir : '';
  const text = error
    ? `⚠ ${error}`
    : exists ? '⚠ This output file already exists'
      : missingDir ? `⚠ Output directory '${missingDir}' does not exist and will be created`
        : '';
  const warn = exists || !!missingDir;
  const el = document.querySelector('[data-warn="output"]');
  if (el) {
    el.hidden = text.length === 0;
    el.textContent = text;
    el.className = `file-note ${warn ? 'warn' : 'error'}`;
  }
  const input = document.querySelector('[data-key="file:output"]');
  if (input) {
    input.classList.toggle('error', !!error);
    input.classList.toggle('warn', warn);
  }
  updateActionState();
}

// Rejection reasons that belong to no single path box (for example a subtitle
// copy MP4 cannot carry) show next to the Convert button.
function footerError() {
  if (state.writeError) return state.writeError;
  if (!state.analysis || state.pathIssue) return '';
  if (!state.preview.ok && !state.preview.output_error) {
    return state.preview.reason || 'The mapping is not valid';
  }
  return '';
}

function updateActionState() {
  const btn = $('convert');
  if (btn) {
    const blocked = !state.analysis
      || state.writing
      || !!state.pendingPath
      || !!state.pathIssue
      || !state.preview.ok
      || !!state.preview.output_error
      || state.preview.args.length === 0;
    btn.disabled = blocked;
  }
  const el = $('footer-error');
  if (el) {
    const msg = footerError();
    el.hidden = msg.length === 0;
    el.textContent = msg ? `⚠ ${msg}` : '';
  }
  const lookup = document.querySelector('[data-key="title:lookup"]');
  if (lookup) {
    const pathInput = document.querySelector('[data-key="file:path"]');
    const typed = pathInput ? pathInput.value.trim() : '';
    const blocked = !!state.pathIssue || !!state.pendingPath || !typed || typed !== state.current;
    lookup.disabled = state.lookup.loading || blocked;
    if (blocked) {
      let hint = 'Choose an existing media file to look up';
      if (state.pendingPath) hint = 'Loading the file…';
      else if (!state.pathIssue && typed && typed !== state.current) hint = 'Load this file to look it up';
      lookup.setAttribute('title', hint);
    } else {
      lookup.removeAttribute('title');
    }
  }
}

function updateConfig() {
  const ta = $('config-text');
  const text = state.preview.ok ? shellJoin(state.preview.args) : state.preview.reason;
  if (ta.value !== text) ta.value = text;
  if (!state.showConfig) return;
  // Fit the textarea to its wrapped content, capped so a rich command
  // scrolls inside the drawer instead of crowding out the panels.
  const maxH = 320;
  ta.style.height = 'auto';
  const full = ta.scrollHeight;
  ta.style.height = `${Math.min(full + 2, maxH)}px`;
  ta.style.overflowY = full > maxH ? 'auto' : 'hidden';
}

// --- component builders

function roRow(label, value, hint) {
  const shown = value !== undefined && value !== null && String(value).length > 0 ? String(value) : '—';
  return h('div', { class: 'comp' },
    h('span', { class: 'lbl' }, label),
    h('div', { class: 'ro-box', title: hint || undefined }, shown));
}

function compRow(label, control, labelFor) {
  return h('div', { class: 'comp' },
    h('label', { class: 'lbl', for: labelFor || control.id || undefined }, label),
    control);
}

function textField({ key, value, placeholder, oninput }) {
  const el = h('input', {
    id: nextId('fld'),
    type: 'text',
    class: 'field',
    value: value ?? '',
    placeholder: placeholder ?? '',
    dataset: { key },
  });
  el.addEventListener('input', () => oninput(el.value));
  return el;
}

function textAreaField({ key, value, placeholder, oninput }) {
  const el = h('textarea', {
    id: nextId('fld'),
    class: 'field comment-field',
    rows: '3',
    placeholder: placeholder ?? '',
    dataset: { key },
  });
  el.value = value ?? '';
  el.addEventListener('input', () => oninput(el.value));
  return el;
}

function langSelect(key, index, stream) {
  const track = trackOf(index);
  const current = track.language || stream.language || 'und';
  const options = LANGS.includes(current) ? LANGS : [...LANGS, current];
  const sel = h('select', { id: nextId('lng'), class: 'field', dataset: { key } });
  for (const lang of options) sel.append(h('option', { value: lang }, lang));
  sel.value = current;
  sel.addEventListener('change', () => {
    track.language = sel.value;
    schedulePreview();
  });
  return sel;
}

function presetSelect(key, track) {
  const sel = h('select', { id: nextId('cod'), class: 'field', dataset: { key } });
  for (const p of PRESETS) sel.append(h('option', { value: p.value }, p.label));
  sel.value = track.preset || '';
  sel.addEventListener('change', () => {
    track.preset = sel.value;
    schedulePreview();
  });
  return sel;
}

function cycleButton(key, act, onClick, tip) {
  const label = tip || actionTip(act);
  return h('button', {
    type: 'button',
    class: 'cycle',
    dataset: { key, tip: label },
    'aria-label': label,
    onclick: onClick,
  }, actionEmoji(act));
}

// A control with its inline validation note directly underneath it.
function fieldStack(control, note) {
  return h('div', { class: 'field-stack' }, control, note);
}

// A row's three-column cell grid. Both sides are subgrids sharing explicit
// rows, so corresponding components stay aligned across the split even when
// one side grows a validation note.
function cellsRow(leftCols, mid, rightCols) {
  const n = Math.max(leftCols.length, rightCols.length, 1);
  const side = (cols, col) => h('div', {
    class: 'side',
    style: `grid-column: ${col}; grid-row: 1 / span ${n}`,
  }, cols);
  return h('div', { class: 'cells', style: `grid-template-rows: repeat(${n}, auto)` },
    side(leftCols, 1),
    h('div', { class: 'mid', style: `grid-column: 2; grid-row: 1 / span ${n}` }, mid),
    side(rightCols, 3));
}

// The input path box: a regular text field whose attached button opens the
// media-file dropdown (files arrive from /api/files most recently modified
// first). A path that failed to load stays in the box with the same red
// border and inline error note the output path uses.
function inputPathField(shownPath) {
  const issue = state.pathIssue;
  const pathInput = h('input', {
    id: nextId('path'),
    type: 'text',
    class: issue ? 'field error' : 'field',
    value: issue ? issue.path : shownPath,
    placeholder: 'path under media root',
    dataset: { key: 'file:path' },
    'aria-label': 'Input file path',
    'aria-invalid': issue ? 'true' : undefined,
  });
  pathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = pathInput.value.trim();
      if (v) loadFile(v);
    } else if (e.key === 'Escape' && state.pickerOpen) {
      state.pickerOpen = false;
      renderPanels();
    }
  });
  pathInput.addEventListener('input', () => {
    const v = pathInput.value.trim();
    if (v.length === 0 || state.files.includes(v)) {
      state.pathIssue = null;
    } else {
      state.pathIssue = { path: v, message: 'No media file at this path' };
    }
    updatePathWarning();
    updateOutputWarning();
  });
  pathInput.addEventListener('change', () => {
    const v = pathInput.value.trim();
    if (v) loadFile(v);
    else if (state.pickerOpen) {
      state.pickerOpen = false;
      renderPanels();
    }
  });

  const browse = h('button', {
    type: 'button',
    class: 'browse',
    dataset: { key: 'file:browse' },
    'aria-label': 'Choose media file',
    'aria-haspopup': 'listbox',
    'aria-expanded': String(state.pickerOpen),
  }, '▾');
  browse.addEventListener('click', () => {
    state.pickerOpen = !state.pickerOpen;
    renderPanels();
  });

  const field = h('div', { class: 'path-field' }, pathInput, browse);
  if (state.pickerOpen) {
    const menu = h('div', { class: 'file-menu', role: 'listbox', 'aria-label': 'Media files' });
    if (state.files.length === 0) {
      menu.append(h('div', { class: 'file-empty' }, 'no media files'));
    }
    for (let i = 0; i < state.files.length; i++) {
      const name = state.files[i];
      menu.append(h('button', {
        type: 'button',
        class: `file-option${name === state.current ? ' current' : ''}`,
        role: 'option',
        'aria-selected': String(name === state.current),
        dataset: { key: `file:opt:${i}` },
        title: name,
        onclick: () => pickFile(name),
      }, name));
    }
    field.append(menu);
  }
  return { field, input: pathInput };
}

// --- rendering

function renderPanels() {
  const panels = $('panels');
  const active = document.activeElement;
  const activeKey = active && active.dataset ? active.dataset.key : null;
  const a = state.analysis;
  const choice = state.mapping;
  const nodes = [];

  if (state.filesLoading) {
    nodes.push(h('div', { class: 'scanning' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h('span', {}, 'Scanning media…')));
  } else if (!a || !choice) {
    nodes.push(h('p', { class: 'empty' }, 'pick a file — the analysis lands here'));
  } else {
    let zebra = false;
    const rowClass = (action) => {
      let cls = zebra ? 'row alt' : 'row';
      zebra = !zebra;
      if (action) cls += ` act-${action}`;
      return cls;
    };
    const section = (title, rows) => {
      const h2 = h('h2', { id: nextId('sec') }, title);
      return h('section', { class: 'section', 'aria-labelledby': h2.id }, h2, rows);
    };

    // FILE row: the input path with its picker dropdown on the left and the
    // editable output path (whose extension names the container) on the right.
    const shownPath = state.pendingPath ?? state.current ?? '';
    const { field: pathField, input: pathInput } = inputPathField(shownPath);
    const pathWarn = h('div', {
      class: 'file-note error',
      dataset: { warn: 'path' },
      role: 'status',
      hidden: !state.pathIssue,
    }, state.pathIssue ? `⚠ ${state.pathIssue.message}` : '');
    const outInput = h('input', {
      id: nextId('out'),
      type: 'text',
      class: 'field',
      value: choice.output || state.defaultOutput || '',
      placeholder: 'output file name',
      dataset: { key: 'file:output' },
      'aria-label': 'Output file name',
    });
    outInput.addEventListener('input', () => setOutputName(outInput.value));
    const outWarn = h('div', {
      class: 'file-note warn',
      dataset: { warn: 'output' },
      role: 'status',
      hidden: true,
    }, '');
    const fileLeftCols = [
      compRow('Path', fieldStack(pathField, pathWarn), pathInput.id),
    ];
    const fileRightCols = [
      compRow('Path', fieldStack(outInput, outWarn), outInput.id),
    ];
    nodes.push(section('FILE', [
      h('div', { class: rowClass() }, cellsRow(fileLeftCols, null, fileRightCols)),
    ]));

    // Title row: duration across the split, the input's own metadata
    // mirrored left, the editable metadata right.
    const titleLeftCols = [
      roRow('Title', a.input_title),
      roRow('Year', a.input_year),
      roRow('Comment', a.input_comment),
    ];
    const titleRightCols = [
      compRow('Title', textField({
        key: 'meta:title',
        value: choice.title,
        oninput: (v) => {
          choice.title = v;
          state.titleEdited = true;
          schedulePreview();
        },
      })),
      compRow('Year', textField({
        key: 'meta:year',
        value: choice.year,
        oninput: (v) => {
          choice.year = v;
          state.yearEdited = true;
          schedulePreview();
        },
      })),
      compRow('Comment', textAreaField({
        key: 'meta:comment',
        value: choice.comment,
        oninput: (v) => { choice.comment = v; schedulePreview(); },
      })),
    ];
    const titleCls = rowClass();
    const titleRow = h('div', { class: titleCls },
      h('div', { class: 'band' }, clock(a.duration_ms)),
      cellsRow(titleLeftCols, null, titleRightCols));
    const lookupH2 = h('h2', { id: nextId('sec') }, 'TITLE');
    // Lookup only makes sense for an existing loaded file; a bad or
    // still-loading input path disables the button.
    const lookupBlocked = !!state.pathIssue || !!state.pendingPath || !state.current;
    const lookupBtn = h('button', {
      type: 'button',
      class: 'btn ghost small',
      dataset: { key: 'title:lookup' },
      disabled: state.lookup.loading || lookupBlocked,
      title: lookupBlocked ? 'Choose an existing media file to look up' : undefined,
      onclick: lookupTitle,
    }, state.lookup.loading ? 'Looking up…' : 'Look up');
    const lookupBody = lookupPanel();
    const titleSection = h('section', { class: 'section', 'aria-labelledby': lookupH2.id },
      h('div', { class: 'section-head' }, lookupH2, lookupBtn),
      titleRow,
      lookupBody);
    nodes.push(titleSection);

    const videos = a.streams.filter((s) => s.kind === 'video');
    if (videos.length > 0) {
      const rows = videos.map((s) => {
        const track = trackOf(s.index);
        const cls = rowClass(track.action);
        const left = [
          roRow('Title', s.title),
          roRow('Codec', codecLabel(s)),
          roRow('Language', s.language),
        ];
        // The builder strips video metadata, so the target title is blank
        // unless the user types an override; a skipped row hides it entirely.
        const right = track.action === 'skip' ? [] : [
          compRow('Title', textField({
            key: `ttl:v:${s.index}`,
            value: track.track_title,
            placeholder: '',
            oninput: (v) => { track.track_title = v; schedulePreview(); },
          })),
          roRow('Codec', codecLabel(s)),
          roRow('Language', s.language),
        ];
        const btn = cycleButton(`cyc:v:${s.index}`, track.action, () => {
          track.action = nextAction('video', track.action);
          renderPanels();
          schedulePreview(0);
        });
        return h('div', { class: cls },
          h('div', { class: 'band' }, detailText(s)),
          cellsRow(left, btn, right));
      });
      nodes.push(section('VIDEO', rows));
    }

    const audios = a.streams.filter((s) => s.kind === 'audio');
    if (audios.length > 0) {
      const rows = audios.map((s) => {
        const idx = s.index;
        const track = trackOf(idx);
        const act = track.action;
        const cls = rowClass(act);
        const left = [
          roRow('Title', s.title),
          roRow('Codec', codecLabel(s)),
          roRow('Language', s.language),
        ];
        const right = [];
        // Copy opens the metadata edits; Transcode additionally opens the
        // codec picker; Skip hides the right side entirely.
        if (act !== 'skip') {
          right.push(compRow('Title', textField({
            key: `ttl:a:${idx}`,
            value: track.track_title,
            placeholder: defaultAudioTitle(idx) || s.title || '',
            oninput: (v) => { track.track_title = v; schedulePreview(); },
          })));
          if (act === 'transcode') {
            right.push(compRow('Codec', presetSelect(`cod:a:${idx}`, track)));
          } else {
            right.push(roRow('Codec', codecLabel(s)));
          }
          right.push(compRow('Language', langSelect(`lng:a:${idx}`, idx, s)));
        }
        const btn = cycleButton(`cyc:a:${idx}`, act, () => {
          track.action = nextAction('audio', track.action);
          renderPanels();
          schedulePreview(0);
        });
        return h('div', { class: cls },
          h('div', { class: 'band' }, detailText(s)),
          cellsRow(left, btn, right));
      });
      nodes.push(section('AUDIO', rows));
    }

    if (a.chapters.length > 0) {
      const chapterH2 = h('h2', { id: nextId('sec') }, 'CHAPTERS');
      const chapterAct = choice.chapter_action === 'skip' ? 'skip' : 'copy';
      const copyBtn = h('button', {
        type: 'button',
        class: 'btn ghost small',
        dataset: { key: 'chapter:copy-all' },
        onclick: () => {
          for (let i = 0; i < a.chapters.length; i++) chapterOf(i).title = a.chapters[i].title;
          renderPanels();
          schedulePreview(0);
        },
      }, 'Copy Source');
      const defaultBtn = h('button', {
        type: 'button',
        class: 'btn ghost small',
        dataset: { key: 'chapter:default-all' },
        onclick: () => {
          for (let i = 0; i < a.chapters.length; i++) chapterOf(i).title = `Chapter ${i + 1}`;
          renderPanels();
          schedulePreview(0);
        },
      }, 'Use Default');
      const chapterTip = chapterAct === 'copy'
        ? 'Copy — include chapters in the output'
        : 'Skip — leave chapters out of the output';
      const chapterBtn = cycleButton('cyc:chapters', chapterAct, () => {
        choice.chapter_action = chapterAct === 'skip' ? 'copy' : 'skip';
        renderPanels();
        schedulePreview(0);
      }, chapterTip);
      const leftCols = [];
      const rightCols = [];
      for (let i = 0; i < a.chapters.length; i++) {
        const c = a.chapters[i];
        const chapter = chapterOf(i);
        const defaultTitle = `Chapter ${i + 1}`;
        const span = `${clock(c.start_ms)}-${clock(c.end_ms)}`;
        leftCols.push(roRow(span, c.title));
        if (chapterAct !== 'skip') {
          rightCols.push(compRow(span, textField({
            key: `ttl:c:${i}`,
            value: chapter.title,
            placeholder: defaultTitle,
            oninput: (v) => {
              chapter.title = v;
              schedulePreview();
            },
          })));
        }
      }
      const chapterHead = chapterAct === 'skip'
        ? [chapterH2]
        : [chapterH2, copyBtn, defaultBtn];
      nodes.push(h('section', { class: 'section', 'aria-labelledby': chapterH2.id },
        h('div', { class: 'section-head' }, ...chapterHead),
        h('div', { class: rowClass(chapterAct) }, cellsRow(leftCols, chapterBtn, rightCols))));
    }

    const subs = a.streams.filter((s) => s.kind === 'subtitle');
    const srts = a.external_srt || [];
    if (subs.length > 0 || srts.length > 0) {
      const rows = [];
      for (const s of subs) {
        const idx = s.index;
        const track = trackOf(idx);
        const act = track.action;
        const cls = rowClass(act);
        const left = [
          roRow('Title', s.title),
          roRow('Codec', codecLabel(s)),
          roRow('Language', s.language),
        ];
        const right = [];
        if (act !== 'skip') {
          right.push(compRow('Title', textField({
            key: `ttl:s:${idx}`,
            value: track.track_title,
            placeholder: defaultSubtitleTitle(idx) || s.title || '',
            oninput: (v) => { track.track_title = v; schedulePreview(); },
          })));
          // Subtitle Transcode targets SRT for MKV and mov_text for an MP4
          // output path with no choice to make, so the codec stays a read-only
          // box naming it.
          const subTarget = isMp4Output(choice.output) ? 'mov_text' : 'SRT';
          right.push(roRow('Codec', act === 'transcode' ? subTarget : codecLabel(s)));
          right.push(compRow('Language', langSelect(`lng:s:${idx}`, idx, s)));
        }
        const btn = cycleButton(`cyc:s:${idx}`, act, () => {
          track.action = nextAction('subtitle', track.action);
          renderPanels();
          schedulePreview(0);
        });
        rows.push(h('div', { class: cls },
          h('div', { class: 'band' }, detailText(s)),
          cellsRow(left, btn, right)));
      }
      for (let i = 0; i < srts.length; i++) {
        const name = srts[i];
        const skipped = choice.skip_srts.includes(name);
        const act = skipped ? 'skip' : 'copy';
        const cls = rowClass(act);
        const btn = cycleButton(`cyc:srt:${i}`, act, () => toggleSrt(name));
        const srtTitle = defaultSrtTitle(name);
        const right = act !== 'skip' ? [
          compRow('Title', textField({
            key: `ttl:srt:${i}`,
            value: srtChoiceOf(name).title,
            placeholder: srtTitle,
            oninput: (v) => { srtChoiceOf(name).title = v; schedulePreview(); },
          })),
          roRow('Codec', 'SRT'),
          roRow('Language', 'eng'),
        ] : [];
        rows.push(h('div', { class: cls },
          h('div', { class: 'band' }, `File '${name}' · SRT`),
          cellsRow(
            [roRow('Title', srtTitle), roRow('Codec', 'SRT'), roRow('Language', 'eng')],
            btn,
            right)));
      }
      nodes.push(section('SUBTITLES', rows));
    }
  }

  panels.replaceChildren(...nodes);
  updatePathWarning();
  updateOutputWarning();
  if (activeKey) {
    const next = panels.querySelector(`[data-key="${CSS.escape(activeKey)}"]`);
    if (next) next.focus();
  }
}

// --- data loading

function pickFile(name) {
  state.pickerOpen = false;
  if (name === state.current) {
    state.pathIssue = null;
    renderPanels();
    return;
  }
  loadFile(name);
}

async function loadFile(name) {
  const target = String(name ?? '').trim();
  if (!target || target === state.pendingPath) return;
  if (target === state.current && !state.pathIssue) return;
  // A different input file starts a new context; dismiss any prior job
  // output so it cannot be mistaken for this file's conversion.
  dismissJob();
  state.pickerOpen = false;
  state.pathIssue = null;
  state.writeError = '';
  resetLookup();
  state.pendingPath = target;
  setStatus(`analyzing ${target}…`);
  renderPanels();
  try {
    const res = await fetch('/api/analysis', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: target }),
    });
    if (!res.ok) {
      state.pendingPath = null;
      const message = res.status === 404 ? 'No media file at this path' : `Analysis failed (${res.status})`;
      state.pathIssue = { path: target, message };
      setStatus(`analysis of ${target} failed (${res.status})`, true);
      renderPanels();
      return;
    }
    const reply = await res.json();
    state.current = target;
    state.pendingPath = null;
    state.pathIssue = null;
    resetLookup();
    state.titleEdited = false;
    state.yearEdited = false;
    state.analysis = reply.analysis;
    state.mapping = normalizeMapping(reply.default_mapping);
    state.defaultOutput = state.mapping.output || '';
    state.preview = {
      ok: true, args: [], reason: '', output_error: '', output_exists: false,
      output_missing_dir: '',
      audio_titles: reply.audio_titles ?? [],
      subtitle_titles: reply.subtitle_titles ?? [],
      srt_titles: reply.srt_titles ?? [],
    };
    setStatus(target);
    renderPanels();
    await requestPreview();
  } catch (err) {
    state.pendingPath = null;
    state.pathIssue = { path: target, message: String(err?.message ?? err) };
    setStatus(`analysis of ${target} failed: ${err?.message ?? err}`, true);
    renderPanels();
  }
}

function renderLinks(links) {
  const nav = $('top-links');
  if (!nav) return;
  const items = [];
  for (const item of Array.isArray(links) ? links : []) {
    const label = String(item?.label ?? '').trim();
    const url = String(item?.url ?? '').trim();
    if (!label || !/^https?:\/\//.test(url)) continue;
    items.push(h('a', {
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
      h('span', { class: 'link-icon', 'aria-hidden': 'true' }, '🔗'),
      label));
  }
  nav.replaceChildren(...items);
  nav.hidden = items.length === 0;
}

async function loadVersion() {
  try {
    const res = await fetch('/api/version');
    if (!res.ok) return;
    const reply = await res.json();
    const el = $('app-version');
    if (el) el.textContent = reply.version || '';
  } catch {}
}

async function loadLinks() {
  try {
    const res = await fetch('/api/links');
    if (!res.ok) return;
    renderLinks(await res.json());
  } catch {}
}

function wireStaticControls() {
  const showBtn = $('show-config');
  showBtn.addEventListener('click', () => {
    state.showConfig = !state.showConfig;
    $('config-drawer').hidden = !state.showConfig;
    showBtn.textContent = state.showConfig ? 'Hide config' : 'Show config';
    showBtn.setAttribute('aria-expanded', String(state.showConfig));
    updateConfig();
  });
  $('convert').addEventListener('click', startConvert);
  $('job-cancel').addEventListener('click', cancelJob);
  $('job-dismiss').addEventListener('click', dismissJob);
  $('job-delete-sources').addEventListener('click', openDeleteSources);
  $('delete-cancel').addEventListener('click', () => $('delete-dialog').close());
  $('delete-confirm').addEventListener('click', confirmDeleteSources);
  $('delete-dialog').addEventListener('close', () => {
    deleteDialogJob = 0;
    deleteDialogBusy = false;
  });
  window.addEventListener('resize', () => updateConfig());
  // Clicking outside the path field (or Escape) closes the picker dropdown.
  document.addEventListener('click', (e) => {
    if (!state.pickerOpen) return;
    if (e.target instanceof Element && e.target.closest('.path-field')) return;
    state.pickerOpen = false;
    renderPanels();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.pickerOpen) {
      state.pickerOpen = false;
      renderPanels();
    }
  });
}

async function init() {
  wireStaticControls();
  loadVersion();
  loadLinks();
  state.filesLoading = true;
  setStatus('Scanning media…');
  renderPanels();
  try {
    const res = await fetch('/api/files');
    if (!res.ok) throw new Error(`media listing failed (${res.status})`);
    state.files = await res.json();
  } catch (err) {
    state.filesLoading = false;
    setStatus(err?.message ?? String(err), true);
    renderPanels();
    return;
  }
  state.filesLoading = false;
  if (state.files.length === 0) {
    setStatus('no media files');
    renderPanels();
    return;
  }
  loadFile(state.files[0]);
}

init();
