import { videoKey } from './public/lib/video-key.js';

/**
 * Cloudflare Worker for the video discovery site.
 *
 * This deployment is deliberately AI-free on Cloudflare's side: no Workers AI
 * binding, no hosted model calls. The AI in this project is the local one —
 * song_service/ runs the lyric and music models on your own GPU, and the page
 * talks to it directly (see public/config.js).
 *
 * What is left here is only what a static host cannot do for itself:
 *
 *   /api/download,        proxied to the hosted downloader in DOWNLOAD_API.
 *   /download_file/...    Static hosting cannot run yt-dlp, so downloads are
 *                         handled by that separate service (downloader_service/
 *                         in this repo). Proxying them through the Worker keeps
 *                         the page same-origin: no CORS, no config in the page.
 */

// Paths that belong to the download service rather than to assets.
const DOWNLOAD_ROUTES = [
  /^\/api\/download(?:\/[a-z0-9]+)?$/i,
  /^\/download_file\/[a-z0-9]+$/i,
];

// Speech-to-text runs here, on Cloudflare's Whisper, so voice search works from
// a browser whether or not anything is running on the visitor's machine. The
// clip never leaves Cloudflare's edge, and the free neuron allowance covers far
// more than a person can speak in a day.
const TRANSCRIBE_ROUTE = /^\/api\/transcribe$/i;

// Open this in a browser to see whether the download service is configured,
// awake and holding a cookie jar, instead of guessing from a failed download.
const HEALTH_ROUTE = /^\/api\/health$/i;

// The video index, answered from D1 instead of from the 3 MB videos.json the page
// used to download in full before it could show anything.
const SEARCH_ROUTE = /^\/api\/search$/i;

// One click on one video. This is how the library changes without a re-import:
// the count the cards are ordered by goes up, and the pair of query and video is
// kept in learned_preferences.
const CLICK_ROUTE = /^\/api\/click$/i;

// Videos found by the machine's own yt-dlp, handed up to be stored. YouTube is
// the reason this exists: a Worker's address is refused by YouTube, so the
// search that reaches it happens on the user's PC and only the result travels.
const INGEST_ROUTE = /^\/api\/ingest$/i;

// A short code that ties one person's saved search to several devices. There are
// no accounts on this site, and browser storage never leaves its own browser, so
// the code is the one thing that can travel: type it once on another device and
// the same saved search follows.
const SYNC_ROUTE = /^\/api\/sync$/i;

// The music model cannot run here: it needs a GPU that a Worker does not have.
// These paths exist so the page gets a straight answer instead of a 405 from
// the static asset handler, and so an address can be supplied with SONG_API
// when the model is reachable from the internet.
// A Quick Tunnel gets a new name every time it restarts, so the PC publishes the
// current address here and the page asks its own origin for it. Without this,
// every device away from home needed the new address pasted in by hand. Reading
// is public because the address itself is public; writing needs the key the
// launcher holds in build\song_endpoint.key.
const ENDPOINT_ROUTE = /^\/api\/song\/endpoint$/i;

// The pool, as the site and its owner can see it: which machines have joined and
// when each last published. Answers from KV, never proxied to a GPU.
const POOL_ROUTE = /^\/api\/song\/pool$/i;

const SONG_ROUTES = [
  /^\/api\/lyrics$/i,
  /^\/api\/song$/i,
  /^\/api\/song\/[a-z0-9]+$/i,
  /^\/song_file\/[a-z0-9]+$/i,
  /^\/last_song$/i,
];
const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
const MAX_CLIP_BYTES = 8 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (DOWNLOAD_ROUTES.some((route) => route.test(url.pathname))) {
      return download(request, env, url);
    }

    if (TRANSCRIBE_ROUTE.test(url.pathname)) {
      return transcribe(request, env);
    }

    if (HEALTH_ROUTE.test(url.pathname)) {
      return downloaderHealth(env);
    }

    if (SEARCH_ROUTE.test(url.pathname)) {
      try {
        return await cachedSearch(env, request, url, ctx);
      } catch (err) {
        // An uncaught throw here becomes a blank Cloudflare 500 with no clue in
        // it. The reason is worth more than the tidiness - and it goes to the log
        // as well, because a 500 that only travels in the response cannot be
        // diagnosed after the fact (one was seen and not reproducible).
        console.error('[search] unhandled:', (err && (err.stack || err.message)) || err);
        return json({ error: String((err && err.message) || err) }, 500);
      }
    }

    if (CLICK_ROUTE.test(url.pathname)) {
      return recordClick(env, request);
    }

    if (INGEST_ROUTE.test(url.pathname)) {
      return ingestVideos(env, request);
    }

    if (SYNC_ROUTE.test(url.pathname)) {
      const answer = await syncSession(env, request, url);
      // The copy of the page served by the desktop app on the PC is a different
      // origin from this site, and without these headers its reads fail as
      // "Failed to fetch" - which is what Sync looked like: broken. The record is
      // addressed by a code and carries nothing private, so any origin may ask.
      const cors = new Response(answer.body, answer);
      cors.headers.set('Access-Control-Allow-Origin', '*');
      cors.headers.set('Access-Control-Allow-Headers', 'Content-Type');
      cors.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      return cors;
    }

    if (url.pathname === '/api/song/ticket' && (request.method === 'GET' || request.method === 'POST')) {
      // Public on purpose: an install has no way to sign in to Cloudflare, and the ticket
      // is what it holds instead of the key. It expires in ten minutes and authorises
      // only the address announcement below.
      const minted = await mintTicket(String(env.SONG_ENDPOINT_KEY || '').trim());
      if (!minted) return json({ error: 'This Worker has no SONG_ENDPOINT_KEY, so no ticket can be minted.' }, 503);
      return json({ ok: true, ticket: minted.ticket, expires: minted.expires });
    }

    if (ENDPOINT_ROUTE.test(url.pathname)) {
      return songEndpoint(request, env);
    }

    if (POOL_ROUTE.test(url.pathname)) {
      const pool = await readPool(env);
      return json({
        count: pool.length,
        // Passed through from the pool Worker: a register that could not be read
        // is not an empty pool, and the page needs to be able to tell the two
        // apart instead of claiming no GPU has joined.
        degraded: Boolean(lastPoolNote),
        error: lastPoolNote || undefined,
        machines: pool.map((entry) => ({ url: entry.url, seen: entry.seen })),
      });
    }

    // The editor, reached through this site so no answer has to print the account name:
    // a browser follows the redirect itself, and only Kaggle's own session decides
    // whether the editor or its view-only page is what comes back.
    if (url.pathname === '/edit' && (request.method === 'GET' || request.method === 'HEAD')) {
      const auth = kaggleAuth(env);
      if (!auth) return json({ error: 'No Kaggle account is set on this deployment yet.' }, 501);
      return new Response(null, {
        status: 302,
        headers: {
          location: 'https://www.kaggle.com/code/' + auth.handle + '/' + GPU_SLUG + '/edit',
          'cache-control': 'no-store',
        },
      });
    }

    if (url.pathname === '/api/song/probe') {
      return songProbe(url);
    }

    // Rebuild the KV index snapshot on demand, so the owner does not have to wait
    // for a search to notice it is missing. Guarded by the same key the pool uses.
    if (url.pathname === '/api/index/rebuild' && request.method === 'POST') {
      const expected = poolJoinKey(env);
      const given = request.headers.get('x-join-key') || '';
      if (expected && given !== expected) return json({ error: 'Wrong join key.' }, 403);
      // ?full=1 re-sorts by clicks and drops deleted rows; otherwise this appends
      // only what was discovered since the last build.
      try {
        const built = await buildIndexSnapshot(env, { full: url.searchParams.get('full') === '1' });
        if (!built) return json({ error: 'No snapshot could be built: no database, no KV, or too large.' }, 503);
        return json({
          ok: true, count: built.count, bytes: built.bytes, at: built.at,
          added: built.added, incremental: built.incremental,
        });
      } catch (err) {
        return json({ error: 'The snapshot could not be built.', detail: String((err && err.message) || err).slice(0, 200) }, 503);
      }
    }

    // Name a genre for rows that have none, one page at a time. The page can guess a
    // genre from a card's words, but a guess that lives in a browser is not a library
    // genre; this writes it into genre_json so the index leads. Guarded like the
    // rebuild, and bounded so one call cannot run out of the daily write allowance.
    if (url.pathname === '/api/index/genres' && request.method === 'POST') {
      const expected = poolJoinKey(env);
      const given = request.headers.get('x-join-key') || '';
      if (expected && given !== expected) return json({ error: 'Wrong join key.' }, 403);
      if (!env.DB) return json({ error: 'No video index is attached to this Worker.' }, 501);
      const after = Number(url.searchParams.get('after')) || 0;
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      // Rows whose words named nothing were marked with a genre that has no name, so
      // the first pass would not scan them again. That marker is the difference between
      // "never looked" (no genre_json at all) and "looked, found nothing" - and ?redo=1
      // asks for the second kind again, which is what new rules need to be able to reach.
      const redo = url.searchParams.get('redo') === '1';
      const marker = JSON.stringify({ n: null });
      // ?kinds=1 writes the kind (music or content) into rows that were given a genre
      // before kinds existed. Readers trust the stored value, so this is the one place
      // that ever has to know which label belongs to which list.
      if (url.searchParams.get('kinds') === '1') {
        try {
          const answer = await env.DB.prepare(
            'SELECT id, genre_json FROM videos '
            + 'WHERE id > ? AND genre_json IS NOT NULL AND genre_json <> ? '
            + "AND genre_json NOT LIKE '%\"k\":%' " + 'ORDER BY id LIMIT ' + limit
          ).bind(after, marker).all();
          const rows = answer.results || [];
          const statements = [];
          let rewritten = 0;
          for (const row of rows) {
            const parsed = parseGenre(row.genre_json);
            if (!parsed) continue;
            const kind = parsed.k || (CONTENT_LABELS.has(parsed.n) ? 'content' : 'music');
            statements.push(
              env.DB.prepare('UPDATE videos SET genre_json = ? WHERE id = ?')
                .bind(genreJson(Object.assign({}, parsed, { k: kind })), row.id)
            );
            rewritten += 1;
          }
          if (statements.length) await env.DB.batch(statements);
          const next = rows.length ? Number(rows[rows.length - 1].id) : after;
          return json({ ok: true, kinds: true, scanned: rows.length, written: rewritten, next, done: rows.length < limit });
        } catch (err) {
          return json({
            error: 'The kinds could not be written.',
            detail: String((err && err.message) || err).slice(0, 200),
          }, 503);
        }
      }

      // ?count=1 answers how much of the library carries a genre at all, so a rule
      // change can be measured instead of guessed at from a search page.
      if (url.searchParams.get('count') === '1') {
        try {
          const one = await env.DB.prepare(
            'SELECT COUNT(*) AS total, '
            + 'SUM(CASE WHEN genre_json IS NULL THEN 1 ELSE 0 END) AS never_looked, '
            + 'SUM(CASE WHEN genre_json = ? THEN 1 ELSE 0 END) AS looked_blank, '
            + 'SUM(CASE WHEN genre_json IS NOT NULL AND genre_json <> ? THEN 1 ELSE 0 END) AS named '
            + 'FROM videos WHERE ' + videoHostClause()
          ).bind(marker, marker).first();
          const total = Number(one && one.total) || 0;
          const named = Number(one && one.named) || 0;
          return json({
            ok: true, total, named,
            never_looked: Number(one && one.never_looked) || 0,
            looked_blank: Number(one && one.looked_blank) || 0,
            coverage: total ? Number((named / total).toFixed(4)) : 0,
          });
        } catch (err) {
          return json({
            error: 'The genres could not be counted.',
            detail: String((err && err.message) || err).slice(0, 200),
          }, 503);
        }
      }
      try {
        const statement = env.DB.prepare(
          'SELECT id, title, description, tags FROM videos '
          + 'WHERE id > ? AND ' + (redo ? '(genre_json IS NULL OR genre_json = ?)' : 'genre_json IS NULL')
          + ' AND ' + videoHostClause()
          + ' ORDER BY id LIMIT ' + limit
        );
        const answer = redo
          ? await statement.bind(after, marker).all()
          : await statement.bind(after).all();
        const rows = answer.results || [];
        const statements = [];
        let named = 0;
        for (const row of rows) {
          const genre = inferGenreFromText(row.title, row.description, row.tags);
          if (genre) named += 1;
          statements.push(
            env.DB.prepare('UPDATE videos SET genre_json = ? WHERE id = ?')
              .bind(genreJson(genre) || JSON.stringify({ n: null }), row.id)
          );
        }
        if (statements.length) await env.DB.batch(statements);
        const next = rows.length ? Number(rows[rows.length - 1].id) : after;
        return json({
          ok: true, redo, scanned: rows.length, named, unnamed: rows.length - named, next,
          done: rows.length < limit,
        });
      } catch (err) {
        return json({
          error: 'The genres could not be written.',
          detail: String((err && err.message) || err).slice(0, 200),
        }, 503);
      }
    }

    if (url.pathname === '/api/index/snapshot') {
      const doc = await loadIndexSnapshot(env);
      return json({
        present: Boolean(doc),
        rows: doc ? doc.rows.length : 0,
        at: doc ? doc.at : null,
        last_id: doc ? Number(doc.lastId) || null : null,
        built_at: doc ? Number(doc.built) || null : null,
        age_minutes: doc ? Math.round((Date.now() - Number(doc.at || 0)) / 60000) : null,
        stale: doc ? Boolean(doc.stale) : null,
        fresh_after_minutes: SNAPSHOT_FRESH_MS / 60000,
        max_age_minutes: SNAPSHOT_MAX_AGE_MS / 60000,
      });
    }

    if (SONG_ROUTES.some((route) => route.test(url.pathname))) {
      return song(request, env, url);
    }

    if (url.pathname === '/api/gpu/start' || url.pathname === '/api/gpu/status'
        || url.pathname === '/api/gpu/stage' || url.pathname === '/api/gpu/device-key') {
      return startGpu(request, env, url);
    }

    const asset = await env.ASSETS.fetch(request);
    // The page is what reports whether the model is green, so a stored copy of it
    // keeps reporting the previous behaviour - which is how a page that had just
    // been fixed went on saying "ready" in grey for hours. HTML is never stored:
    // not by the browser, not by the edge.
    if ((asset.headers.get('content-type') || '').includes('text/html')) {
      const copy = new Response(asset.body, {
        status: asset.status,
        statusText: asset.statusText,
        headers: asset.headers,
      });
      copy.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      copy.headers.set('CDN-Cache-Control', 'no-store');
      copy.headers.set('Pragma', 'no-cache');
      return copy;
    }
    return asset;
  },
};

// --- starting a GPU on its own ---------------------------------------------
// Kaggle's API can start a notebook run on a free GPU; Colab's cannot be started
// by anything except a person opening it. The kernel pushed here runs this
// project's own boot - clone the repo, run the song service, open a tunnel, join
// the pool - so what appears in the pool is this machine's model, not a stranger's.
const GPU_SLUG = 'song-gpu-pool';
const GPU_COOLDOWN_MS = 30 * 60 * 1000;
// How long a run may sit before it stops counting as a boot. Kaggle queues a
// version and allocates a card when one frees; well past this with no join the
// usual reason is the week's GPU hours, not a slow queue.
const GPU_BOOT_WINDOW_MS = 90 * 60 * 1000;
// Kaggle's words for "no card for you"; the weekly GPU hours are the common one.
const GPU_QUOTA = /quota|exceed|out of gpu|gpu hours|hours? (?:are|is) (?:used|gone|spent)/i;

function kaggleAuth(env) {
  const user = String(env.KAGGLE_USERNAME || '').trim();
  const key = String(env.KAGGLE_KEY || '').trim();
  if (!key) return null;
  // Kaggle now issues access tokens that start with KGAT, and those are bearer
  // tokens; the older username+key pair is basic auth. Sending the new kind as
  // basic was answered with 401 Unauthorized, which read like a wrong key.
  const header = /^KGAT/i.test(key)
    ? 'Bearer ' + key
    : (user ? 'Basic ' + btoa(user + ':' + key) : null);
  if (!header) return null;
  // The username field in kaggle.json can hold a display name (spaces, capitals);
  // the API wants the account handle (lowercase, no separators). Kaggle silently
  // sanitises whatever is in a slug, which turned the returned address into a
  // different one. Nothing here is written down: it all comes from the secret.
  const handle = user.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return { user, key, handle, header };
}

// The kernel is a plain script: a few lines that clone the repo and run the same
// cell the Colab notebook runs, with the join key written in so the card adds
// itself to the pool without anybody pasting an address.
function gpuKernelScript(joinKey, codeDataset, weightsDataset, machineShape, serveMinutes, deviceKey) {
  // The boot exactly as version 16 saved it, which is the version that runs: its
  // pipeline dtype, its warm limit and its lyrics switch are what that run had, and
  // rewriting these lines is a different boot. Only the join key is substituted; a
  // kernel given a different value boots and then gets 403 Forbidden from a join.
  return [
    'import os, runpy, sys',
    '',
    'CODE = None',
    'for _base in (',
    "        '/kaggle/input/song-gpu-code',",
    "        '/kaggle/input/datasets/bob21savage/song-gpu-code'):",
    "    if os.path.isfile(os.path.join(_base, 'public', 'song_gpu_offline.py')):",
    '        CODE = _base',
    '        break',
    'if CODE is None:',
    "    for _root, _dirs, _files in os.walk('/kaggle/input'):",
    "        if 'song_gpu_offline.py' in _files and os.path.basename(_root) == 'public':",
    '            CODE = os.path.dirname(_root)',
    '            break',
    "script = os.path.join(CODE or '', 'public', 'song_gpu_offline.py')",
    "os.environ.setdefault('SONG_CODE', CODE or '')",
    "os.environ['SONG_JOIN_KEY'] = SONG_JOIN_KEY_HERE",
    // How long this run serves before it ends so its Output can be pulled: the boot
    // reads SONG_SERVE_MIN, and a pushed cell is the only place this Worker can set
    // an environment variable for it. Empty means serve until stopped.
    "os.environ['SONG_SERVE_MIN'] = SONG_SERVE_MIN_HERE",
    // The device key the boot hands to the service. A card has no build/device_key, so
    // without this it made its own and refused every browser paired with the PC - the
    // same hand-off the README cell does, here written in by the Worker because a card
    // started from the page never passes through the README. Empty when no browser has
    // published one yet, which the boot reports rather than failing on.
    "os.environ['SONG_DEVICE_KEY'] = SONG_DEVICE_KEY_HERE",
    "os.environ.setdefault('SONG_WARM_LIMIT_MIN', '8')",
    'try:',
    '    import torch as _torch2',
    '    if _torch2.cuda.is_available() and _torch2.cuda.get_device_capability(0)[0] < 8:',
    "        os.environ['ACE_PIPELINE_DTYPE'] = 'float16'",
    "        print('pipeline dtype: float16 (this card has no bfloat16)', flush=True)",
    'except Exception as _exc2:',
    "    print('pipeline dtype: left at its default (' + str(_exc2) + ')', flush=True)",
    '# cpu_offload streams a 7 GB transformer through the CPU one layer at a time, which',
    '# is what turned a warm on a 15 GB T4 into ten minutes of "warming". Only a card',
    '# that cannot hold the model needs it, so it is switched off when the card can.',
    'try:',
    '    import torch as _torch',
    '    if _torch.cuda.is_available() and _torch.cuda.get_device_properties(0).total_memory >= 12 * 1024 ** 3:',
    "        os.environ['ACE_CPU_OFFLOAD'] = '0'",
    "        print('cpu_offload: off (the card holds the model)', flush=True)",
    'except Exception as _exc:',
    "    print('cpu_offload: left at its default (' + str(_exc) + ')', flush=True)",
    "print('offline boot:', script, flush=True)",
    'if not os.path.isfile(script):',
    "    print('the code dataset is not mounted under /kaggle/input', flush=True)",
    "    print('attach bob21savage/song-gpu-code and bob21savage/song-gpu-weights to this kernel', flush=True)",
    '    sys.exit(2)',
    'sys.path.insert(0, CODE)',
    "os.environ.setdefault('SONG_WARM_LYRICS', '0')",
    '',
    "runpy.run_path(script, run_name='__main__')",
    '',
  ].join('\n')
    .split('SONG_JOIN_KEY_HERE').join(JSON.stringify(joinKey || ''))
    .split('SONG_DEVICE_KEY_HERE').join(JSON.stringify(String(deviceKey || '')))
    .split('SONG_SERVE_MIN_HERE').join(JSON.stringify(String(serveMinutes || '')));
}

// The boot as a notebook with one cell, because this kernel's runs are the notebook
// pipeline: the same Python that a script kernel would run, in the form that pipeline
// can read.
function gpuKernelNotebook(joinKey, codeDataset, weightsDataset, machineShape, serveMinutes, deviceKey) {
  const lines = gpuKernelScript(joinKey, codeDataset, weightsDataset, machineShape, serveMinutes, deviceKey).split('\n');
  return JSON.stringify({
    cells: [{
      // nbformat 4.5 wants an id: a save warned "Cell is missing an id field, this
      // will become a hard error in future nbformat versions".
      id: 'boot',
      cell_type: 'code',
      execution_count: null,
      metadata: {},
      outputs: [],
      source: lines.map((line, i) => (i === lines.length - 1 ? line : line + '\n')),
    }],
    metadata: {
      kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
      language_info: { name: 'python' },
      // The API's enableGpu asks; this is what the notebook boots with. A saved
      // version carrying isGpuEnabled: false ran on the CPU, where the 3.5B load fails
      // and the run ends at SystemExit 4 with a T4 named in its accelerator.
      kaggle: {
        ...(machineShape
          ? { accelerator: String(machineShape).replace(/^N/, 'n') }
          : {}),
        isGpuEnabled: true,
        isInternetEnabled: true,
        language: 'python',
        sourceType: 'notebook',
      },
    },
    nbformat: 4,
    nbformat_minor: 5,
  });
}

function runBegan(run) {
  return Date.parse((run && run.lastRunTime) || '') || 0;
}

// A run Kaggle is still holding: queued, or running. An empty state means the
// status call could not be read, and then the clocks are all there is to go on.
function refusedRun(run, failure, lastStart, joined) {
  if (!run) return '';
  const began = runBegan(run);
  const clock = lastStart || began;
  if (!clock) return '';
  // A run that reached the pool got its card. That record is written at the press,
  // so it only counts when it is at least as new as the clock.
  if (joined && joined + 60000 >= clock) return '';
  // A run that began well after the press is someone else's (started on Kaggle
  // itself) and says nothing about this press either way.
  if (lastStart && began && began > lastStart + 5 * 60 * 1000) return '';
  const said = failure || run.failure || '';
  const state = run.state || '';
  if (/complete|success|finish/.test(state)) return '';
  if (/error|fail|cancel/.test(state)) {
    return said || 'the run ended before a GPU was allocated';
  }
  // Accepted, then queued with no card: Kaggle's shape for a week whose hours are
  // gone. A queued version holds nothing, so replacing it costs no card.
  if (state === 'queued' && Date.now() - clock > GPU_BOOT_WINDOW_MS) {
    return said || 'the run stayed queued with no GPU for over '
      + Math.round(GPU_BOOT_WINDOW_MS / 60000) + ' minutes';
  }
  return '';
}

async function kaggleStatus(env, auth) {
  const run = { lastRunTime: null, state: '', failure: '' };
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/list?user='
      + encodeURIComponent(auth.handle), { headers: { authorization: auth.header } });
    if (answer.ok) {
      const body = await answer.json();
      const mine = Array.isArray(body) ? body.find((k) => String(k.ref || '').endsWith('/' + GPU_SLUG)) : null;
      run.lastRunTime = (mine && mine.lastRunTime) || null;
    }
  } catch (err) {}
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/status?userName='
      + encodeURIComponent(auth.handle) + '&kernelSlug=' + GPU_SLUG,
      { headers: { authorization: auth.header } });
    if (answer.ok) {
      const body = await answer.json();
      run.state = String((body && body.status) || '').toLowerCase();
      run.failure = String((body && body.failureMessage) || '').trim().slice(0, 300);
    }
  } catch (err) {}
  return run;
}
async function kaggleFailureLine(auth, run) {
  if (!run || !/error|fail|cancel/.test(run.state || '')) return '';
  if (run.failure) return run.failure;
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/output?userName='
      + encodeURIComponent(auth.handle) + '&kernelSlug=' + GPU_SLUG,
      { headers: { authorization: auth.header } });
    if (!answer.ok) return '';
    const body = await answer.json();
    const log = String((body && body.log) || '');
    const line = log.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      .filter((l) => GPU_QUOTA.test(l) || /^error|exceeded|refused/i.test(l)).pop();
    return (line || '').slice(0, 300);
  } catch (err) {
    return '';
  }
}
// Kaggle's own weekly GPU hours, so a refusal can be read next to what is actually
// reserved: "/api/v1/kernels/quota" answers timeUsed and timeReserved, and a reserved
// time of zero means no session is holding a card - which is how a refused press that
// claims two sessions is told apart from a machine that is really running.
// A cell is compared after its line endings are made the same: Kaggle stores LF and
// the checked-in copy is CRLF, and comparing them raw reported a match as a mismatch.
function sameCell(left, right) {
  const tidy = (value) => String(value || '').replace(/\r\n/g, '\n').trim();
  return tidy(left) === tidy(right);
}

// What a run actually reads from a notebook: its cell, and the metadata beside it. The
// editor saved this kernel once with isGpuEnabled: false and its own old cell, so a
// comparison of cells alone called a document that boots on the CPU a match.
function notebookFacts(notebook) {
  const cells = (notebook && notebook.cells) || [];
  const first = cells[0] || {};
  const cell = String(Array.isArray(first.source) ? first.source.join('') : (first.source || ''));
  const metadata = (notebook && notebook.metadata) || {};
  const kaggle = metadata.kaggle || {};
  return {
    cell,
    chars: cell.length,
    gpuOn: kaggle.isGpuEnabled === true,
    accelerator: String(kaggle.accelerator || ''),
    sourceType: String(kaggle.sourceType || ''),
    hasKernelspec: Boolean(metadata.kernelspec && metadata.kernelspec.name),
    sources: Array.isArray(kaggle.dataSources) ? kaggle.dataSources.length : 0,
  };
}

async function kaggleQuota(auth) {
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/quota',
      { headers: { authorization: auth.header, accept: 'application/json' } });
    if (!answer.ok) return null;
    const body = await answer.json();
    const gpu = body && body.gpuQuota;
    if (!gpu) return null;
    const hours = (value) => Math.round(Number((value && value.seconds) || 0) / 360) / 10;
    return {
      usedHours: hours(gpu.timeUsed),
      reservedHours: hours(gpu.timeReserved),
      allowedHours: hours(gpu.totalTimeAllowed),
      refreshAt: body.quotaRefreshTime || null,
    };
  } catch (err) {
    return null;
  }
}
// The body a push sends. The one field that decides what Kaggle does with it is
// kernelExecutionType: SAVE_AND_RUN_ALL creates the version and boots it, while
// QUICK_SAVE writes the version and queues nothing - which is how the editor's copy
// is brought up to the current boot without spending a run.
function kernelBody(auth, env, mode, force, serveMinutes, deviceKey) {
  // Empty by default: a pinned shape waits for that shape and the run sits in QUEUED.
  const shape = String(env.KAGGLE_MACHINE_SHAPE || '').trim();
  const body = {
    slug: auth.handle + '/' + GPU_SLUG,
    newTitle: 'song gpu pool',
    // The editor is a notebook editor: it saved this script as a .ipynb and Kaggle
    // then failed the run with "Notebook does not appear to be JSON". The kernel is
    // a notebook with the boot as its one cell, so the editor and a batch run read
    // the same file and neither has to parse a script as JSON.
    // A notebook, because this kernel was created as one: its runs convert the text
    // with jupyter-nbconvert, so Python text in the body is the NotJSONError that
    // ended a run at 8.6s. A notebook document whose one cell is that same boot is
    // what that pipeline can run - and isGpuEnabled is what gives it a card, without
    // which v18 was a notebook that booted on the CPU and ran nothing.
    text: gpuKernelNotebook(
      // The key the pool endpoints verify; a kernel given a different value boots fine
      // and then gets 403 Forbidden from every join.
      poolJoinKey(env),
      String(env.KAGGLE_CODE_DATASET || (auth.handle + '/song-gpu-code')).trim(),
      String(env.KAGGLE_WEIGHTS_DATASET || (auth.handle + '/song-gpu-weights')).trim(),
      shape,
      serveMinutes,
      deviceKey,
    ),
    language: 'python',
    kernelType: 'notebook',
    // Save & Run All: the version is created and Kaggle boots it, so the machine
    // starts the service and joins the pool on its own - no editor, no cell to run.
    // What Kaggle then does with the request is its own queue, and this account has
    // watched that queue sit for a day.
    // Save & Run All starts a session; Quick Save writes the next version and queues
    // nothing, which is what a press can do while this kernel already has a run queued.
    // Kaggle's own SDK documents this one scheduling field: "Sets the execution
    // priority of this kernel session request when queued, lower is better (10 will get
    // run before 100). Only allowed for certain clients." It is sent only on a forced
    // press, so a normal press speaks to Kaggle exactly as before.
    ...(force ? { priority: 10 } : {}),
    isPrivate: true,
    enableGpu: true,
    // No shape unless KAGGLE_MACHINE_SHAPE names one. Pinning a shape queues the run
    // behind that shape alone: this notebook held in QUEUED with a T4 pin came back
    // RUNNING at once without it, so let Kaggle hand over whichever free card it has.
    ...(shape ? { machineShape: shape } : {}),
    enableInternet: true,
    // The datasets are what make an offline run possible at all.
    datasetDataSources: [
      String(env.KAGGLE_CODE_DATASET || (auth.handle + '/song-gpu-code')).trim(),
      String(env.KAGGLE_WEIGHTS_DATASET || (auth.handle + '/song-gpu-weights')).trim(),
    ],
    competitionDataSources: [],
    // Left empty on purpose. Pointing this at the kernel's own slug looked like the way
    // to mount the previous Output, but Kaggle answers invalidKernelSources for a
    // kernel that sources itself and silently drops it - kernels/pull then shows
    // kernelDataSources: [] - so the weights cannot come from here. They come from the
    // song-gpu-weights dataset that has to exist beside song-gpu-code; without it every
    // start downloads ~10 GB from Hugging Face first.
    kernelDataSources: [],
    categoryIds: [],
  };
  body.kernelExecutionType = mode;
  return body;
}

// One push to Kaggle, read the way Kaggle answers one: HTTP 200 is not a started
// run, and a refusal arrives in the body with errorNullable set and versionNumber 0.
async function pushKernel(auth, body) {
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth.header },
      body: JSON.stringify(body),
    });
    const said = (await answer.text()).slice(0, 400);
    let refusal = '';
    try {
      const read = JSON.parse(said);
      refusal = String((read && (read.error || read.errorNullable || read.failureMessage)) || '').trim();
    } catch (err) {}
    return { ok: Boolean(answer.ok) && !refusal, said, refusal, reached: true };
  } catch (err) {
    return { ok: false, said: String((err && err.message) || err), refusal: '', reached: false };
  }
}

async function startGpu(request, env, url) {
  const auth = kaggleAuth(env);
  // These two timestamps used to live in this Worker's STATS KV, whose daily write
  // allowance runs out - and once it did, the cooldown and the boot-window clock were
  // gone for the rest of the day, which is what made the announce answer 500, Start
  // Kaggle answer error 1101, and the boot guard stick. They now go to the pool
  // Worker's store: a different namespace that kept answering the whole time. STATS
  // stays as the fallback for a deployment with no pool binding, and for a value
  // written before this change.
  const remember = async (key, value) => {
    try {
      const answer = await poolRequest(env, '/state/' + encodeURIComponent(key), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-join-key': poolJoinKey(env),
        },
        body: JSON.stringify({ value: String(value) }),
      });
      if (answer.ok) return true;
    } catch (err) {}
    try {
      await env.STATS.put(key, value);
      return true;
    } catch (err) {
      return false;
    }
  };
  const recall = async (key) => {
    try {
      const answer = await poolRequest(env, '/state/' + encodeURIComponent(key));
      if (answer.ok) {
        const body = await answer.json();
        if (body && body.value) return String(body.value);
      }
    } catch (err) {}
    try {
      return await env.STATS.get(key);
    } catch (err) {
      return null;
    }
  };
  // The key a card started from this page has to use, so a browser paired with the PC
  // is accepted there too. It is published by the browser (that is the only place it
  // exists) and written into every cell pushed from here; empty until one has, which
  // the boot reports as a card that will refuse a paired browser.
  const cellDeviceKey = async () => String((await recall('gpu:device_key')) || '');
  // The last run as Kaggle sees it, plus this deployment's own record of the press.
  // A press whose run never got a card is refunded here: the stored start is
  // cleared, so neither the thirty-minute cooldown nor the ninety-minute boot
  // window is spent waiting on a GPU that is not coming.
  const readRun = async () => {
    const lastStart = Number(await recall('gpu:started_at') || 0);
    const joined = Number(await recall('gpu:joined_at') || 0);
    const run = auth ? await kaggleStatus(env, auth) : null;
    const failure = auth && run ? await kaggleFailureLine(auth, run) : '';
    const refused = refusedRun(run, failure, lastStart, joined);
    if (refused && lastStart) await remember('gpu:started_at', '0');
    return { lastStart: refused ? 0 : lastStart, joined, run, failure, refused };
  };
  const state = async () => {
    const seen = await readRun();
    const body = {
      lastStart: seen.lastStart,
      // The resolved reason, so a caller reads one field whether Kaggle put it in
      // the status answer or only in the run's log.
      status: seen.run ? Object.assign({}, seen.run, { failure: seen.failure || seen.run.failure }) : null,
      configured: Boolean(auth),
      refused: Boolean(seen.refused),
      // The weekly hours Kaggle reports, next to the sessions it counts.
      quota: auth ? await kaggleQuota(auth) : null,
    };
    if (seen.refused) body.error = seen.refused;
    return body;
  };

  if (request.method === 'OPTIONS') return new Response('', { status: 204 });
  if (url.pathname === '/api/gpu/status') {
    try { return json(await state()); } catch (err) { return json({ error: String((err && (err.stack || err.message)) || err).slice(0, 400) }, 500); }
  }
  // The boot posts each stage of its launch here, keyed with the pool's join key: Kaggle
  // writes a session's output only when it ends, and the console is gone the moment the
  // tab closes, so this is the only copy of the progress while it is happening. The boot
  // appends the same record to boot.jsonl in its Output, so a pull and a page agree.
  if (url.pathname === '/api/gpu/stage') {
    try {
      if (request.method === 'GET') {
        const seen = await recall('gpu:stage');
        let stage = null;
        try { stage = seen ? JSON.parse(seen) : null; } catch (err) { stage = null; }
        return json({ stage });
      }
      if (request.method !== 'POST') return json({ error: 'POST or GET only' }, 405);
      if (String(request.headers.get('x-join-key') || '') !== poolJoinKey(env)) {
        return json({ error: 'wrong join key' }, 403);
      }
      const said = (await request.text()).slice(0, 2000);
      let record = null;
      try { record = JSON.parse(said); } catch (err) { record = null; }
      if (!record || !record.stage) return json({ error: 'no stage in the body' }, 400);
      const stored = await remember('gpu:stage', JSON.stringify(record));
      return json({ ok: stored, stage: record });
    } catch (err) {
      return json({ error: String((err && (err.stack || err.message)) || err).slice(0, 400) }, 500);
    }
  }
  // The browser's device key, so the cell this Worker pushes carries it: a card started
  // from the page has no build/device_key, and the one it invents is unreadable from
  // outside itself, so a paired browser was refused every song that card served.
  if (url.pathname === '/api/gpu/device-key') {
    try {
      if (request.method === 'GET') {
        const kept = await cellDeviceKey();
        // The key itself is handed only to a caller holding the join key, which is how a
        // notebook that was never given one adopts it: Kaggle is told by the cell, Colab
        // asks here. A browser or a stranger gets the boolean and nothing else.
        const asked = String(request.headers.get('x-join-key') || '');
        if (kept && asked && asked === poolJoinKey(env)) return json({ key: kept });
        return json({ stored: Boolean(kept) });
      }
      if (request.method !== 'POST') return json({ error: 'POST or GET only' }, 405);
      // Two callers may publish it, and only these: this site's own page, and a machine
      // holding the join key - which is the machine that owns the key, since a browser
      // keeps whatever it was paired with once and can be carrying a stale one. The
      // header has to match the body either way, so a guessed key writes nothing.
      const fromSite = String(request.headers.get('origin') || '') === url.origin;
      const joined = String(request.headers.get('x-join-key') || '');
      const fromOwner = Boolean(joined) && joined === poolJoinKey(env);
      if (!fromSite && !fromOwner) {
        return json({ error: 'publish the key from the site, or with the join key' }, 403);
      }
      let body = null;
      try { body = await request.json(); } catch (err) { body = null; }
      const key = String((body && body.key) || '').trim();
      if (!/^[0-9a-f]{32}$/i.test(key)) return json({ error: 'that is not a device key' }, 400);
      if (String(request.headers.get('x-device-key') || '').trim() !== key) {
        return json({ error: 'the header and the key do not match' }, 403);
      }
      return json({ ok: await remember('gpu:device_key', key) });
    } catch (err) {
      return json({ error: String((err && (err.stack || err.message)) || err).slice(0, 400) }, 500);
    }
  }

  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);

  if (!auth || !auth.user) {
    return json({
      configured: false,
      error: 'No Kaggle account is set on this deployment yet, so this site cannot start a GPU. '
        + 'Run tools\\set_kaggle.ps1 with your Kaggle API token, then deploy again.',
    }, 501);
  }

  // A queued run already counts against the two sessions Kaggle allows, so this press
  // writes the next version instead of queueing a second request behind it. The version
  // carries the boot version 16 ran, and it starts when a card frees.
  // The version Kaggle lists is read back first. When its cell already is the boot
  // version 16 ran, nothing is pushed: a push writes another version, and that version
  // queues behind the one already waiting. The listed version is what a start means.
  // A live lease means a card is already serving: answer with it and push nothing, so a
  // press cannot spend the account's second GPU session on a duplicate. The boot renews
  // the lease on the 120-second re-post it already sends, so it lapses by itself when
  // that card stops answering, and the next press starts a fresh one.
  const heldLease = await recall('gpu:lease');
  let lease = null;
  try { lease = JSON.parse(String(heldLease || 'null')); } catch (err) { lease = null; }
  // Live means "not expired", not "has a URL": a boot claims the lease before it copies
  // the repo, and its address only exists once the tunnel is up and the 120-second
  // re-post has filled it in. Between those two moments the card is real and loading, so
  // a press must not push a second run just because the lease has no address yet.
  if (lease && Number(lease.expires) > Date.now()) {
    const liveUrl = String(lease.url || '');
    return json(Object.assign(
      { configured: true, started: false, already: true },
      liveUrl ? { url: liveUrl } : {},
      {
        note: liveUrl
          ? 'A card is already serving this pool (' + liveUrl + '), so nothing was pushed.'
          : 'A card is already booting this pool (lease ' + String(lease.id || 'held')
            + ', url not up yet), so nothing was pushed.',
      },
    ));
  }

  // A press can name the serve window: ?serve=15 makes that run end after fifteen
  // minutes and upload its Output, which a pull then gets. Without one it serves until
  // stopped - the lease, not a timer, is what keeps a duplicate from starting. ?serve=8
  // is the diagnostic form: earn a log and give the card straight back.
  const wantedServe = String(url.searchParams.get('serve') || '').trim();
  const serveMinutes = /^\d+(\.\d+)?$/.test(wantedServe) && Number(wantedServe) > 0
    ? wantedServe
    : String(env.KAGGLE_SERVE_MIN || '').trim();
  const listedShape = String(env.KAGGLE_MACHINE_SHAPE || 'NvidiaTeslaT4').trim();
  const carriedKey = await cellDeviceKey();
  const listedScript = gpuKernelScript(
    poolJoinKey(env),
    String(env.KAGGLE_CODE_DATASET || (auth.handle + '/song-gpu-code')).trim(),
    String(env.KAGGLE_WEIGHTS_DATASET || (auth.handle + '/song-gpu-weights')).trim(),
    listedShape,
    serveMinutes,
    carriedKey,
  );
  let listed = null;
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/pull?userName='
      + encodeURIComponent(auth.handle) + '&kernelSlug=' + GPU_SLUG,
      { headers: { authorization: auth.header } });
    if (answer.ok) {
      const read = await answer.json();
      const notebook = JSON.parse(String((read.blob && read.blob.source) || ''));
      const facts = notebookFacts(notebook);
      listed = {
        chars: facts.chars,
        sameAsVersion16: sameCell(facts.cell, listedScript),
        gpuOn: facts.gpuOn,
        accelerator: facts.accelerator,
        hasKernelspec: facts.hasKernelspec,
        sources: facts.sources,
      };
    }
  } catch (err) {}
  // Reusing the listed version is for a run Kaggle is already holding: queued, or
  // running. With nothing held there is no run to wait on, and reusing it forever meant
  // the press could never start the boot - so the push below is what a press does then.
  const held = await readRun();
  // The editor's interactive session is the only place this notebook's boot has ever
  // executed: version 16 ran from the edit area, while every batch push sat in Kaggle's
  // queue with an empty log. So a press answers with that route, and the batch push is
  // what ?batch=1 (or ?force=1) asks for instead of the other way round.
  const batch = url.searchParams.get('force') === '1' || url.searchParams.get('batch') === '1';
  if (!batch) {
    // The editor opens the saved copy, never this template: a version an editor saved
    // with an older cell is the one it would run. So a copy that is not this boot is
    // written first with Quick Save, which creates the version and queues no session,
    // and the editor then opens the boot the runs are started from.
    const ready = Boolean(listed && listed.sameAsVersion16 && listed.gpuOn && listed.hasKernelspec);
    let refreshed = false;
    let version = null;
    let said = '';
    if (!ready) {
      const attempt = await pushKernel(auth, kernelBody(auth, env, 'QUICK_SAVE', false, serveMinutes, carriedKey));
      said = attempt.said;
      if (!attempt.ok) {
        return json({
          configured: true,
          started: false,
          route: 'editor',
          editor: '/edit',
          refreshed: false,
          error: 'Kaggle refused the save the editor copy needs: ' + (attempt.refusal || attempt.said),
          said: attempt.said,
          quota: await kaggleQuota(auth),
          stored: listed,
        }, attempt.refusal ? 429 : 502);
      }
      refreshed = true;
      try {
        version = Number(JSON.parse(said || '{}').versionNumber) || null;
      } catch (err) {}
    }
    return json({
      configured: true,
      started: false,
      route: 'editor',
      editor: '/edit',
      refreshed,
      version,
      status: held.run,
      quota: await kaggleQuota(auth),
      stored: listed,
      note: ready
        ? 'The saved copy is this boot, so the editor opens it as it is: open the editor, set '
          + 'Session options to GPU T4 x2, and press Run All. That session is Kaggle\'s interactive '
          + 'allowance, separate from the batch sessions the queue is using.'
        : 'The saved copy was not this boot, so version ' + (version || '?') + ' was written with '
          + 'Quick Save: no session was queued, and the editor now opens the same boot the runs '
          + 'start from. Open the editor and press Run All.',
      said,
    });
  }
  const heldState = String((held.run && held.run.state) || '').trim();
  // ?force=1 pushes anyway: a queued run that never gets a card is exactly when
  // another version has to be tried, and the reuse below would otherwise refuse.
  const force = url.searchParams.get('force') === '1';
  // The reuse is for a document that is ready to run and a run Kaggle already holds.
  // A stored notebook whose metadata turns the GPU off, or that lost its cell, is not
  // ready however busy the queue is: that one is pushed again, which is the only way
  // the pushed version gets corrected.
  const intact = Boolean(listed && listed.sameAsVersion16 && listed.gpuOn && listed.hasKernelspec);
  const busy = !force && intact && (heldState === 'queued' || heldState === 'running');
  if (busy) {
    return json({
      configured: true,
      started: false,
      reused: true,
      status: held.run,
      quota: await kaggleQuota(auth),
      stored: listed,
      note: 'Kaggle is already holding a run of this kernel (state: ' + heldState + '), and the '
        + 'stored notebook is the version-16 boot with its GPU, so this press wrote nothing and '
        + 'queued nothing: a second request would only wait behind the first.',
    });
  }
  // One shape name, used twice: the API field and the notebook's own metadata, so a
  // run cannot ask for one card and then boot the notebook without it. Unset means no
  // pin at all, which is the form that starts instead of waiting in the queue.
  const shape = String(env.KAGGLE_MACHINE_SHAPE || '').trim();
  const body = kernelBody(auth, env, 'SAVE_AND_RUN_ALL', force, serveMinutes, carriedKey);

  const intended = gpuKernelScript(
    poolJoinKey(env),
    String(env.KAGGLE_CODE_DATASET || (auth.handle + '/song-gpu-code')).trim(),
    String(env.KAGGLE_WEIGHTS_DATASET || (auth.handle + '/song-gpu-weights')).trim(),
    shape,
    serveMinutes,
    carriedKey,
  );
  let pushed = null;
  let said = '';
  const attempt = await pushKernel(auth, body);
  said = attempt.said;
  pushed = attempt.ok;
  if (!attempt.ok) {
    if (!attempt.reached) {
      return json({ configured: true, started: false, error: 'Could not reach Kaggle: ' + attempt.said }, 502);
    }
    return json({
      configured: true,
      started: false,
      error: 'Kaggle refused the run: ' + (attempt.refusal || attempt.said),
      said: attempt.said,
    }, attempt.refusal ? 429 : 502);
  }

  // What Kaggle actually stored for the version just written: the pull is the copy a run
  // reads, and it carries the metadata beside the cell, so both are read back here.
  let version = null;
  try {
    const saved = JSON.parse(said || '{}');
    version = Number(saved.versionNumber) || null;
  } catch (err) {}
  let stored = null;
  try {
    const answer = await fetch('https://www.kaggle.com/api/v1/kernels/pull?userName='
      + encodeURIComponent(auth.handle) + '&kernelSlug=' + GPU_SLUG,
      { headers: { authorization: auth.header } });
    if (answer.ok) {
      const read = await answer.json();
      const facts = notebookFacts(JSON.parse(String((read.blob && read.blob.source) || '')));
      stored = {
        chars: facts.chars,
        sameAsVersion16: sameCell(facts.cell, intended),
        gpuOn: facts.gpuOn,
        accelerator: facts.accelerator,
        hasKernelspec: facts.hasKernelspec,
        sources: facts.sources,
      };
    }
  } catch (err) {}
  const editor = '/edit';
  return json({
    configured: true,
    started: true,
    version,
    stored,
    editor,
    run: 'https://www.kaggle.com/code/' + auth.handle + '/' + GPU_SLUG,
    note: 'Kaggle accepted the run and wrote version ' + (version || '?') + '. It boots the '
      + 'notebook on its own and the machine joins the pool when it does; Kaggle decides when '
      + 'a card is free. stored is that version read back: the cell compared with the '
      + 'version-16 boot, and the GPU metadata a run reads.',
    said,
  });
}


// --- the GPU pool ------------------------------------------------------------
// Every machine that installs the agent publishes its own tunnel address here.
// The KV entry is a list, not one string: with several GPUs online a model call
// goes to a machine chosen at random and the next one is tried when it does not
// answer, so the site keeps working whichever PC is awake.
const POOL_KEY = 'song_pool';
const POOL_LIMIT = 8;                                  // machines kept
const POOL_TTL_MS = 7 * 24 * 60 * 60 * 1000;           // forgotten after a week

// Which list the last /pool answer came from, reported by /api/song/pool: with two
// stores and one page, guessing which one was read wasted an afternoon.
let lastPoolSource = 'none';
// Why the pool list may be short: the register answered but could not be read, or
// the pool base did not answer at all. /api/song/pool reports it.
let lastPoolNote = '';

// The one way to reach the pool's Worker. Cloudflare refuses a Worker's fetch to
// another Worker on the same zone (error 1042), and both live on
// *.bpiersing.workers.dev, so the service binding is what works; the address stays as
// the fallback for a deployment that has no binding.
async function poolRequest(env, path, init) {
  const options = Object.assign({ headers: { accept: 'application/json' } }, init || {});
  if (env.POOL && typeof env.POOL.fetch === 'function') {
    return env.POOL.fetch('https://pool' + path, options);
  }
  const base = String(env.POOL_API || '').trim().replace(/\/+$/, '').replace(/\/pool$/, '');
  if (!base) throw new Error('no pool binding and no pool address');
  return fetch(base + path, options);
}

async function readPool(env) {
  // A separate pool base wins when it is configured. That Worker holds only the
  // list, so it survives a redeploy of the site and can be run by whoever owns the
  // cards. An unreachable pool base falls through to this Worker's own KV, so one
  // broken address cannot take the site's models offline.
  // A base that already names the route (…/pool) is used as written: appending
  // another /pool asked the pool Worker for /pool/pool and got a 404, which read as
  // "the pool is unreachable" and quietly hid every machine it held.
  const remote = String(env.POOL_API || '').trim().replace(/\/+$/, '').replace(/\/pool$/, '');
  let baseList = null;   // null: the pool base did not answer at all
  let remoteNote = '';   // why it did not answer, when it did not
  let baseNote = '';     // the pool base answered, but could not read its register
  lastPoolNote = '';
  if (remote || (env.POOL && typeof env.POOL.fetch === 'function')) {
    try {
      const answer = await poolRequest(env, '/pool');
      if (!answer.ok) remoteNote = 'status ' + answer.status + ' at ' + answer.url
        + ' body ' + (await answer.text()).slice(0, 160);
      if (answer.ok) {
        const info = await answer.json();
        // The pool Worker says so itself when its register could not be read.
        if (info.degraded) baseNote = String(info.error || 'the pool register could not be read');
        baseList = (info.machines || [])
          .map((machine) => ({
            url: String(machine.url || '').replace(/\/+$/, ''),
            seen: machine.seen || Date.now(),
            joined: machine.joined || machine.seen || Date.now(),
          }))
          .filter((machine) => machine.url);
      }
    } catch (err) {
      remoteNote = 'error: ' + ((err && err.message) || err);
    }
  }
  // An empty answer is the pool base saying "nobody is online", and that is the
  // truth: falling through to this Worker's own KV here resurrected a tunnel the
  // pool had just pruned, and the site kept routing to it.
  // An empty answer means nobody is online - unless the register could not be read,
  // in which case the KV copy below may still hold a card that is serving.
  if (baseList && !baseList.length && !baseNote) { lastPoolSource = 'pool-empty'; return []; }
  if (baseNote) lastPoolNote = baseNote;
  // A pool base that does not answer at all is the same problem from the page's
  // point of view: the list is short for a reason worth showing.
  else if (remoteNote) lastPoolNote = remoteNote;
  if (!env.STATS) {
    lastPoolSource = baseList ? 'pool' : 'none';
    return baseList ? livePool(baseList) : [];
  }
  let entries = [];
  try {
    const raw = await env.STATS.get(POOL_KEY);
    entries = raw ? JSON.parse(raw) : [];
  } catch (err) {
    entries = [];
  }
  const cutoff = Date.now() - POOL_TTL_MS;
  const pool = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && typeof entry.url === 'string' && (entry.seen || 0) > cutoff);
  // The single address older pages still read.
  const legacy = await env.STATS.get('song_api');
  if (legacy && !pool.some((entry) => entry.url === legacy)) {
    pool.push({ url: legacy, seen: Date.now(), legacy: true });
  }
  // Two lists hold machines: the pool base, which every boot and notebook joins,
  // and this Worker's own KV, which older pages and the PC's service publish to.
  // Reading only one of them hid a card that had joined the other - a Colab T4 in
  // the pool base never reached the page while the Kaggle machine sat in KV. Both
  // are now offered when both answer; the pool base still wins when it says empty.
  const merged = baseList
    ? baseList.concat(pool.filter((entry) => !baseList.some((known) => known.url === entry.url)))
    : pool;
  // The card that joined last is the one this site connects to: starting a new GPU is a
  // request to use it, not to share the work with the one left running overnight. Only a
  // real join time counts - an address that merely re-published itself to this Worker's KV
  // (every couple of minutes, by design) used to outrank the pool and put a dead tunnel
  // first, which is what made both cards look offline.
  merged.sort((a, b) => Number(b.joined || 0) - Number(a.joined || 0));
  lastPoolSource = baseList ? 'pool+kv' : (remote ? 'kv-fallback ' + remote + ' ' + remoteNote : 'kv');
  const live = await livePool(merged);
  // The register is pruned, not just filtered: an address that did not answer stayed in
  // this Worker's KV for seven days and was listed as a GPU on every page load, so the
  // header counted machines that were gone. Removing it here is what makes the count
  // and the list the same thing.
  if (env.STATS) {
    const keep = pool.filter((entry) => live.some((item) => item.url === entry.url));
    if (keep.length !== pool.length) await writePool(env, keep);
  }
  return live;
}

// --- which of those addresses answers ----------------------------------------
// A Quick Tunnel name dies with the session that made it, but its entry stays in
// the list for seven days. The header counted those dead machines as GPUs, and a
// render picked one of them at random, so every so often a song failed and had to
// be retried. Each list is probed before it is handed out, and the answer is kept
// for POOL_PROBE_MS so a page that asks twice does not probe twice.
const POOL_PROBE_MS = 15000;
let poolProbeCache = { at: 0, key: '', live: [] };

// One probe, and what it means: alive, gone (nothing answered), or broken (it answered
// and said its warm failed - a definite no rather than a blip).
async function poolVerdict(address, timeoutMs = 6000) {
  try {
    const reply = await fetch(String(address).replace(/\/+$/, '') + '/health', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!reply.ok) return 'gone';
    let body = null;
    try { body = await reply.json(); } catch (err) {}
    // Reachable but unable to render: a machine whose warm ended in warm_failed
    // answers /health forever and never loads, so it must not be handed a song.
    return (body && body.warm_failed) ? 'broken' : 'alive';
  } catch (err) {
    return 'gone';
  }
}

// A card that misses one /health probe is not gone: a tunnel hiccups for a second and
// the page would jump to another machine, or back to this PC, on that alone. So one
// quick retry, and then a second consecutive bad poll, before it leaves the list. A
// machine that says its warm failed leaves at once, because that is an answer.
const poolStrikes = new Map();
const POOL_STRIKE_MS = 90 * 1000;
// A card that has already missed twice is checked once, briefly, for the next minute.
// Three four-second waits on a dead tunnel are what made /api/song/pool take nine seconds
// and the page conclude that the whole pool was offline.
const poolCooled = new Map();
const POOL_COOL_MS = 60 * 1000;
async function poolAlive(address) {
  // The gap is not decoration: after a genuine timeout the tunnel is still closing that
  // stream, and a retry 700 ms later can fail on the same dead connection.
  const now0 = Date.now();
  const lastOk = Number(poolLastOk.get(address) || 0);
  const known = now0 - lastOk < POOL_ALIVE_MS;
  const cooling = Number(poolCooled.get(address) || 0) > now0;
  // A card nobody has watched answer in this isolate gets one short look, not three long
  // ones. Three four-second waits on a rebooted tunnel's old address is what pushed
  // /api/song/pool past the page's eight-second budget and printed "Pool - offline"
  // while a perfectly live T4 was sitting in the list.
  for (const wait of ((known && !cooling) ? [0, 1500, 3000] : [0])) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    const verdict = await poolVerdict(address, known ? 4000 : 2500);
    if (verdict === 'alive') { poolStrikes.delete(address); poolCooled.delete(address); return true; }
    if (verdict === 'broken') {
      poolStrikes.delete(address);
      poolCooled.set(address, Date.now() + POOL_COOL_MS);
      return false;
    }
  }
  const now = Date.now();
  const previous = poolStrikes.get(address);
  const strikes = previous && now - previous.at < POOL_STRIKE_MS ? previous.strikes + 1 : 1;
  poolStrikes.set(address, { strikes, at: now });
  if (strikes >= 2) poolCooled.set(address, now + POOL_COOL_MS);
  // One miss is forgiven only for a card this isolate has watched answer in the last
  // couple of minutes. Without that, every fresh isolate handed a dead tunnel a free
  // pass, so an address that closed hours ago kept coming back at the top of the list.
  return strikes < 2 && known;
}

async function poolAnswers(address) {
  return (await poolVerdict(address)) === 'alive';
}

// When each machine was last seen alive in this isolate, so one bad probe is forgiven
// only for a card that was working a minute ago.
const poolLastOk = new Map();
// Two minutes: long enough that a card which answered a moment ago is not dropped for one
// missed probe, short enough that an address whose tunnel is gone stops being counted.
// A ten-minute grace was tried and it made the header claim three GPUs when only one was
// answering - the count has to be what answers now, not what answered a while ago.
const POOL_ALIVE_MS = 2 * 60 * 1000;

async function livePool(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const key = list.map((entry) => entry.url).join(' ');
  if (poolProbeCache.key === key && Date.now() - poolProbeCache.at < POOL_PROBE_MS) {
    return poolProbeCache.live;
  }
  const verdicts = await Promise.all(
    list.map(async (entry) => ({ entry, alive: await poolAlive(entry.url) })));
  // The grace belongs to a card that was serving a moment ago. A dead address nobody saw
  // answer - a leftover test entry, a tunnel that closed hours ago - used to be kept for
  // one poll in every fresh isolate, which put it back at the top of the list each time.
  const live = verdicts.filter((item) => {
    if (item.alive) { poolLastOk.set(item.entry.url, Date.now()); return true; }
    // Only a card this worker has watched answer gets the grace. Falling back to when it
    // joined kept an address that had already stopped answering in the count for two
    // minutes, which is how a shut-down PC was still counted as a GPU.
    const last = poolLastOk.get(item.entry.url) || 0;
    return Date.now() - last < POOL_ALIVE_MS;
  }).map((item) => item.entry);
  poolProbeCache = { at: Date.now(), key, live };
  return live;
}

async function writePool(env, pool) {
  // KV has a daily write allowance, and this namespace has hit it. A failed put used
  // to throw straight out of the POST that announces a machine, so a boot that had
  // already joined the pool Worker logged "could not join browser.bpiersing.workers.dev
  // HTTP Error 500" even though nothing was wrong with it. The pool base is the list
  // that matters; this says whether this Worker's own copy was saved, and never
  // fails the request over it.
  try {
    await env.STATS.put(POOL_KEY, JSON.stringify(pool.slice(0, POOL_LIMIT)));
    if (pool.length) await env.STATS.put('song_api', pool[0].url);
    return true;
  } catch (err) {
    return false;
  }
}

// --- is that address actually alive? ----------------------------------------
// "Connect my model" holds an address the browser typed, and the browser cannot
// say why it refused it: a CORS block, a dead Colab session and a typo are all
// "Failed to fetch" there. This Worker can see the status or the network error,
// so the page asks it instead of guessing. Only the hosts a song service can
// live on are probed, so this is not an open proxy.
// No loopback here, on purpose: this code runs at Cloudflare's edge, where
// 127.0.0.1 is Cloudflare's own machine and answers 403. A local song service can
// only be probed by the browser that shares its machine.
const PROBE_HOSTS = ['.trycloudflare.com', '.workers.dev'];

function probeAllowed(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return PROBE_HOSTS.some((allowed) => host === allowed || host.endsWith(allowed));
  } catch (err) {
    return false;
  }
}

async function songProbe(url) {
  const target = String(url.searchParams.get('url') || '').trim().replace(/\/+$/, '');
  if (!probeAllowed(target)) {
    const loopback = /^https?:\/\/(127\.|localhost|\[::1\])/i.test(target);
    return json({
      ok: false,
      error: loopback
        ? 'A local address is checked by the browser itself, not from the edge.'
        : 'This site only probes tunnel and Worker addresses.',
    }, 400);
  }
  const started = Date.now();
  try {
    const answer = await fetch(target + '/health', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    const text = await answer.text();
    let body = null;
    try { body = JSON.parse(text); } catch (err) {}
    return json({
      ok: answer.ok,
      status: answer.status,
      ms: Date.now() - started,
      device: body && body.device,
      gpu: body && body.gpu,
      loaded: body && body.loaded,
      // A tunnel can answer 200 with its own HTML error page; the first characters
      // say which, which a bare status hides.
      sample: body ? undefined : String(text || '').slice(0, 160),
    });
  } catch (err) {
    return json({ ok: false, error: String((err && err.message) || err), ms: Date.now() - started }, 502);
  }
}

// The GPU connect key: what the pool Worker checks as JOIN_KEY when a card says "route
// songs to me". It is its own secret on purpose. The song key (SONG_ENDPOINT_KEY) signs
// publishing, and the two were one value, so rotating the GPU key quietly rotated the
// song key with it - and a machine holding one while the Workers held the other could
// render songs all day while the pool never listed it, which is what "the pool is red
// and I am running it" was. POOL_JOIN_KEY wins when it is set; SONG_ENDPOINT_KEY stays
// the fallback so a deployment that never set it keeps working.
function poolJoinKey(env) {
  return String(env.POOL_JOIN_KEY || env.SONG_ENDPOINT_KEY || '').trim();
}

// --- tickets: publishing without a copy of the key on the machine -------------
// The key exists so a stranger cannot name an address here. A machine that has just been
// installed carries whatever key its build was made with, and setting the new one on the
// Workers needed wrangler and a Cloudflare login on a desktop that has neither - so the
// join and the publish were refused until somebody pushed it by hand. This Worker mints
// short-lived tickets from the key it already holds instead: anyone may ask for one, it
// works for ten minutes, and it authorises exactly the announcements the key does. The
// key still works and is still what the tenant uses for anything else.
const TICKET_TTL_MS = 10 * 60 * 1000;
const TICKET_DOMAIN = 'song-endpoint:';
const ticketEncoder = new TextEncoder();

function b64url(bytes) {
  const arr = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < arr.length; i += 1) text += String.fromCharCode(arr[i]);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(text) {
  try {
    const padded = String(text).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  } catch (err) {
    return null;
  }
}

async function ticketSigner(secret) {
  return crypto.subtle.importKey('raw', ticketEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function mintTicket(secret, ttlMs = TICKET_TTL_MS) {
  if (!secret) return null;
  const expires = Date.now() + ttlMs;
  const signature = await crypto.subtle.sign('HMAC', await ticketSigner(secret),
    ticketEncoder.encode(TICKET_DOMAIN + expires));
  return { ticket: expires + '.' + b64url(signature), expires };
}

async function ticketValid(secret, ticket) {
  if (!secret || !ticket) return false;
  const parts = String(ticket).split('.');
  if (parts.length !== 2) return false;
  const expires = Number(parts[0]);
  if (!Number.isFinite(expires) || expires < Date.now()) return false;
  const signature = unb64url(parts[1]);
  if (!signature) return false;
  try {
    return await crypto.subtle.verify('HMAC', await ticketSigner(secret), signature,
      ticketEncoder.encode(TICKET_DOMAIN + expires));
  } catch (err) {
    return false;
  }
}

async function songEndpoint(request, env) {
  if (request.method === 'POST') {
    const expected = env.SONG_ENDPOINT_KEY || '';
    const given = request.headers.get('x-song-key') || '';
    if (!expected) {
      return json({ error: 'Publishing is disabled: this Worker has no SONG_ENDPOINT_KEY.' }, 503);
    }
    // A ticket from GET /api/song/ticket is accepted in place of the key itself, so a
    // machine that was installed with an older key can still name its address here.
    if (given !== expected && !(await ticketValid(expected, request.headers.get('x-song-ticket')))) {
      return json({ error: 'Wrong key.' }, 403);
    }
    if (!env.STATS) return json({ error: 'No KV namespace is attached.' }, 501);

    let body = {};
    try {
      body = await request.json();
    } catch (err) {
      return json({ error: 'Expected JSON: {"url": "https://..."}' }, 400);
    }
    const value = String((body && body.url) || '').trim().replace(/\/+$/, '');
    if (value && !/^https?:\/\/[^\s]+$/i.test(value)) {
      return json({ error: 'Not an http(s) address.' }, 400);
    }
    let pool = await readPool(env);
    // {remove: "https://..."} leaves the pool: a machine that was re-installed on
    // a new address, or one that should no longer receive songs.
    const remove = String((body && body.remove) || '').trim().replace(/\/+$/, '');
    if (remove) {
      pool = pool.filter((entry) => entry.url !== remove);
      const saved = await writePool(env, pool);
      return json({ ok: true, removed: remove, saved, pool: pool.map((entry) => entry.url) });
    }
    if (!value) {
      return json({ ok: true, url: '', pool: pool.map((entry) => entry.url) });
    }
    const now = Date.now();
    const known = pool.find((entry) => entry.url === value);
    if (known) known.seen = now;
    else pool.unshift({ url: value, seen: now });
    // saved: false means this Worker's KV copy was not written (usually its daily
    // allowance). The forward below still goes out, so the machine is in the pool the
    // site actually reads, and the answer says what happened instead of throwing.
    const saved = await writePool(env, pool);
    // When the pool lives on its own base, the machine belongs there too: this
    // Worker forwards the announcement so both lists agree, and neither the site
    // nor the pool has to be redeployed for the other to keep working.
    try {
      await poolRequest(env, '/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-join-key': poolJoinKey(env) },
        body: JSON.stringify({ url: value }),
      });
    } catch (err) {}
    return json({ ok: true, url: value, saved, pool: pool.map((entry) => entry.url) });
  }

  const pool = await readPool(env);
  // The address a machine published for the header comes before the pool. "AI ready ·
  // this PC" is what Connect my model means; taking pool[0] instead named whichever card
  // had joined most recently - a Kaggle one - so a person running the PC was shown someone
  // else's GPU. It is kept where writes still land (this Worker's own KV runs out of them
  // daily, and then this GET answered "" for a machine that was up), and it is probed:
  // an address that stopped answering must not become the header's answer.
  let published = '';
  try {
    const answer = await poolRequest(env, '/state/' + encodeURIComponent('site:endpoint'));
    if (answer.ok) {
      const body = await answer.json();
      if (body && body.value) published = String(body.value).trim().replace(/\/+$/, '');
    }
  } catch (err) {}
  let url = '';
  if (published && /^https?:\/\//i.test(published) && await poolAnswers(published)) {
    url = published;
  }
  if (!url) url = pool.length ? pool[0].url : (env.SONG_API || '');
  const urls = pool.map((entry) => entry.url);
  if (url && !urls.includes(url)) urls.unshift(url);
  return json({
    url,
    urls,
    machines: pool.map((entry) => ({ url: entry.url, seen: entry.seen })),
    source: lastPoolSource,
  });
}


async function song(request, env, url) {
  // SONG_API wins when it is set; otherwise the address the machine published to
  // KV is the one to use. Reading only SONG_API made /api/song/endpoint report a
  // live address that the proxy then ignored, so every model call through
  // Cloudflare answered 501 while the page quietly fell back to loopback.
  // SONG_API pins one machine; otherwise the machines are candidates in the order
  // readPool returns them, newest join first, and one that does not answer is skipped
  // for the next. It used to start at a random entry to spread the load, which made
  // "start a new GPU and use it" impossible to predict.
  let candidates = [];
  const pinned = String(env.SONG_API || '').trim().replace(/\/+$/, '');
  if (pinned) {
    candidates = [pinned];
  } else {
    const pool = await readPool(env);
    candidates = pool.map((entry) => entry.url);
  }
  if (!candidates.length) {
    return json({
      error: 'No GPU has joined yet. Run install.cmd on a PC with an NVIDIA card: it '
        + 'installs, starts and publishes itself, and the site picks it up on the next '
        + 'click.',
      model: null,
    }, 501);
  }

  const init = { method: request.method, headers: { accept: request.headers.get('accept') || '*/*' } };
  const contentType = request.headers.get('content-type');
  if (contentType) init.headers['content-type'] = contentType;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }

  const failures = [];
  for (let index = 0; index < candidates.length; index++) {
    const base = candidates[index];
    try {
      const upstream = await fetch(base + url.pathname + url.search, init);
      // A machine that is up but cannot serve the request is not the same as one
      // that is asleep: only 5xx and network errors move on to the next GPU, and
      // never past the last candidate (its answer is the one to report).
      if (upstream.status >= 500 && index < candidates.length - 1) {
        failures.push({ url: base, status: upstream.status });
        continue;
      }
      const headers = new Headers(upstream.headers);
      headers.delete('access-control-allow-origin');
      headers.delete('transfer-encoding');
      headers.delete('connection');
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (err) {
      failures.push({ url: base, error: String((err && err.message) || err) });
    }
  }
  return json({
    error: 'No machine in the pool answered. Leave one PC with the agent running, or run '
      + 'install.cmd on another.',
    tried: failures,
  }, 502);
}

function downloadBase(env) {
  return String(env.DOWNLOAD_API || '').trim().replace(/\/+$/, '');
}

async function downloaderHealth(env) {
  const base = downloadBase(env);
  if (!base) {
    return json({
      configured: false,
      error: 'Set DOWNLOAD_API to the URL of the downloader service.',
    }, 200);
  }
  try {
    const upstream = await fetch(base + '/health', { headers: { accept: 'application/json' } });
    const body = await upstream.json().catch(() => ({}));
    return json({
      configured: true,
      url: base,
      reachable: upstream.ok,
      status: upstream.status,
      downloader: body,
    }, 200);
  } catch (err) {
    return json({
      configured: true,
      url: base,
      reachable: false,
      error: 'The download service did not answer. Free instances sleep when idle: '
        + 'open this again in a minute, or open the service URL directly to wake it.',
    }, 200);
  }
}

async function download(request, env, url) {
  const base = downloadBase(env);
  if (!base) {
    return json({
      error: 'No downloader is set up for this deployment yet. ' +
        'Set DOWNLOAD_API to the URL of the downloader service.',
    }, 503);
  }

  const init = { method: request.method, headers: {}, redirect: 'follow' };
  const contentType = request.headers.get('content-type');
  if (contentType) init.headers['content-type'] = contentType;
  // Bodies here are small JSON documents; reading them avoids streaming a
  // request body through a second fetch.
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.text();
  }

  let upstream;
  try {
    upstream = await fetch(base + url.pathname + url.search, init);
  } catch (err) {
    // Say which of the two it is: a sleeping free instance comes back on its own,
    // a wrong URL never will.
    let detail = 'It may be asleep or down.';
    try {
      const ping = await fetch(base + '/health', { headers: { accept: 'application/json' } });
      if (ping.ok) detail = 'It answered a health check just now, so try the download again.';
    } catch (ignored) {
      detail = 'Its health check did not answer either, so it is asleep or the URL is wrong.';
    }
    return json({ error: 'The download service could not be reached. ' + detail }, 502);
  }

  // Pass the service's answer straight through, headers included, so the file's
  // Content-Disposition still makes the browser save it.
  const headers = new Headers(upstream.headers);
  headers.delete('access-control-allow-origin');
  headers.delete('access-control-allow-credentials');
  // Hop-by-hop headers belong to the upstream connection, not to this response.
  headers.delete('transfer-encoding');
  headers.delete('connection');
  return new Response(upstream.body, { status: upstream.status, headers });
}

// Workers AI takes the audio as base64 text, and the clip is small (a few
// seconds of webm), so the whole thing is converted in one pass.
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function transcribe(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') {
    return json({ error: 'Send the recording as a POST body.' }, 405);
  }

  const audio = await request.arrayBuffer();
  if (!audio || audio.byteLength < 800) {
    return json({ error: 'The recording was empty.' }, 400);
  }
  if (audio.byteLength > MAX_CLIP_BYTES) {
    return json({ error: 'That recording is too long to transcribe.' }, 413);
  }

  let result;
  try {
    result = await env.AI.run(WHISPER_MODEL, { audio: toBase64(audio) });
  } catch (err) {
    return json({ error: 'The speech service could not transcribe that clip.' }, 502);
  }

  const text = String((result && result.text) || '').trim();
  return json({ text, model: WHISPER_MODEL });
}

// The video index, queried in place. Every word of the query has to appear in the
// row, so "dubstep mix" narrows instead of widening to anything holding either
// word, and the order prefers what people actually clicked.
//
// The page asks for thirty at a time and paints more as it scrolls; before this
// it downloaded all 8,724 rows before it could show a single card.
//
// What counts as a video. The library was filled once by an import that stored
// every link it met, so along with 6,400 real videos it holds about 2,300 web
// pages: support articles, forums, dictionaries, weather pages, restaurant menus.
// Those are not videos, cannot play, and had no business in a search result. Both
// the search and the ingest use this one list, so what is stored and what is shown
// agree.
const VIDEO_URL_PATTERNS = [
  '//youtube.com/', '//www.youtube.com/', '//m.youtube.com/', '//music.youtube.com/',
  '//youtu.be/', '//www.dailymotion.com/', '//dailymotion.com/',
  '//www.tiktok.com/', '//tiktok.com/', '//vm.tiktok.com/',
  '//vimeo.com/', '//www.vimeo.com/', '//www.instagram.com/', '//instagram.com/',
  '//twitter.com/', '//x.com/', '//soundcloud.com/', '//www.soundcloud.com/',
  '//www.bilibili.com/', '//www.facebook.com/', '//www.twitch.tv/',
];

function isVideoUrl(link) {
  const lowered = String(link || '').toLowerCase();
  return VIDEO_URL_PATTERNS.some((pattern) => lowered.includes(pattern));
}



// The shipped index's keys. Read once per isolate from a small asset, never the 3 MB
// index itself, so an ingest can tell an old video from a new one without fetching the
// whole library on every search.
let shippedKeys = { set: null, at: 0 };

async function shippedUrlKeys(env) {
  if (shippedKeys.set && Date.now() - shippedKeys.at < 10 * 60 * 1000) {
    return shippedKeys.set;
  }
  if (!env.ASSETS) return shippedKeys.set || new Set();
  try {
    const response = await env.ASSETS.fetch(new Request('https://library.local/data/seen.json'));
    if (response.ok) {
      const entry = await response.json();
      const list = Array.isArray(entry && entry.keys) ? entry.keys : [];
      if (list.length) {
        shippedKeys = { set: new Set(list), at: Date.now() };
        return shippedKeys.set;
      }
    }
  } catch (err) { /* an ingest without the list still stores what it is given */ }
  return shippedKeys.set || new Set();
}

function videoHostClause() {
  return '(' + VIDEO_URL_PATTERNS.map((p) => `url LIKE '%${p}%'`).join(' OR ') + ')';
}

// The same words searched again within a minute - a retry, a voice repeat, a
// reload - are answered from the edge cache instead of scanning the database
// again. A search that logs itself, or one that discovers new videos, has a side
// effect and is never cached.
async function cachedSearch(env, request, url, ctx) {
  // The counters are not a search: they are what the page shows while someone is
  // looking at them, and a minute-old copy of a number that a click just moved
  // reads as "the click did not count".
  const askingForCounters = !(url.searchParams.get('q') || '').trim();
  const plain = request.method === 'GET'
    && url.searchParams.get('log') !== '1'
    && url.searchParams.get('discover') !== '1'
    && !askingForCounters;
  // Read once here, used by the cache key and by the search it hands this to: the
  // count, the click revision and the clicks themselves are one document.
  let meta = null;
  try {
    meta = await readIndexMeta(env);
  } catch (err) { /* the search itself can still answer */ }
  if (!plain) return searchIndex(env, url, ctx, meta);

  const cache = caches.default;
  // One small KV read, no D1: the revision is what a click changes. Without it a
  // bare search URL kept serving the order from before the click for a minute.
  let rev = 0;
  try {
    rev = await readClickRev(env, meta);
  } catch (err) { /* a cache that cannot key on clicks is still better than none */ }
  const search = url.search ? url.search + '&clicks=' + rev : '?clicks=' + rev;
  const key = new Request('https://search-cache.internal' + url.pathname + search, { method: 'GET' });
  // A cache that cannot be read is a cache miss, not a failed search: this sat
  // outside every guard, so an error here reached the route's catch as a 500.
  let hit = null;
  try {
    hit = await cache.match(key);
  } catch (err) {
    console.error('[search] cache.match failed:', (err && (err.stack || err.message)) || err);
  }
  if (hit) return hit;

  const fresh = await searchIndex(env, url, ctx, meta);
  if (fresh.status === 200) {
    // A body can be read once. Passing `fresh.body` into another Response locks
    // it, so returning `fresh` afterwards threw "Body has already been used" and
    // Cloudflare answered 500 (error 1101) - measured on 10 of 120 requests, all
    // of them cache misses on this path, which is what made it look intermittent.
    // clone() gives the cache its own stream and leaves `fresh` readable.
    const forCache = fresh.clone();
    const copy = new Response(forCache.body, {
      status: forCache.status,
      statusText: forCache.statusText,
      headers: forCache.headers,
    });
    copy.headers.set('Cache-Control', 'public, max-age=60');
    await cache.put(key, copy).catch((err) => {
      console.error('[search] cache.put failed:', (err && (err.stack || err.message)) || err);
    });
  }
  return fresh;
}

// The whole searchable index as one KV value (about 6.4 MB for 11.8k rows, well
// under KV's 25 MB). A search that uses it reads one key instead of scanning the
// table, which is what spends D1's free daily row allowance; D1 stays the source of
// truth and is still what answers when this is missing, stale or refused.
const SNAPSHOT_KEY = 'index_snapshot';
// Two ages, not one: past 30 minutes the snapshot is rebuilt in the background but
// still answers, because a database that is refusing reads (a spent daily
// allowance) cannot produce a fresh one. Past a day it is not trusted at all.
const SNAPSHOT_FRESH_MS = 30 * 60 * 1000;
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_MAX_BYTES = 20 * 1024 * 1024;
const SNAPSHOT_CHUNK = 2000;

async function loadIndexSnapshot(env, meta) {
  if (!env.STATS) return null;
  try {
    const [doc, marker] = await Promise.all([
      env.STATS.get(SNAPSHOT_KEY, 'json'),
      // The caller has already read this for the cache key: one key, one read.
      meta ? Promise.resolve(meta) : readIndexMeta(env),
    ]);
    if (!doc || !Array.isArray(doc.rows) || !doc.rows.length) return null;
    // A check that found nothing new rewrites only the small metadata document, so
    // the newest of the two is when this snapshot was last known to be current.
    const age = Date.now()
      - Math.max(Number(doc.at || 0), Number(marker && (marker.countAt || marker.at)) || 0);
    if (age > SNAPSHOT_MAX_AGE_MS) return null;     // too old to trust
    doc.stale = age > SNAPSHOT_FRESH_MS;            // usable, worth checking again
    return doc;
  } catch (err) {
    console.error('[index] snapshot unreadable:', (err && err.message) || err);
    return null;
  }
}

async function readSnapshotDoc(env) {
  if (!env.STATS) return null;
  try {
    const doc = await env.STATS.get(SNAPSHOT_KEY, 'json');
    return doc && Array.isArray(doc.rows) && doc.rows.length ? doc : null;
  } catch (err) {
    return null;
  }
}

// How many videos the search can actually return. It is a separate key from the
// big snapshot so the page's counter poll does not have to read 3 MB to learn one
// number, and it is what the counter shows: a page that claims 11,858 videos while
// a search can only reach 6,507 is lying to whoever reads "331 matches".
// The small index facts - how many videos a search can return, the cache revision a
// click bumps, and the clicks themselves - in one document, read once per request.
// They were three keys and five reads on a search; a KV read is a round trip, and
// the free allowance is 100,000 a day, so the count is now paid for once and shared
// by the cache key, the totals and the ordering.
//
// The discovered-rows overlay is deliberately *not* in here: it holds rows, not a
// sentence of metadata, and every click rewrites this document - a click must not
// carry a hundred kilobytes of somebody else's rows with it.
const META_KEY = 'index_meta';
const SEARCHABLE_KEY = 'index_snapshot_count';   // the documents this replaced
const CLICK_KEY = 'index_clicks';

async function readIndexMeta(env) {
  if (!env.STATS) return null;
  try {
    const doc = await env.STATS.get(META_KEY, 'json');
    if (doc && typeof doc === 'object') return doc;
    // Migration: the two documents this replaced. Read once, then written back as one.
    const [count, clicks] = await Promise.all([
      env.STATS.get(SEARCHABLE_KEY, 'json').catch(() => null),
      env.STATS.get(CLICK_KEY, 'json').catch(() => null),
    ]);
    if (!count && !clicks) return null;
    return {
      at: Math.max(Number(count && count.at) || 0, Number(clicks && clicks.at) || 0),
      countAt: Number(count && count.at) || 0,
      count: Number(count && count.q) || 0,
      rev: Number(clicks && clicks.rev) || Number(clicks && clicks.at) || 0,
      clicks: Array.isArray(clicks && clicks.rows) ? clicks.rows : [],
    };
  } catch (err) {
    return null;
  }
}

// One writer, one field at a time: a click writes `clicks`, a rebuild writes
// `count`, and neither carries the other field's stale value with it.
async function writeIndexMeta(env, changes) {
  if (!env.STATS) return null;
  try {
    const current = await readIndexMeta(env);
    const doc = {
      at: Date.now(),
      rev: (Number(current && current.rev) || 0) + 1,
      count: changes.count !== undefined ? Number(changes.count) || 0 : Number(current && current.count) || 0,
      countAt: changes.count !== undefined ? Date.now() : Number(current && current.countAt) || 0,
      clicks: changes.clicks !== undefined
        ? changes.clicks
        : (Array.isArray(current && current.clicks) ? current.clicks : []),
    };
    await env.STATS.put(META_KEY, JSON.stringify(doc));
    return doc;
  } catch (err) {
    return null;
  }
}

function searchableFromMeta(meta) {
  if (!meta || !Number(meta.count)) return 0;
  // Past the age at which the snapshot itself is not trusted, neither is its count.
  if (Date.now() - Number(meta.countAt || 0) > SNAPSHOT_MAX_AGE_MS) return 0;
  return Number(meta.count);
}

function clickBoostsFromMeta(meta) {
  if (!meta || !Array.isArray(meta.clicks)) return [];
  if (Date.now() - Number(meta.at || 0) > SNAPSHOT_MAX_AGE_MS) return [];
  return meta.clicks;
}

async function noteSearchableTotal(env, count) {
  if (!env.STATS || !Number(count)) return;
  await writeIndexMeta(env, { count: Number(count) });
}

// The searchable count wins when there is one, because it is the only total a
// search can honour. Without a snapshot the totals are D1's, as before.
async function withSearchableTotal(env, library, meta) {
  if (!library) return library;
  const searchable = searchableFromMeta(meta || await readIndexMeta(env));
  // A searchable count below the library is the snapshot lagging behind the videos
  // it has not been rebuilt with yet: it can lift the figure, never lower it.
  if (searchable > Number(library.total_videos || 0)) library.total_videos = searchable;
  return library;
}

// Videos discovered since the snapshot was built, stored beside it. A discovery
// search knows its new rows without reading anything, so it returns them at once;
// this overlay makes them visible to every later search, and the next rebuild folds
// them into the snapshot and clears it. Small enough to read on every search.
const RECENT_KEY = 'index_recent';
const RECENT_MAX = 2000;

function snapshotRow(row) {
  const title = row.title || '';
  const description = row.description || '';
  const tags = row.tags || '';
  return [
    row.url || '', title, description,
    (title + ' ' + description + ' ' + tags).toLowerCase(),
    Number(row.click_count) || 0,
    row.thumbnail || '', row.duration || '', row.source || '',
    row.genre || null, tags,
  ];
}

async function readRecentRows(env) {
  if (!env.STATS) return [];
  try {
    const doc = await env.STATS.get(RECENT_KEY, 'json');
    if (!doc || !Array.isArray(doc.rows)) return [];
    // Past the age at which the snapshot is not trusted either, these are gone with it.
    if (Date.now() - Number(doc.at || 0) > SNAPSHOT_MAX_AGE_MS) return [];
    return doc.rows;
  } catch (err) {
    return [];
  }
}

async function appendRecentRows(env, rows) {
  if (!env.STATS || !rows.length) return rows;
  try {
    const existing = await readRecentRows(env);
    const have = new Set(existing.map((row) => row[0]));
    const added = rows.filter((row) => row[0] && !have.has(row[0]));
    if (!added.length) return existing;
    const merged = existing.concat(added).slice(-RECENT_MAX);
    await env.STATS.put(RECENT_KEY, JSON.stringify({ at: Date.now(), rows: merged }));
    return merged;
  } catch (err) {
    return rows;   // this search can still return them, even if KV refused the write
  }
}

async function clearRecentRows(env) {
  try {
    if (env.STATS) await env.STATS.delete(RECENT_KEY);
  } catch (err) {
    // A leftover overlay expires on its own; never fail over it.
  }
}

// The snapshot's order, plus anything not in it yet. Fresh rows sort last, which is
// where the SQL puts a row with no clicks and no relevance score.
function withRecentRows(rows, recent) {
  if (!recent || !recent.length) return rows;
  const have = new Set(rows.map((row) => row[0]));
  const extra = recent.filter((row) => row[0] && !have.has(row[0]));
  return extra.length ? rows.concat(extra) : rows;
}

// A full pass re-sorts by clicks and drops rows that are no longer there, so it is
// worth doing - once a day, not every half hour. In between, the snapshot carries the
// highest videos.id it holds and a rebuild reads only rows above that watermark.
const SNAPSHOT_FULL_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_COLUMNS = 'id, url, title, description, thumbnail, duration, source, click_count, relevance_score, tags';

// Reads the rows discovered since the snapshot was built and appends them. One query
// per chunk, keyed on id, so a library that grew by thirty rows costs thirty rows.
async function appendDiscoveredRows(env, existing) {
  const rows = existing.rows;
  const have = new Set(rows.map((row) => row[0]));
  const tail = ' FROM videos WHERE id > ? AND ' + videoHostClause()
    + ' ORDER BY id LIMIT ' + SNAPSHOT_CHUNK;
  let withGenre = existing.genre !== false;
  let lastId = Number(existing.lastId) || 0;
  let added = 0;
  const addedUrls = [];

  // Where the table ends, asked once - the same question the full rebuild asks. A
  // chunk coming back short used to mean "that is the end", so a hole in the ids
  // ended the append early on every run; now a short chunk means nothing of the sort.
  // When the watermark is already at the top this is the only query the check makes.
  const top = await env.DB.prepare('SELECT MAX(id) AS top FROM videos').first();
  const maxId = Number(top && top.top) || 0;
  if (maxId && lastId >= maxId) return { rows, lastId, added, withGenre, addedUrls };

  while (maxId && lastId < maxId) {
    const before = lastId;
    let batch;
    try {
      const answer = await env.DB.prepare(
        'SELECT ' + SNAPSHOT_COLUMNS + (withGenre ? ', genre_json' : '') + tail
      ).bind(lastId).all();
      batch = answer.results || [];
    } catch (err) {
      if (!withGenre) throw err;
      withGenre = false;
      const answer = await env.DB.prepare('SELECT ' + SNAPSHOT_COLUMNS + tail).bind(lastId).all();
      batch = answer.results || [];
    }
    if (!batch.length) break;
    for (const row of batch) {
      const id = Number(row.id) || 0;
      if (id > lastId) lastId = id;
      const shaped = snapshotRow({
        url: row.url,
        title: row.title,
        description: row.description,
        thumbnail: row.thumbnail,
        duration: row.duration,
        source: row.source,
        click_count: row.click_count,
        tags: row.tags,
        genre: withGenre ? parseGenre(row.genre_json) : null,
      });
      if (have.has(shaped[0])) continue;   // the same link under a second id is one video
      have.add(shaped[0]);
      rows.push(shaped);
      addedUrls.push(shaped[0]);
      added += 1;
    }
    if (rows.length > 40000) break;   // a runaway table must not exhaust the isolate
    if (lastId === before) break;     // no progress: never loop on the same rows
  }
  return { rows, lastId, added, withGenre, addedUrls };
}

async function buildIndexSnapshot(env, options = {}) {
  if (!env.DB || !env.STATS) return null;

  const existing = options.full ? null : await readSnapshotDoc(env);
  // Incremental only with a watermark to start from. A snapshot seeded without one
  // (from an export, say) gets a single full pass before it can be topped up.
  const canAppend = Boolean(existing && Number(existing.lastId) > 0
    && Date.now() - Number(existing.built || existing.at || 0) < SNAPSHOT_FULL_MS);
  if (canAppend) {
    const grown = await appendDiscoveredRows(env, existing);
    if (!grown.added) {
      // Already current. Only the small marker moves, so a quiet library costs one
      // tiny KV write instead of re-writing six megabytes.
      await noteSearchableTotal(env, grown.rows.length);
      console.log('[index] snapshot already current at id', grown.lastId);
      return { at: Date.now(), count: grown.rows.length, added: 0, bytes: 0, incremental: true };
    }
    await dropClickBoosts(env, grown.addedUrls);
    const merged = withRecentRows(grown.rows, await readRecentRows(env));
    const doc = {
      at: Date.now(),
      built: Number(existing.built || existing.at || Date.now()),
      lastId: grown.lastId,
      genre: grown.withGenre,
      count: merged.length,
      rows: merged,
    };
    const text = JSON.stringify(doc);
    if (text.length > SNAPSHOT_MAX_BYTES) {
      console.error('[index] snapshot would be too large for KV:', text.length);
      return null;
    }
    await env.STATS.put(SNAPSHOT_KEY, text);
    await clearRecentRows(env);
    await noteSearchableTotal(env, merged.length);
    console.log('[index] snapshot appended:', grown.added, 'new rows ->', merged.length, 'total,', text.length, 'bytes');
    return { at: doc.at, count: merged.length, added: grown.added, bytes: text.length, incremental: true };
  }

  // Ordered by id, not by clicks, and sorted here afterwards. EXPLAIN QUERY PLAN
  // says what the difference is: ordering by click_count makes each chunk
  // `SCAN videos` + `USE TEMP B-TREE FOR ORDER BY`, so six chunks read the table six
  // times (~71k rows). An id range is `SEARCH videos USING INTEGER PRIMARY KEY`, so
  // the whole pass reads the table once (~12k rows) and the sort is local.
  const collected = [];   // [clicks, relevance, id, row]
  const base = SNAPSHOT_COLUMNS;
  const tail = ' FROM videos WHERE id > ? AND id <= ? AND ' + videoHostClause()
    + ' ORDER BY id LIMIT ' + SNAPSHOT_CHUNK;
  // Where the table ends, asked once. Guessing it from empty ranges was not safe:
  // two empty 2,000-id ranges can be a hole in the ids, not the end of the library,
  // and the snapshot built from that stopped short without saying so. If this
  // cannot be read, the rebuild fails and the last good snapshot stays.
  const top = await env.DB.prepare('SELECT MAX(id) AS top FROM videos').first();
  const maxId = Number(top && top.top) || 0;
  if (!maxId) return null;

  let lastId = 0;
  // genre_json is the one column a database older than the genre model does not
  // have; without this the whole rebuild would fail on such a table.
  let withGenre = true;
  for (let from = 0; from <= maxId; from += SNAPSHOT_CHUNK) {
    const to = from + SNAPSHOT_CHUNK;
    let batch;
    try {
      const answer = await env.DB.prepare('SELECT ' + base + (withGenre ? ', genre_json' : '') + tail)
        .bind(from, to).all();
      batch = answer.results || [];
    } catch (err) {
      if (!withGenre) throw err;
      withGenre = false;
      const answer = await env.DB.prepare('SELECT ' + base + tail).bind(from, to).all();
      batch = answer.results || [];
    }
    if (!batch.length) continue;
    for (const row of batch) {
      const id = Number(row.id) || 0;
      if (id > lastId) lastId = id;
      // Arrays, not objects: the keys would be repeated 12k times. The haystack is
      // lowered once here so a search is includes() instead of toLowerCase() on
      // every row of every request.
      collected.push([
        Number(row.click_count) || 0,
        Number(row.relevance_score) || 0,
        id,
        snapshotRow({
          url: row.url,
          title: row.title,
          description: row.description,
          thumbnail: row.thumbnail,
          duration: row.duration,
          source: row.source,
          click_count: row.click_count,
          tags: row.tags,
          genre: withGenre ? parseGenre(row.genre_json) : null,
        }),
      ]);
    }
    if (collected.length > 40000) break;   // a runaway table must not exhaust the isolate
  }
  // The order the SQL used to produce: most clicked first, then relevance, then newest.
  collected.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]) || (b[2] - a[2]));
  const rows = collected.map((entry) => entry[3]);
  // Not the highest id collected: rows inserted while this pass was reading belong
  // to the next incremental, which looks for anything above this.
  lastId = maxId;
  // Anything discovered while the database was still being read belongs in this
  // snapshot too, or clearing the overlay would hide it until the next rebuild.
  const rebuilt = withRecentRows(rows, await readRecentRows(env));
  const doc = {
    at: Date.now(), built: Date.now(), lastId, genre: withGenre, count: rebuilt.length, rows: rebuilt,
  };
  const text = JSON.stringify(doc);
  if (text.length > SNAPSHOT_MAX_BYTES) {
    console.error('[index] snapshot would be too large for KV:', text.length);
    return null;
  }
  await env.STATS.put(SNAPSHOT_KEY, text);
  await clearRecentRows(env);
  // The full pass read click_count as it stands, so the overlay has nothing left to say.
  await clearClickBoosts(env);
  await noteSearchableTotal(env, rebuilt.length);
  console.log('[index] snapshot rebuilt in full:', rebuilt.length, 'rows,', text.length, 'bytes');
  return { at: doc.at, count: rebuilt.length, added: rebuilt.length, bytes: text.length, incremental: false };
}

// Clicks recorded since the snapshot was built, as [url, extra] pairs. The snapshot
// itself is never re-sorted for them: a search lifts the clicked rows into the place
// their new count earns, and the rest of the order is left exactly as it was.
const CLICK_BOOST_MAX = 500;

async function readClickBoosts(env, meta) {
  return clickBoostsFromMeta(meta || await readIndexMeta(env));
}

// The cache key for a plain search carries this, so a click makes every cached copy
// of every query stale at once instead of waiting out the minute. It counts writes,
// not clicks, so it also moves when the map is trimmed or cleared.
async function readClickRev(env, meta) {
  const doc = meta || await readIndexMeta(env);
  if (!doc) return 0;
  const rev = Number(doc.rev) || 0;
  if (rev) return rev;
  return Number(doc.at) || 0;   // documents written before this counter existed
}

async function writeClickDoc(env, rows) {
  const doc = await writeIndexMeta(env, { clicks: rows.slice(-CLICK_BOOST_MAX) });
  return Number(doc && doc.rev) || 0;
}

async function noteClickBoost(env, url) {
  if (!env.STATS || !url) return;
  try {
    const rows = await readClickBoosts(env);
    const found = rows.find((entry) => String(entry[0]).toLowerCase() === String(url).toLowerCase());
    if (found) found[1] = (Number(found[1]) || 0) + 1;
    else rows.push([url, 1]);
    await writeClickDoc(env, rows);
  } catch (err) {
    // The click is still counted; the daily full rebuild reads the count from D1.
  }
}

async function clearClickBoosts(env) {
  try {
    // Written empty rather than deleted: the revision has to keep climbing, or a
    // cached copy under the old key would look current again.
    if (env.STATS) await writeClickDoc(env, []);
  } catch (err) {
    // Harmless: a stale boost expires with the snapshot.
  }
}

// An appended row was read with its click_count as it stands, so any boost already
// recorded for it would be counted twice.
async function dropClickBoosts(env, urls) {
  if (!env.STATS || !urls || !urls.length) return;
  const gone = new Set(urls.map((url) => String(url).toLowerCase()));
  try {
    const rows = await readClickBoosts(env);
    const kept = rows.filter((entry) => !gone.has(String(entry[0]).toLowerCase()));
    if (kept.length === rows.length) return;
    await writeClickDoc(env, kept);
  } catch (err) {
    // A few extra clicks on a row are corrected by the next full pass.
  }
}

function boostMap(boosts) {
  const map = new Map();
  for (const entry of boosts || []) {
    if (!entry || !entry[0]) continue;
    map.set(String(entry[0]).toLowerCase(), Number(entry[1]) || 0);
  }
  return map;
}

// Inserts each lifted row where its new click count belongs, by binary search over a
// list that is already ordered by clicks. No sort of the whole index, and no rewrite.
function orderWithBoosts(rows, boosts) {
  const map = boostMap(boosts);
  if (!map.size) return rows;
  const key = (row) => String(row[0] || '').toLowerCase();
  const clicksOf = (row) => (Number(row[4]) || 0) + (map.get(key(row)) || 0);
  const rest = [];
  const lifted = [];
  for (const row of rows) {
    if (map.has(key(row))) lifted.push(row);
    else rest.push(row);
  }
  if (!lifted.length) return rows;
  for (const row of lifted) {
    const clicks = clicksOf(row);
    let lo = 0;
    let hi = rest.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (clicksOf(rest[mid]) >= clicks) lo = mid + 1;
      else hi = mid;
    }
    rest.splice(lo, 0, row);
  }
  return rest;
}

function searchSnapshot(snapshot, terms, limit, offset, boosts) {
  const rows = snapshot.rows || [];
  const want = Math.min(offset + limit, 1000);
  const window = [];
  const lifted = [];
  let total = 0;
  const cap = 1000;   // the same ceiling the SQL count puts on its inner scan
  const boosted = new Set();
  for (const entry of boosts || []) {
    if (entry && entry[0]) boosted.add(String(entry[0]).toLowerCase());
  }
  for (const row of rows) {
    const hay = row[3] || '';
    let ok = true;
    for (const term of terms) {
      if (!hay.includes(term)) { ok = false; break; }
    }
    if (!ok) continue;
    total = Math.min(total + 1, cap);
    if (window.length < want) window.push(row);
    // A clicked video far down the list still has to be able to reach the page, so
    // boosted matches are kept even once the page window is full.
    else if (boosted.has(String(row[0]).toLowerCase())) lifted.push(row);
    if (!boosted.size && total >= cap && window.length >= want) break;
  }
  if (!total && terms.length > 1) return partialMatches(rows, terms, limit, offset, boosts, cap);
  const ordered = orderWithBoosts(lifted.length ? window.concat(lifted) : window, boosts);
  const page = ordered.slice(offset, offset + limit);
  const map = boostMap(boosts);
  return {
    total,
    videos: page.map((row) => ({
      u: row[0], t: row[1], d: row[2], th: row[5], du: row[6], s: row[7],
      // The count shown is the one the order was decided by.
      c: (Number(row[4]) || 0) + (map.get(String(row[0]).toLowerCase()) || 0),
      g: row[8], tg: row[9] || '',
    })),
  };
}

// Nothing had every word of the query. Answering with nothing says the library holds
// no such videos, when it holds the words separately - a video about fretwork and
// another about a lute, for "lute fretwork closeup". So rank by how many words a row
// does have and let the page say it only matched some of them, rather than reporting
// zero matches beside a library of ten thousand videos.
function partialMatches(rows, terms, limit, offset, boosts, cap) {
  const map = boostMap(boosts);
  const clicks = (row) => (Number(row[4]) || 0) + (map.get(String(row[0]).toLowerCase()) || 0);
  const hits = [];
  for (const row of rows) {
    const hay = row[3] || '';
    let matched = 0;
    for (const term of terms) {
      if (hay.includes(term)) matched += 1;
    }
    if (matched) hits.push({ row, matched });
  }
  hits.sort((a, b) => (b.matched - a.matched) || (clicks(b.row) - clicks(a.row)));
  const page = hits.slice(offset, offset + limit).map((hit) => hit.row);
  return {
    total: Math.min(hits.length, cap),
    relaxed: true,
    videos: page.map((row) => ({
      u: row[0], t: row[1], d: row[2], th: row[5], du: row[6], s: row[7],
      c: clicks(row), g: row[8], tg: row[9] || '',
    })),
  };
}

async function searchIndex(env, url, ctx, knownMeta) {
  // Everything this request needs from the small index document: the searchable
  // count, the clicks. The caller usually read it already for the cache key.
  const meta = knownMeta || await readIndexMeta(env);
  const query = (url.searchParams.get('q') || '').trim().slice(0, 120);
  // 200 a page, not 60: a query with 332 matches used to say "332 matches" and
  // show sixty of them, because that is all one request returned.
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 30));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);

  if (!env.DB) {
    return json({ error: 'No video index is attached to this Worker.' }, 501);
  }

  if (!query) {
    // The empty query is the page's counter poll: it says whether the database can
    // be read as well as what the totals are, so the page can explain itself
    // instead of silently serving the export's older figures.
    const library = await readStats(env, meta);
    // One source of truth for "can it be read": the shared verdict a failed search
    // left behind. Comparing totals here was per-isolate, so the same outage answered
    // readable:true on one request and readable:false on the next.
    const unreadable = await libraryUnreadable(env);
    // Either witness is enough to say no, and neither can say yes on its own: the
    // page treats "readable" as advice and only a successful search as proof.
    const why = unreadable
      || (statsLookBehind ? 'the library total is behind the last one read' : '');
    // The banner is about one thing: can a search be answered? A usable snapshot
    // answers it with the database refusing every read, so this must not report the
    // database's health on its own - it reported "cannot be read" while searches
    // were returning results, and the banner then covered a working page.
    const searchable = searchableFromMeta(meta);
    return json({
      query: '', total: 0, library, discovered: 0, videos: [],
      readable: Boolean(searchable) || !why,
      source: searchable ? 'snapshot' : 'database',
      warning: searchable && why
        ? 'the database cannot be read; searches are answered from the last snapshot'
        : undefined,
      error: (!searchable && why) || undefined,
    });
  }

  // A search is also how the library grows. Before counting, this asks
  // Dailymotion's public API for the same words and inserts only the videos the
  // table has never seen - so searching something new leaves the library larger
  // than it was, which is what a discovery tool is for.
  let discovered = 0;
  let discoverError = '';
  let freshRows = [];
  if (url.searchParams.get('discover') === '1') {
    const found = await discoverVideos(env, query);
    discovered = found.added;
    if (found.error) discoverError = found.error;
    // In this request's hands already: the search below can return them without
    // waiting for the snapshot to go stale and be rebuilt.
    if (found.rows.length) freshRows = await appendRecentRows(env, found.rows);
  }
  const library = await readStats(env, meta);

  const terms = (query.toLowerCase().match(/[a-z0-9']+/g) || []).slice(0, 8);
  if (!terms.length) {
    return json({ query, total: 0, library, discovered, videos: [] });
  }

  // A search that was run is a search that was run, whether or not the database
  // can answer it. Counting it first is the difference between a number that moves
  // while the database is over its limit and one that sits still, and it costs one
  // KV read and one KV write.
  const logging = url.searchParams.get('log') === '1';
  if (logging) {
    try {
      const after = await bumpStats(env, 'total_searches', 1);
      if (after.total_searches) library.total_searches = after.total_searches;
    } catch (err) {
      // Counting the search is a nicety; failing it must not fail the search.
      console.error('[stats] bumpStats failed:', (err && (err.stack || err.message)) || err);
    }
  }

  // The cheap path: one KV read, the whole index already ordered the way the SQL
  // orders it. A stale or missing snapshot means D1 answers this request instead,
  // and the rebuild runs after the response so the next search is cheap.
  const snapshot = await loadIndexSnapshot(env, meta);
  if (snapshot) {
    if (snapshot.stale && ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(buildIndexSnapshot(env).catch((err) => {
        console.error('[index] snapshot refresh failed:', (err && err.message) || err);
      }));
    }
    // Keep the counter equal to what this path can return, even when the snapshot
    // was written by something that did not record its size.
    const recent = freshRows.length ? freshRows : await readRecentRows(env);
    const rows = withRecentRows(snapshot.rows, recent);
    if (searchableFromMeta(meta) !== rows.length) {
      await noteSearchableTotal(env, rows.length);
    }
    // The figure beside "matches" is what a search can return, and a snapshot that
    // has not been rebuilt yet is behind the videos D1 already holds: it can lift
    // the figure, never lower it.
    if (rows.length) library.total_videos = Math.max(Number(library.total_videos || 0), rows.length);
    // Clicks since the last build, so a video people are clicking is where it belongs.
    const answer = searchSnapshot({ rows }, terms, limit, offset, clickBoostsFromMeta(meta));
    if (logging) {
      try {
        await env.DB.prepare(
          'INSERT INTO search_history (query, result_count, searched_at) VALUES (?, ?, ?)'
        ).bind(query, answer.total, Date.now() / 1000).run();
      } catch (err) { /* the history is a nicety; the count already happened */ }
    }
    return json({
      query, total: answer.total, library, discovered, videos: answer.videos,
      source: 'snapshot',
      // The count is real matches, but only some of the words were found in them.
      relaxed: answer.relaxed || undefined,
      discover_error: discoverError || undefined,
    });
  }
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(buildIndexSnapshot(env).catch((err) => {
      console.error('[index] snapshot build failed:', (err && err.message) || err);
    }));
  }

  // LIKE wildcards inside a search term are escaped, so a term of "100%" is a
  // search for that text rather than for everything.
  const patterns = terms.map((term) => '%' + term.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%');
  const clause = patterns
    .map(() => "(lower(title) LIKE ? ESCAPE '\\' OR lower(description) LIKE ? ESCAPE '\\' "
      + "OR lower(tags) LIKE ? ESCAPE '\\')")
    .join(' AND ');
  const params = [];
  patterns.forEach((pattern) => params.push(pattern, pattern, pattern));

  // Only rows that are actually videos. About a quarter of the library is web
  // pages - support articles, forums, weather pages, pizza menus - collected by
  // an older import that stored any link it found. They are filtered out here so
  // a search never offers one, and a cleanup of the table can follow when the
  // database is accepting writes again.
  const videosOnly = clause + ' AND ' + videoHostClause();

  // Counting the matches is a full scan of the library (LIKE on three columns),
  // so it is done once, on the first page. Pages after it only need rows: the
  // page keeps the total from page one, and asking for it again on every one of
  // four paged requests was four scans for one search.
  // Counting every match is a scan of the whole library, and it was the single
  // biggest reader in the app: one "dubstep" search read 8,756 rows just to print
  // "328 matches". Capping the inner scan at 1000 rows keeps the number exact for
  // every ordinary search and costs far less, which is what stops the free daily
  // limit from running out in a day of browsing.
  let counted = null;
  let found = null;
  try {
    counted = offset > 0
      ? null
      : await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM videos WHERE ${videosOnly} LIMIT 1000)`
      ).bind(...params).first();

    found = await env.DB.prepare(
      'SELECT url, title, description, thumbnail, duration, source, click_count, tags, genre_json '
      + `FROM videos WHERE ${videosOnly} `
      + 'ORDER BY click_count DESC, relevance_score DESC, id DESC LIMIT ? OFFSET ?'
    ).bind(...params, limit, offset).all();
  } catch (err) {
    // The library could not be read. That is not the same as "no results": say so,
    // and still hand back the counters so the page does not fall back to zeros.
    const reason = String((err && err.message) || err).slice(0, 200);
    // Shared, not per isolate: the next request may land on a Worker that never saw
    // this failure, and it has to answer the same way.
    await noteLibraryUnreadable(env, reason);
    return json({
      error: 'The library could not be read just now.',
      detail: reason,
      query,
      total: 0,
      // The page reads this: it may say the library is unreadable, but it must not
      // replace the totals on screen with the bundled export's older ones.
      readable: false,
      library,
      discovered,
      videos: [],
    }, 503);
  }

  // A read that worked clears the shared verdict, so the banner goes away as soon as
  // the database answers again - this request (or any later one) may be the first.
  await noteLibraryReadable(env);

  const videos = (found.results || []).map((row) => ({
    u: row.url,
    t: row.title,
    d: row.description,
    th: row.thumbnail,
    du: row.duration,
    s: row.source,
    c: row.click_count,
    tg: row.tags,
    // The inferred genre, as the JSON export carries it: {n: name, c: confidence}.
    // It is the one column the database did not already have.
    g: parseGenre(row.genre_json),
  }));

  // Only searches a person made are kept: log=1 is sent by the page, so a crawler
  // following the URL cannot fill the history with its own queries.
  if (logging) {
    try {
      await env.DB.prepare(
        'INSERT INTO search_history (query, result_count, searched_at) VALUES (?, ?, ?)'
      ).bind(query, Number(counted && counted.n) || videos.length, Date.now() / 1000).run();
    } catch (err) { /* the history is a nicety; the count already happened above */ }
  }
  return json({
    query,
    total: counted ? (Number(counted.n) || 0) : Number(videos.length) + offset,
    library,
    discovered,
    discover_error: discoverError || undefined,
    videos,
  });
}

// Dailymotion's public API answers without a key or an account, and the library
// is already mostly Dailymotion, so the thumbnails, durations and URLs arrive in
// the same shape the existing rows use.
const DISCOVER_API = 'https://api.dailymotion.com/videos';

async function discoverVideos(env, query, limit = 20) {
  let doc;
  try {
    const api = DISCOVER_API
      + '?search=' + encodeURIComponent(query)
      + '&fields=id,title,url,description,thumbnail_360_url,duration'
      + '&sort=relevance&limit=' + limit;
    const response = await fetch(api, { headers: { accept: 'application/json' } });
    if (!response.ok) return { added: 0, rows: [], error: 'Dailymotion answered ' + response.status };
    doc = await response.json();
  } catch (err) {
    // Discovery failing must never fail the search, but it must not be silent either:
    // "added 0" has to mean "nothing was new", not "the write was refused".
    return { added: 0, rows: [], error: 'Dailymotion: ' + String((err && err.message) || err).slice(0, 150) };
  }

  const found = Array.isArray(doc && doc.list) ? doc.list : [];
  if (!found.length) return { added: 0, rows: [] };

  const statements = [];
  // Same order as statements, so the rows INSERT actually wrote can be handed back
  // to the search that is running right now.
  const pending = [];
  const seen = new Set();
  // A video the shipped index already lists is already in the library. Storing it again
  // would count it twice in the total, which is what made the figure 8,882 against 8,804.
  const shipped = await shippedUrlKeys(env);
  for (const row of found) {
    const link = String(row.url || '').trim();
    const title = String(row.title || '').trim();
    if (!link || !title || seen.has(link)) continue;
    if (shipped.has(videoKey(link))) continue;
    seen.add(link);
    const stored = {
      url: link,
      title: tidyText(title).slice(0, 300),
      description: tidyText(row.description).slice(0, 2000),
      thumbnail: String(row.thumbnail_360_url || ''),
      duration: formatSeconds(row.duration),
      source: 'Dailymotion',
      click_count: 0,
      tags: '',
      // Dailymotion does not say what genre a video is, so its words have to.
      genre: inferGenreFromText(title, row.description, ''),
    };
    pending.push(stored);
    statements.push(
      env.DB.prepare(
        'INSERT OR IGNORE INTO videos '
        + '(url, title, description, thumbnail, duration, source, platform, discovered_at, '
        + ' click_count, relevance_score, tags, genre_json) '
        + "VALUES (?, ?, ?, ?, ?, 'Dailymotion', 'Dailymotion', ?, 0, 0, '', ?)"
      ).bind(
        stored.url,
        stored.title,
        stored.description,
        stored.thumbnail,
        stored.duration,
        Date.now() / 1000,
        genreJson(stored.genre)
      )
    );
  }
  if (!statements.length) return { added: 0, rows: [] };

  // meta.changes counts the rows INSERT OR IGNORE actually wrote: a video the
  // library already had is ignored and not counted as new.
  let added = 0;
  const rows = [];
  try {
    const results = await env.DB.batch(statements);
    results.forEach((result, index) => {
      const changes = Number((result.meta && result.meta.changes) || 0);
      added += changes;
      if (changes && pending[index]) rows.push(snapshotRow(pending[index]));
    });
  } catch (err) {
    return { added: 0, rows: [], error: 'the database refused the insert: ' + String((err && err.message) || err).slice(0, 150) };
  }
  // A discovered video is a video in the library, so it is counted like any other. This
  // path stored rows without ever moving the total, which is why a search that found
  // twenty new videos could leave the library figure exactly where it was.
  if (added) await bumpVideoTotal(env, added);
  return { added, rows };
}

function formatSeconds(value) {
  const total = Math.round(Number(value) || 0);
  if (!total) return 'Unknown';
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes + ':' + String(seconds).padStart(2, '0');
}

async function syncSession(env, request, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (!env.DB && !env.STATS) return json({ error: 'No video index is attached to this Worker.' }, 501);

  // Codes are shown to people, so they stay short and typable: letters, digits
  // and dashes only.
  const code = String(url.searchParams.get('code') || '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 12);
  if (code.length < 4) return json({ error: 'A sync code is needed.' }, 400);

  if (request.method === 'GET') {
    // KV first: it answers while D1 is over its daily allowance, which is exactly
    // when a saved search is worth having.
    if (env.STATS) {
      try {
        const text = await env.STATS.get('sync:' + code);
        if (text) {
          const doc = JSON.parse(text);
          return json({ code, payload: doc.payload || null, updated_at: Number(doc.at) || 0 });
        }
      } catch (err) { /* fall back to the database copy */ }
    }
    try {
      // Newest save wins. Saves are appended rather than overwritten, because
      // updating a row in place makes D1 read it first - and a database that is
      // refusing reads would then refuse the save too.
      const row = await env.DB.prepare(
        'SELECT payload, updated_at FROM sync_saves WHERE code = ? ORDER BY id DESC LIMIT 1'
      ).bind(code).first();
      if (!row) {
        const older = await env.DB.prepare(
          'SELECT payload, updated_at FROM sync_sessions WHERE code = ?'
        ).bind(code).first();
        return json({
          code,
          payload: older ? older.payload : null,
          updated_at: older ? Number(older.updated_at) || 0 : 0,
        });
      }
      return json({
        code,
        payload: row ? row.payload : null,
        updated_at: row ? Number(row.updated_at) || 0 : 0,
      });
    } catch (err) {
      return json({ error: 'The saved search could not be read.' }, 503);
    }
  }

  if (request.method === 'POST') {
    const body = await request.json().catch(() => null);
    const payload = body && typeof body.payload === 'string' ? body.payload : '';
    if (!payload) return json({ error: 'There was nothing to save.' }, 400);

    // One write, no read, nothing for the database's daily limit to refuse.
    if (env.STATS) {
      try {
        await env.STATS.put('sync:' + code, JSON.stringify({
          payload: payload.slice(0, 200000),
          at: Date.now(),
        }));
        return json({ ok: true, code, stored: 'kv' });
      } catch (err) { /* try the database instead */ }
    }

    try {
      await env.DB.prepare(
        'INSERT INTO sync_saves (code, payload, updated_at) VALUES (?, ?, ?)'
      ).bind(code, payload.slice(0, 200000), Date.now()).run();
      return json({ ok: true, code, stored: 'db' });
    } catch (err) {
      // Nothing was stored anywhere: the page keeps the search and tries again.
      return json({
        error: 'The search could not be saved to the server.',
        detail: String((err && err.message) || err).slice(0, 200),
      }, 503);
    }
  }

  return json({ error: 'Only reading and saving are supported here.' }, 405);
}

async function ingestVideos(env, request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') {
    return json({ error: 'Send the videos as a POST body.' }, 405);
  }
  if (!env.DB) {
    return json({ error: 'No video index is attached to this Worker.' }, 501);
  }

  const body = await request.json().catch(() => null);
  // A search posts what every listing gave it - forty from the local service and forty
  // from Dailymotion is normal - and a cap of forty threw half of them away without
  // saying so.
  const list = Array.isArray(body && body.videos) ? body.videos.slice(0, 200) : [];
  if (!list.length) {
    return json({ error: 'No videos were given.' }, 400);
  }

  const statements = [];
  // Same order as statements: the rows the INSERT actually wrote are the ones that
  // belong in the overlay below.
  const pending = [];
  const seen = new Set();
  const shipped = await shippedUrlKeys(env);
  for (const video of list) {
    const link = String((video && video.url) || '').trim();
    const title = String((video && video.title) || '').trim();
    if (!/^https?:\/\//.test(link) || !title || seen.has(link)) continue;
    // A web page is not a video. The library once filled up with forum threads,
    // dictionaries and restaurant menus because anything with a URL was stored;
    // nothing that is not on a video host gets in again.
    if (!isVideoUrl(link)) continue;
    // Already shipped in the index: it is in the library, so storing it again would
    // count one video twice.
    if (shipped.has(videoKey(link))) continue;
    seen.add(link);
    const source = String((video.source) || 'YouTube').slice(0, 40);
    // A genre the listing states, or failing that one its words name - decided here so
    // it is in the index, not left for the page to guess again on every card.
    const genre = storedGenre(video.genre)
      || inferGenreFromText(title, video.description, video.tags);
    pending.push({
      url: link,
      title: tidyText(title).slice(0, 300),
      description: tidyText(video.description).slice(0, 2000),
      thumbnail: String(video.thumbnail || ''),
      duration: String(video.duration || 'Unknown'),
      source,
      click_count: 0,
      tags: '',
      genre,
    });
    statements.push(
      env.DB.prepare(
        'INSERT OR IGNORE INTO videos '
        + '(url, title, description, thumbnail, duration, source, platform, discovered_at, '
        + ' click_count, relevance_score, tags, genre_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, \'\', ?)'
      ).bind(
        link,
        tidyText(title).slice(0, 300),
        tidyText(video.description).slice(0, 2000),
        String(video.thumbnail || ''),
        String(video.duration || 'Unknown'),
        source,
        source,
        Date.now() / 1000,
        genreJson(genre)
      )
    );
  }
  if (!statements.length) {
    return json({ added: 0, library: await readStats(env) });
  }

  let added = 0;
  try {
    const results = await env.DB.batch(statements);
    const stored = [];
    results.forEach((result, index) => {
      const changes = Number((result.meta && result.meta.changes) || 0);
      added += changes;
      if (changes && pending[index]) stored.push(snapshotRow(pending[index]));
    });
    if (added) await bumpVideoTotal(env, added);
    // Writing the row is only half of storing it. A search reads the snapshot and the
    // overlay beside it, never the table, so without this a stored video stayed
    // unsearchable and uncounted until the next rebuild - which is exactly how a search
    // could show eighty listings and the next search still find two.
    if (stored.length) await appendRecentRows(env, stored);
  } catch (err) {
    // The reason is useful: a full disk, a locked table and an exhausted daily
    // limit all look identical from the page otherwise.
    return json({
      error: 'Those videos could not be stored.',
      detail: String((err && err.message) || err).slice(0, 300),
    }, 500);
  }
  return json({ added, library: await readStats(env) });
}

async function recordClick(env, request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') {
    return json({ error: 'Send the click as a POST body.' }, 405);
  }
  if (!env.DB) {
    return json({ error: 'No video index is attached to this Worker.' }, 501);
  }

  const body = await request.json().catch(() => null);
  const videoUrl = String((body && body.url) || '').trim().slice(0, 400);
  if (!videoUrl) {
    return json({ error: 'No video was given.' }, 400);
  }
  const title = String((body && body.title) || '').slice(0, 300);
  const query = String((body && body.query) || '').slice(0, 120);

  // Every click carries the id the page gave it. The click is stored under that
  // id first, and only a row that was actually new moves the counters. A click
  // the page sends again because it never saw the answer - a lost response, a
  // page closed mid-request, a queue flushed twice - lands on the same id and is
  // ignored, so the count can no longer run ahead of the clicks that happened.
  const eventId = String((body && body.id) || '').trim().slice(0, 80);
  if (!eventId) {
    return json({ error: 'A click needs an id.' }, 400);
  }

  // The click itself is counted in KV: one read, one write, no rows scanned and no
  // dependence on D1 being able to answer. The ids of the clicks already counted
  // travel in the same document, so sending the same click again finds its id and
  // writes nothing.
  const doc = await readCounters(env);
  if (!doc.v && !doc.s && !doc.c) {
    const seeded = await indexTotals(env);
    doc.v = seeded.total_videos;
    doc.s = seeded.total_searches;
    doc.c = seeded.total_clicks;
  }

  if (doc.ids.includes(eventId)) {
    return json({ ok: true, duplicate: true, library: statsFromDoc(doc) });
  }

  // The click is added by the database in one statement, not by writing the whole
  // document back: two clicks on two isolates each wrote the other's older total,
  // and the count then fell back on the next read.
  const bumped = await bumpD1Counter(env, 'total_clicks', 1, statsFromDoc(doc));
  if (!bumped) {
    // Nothing was counted: the page keeps the click and sends it again.
    return json({ ok: false, queued: true, library: null });
  }
  doc.ids.push(eventId);
  doc.c = Math.max(doc.c, bumped.total_clicks);
  const stored = await writeCounters(env, doc);
  if (!stored) {
    console.error('[stats] the click was counted but its KV cache was not written');
  }

  // The snapshot is ordered by clicks; waiting for the daily full pass would leave a
  // video people are clicking where it was for up to a day. This is one small KV
  // read-modify-write, and nothing in the index is re-sorted or rewritten.
  await noteClickBoost(env, videoUrl);

  // What the click teaches the library is secondary, and it is the part that needs
  // D1. A failure here no longer loses the click or holds the counter back.
  try {
    await env.DB.batch([
      env.DB.prepare('UPDATE videos SET click_count = click_count + 1 WHERE url = ?').bind(videoUrl),
      env.DB.prepare(
        'INSERT INTO learned_preferences (query, clicked_url, clicked_title, learned_at) VALUES (?, ?, ?, ?)'
      ).bind(query, videoUrl, title, Date.now() / 1000),
      env.DB.prepare(
        'INSERT INTO click_events (event_id, url, query, title, clicked_at, counted) VALUES (?, ?, ?, ?, ?, 1) '
        + 'ON CONFLICT(event_id) DO NOTHING'
      ).bind(eventId, videoUrl, query, title, Date.now()),
    ]);
  } catch (err) { /* the click is counted; the library catches up when D1 works */ }

  return json({ ok: true, duplicate: false, library: statsFromDoc(doc) });
}

// The same rules the page uses to name a genre from a card's own words, kept here so a
// name that is decided once is stored in the index rather than guessed again on every
// page load. Whole words only, with an optional plural: "rock climbing" is not rock.
const GENRE_RULES = [
  // Music first: when a listing is about music, a music genre wins a tie against a
  // content label.
  { genre: 'lo-fi', words: ['lofi', 'lo-fi', 'chillhop', 'jazzhop', 'study beats', 'lofi hip hop'] },
  { genre: 'ambient / chill', words: ['ambient', 'chillout', 'chill out', 'downtempo', 'new age', 'drone music', 'meditation', 'sleep music', 'relaxing music', 'rain sounds', 'white noise', 'asmr'] },
  { genre: 'jazz / soul / funk', words: ['jazz', 'bebop', 'bossa nova', 'swing', 'soul music', 'soul singer', 'neo soul', 'motown', 'funk music', 'funk band', 'boogie'] },
  { genre: 'blues', words: ['blues music', 'blues guitar', 'blues band', 'delta blues', 'chicago blues', 'boogie woogie'] },
  { genre: 'rock / metal', words: ['rock music', 'rock band', 'rock song', 'rock concert', 'classic rock', 'hard rock', 'indie rock', 'punk rock', 'alternative rock', 'post-rock', 'shoegaze', 'grunge', 'emo', 'heavy metal', 'metal band', 'death metal', 'black metal', 'metalcore', 'djent'] },
  { genre: 'punk', words: ['punk band', 'punk song', 'hardcore punk', 'pop punk'] },
  { genre: 'hip hop', words: ['hip hop', 'hip-hop', 'rap', 'freestyle', 'boom bap', 'grime', 'rap beat'] },
  { genre: 'trap', words: ['trap beat', 'trap music', 'trap remix', 'trap instrumental', 'drill beat'] },
  { genre: 'r&b', words: ['r&b', 'rnb', 'rhythm and blues', 'slow jam'] },
  { genre: 'gospel', words: ['gospel', 'worship music', 'choir', 'hymn'] },
  { genre: 'dubstep', words: ['dubstep', 'riddim', 'brostep', 'bass music'] },
  { genre: 'house', words: ['house music', 'deep house', 'tech house', 'afro house', 'progressive house', 'acid house', 'melodic house'] },
  { genre: 'techno', words: ['techno', 'minimal techno', 'hard techno'] },
  { genre: 'trance', words: ['trance', 'psytrance', 'uplifting trance'] },
  { genre: 'drum and bass', words: ['drum and bass', 'drum & bass', 'dnb', 'jungle', 'liquid dnb'] },
  { genre: 'edm', words: ['edm', 'electro', 'dance music', 'dj set', 'festival set', 'future bass', 'hardstyle', 'big room'] },
  { genre: 'disco', words: ['disco', 'nu disco', 'italo disco'] },
  { genre: 'afrobeat', words: ['afrobeat', 'afrobeats', 'amapiano', 'highlife', 'soukous', 'kizomba'] },
  { genre: 'latin', words: ['latin music', 'musica latina', 'salsa', 'bachata', 'reggaeton', 'cumbia', 'merengue', 'tango', 'bolero'] },
  { genre: 'reggae', words: ['reggae', 'dancehall', 'ska', 'roots reggae'] },
  { genre: 'country', words: ['country music', 'country song', 'bluegrass', 'honky tonk', 'outlaw country'] },
  { genre: 'folk', words: ['folk', 'celtic', 'singer-songwriter', 'acoustic cover', 'americana', 'irish trad'] },
  { genre: 'classical', words: ['classical', 'orchestra', 'orchestral', 'symphony', 'concerto', 'sonata', 'baroque', 'opera', 'chamber music', 'string quartet', 'choral'] },
  { genre: 'pop', words: ['pop song', 'pop music', 'pop hit', 'top 40', 'synth pop', 'city pop', 'indie pop', 'dance pop', 'j-pop'] },
  { genre: 'k-pop', words: ['kpop', 'k-pop'] },
  { genre: 'bollywood / desi', words: ['bollywood', 'hindi song', 'punjabi', 'bhangra', 'filmi'] },
  { genre: 'arabic / oriental', words: ['arabic music', 'arabic song', 'oriental', 'maqam'] },
  { genre: 'soundtrack / score', words: ['soundtrack', 'ost', 'film score', 'game music', 'cinematic', 'trailer music'] },
  { genre: 'chiptune', words: ['chiptune', '8-bit music', 'retro game music'] },
  { genre: 'vaporwave', words: ['vaporwave', 'synthwave', 'retrowave'] },
  { genre: 'experimental', words: ['experimental', 'avant-garde', 'noise music', 'idm', 'glitch', 'breakcore', 'industrial music'] },
  { genre: 'instrumental', words: ['instrumental', 'karaoke', 'backing track', 'piano cover', 'guitar cover', 'violin', 'cello', 'saxophone', 'flute', 'kalimba', 'ukulele', 'harmonica', 'accordion', 'sitar', 'tabla', 'fingerstyle', 'a cappella', 'acapella'] },
  // A music listing with no genre in its words is still music.
  { genre: 'music (unspecified)', words: ['music video', 'official video', 'lyric video', 'official audio', 'remix', 'album', 'single'] },
];

// What the video is, for the many rows that are not music at all. A separate list, not
// a list of names checked later: the kind of a label is decided where the label is, and
// written into the row, so no reader has to know the vocabulary to tell them apart.
const CONTENT_RULES = [
  { genre: 'tutorial / how-to', words: ['tutorial', 'how to', 'lesson', 'step by step', 'diy', 'repair', 'maintenance', 'restoration', 'guide'] },
  { genre: 'documentary', words: ['documentary', 'the story of', 'history of', 'explained'] },
  { genre: 'gameplay', words: ['gameplay', 'walkthrough', "let's play", 'speedrun', 'minecraft', 'fortnite', 'gta'] },
  { genre: 'film / trailer', words: ['trailer', 'teaser', 'movie clip', 'behind the scenes', 'short film'] },
  { genre: 'comedy', words: ['comedy', 'funny', 'prank', 'stand-up', 'meme', 'parody'] },
  { genre: 'news / politics', words: ['news', 'breaking', 'press conference', 'debate', 'interview'] },
  { genre: 'sports / fitness', words: ['highlights', 'goals', 'match', 'workout', 'fitness', 'gym', 'training'] },
  { genre: 'cooking', words: ['recipe', 'cooking', 'baking', 'kitchen', 'food'] },
  { genre: 'tech / review', words: ['review', 'unboxing', 'benchmark', 'gadget', 'smartphone', 'laptop', 'software'] },
  { genre: 'education / science', words: ['science', 'physics', 'math', 'chemistry', 'lecture', 'biology', 'space'] },
  { genre: 'travel / nature', words: ['travel', 'vlog', 'nature', 'drone footage', 'hiking', 'city tour'] },
  { genre: 'automotive', words: ['car', 'engine', 'motorcycle', 'drift', 'tractor'] },
  { genre: 'podcast / talk', words: ['podcast', 'talk show', 'q&a'] },
];

// The labels that say what a video is rather than what kind of music it is. Used when a
// stored genre has no kind (the migration writes one for every row); after that the row
// itself says which it is.
const CONTENT_LABELS = new Set(CONTENT_RULES.map((rule) => rule.genre));

function saysWord(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^a-z0-9])' + escaped + '(e?s)?($|[^a-z0-9])').test(text);
}

// Returns a genre in the shape the snapshot stores ("n", "c", "e"), or null when the
// words name none - a guess with nothing behind it is worse than an empty chip.
function inferGenreFromText(title, description, tags) {
  const head = String(title || '').toLowerCase();
  const hay = head + ' ' + String(description || '').toLowerCase()
    + ' ' + String(tags || '').toLowerCase();
  let best = null;
  // Music first, so a listing that names both a scene and a format keeps the scene.
  const consider = (rules, kind) => {
    for (const rule of rules) {
      const hits = rule.words.filter((word) => saysWord(hay, word));
      if (!hits.length) continue;
      // Named in the title is stronger evidence than mentioned in a description, and
      // more matching words is stronger still.
      const named = rule.words.some((word) => saysWord(head, word));
      const confidence = (named ? 0.6 : 0.5) + Math.min(0.2, 0.1 * (hits.length - 1));
      if (!best || confidence > best.confidence) {
        best = { genre: rule.genre, confidence, hit: hits[0], kind };
      }
    }
  };
  consider(GENRE_RULES, 'music');
  consider(CONTENT_RULES, 'content');
  if (!best) return null;
  return {
    n: best.genre,
    c: Number(Math.min(0.9, best.confidence).toFixed(2)),
    // Written every time: a reader looks at this, never at the label's name.
    k: best.kind,
    e: [[best.kind === 'content'
      ? 'What does the listing say this is?'
      : 'Does the listing name the genre?', 'mentions "' + best.hit + '"']],
  };
}

// A genre a listing already carries, in the shape the snapshot stores it ("n", "c").
// Ingest used to write every row with no genre at all, so a find the machine had
// already classified arrived in the library unclassified.
// The kind of a name that came from outside this Worker. This is the only place a name
// has to be looked up: nothing else about the row says what the label is, and a listing
// that calls something "cooking" supplies a word, not a kind.
function kindOfLabel(name) {
  return CONTENT_LABELS.has(name) ? 'content' : 'music';
}

// Every genre that leaves this function carries its kind, so no reader ever has to
// guess it from the label.
function storedGenre(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const name = value.trim().slice(0, 60);
    return name ? { n: name, k: kindOfLabel(name) } : null;
  }
  if (typeof value === 'object') {
    const name = String(value.genre || value.n || '').trim().slice(0, 60);
    if (!name) return null;
    const confidence = Number(value.confidence != null ? value.confidence : value.c) || 0;
    const out = {
      n: name,
      k: value.k === 'content' || value.k === 'music' ? value.k : kindOfLabel(name),
    };
    if (confidence) out.c = confidence;
    return out;
  }
  return null;
}

// The one way a genre reaches the database. A genre with no kind is given one here
// rather than stored half-formed, whichever path wrote it.
function genreJson(genre) {
  if (!genre || !genre.n) return null;
  const stamped = genre.k === 'content' || genre.k === 'music'
    ? genre
    : Object.assign({}, genre, { k: kindOfLabel(genre.n) });
  return JSON.stringify(stamped);
}

function parseGenre(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || !parsed.n) return null;
    // The kind is part of the row. Guessing it from the label's name here is what made
    // renaming a label dangerous, so a row without one is left exactly as it is - the
    // migration writes one for every row that had a genre before kinds existed.
    return parsed;
  } catch (err) {
    return null;
  }
}

// The counters and the clicks live in KV, not in D1. D1 bills in rows read, and
// the counters are read on page load, on every search and after every click, so
// they alone could run an account out of its free daily allowance - and once D1
// stops answering, storing a click stops too. KV bills in operations and allows
// far more of them, so one small document holds the totals and the ids of the
// clicks already counted, and D1 keeps only the videos.
const STATS_KEY = 'library';
const SEEN_CLICK_LIMIT = 200;

function statsFromDoc(doc) {
  return {
    total_videos: Number(doc.v) || 0,
    total_searches: Number(doc.s) || 0,
    total_clicks: Number(doc.c) || 0,
  };
}

// Every counter in one document: the live totals the page shows, the ids of the
// clicks already counted, and the last totals a search actually read - the floor
// that keeps a smaller figure from ever replacing a larger one. The floor used to be
// a second key, so every search read both.
function emptyCounters() {
  return { v: 0, s: 0, c: 0, ids: [], at: 0, snap: null };
}

async function readCounters(env) {
  if (!env.STATS) return emptyCounters();
  try {
    const text = await env.STATS.get(STATS_KEY);
    if (text) {
      const doc = JSON.parse(text);
      return {
        v: Number(doc.v) || 0,
        s: Number(doc.s) || 0,
        c: Number(doc.c) || 0,
        ids: Array.isArray(doc.ids) ? doc.ids.slice(-SEEN_CLICK_LIMIT) : [],
        at: Number(doc.at) || 0,
        snap: doc.snap && Number(doc.snap.v) ? doc.snap : null,
      };
    }
    // Migration: the totals document that used to sit beside this one. Read once,
    // then written back inside this document.
    const legacy = await env.STATS.get(LIBRARY_KEY);
    if (legacy) {
      const snap = JSON.parse(legacy);
      if (snap && Number(snap.v)) return { ...emptyCounters(), snap };
    }
    return emptyCounters();
  } catch (err) {
    return emptyCounters();
  }
}

async function writeCounters(env, doc) {
  if (!env.STATS) return false;
  try {
    await env.STATS.put(STATS_KEY, JSON.stringify({
      v: Number(doc.v) || 0,
      s: Number(doc.s) || 0,
      c: Number(doc.c) || 0,
      ids: (doc.ids || []).slice(-SEEN_CLICK_LIMIT),
      at: Date.now(),
      snap: doc.snap && Number(doc.snap.v) ? doc.snap : null,
    }));
    return true;
  } catch (err) {
    return false;
  }
}

// How many rows the shipped index actually holds. A counter only starts from whatever the
// library held the day it was seeded and then counts new ingests, so every re-export left
// it further behind (8,067 against 8,724). The number is read from the export's own
// library.json - a few hundred bytes, not the 3 MB index - and kept for ten minutes per
// isolate, because it changes only when the site is deployed again.
let shippedLibrary = { count: 0, at: 0 };

async function shippedCount(env) {
  if (shippedLibrary.count && Date.now() - shippedLibrary.at < 10 * 60 * 1000) {
    return shippedLibrary.count;
  }
  if (!env.ASSETS) return shippedLibrary.count;
  try {
    // The key list is the count that matters: the index can hold one video twice under two
    // links, and the library should count the video once.
    const response = await env.ASSETS.fetch(new Request('https://library.local/data/seen.json'));
    if (response.ok) {
      const entry = await response.json();
      const count = Number(entry && entry.count) || 0;
      if (count > 0) shippedLibrary = { count, at: Date.now() };
      return shippedLibrary.count;
    }
  } catch (err) { /* fall back to the row count */ }
  try {
    const response = await env.ASSETS.fetch(new Request('https://library.local/data/library.json'));
    if (!response.ok) return shippedLibrary.count;
    const entry = await response.json();
    const count = Number(entry && entry.count) || 0;
    if (count > 0) shippedLibrary = { count, at: Date.now() };
  } catch (err) { /* the counter answers without it */ }
  return shippedLibrary.count;
}

// The video total lives in D1, where one statement can add to it. It used to live in the
// same KV document as the search and click counts, and a KV write replaces the whole
// document: whichever counter wrote last won, so twenty discovered videos disappeared
// under the next search's write of an older figure. A search's count of searches cannot
// also decide how many videos there are.
async function d1Videos(env) {
  if (!env.DB) return 0;
  try {
    const row = await env.DB.prepare(
      'SELECT total_videos FROM library_stats WHERE id = 1'
    ).first();
    return Number(row && row.total_videos) || 0;
  } catch (err) {
    return 0;
  }
}

// Every path that stores videos counts them the same way, in one statement.
async function bumpVideoTotal(env, added) {
  if (!env.DB || !added) return;
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT OR IGNORE INTO library_stats (id, total_videos, total_searches, total_clicks) '
        + 'VALUES (1, 0, 0, 0)'
      ),
      env.DB.prepare('UPDATE library_stats SET total_videos = total_videos + ? WHERE id = 1')
        .bind(added),
    ]);
  } catch (err) { /* the library still grew; the page adds what it found */ }
}

// The database adds to the counter itself, in one statement. Two searches answered
// by two isolates used to read the same document, each add one, and each write the
// whole document back, so the second write erased the first - which is what made a
// count fall back on the next read. The KV copy is written beside it as a cache,
// and a value already in the cache is never lowered.
async function bumpD1Counter(env, field, amount, seed) {
  if (!env.DB) return null;
  const column = field === 'total_videos' || field === 'total_searches' || field === 'total_clicks'
    ? field : '';
  if (!column) return null;
  const v = Number(seed && seed.total_videos) || 0;
  const s = Number(seed && seed.total_searches) || 0;
  const c = Number(seed && seed.total_clicks) || 0;
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        'INSERT OR IGNORE INTO library_stats (id, total_videos, total_searches, total_clicks) '
        + 'VALUES (1, ?, ?, ?)'
      ).bind(v, s, c),
      // The cache is the floor for the video total only: the library's figure must
      // never sit below a video the page has already shown, so the row is raised to
      // it before the increment. Searches and clicks have no such floor - their
      // counters only ever grow, and a cache that drifted above them is not a number
      // the database should be stamped with.
      env.DB.prepare(
        'UPDATE library_stats SET total_videos = ? WHERE id = 1 AND total_videos < ?'
      ).bind(v, v),
      env.DB.prepare('UPDATE library_stats SET ' + column + ' = ' + column + ' + ? WHERE id = 1')
        .bind(amount),
      env.DB.prepare(
        'SELECT total_videos, total_searches, total_clicks FROM library_stats WHERE id = 1'
      ),
    ]);
    const last = results && results[results.length - 1];
    const row = last && (last.results || [])[0];
    if (!row) return null;
    return {
      total_videos: Number(row.total_videos) || 0,
      total_searches: Number(row.total_searches) || 0,
      total_clicks: Number(row.total_clicks) || 0,
    };
  } catch (err) {
    return null;
  }
}

// One read of the three totals D1 keeps. The KV document beside them is a cache:
// a search or a click counted on another isolate used to write its own stale copy
// over the others, which is what made a count fall back.
async function d1Totals(env) {
  if (!env.DB) return null;
  try {
    const row = await env.DB.prepare(
      'SELECT total_videos, total_searches, total_clicks FROM library_stats WHERE id = 1'
    ).first();
    return {
      total_videos: Number(row && row.total_videos) || 0,
      total_searches: Number(row && row.total_searches) || 0,
      total_clicks: Number(row && row.total_clicks) || 0,
    };
  } catch (err) {
    return null;
  }
}

// Raise the stored total to the shipped index, never lower it: a counter below what is
// served has drifted, a counter above it has counted new rows. The comparison is inside
// the statement, so two isolates rebasing at once cannot undo each other.
async function rebaseVideoTotal(env, count) {
  if (!env.DB || !count) return;
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT OR IGNORE INTO library_stats (id, total_videos, total_searches, total_clicks) '
        + 'VALUES (1, 0, 0, 0)'
      ),
      env.DB.prepare('UPDATE library_stats SET total_videos = ? WHERE id = 1 AND total_videos < ?')
        .bind(count, count),
    ]);
  } catch (err) { /* the page falls back to the shipped count */ }
}

// The library is what the index ships plus what the database holds that the index does
// not. Counting the overlap twice was invisible while the two grew apart; now that a
// discovery is counted as it happens, the overlap has to be measured. It is measured once
// per export - the rows the database holds are compared against the shipped keys - and
// after that the ingest path keeps new rows out of the overlap by refusing them.
// The marker remembers which export was reconciled, so a new export reconciles again.
const RECONCILE_VERSION = 4;

// The database kept `\u0026` where the index kept `&`, because a title arrived as escaped
// JSON text and was stored as given. Decoded on the way in, so the two sides say the same
// thing about a video.
function tidyText(text) {
  return String(text == null ? '' : text).replace(/\\u([0-9a-fA-F]{4})/g,
    (match, hex) => String.fromCharCode(parseInt(hex, 16)));
}

async function exactVideoTotal(env, shipped) {
  if (!env.DB || !shipped) return 0;
  const marker = String(shipped) + ':' + RECONCILE_VERSION;
  let reconciled = '';
  try { reconciled = env.STATS ? (await env.STATS.get('reconciled')) || '' : ''; } catch (err) {}
  if (reconciled === marker) return 0;
  const keys = await shippedUrlKeys(env);
  if (!keys.size) return 0;
  try {
    // Read the database in pages: a single answer is not guaranteed to carry every row,
    // and a total measured from half the table would be worse than the estimate it
    // replaces.
    let extra = 0;
    for (let offset = 0; offset < 200000; offset += 500) {
      const page = await env.DB.prepare('SELECT url FROM videos ORDER BY id LIMIT 500 OFFSET ?')
        .bind(offset).all();
      const rows = (page && page.results) || [];
      for (const row of rows) {
        if (!keys.has(videoKey(row.url))) extra += 1;
      }
      if (rows.length < 500) break;
    }
    const total = shipped + extra;
    await env.DB.batch([
      env.DB.prepare(
        'INSERT OR IGNORE INTO library_stats (id, total_videos, total_searches, total_clicks) '
        + 'VALUES (1, 0, 0, 0)'
      ),
      env.DB.prepare('UPDATE library_stats SET total_videos = ? WHERE id = 1').bind(total),
    ]);
    if (env.STATS) await env.STATS.put('reconciled', marker);
    return total;
  } catch (err) {
    return 0;
  }
}

// First use after this change: the database still holds the real totals, so they
// are copied across once and KV answers from then on. If D1 cannot be read either,
// the answer is zeroes and the page keeps showing what it already knows.
async function readStatsUnsafe(env, counters) {
  const doc = counters || await readCounters(env);
  if (!doc.v && !doc.s && !doc.c) {
    const seeded = await indexTotals(env);
    if (seeded.total_videos || seeded.total_searches || seeded.total_clicks) {
      await writeCounters(env, {
        ...doc, v: seeded.total_videos, s: seeded.total_searches, c: seeded.total_clicks,
      });
    }
  }
  const shipped = await shippedCount(env);
  const live = await d1Totals(env);
  let stored = live ? live.total_videos : await d1Videos(env);
  const exact = await exactVideoTotal(env, shipped);
  if (exact) stored = exact;
  if (shipped > stored) {
    await rebaseVideoTotal(env, shipped);
  }
  // D1 holds the totals and KV caches them: the larger of the two is what happened,
  // because a counter only ever climbs and a cached copy can only be behind.
  return {
    total_videos: Math.max(doc.v, shipped, stored),
    total_searches: Math.max(Number(doc.s) || 0, live ? live.total_searches : 0),
    total_clicks: Math.max(Number(doc.c) || 0, live ? live.total_clicks : 0),
  };
}

// The counters are decoration, and this runs before the search's own try/catch: a
// KV or D1 hiccup in here turned a query that could still be answered into a 500.
// One such 500 was seen on the live site (the next two identical calls answered
// 200) and could not be reproduced, so the failure is made harmless and loud
// rather than hunted in the dark: the search answers, the log says what broke.
// The last totals a search actually saw, kept in KV so a database that cannot be
// read does not make the page fall back to the bundled export's old numbers. One
// write every five minutes, not one per search: KV allows 1,000 a day.
const LIBRARY_KEY = 'library_snapshot';



async function saveLibrarySnapshot(env, library, counters) {
  if (!env.STATS || !library || !Number(library.total_videos)) return;
  try {
    // The caller already read this document to answer with; reading it again here was
    // one of the reads a search paid for.
    const current = counters || await readCounters(env);
    const existing = current.snap || null;
    // Never write a smaller total over a larger one: a read that fell back to the
    // export's 8,724 used to clobber a snapshot holding 11,854, and the page then
    // showed the smaller figure as if it were the library.
    if (existing && Number(existing.v) > Number(library.total_videos)) return;
    if (existing && Date.now() - Number(existing.at || 0) < 5 * 60 * 1000) return;
    await writeCounters(env, {
      ...current,
      snap: {
        v: library.total_videos, s: library.total_searches, c: library.total_clicks, at: Date.now(),
      },
    });
  } catch (err) {
    // Counters are decoration: a refused KV write must not fail a search.
  }
}

function snapshotAsLibrary(snapshot) {
  if (!snapshot) return null;
  return {
    total_videos: Number(snapshot.v) || 0,
    total_searches: Number(snapshot.s) || 0,
    total_clicks: Number(snapshot.c) || 0,
  };
}

// One row, not zero: `SELECT 1` costs nothing to read, so a spent daily row
// allowance answers it happily and the probe lies. Asking for a real row fails
// exactly when a search would.
async function d1Problem(env) {
  if (!env.DB) return 'no database is bound';
  try {
    await env.DB.prepare('SELECT 1 AS x FROM videos LIMIT 1').first();
    return '';
  } catch (err) {
    return String((err && err.message) || err).slice(0, 200);
  }
}

// True when the live count is behind the last one this Worker managed to read: the
// database is answering from something stale (a spent allowance makes its reads
// fail, and the helpers then fall back to the export's 8,724). Kept for the log;
// the answer the page gets comes from the shared verdict below, because this flag
// differs per isolate and flipped readable:true/false on consecutive requests.
let statsLookBehind = false;

// Why the library could not be read, shared through KV so every isolate agrees. A
// real row read is the only honest probe: a one-row SELECT still answers when the
// daily allowance is spent, so the failure itself is what gets recorded.
const D1_DOWN_KEY = 'library_unreadable';
const D1_DOWN_MS = 15 * 60 * 1000;   // a verdict older than this stops counting
let d1DownMarkedAt = 0;              // per isolate: keeps the writes cheap

async function noteLibraryUnreadable(env, reason) {
  if (!env.STATS) return;
  const now = Date.now();
  if (now - d1DownMarkedAt < 60 * 1000) return;   // one write a minute at most
  d1DownMarkedAt = now;
  try {
    await env.STATS.put(D1_DOWN_KEY, JSON.stringify({ at: now, reason: String(reason || '').slice(0, 200) }));
  } catch (err) {
    // KV refused the write: the page still gets readable:false on this response.
  }
}

async function noteLibraryReadable(env) {
  if (!env.STATS) return;
  try {
    if (await env.STATS.get(D1_DOWN_KEY)) await env.STATS.delete(D1_DOWN_KEY);
    d1DownMarkedAt = 0;
  } catch (err) {
    // Nothing to do: a stale verdict expires on its own after D1_DOWN_MS.
  }
}

async function libraryUnreadable(env) {
  if (!env.STATS) return null;
  try {
    const raw = await env.STATS.get(D1_DOWN_KEY);
    if (!raw) return null;
    const doc = JSON.parse(raw);
    if (!doc || Date.now() - Number(doc.at || 0) > D1_DOWN_MS) return null;
    return String(doc.reason || 'the library could not be read');
  } catch (err) {
    return null;
  }
}

async function readStats(env, meta) {
  const index = meta || await readIndexMeta(env);
  let counters = null;
  try {
    // One read for the live totals and the floor they are merged with.
    counters = await readCounters(env);
    const live = await readStatsUnsafe(env, counters);
    const stored = counters.snap;
    const fromSnapshot = snapshotAsLibrary(stored);
    if (!fromSnapshot) {
      statsLookBehind = false;
      if (Number(live.total_videos)) await saveLibrarySnapshot(env, live, counters);
      return await withSearchableTotal(env, live, index);
    }
    const behind = (Number(live.total_videos) || 0) < fromSnapshot.total_videos;
    statsLookBehind = behind;
    // Never lower a number that is already on screen: the snapshot holds the last
    // totals a search actually read, and the counters only ever grow.
    const merged = {
      total_videos: Math.max(fromSnapshot.total_videos, Number(live.total_videos) || 0),
      total_searches: Math.max(fromSnapshot.total_searches, Number(live.total_searches) || 0),
      total_clicks: Math.max(fromSnapshot.total_clicks, Number(live.total_clicks) || 0),
    };
    if (behind) {
      console.error('[stats] live total is behind the last snapshot:', live.total_videos,
        'vs', fromSnapshot.total_videos, '- answering with the snapshot');
    } else {
      await saveLibrarySnapshot(env, merged, counters);
    }
    return await withSearchableTotal(env, merged, index);
  } catch (err) {
    console.error('[stats] readStats failed:', (err && (err.stack || err.message)) || err);
    statsLookBehind = true;
    // With no totals at all the snapshot count is still a true answer: it is
    // exactly what a search can return.
    const fromSnapshot = snapshotAsLibrary(counters && counters.snap);
    const searchable = searchableFromMeta(index);
    if (fromSnapshot) return await withSearchableTotal(env, fromSnapshot, index);
    return { total_videos: searchable, total_searches: 0, total_clicks: 0 };
  }
}

// The D1 totals, kept only to seed KV once and to answer if KV is missing.
async function indexTotals(env) {
  if (!env.DB) return { total_videos: 0, total_searches: 0, total_clicks: 0 };
  try {
    const row = await env.DB.prepare(
      'SELECT total_videos, total_searches, total_clicks FROM library_stats WHERE id = 1'
    ).first();
    return {
      total_videos: Number(row && row.total_videos) || 0,
      total_searches: Number(row && row.total_searches) || 0,
      total_clicks: Number(row && row.total_clicks) || 0,
    };
  } catch (err) {
    return { total_videos: 0, total_searches: 0, total_clicks: 0 };
  }
}

// One atomic statement in D1 plus one cache write in KV, whatever is being counted.
async function bumpStats(env, field, amount) {
  const doc = await readCounters(env);
  if (!doc.v && !doc.s && !doc.c) {
    const seeded = await indexTotals(env);
    doc.v = seeded.total_videos;
    doc.s = seeded.total_searches;
    doc.c = seeded.total_clicks;
  }
  const after = await bumpD1Counter(env, field, amount, {
    total_videos: doc.v, total_searches: doc.s, total_clicks: doc.c,
  });
  if (after) {
    const merged = {
      ...doc,
      v: Math.max(doc.v, after.total_videos),
      s: Math.max(doc.s, after.total_searches),
      c: Math.max(doc.c, after.total_clicks),
    };
    await writeCounters(env, merged);
    return statsFromDoc(merged);
  }
  // D1 refused: the count still moves in the KV cache, so a page read while the
  // database is over its daily allowance still sees its searches run up.
  if (field === 'total_videos') doc.v += amount;
  else if (field === 'total_searches') doc.s += amount;
  else if (field === 'total_clicks') doc.c += amount;
  await writeCounters(env, doc);
  return statsFromDoc(doc);
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
