"""Boot the song stack on a Kaggle GPU with no internet at all.

Kaggle disables the network on every kernel pushed through its API - the
`enableInternet` field is ignored, which is a year-old open feature request - so the
usual boot (git clone, pip install, weight download) can never work there. This
script is the other way round: everything it needs is mounted from dataset sources
before the kernel starts, and nothing touches the network.

What has to be mounted (both created by tools\\kaggle_pack.ps1):

    /kaggle/input/<code dataset>/repo        this repository, no .git, no models
    /kaggle/input/<code dataset>/wheels      every dependency as a Linux wheel
    /kaggle/input/<code dataset>/ace-step    ACE-Step source, for --no-deps install
    /kaggle/input/<code dataset>/cloudflared-linux-amd64
    /kaggle/input/<weights dataset>/ACE-Step-v1-3.5B
    /kaggle/input/<weights dataset>/Qwen2.5-1.5B-Instruct

The kernel text the site pushes is a dozen lines that find this file and run it, so
the pushed code never changes when this one does.
"""

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import warnings

# Kaggle's own mistune and nbconvert are compiled under 3.13 after the run, while
# papermill writes the notebook back, and each emits a SyntaxWarning: "invalid escape
# sequence '\\|'" from /usr/local/.../mistune.py and "'\\_'" from nbconvert's
# filter_links.py. Those are the image's lines, not this boot's, and they land at the
# end of the console where the boot's own reason should be. Ignoring the category here
# and through PYTHONWARNINGS keeps them out of what a reader sees.
warnings.filterwarnings('ignore', category=SyntaxWarning)
os.environ.setdefault('PYTHONWARNINGS', 'ignore::SyntaxWarning')

WORK = '/kaggle/working' if os.path.isdir('/kaggle/working') else '.'
PORT = int(os.environ.get('SONG_PORT') or 8090)
VOICE_PORT = 8095


def say(*parts, **beyond):
    # The boot's console lines take print's own keywords (flush=True on the lines that
    # matter for a live tail), so they are passed through rather than dropped: a say()
    # that took no keywords raised TypeError on the copy line and ended the first run
    # that ever reached it.
    print(' '.join(str(p) for p in parts), **beyond)


# A cancelled session keeps nothing but its Output, so the boot's own lines go there
# too: "your session was cancelled" with no reason is what a run leaves behind
# otherwise, and boot.log is then the only place the last thing it printed survives.
def tee_boot_log():
    try:
        handle = open(os.path.join(WORK, 'boot.log'), 'w', encoding='utf-8',
                      errors='replace', buffering=1)
    except OSError:
        return

    class Tee:
        def __init__(self, *streams):
            self.streams = streams

        def write(self, text):
            for stream in self.streams:
                try:
                    stream.write(text)
                except Exception:
                    pass
            return len(text)

        def flush(self):
            for stream in self.streams:
                try:
                    stream.flush()
                except Exception:
                    pass

    sys.stdout = Tee(sys.__stdout__, handle)
    sys.stderr = Tee(sys.__stderr__, handle)


tee_boot_log()

# The console is the notebook's stdout, so the first line is printed before any
# mount is looked at: a session that shows nothing looks the same as one that is
# still waiting, and "Session is starting" is the session, not the cell. These
# lines say which boot this is and what it can see, and boot.log holds the same
# text, since a cancelled session keeps only its Output.
say('boot:', sys.version.split()[0], 'starting in', WORK)
say('boot: /kaggle/input holds',
    sorted(os.listdir('/kaggle/input')) if os.path.isdir('/kaggle/input') else 'nothing')
say('boot: the same lines go to', os.path.join(WORK, 'boot.log'))

# Every stage of the boot, twice: one JSON line appended to boot.jsonl in the Output,
# and one POST to the site so a page can show the stage while the session runs. Kaggle
# writes a session's output only when it ends - the wrong time to learn that the copy
# stalled - and the console is gone the moment the tab closes. The file is the record a
# pull gets afterwards; the POST is the same record while it is happening.
BOOT_JSONL = os.path.join(WORK, 'boot.jsonl')
BOOT_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
           '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')


# Read once, at the top: stage() posts with it on the very first line of the boot, the
# lease claims with it, and the join at the end uses it too. It used to be read near the
# end, which made stage('start') a NameError before anything else could run, and before
# that made claim_lease() write without a key.
join_key = (os.environ.get('SONG_JOIN_KEY') or '').strip()

def stage(name, detail=''):
    """Record one stage of the boot, in the Output and on the site."""
    line = {'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            'stage': name, 'detail': str(detail)}
    say('stage:', name, detail)
    try:
        with open(BOOT_JSONL, 'a', encoding='utf-8') as handle:
            handle.write(json.dumps(line, ensure_ascii=False) + '\n')
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as exc:
        say('could not append to', BOOT_JSONL, exc)
    target = (os.environ.get('SONG_PROGRESS_URL')
              or 'https://browser.bpiersing.workers.dev/api/gpu/stage').strip()
    key = globals().get('join_key', '')
    if not target or not key:
        return
    try:
        request = urllib.request.Request(target, data=json.dumps(line).encode(), headers={
            'content-type': 'application/json', 'user-agent': BOOT_UA,
            'x-join-key': key})
        with urllib.request.urlopen(request, timeout=10) as answer:
            answer.read(200)
    except Exception as exc:
        say('could not report the stage', name, exc)


stage('start', WORK)


def ask_for_a_run():
    """Ask the site to push a version whose cell attaches both datasets.

    Kaggle has no call that re-runs a saved version: a push writes the next one, and
    that version is the run that has the datasets. So a session without them asks for
    it instead of waiting on a mount that is not coming, and says what came back.
    """
    target = (os.environ.get('SONG_START_URL')
              or 'https://browser.bpiersing.workers.dev/api/gpu/start?force=1').strip()
    try:
        request = urllib.request.Request(target, data=b'{}', headers={
            'content-type': 'application/json', 'user-agent': BOOT_UA})
        with urllib.request.urlopen(request, timeout=120) as answer:
            said = answer.read(400).decode('utf-8', 'replace')
        say('asked for that run:', said[:300], flush=True)
        stage('batch', 'asked for a run with the datasets attached')
        return True
    except Exception as exc:
        say('could not ask for that run:', exc, flush=True)
        stage('batch', 'could not ask: %s' % exc)
        return False


# The two endpoints that keep a list of cards: the site's own, and the pool Worker it
# reads. Both are told, because a machine missing from either is a machine the site
# will not use.
POOL_TARGETS = (
    ('https://browser.bpiersing.workers.dev/api/song/endpoint', 'x-song-key'),
    ('https://song-pool.bpiersing.workers.dev/join', 'x-join-key'),
)


def tell_pool(url, join_key):
    """Tell the pool and the site that this card is behind `url`.

    Returns True when the pool Worker took the address. Cloudflare answers a bare
    urllib request with 403 "error code: 1010" before the key is looked at, and urllib
    prints only the status, so that block reads exactly like a wrong key - hence the
    browser-shaped user-agent.
    """
    live_url['value'] = url          # the renewals carry it from here on
    payload = json.dumps({'url': url, 'lease': LEASE_ID}).encode()
    told = False
    for target, header in POOL_TARGETS:
        request = urllib.request.Request(target, data=payload, headers={
            'content-type': 'application/json',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                          'AppleWebKit/537.36 (KHTML, like Gecko) '
                          'Chrome/131.0.0.0 Safari/537.36',
            header: join_key})
        try:
            with urllib.request.urlopen(request, timeout=20) as answer:
                say('joined', target.split('/')[2], answer.status)
                if target.endswith('/join'):
                    told = True
        except Exception as exc:
            say('could not join', target.split('/')[2], exc)
    return told


# A boot joins once, so a machine the pool drops - a tunnel that hiccuped, a Worker
# that was redeployed while the session slept - stayed off the list until the kernel
# was restarted, with the card still warm and serving. Re-posting the same address
# costs one request every couple of minutes and puts it back by itself.
def keep_joined(url, join_key, every=120):
    def loop():
        while True:
            time.sleep(every)
            if not tell_pool(url, join_key):
                say('the pool did not take the address this time; trying again in',
                    every, 'seconds')

    threading.Thread(target=loop, name='keep-joined', daemon=True).start()
    say('the pool is told this address every', every, 'seconds, so a drop is repaired')


def health_summary(state):
    """One line saying whether the model is loaded, and on which card.

    /health is a whole document, and the log used to cut it at 200 characters - which
    stopped before "loaded", so a run could not be judged from its own log.
    """
    if not state:
        return 'no readable /health JSON'
    loaded = 'loaded=' + str(bool(state.get('loaded')))
    if state.get('warming'):
        loaded += ' (warming, ' + str(state.get('warming_seconds') or 0) + 's)'
    if state.get('warm_failed'):
        loaded += ' (the warm failed)'
    card = 'device=' + str(state.get('device')) + ' gpu=' + str(state.get('gpu'))
    if state.get('vram_gb'):
        card += ' ' + str(state['vram_gb']) + 'GB'
    return (loaded + ' ' + card
            + ' dtype=' + str(state.get('dtype'))
            + ' checkpoint_present=' + str(state.get('checkpoint_present')))


def card_facts(state):
    """The card and the precision the load ran on, said where a failure is reported.

    A run that ends at SystemExit 4 said only "the model failed to load" and a log
    tail. Whether it failed on a T4 at float16 or on the CPU at a missing checkpoint
    is the first thing that decides what to do about it, and /health already knows.
    """
    if not state:
        return 'no readable /health, so the card and the dtype are unknown'
    facts = str(state.get('gpu') or '(no GPU name)') + ' on ' + str(state.get('device') or '?')
    if state.get('vram_gb'):
        facts += ', ' + str(state['vram_gb']) + ' GB'
    facts += ('; dtype it chose ' + str(state.get('dtype'))
              + ' (ACE_DTYPE=' + str(state.get('dtype_setting')) + ')')
    facts += '; checkpoint_present=' + str(state.get('checkpoint_present'))
    return facts


def mount(name, root='/kaggle/input'):
    """The first mounted path that holds a directory called this name, or ''.

    Three shapes reach /kaggle/input in this account: a kernel source at
    /kaggle/input/<slug>/models/<name>, a dataset pushed through the API at
    /kaggle/input/datasets/<owner>/<slug>/<name>, and, in some sessions, the
    short /kaggle/input/<slug>/<name>. A depth-limited walk covers all of them.
    The older search looked one or two folders deep, so a session whose
    /kaggle/input held only `datasets` never found ACE-Step-v1-3.5B there - it
    exited with "no ACE-Step weights" while the weights were mounted - and the
    same session did find the repository only because the pushed kernel passed
    SONG_CODE in.
    """
    wanted = name.lower()
    base = os.path.abspath(root)
    try:
        for current, dirs, files in os.walk(base):
            relative = os.path.relpath(current, base)
            depth = 0 if relative == os.curdir else relative.count(os.sep) + 1
            if depth >= 4:
                dirs[:] = []
                continue
            for entry in sorted(dirs):
                if entry.lower() == wanted:
                    return os.path.join(current, entry)
    except OSError:
        pass
    direct = os.path.join(root, name)
    return direct if os.path.exists(direct) else ''


def await_mount(name, minutes=None):
    """mount(), but wait for a dataset the session is still adding.

    Kaggle adds an attached dataset to a session while the notebook starts, so a
    press that runs the boot can look for a name that is not there yet. A
    SystemExit at that moment cut the add off, which is what "no mounted
    repository" and "no ACE-Step weights" were. The wait is bounded, and a name
    that never arrives still fails below with the message it always had.
    """
    found = mount(name)
    if found:
        return found
    budget = float(minutes or os.environ.get('SONG_WAIT_MOUNT_MIN') or 20)
    deadline = time.time() + budget * 60
    attempt = 0
    while not found and time.time() < deadline:
        attempt += 1
        seen = sorted(os.listdir('/kaggle/input')) if os.path.isdir('/kaggle/input') else []
        say('waiting for the mount: %s (attempt %d, %.0fs left, /kaggle/input holds %s)'
            % (name, attempt, deadline - time.time(), seen), flush=True)
        time.sleep(20)
        found = mount(name)
    return found


def free_gb(path):
    """Space left under a path; /kaggle/working is a fixed-size disk."""
    try:
        return shutil.disk_usage(path).free / (1024 ** 3)
    except OSError:
        return 0.0


def scratch_dir(want_gb):
    """A place for a download that is not the output.

    /kaggle/working is the Output and it is capped at 20 GB. The Hugging Face cache
    and the model it was fetched from are two copies of the same 10 GB, so keeping
    both there crossed the cap while the download was still running, and Kaggle
    cancelled the session before the model could ever load. The cache only has to
    outlive the download, and this disk is not saved, so it goes here instead.
    """
    for candidate in ('/kaggle/temp', '/tmp'):
        if os.path.isdir(candidate) and free_gb(candidate) >= want_gb:
            return candidate
    return WORK


def unzip_all(folder, dest, names=None):
    """Extract every .zip in a mounted dataset into dest, and return dest.

    Uploading with `--dir-mode zip` leaves the dataset as repo.zip / pylibs.zip
    rather than as directories - Kaggle does not unpack them - so the mount has to be
    expanded before anything can be imported from it. /kaggle/input is read-only, so
    the expansion goes to the working directory.
    """
    import zipfile
    os.makedirs(dest, exist_ok=True)
    if not os.path.isdir(folder):
        return dest
    for name in sorted(os.listdir(folder)):
        if not name.lower().endswith('.zip'):
            continue
        if names and not any(part in name.lower() for part in names):
            continue
        target = os.path.join(dest, name[:-4])
        if os.path.isdir(target):
            continue
        say('extracting', name, '...')
        with zipfile.ZipFile(os.path.join(folder, name)) as archive:
            archive.extractall(target)
        # A zip of a folder usually carries that folder as its root; lift the
        # contents up so the paths below are the same either way it was made.
        entries = os.listdir(target)
        if len(entries) == 1 and os.path.isdir(os.path.join(target, entries[0])):
            inner = os.path.join(target, entries[0])
            for item in os.listdir(inner):
                os.rename(os.path.join(inner, item), os.path.join(target, item))
            os.rmdir(inner)
    return dest


# --- the lease: one card serves, a duplicate stands down ---------------------
# The pool keeps gpu:lease = {"id", "url", "expires"}. A run that starts while another
# live lease owns the card exits here, before the 10 GB copy, so a stray press cannot
# spend the account's second GPU session on a duplicate.
#
# The lease is renewed on a thread of its own, every LEASE_RENEW_S seconds, for the whole
# life of the run - not by the 120-second re-post, which only starts once the tunnel is
# up. The repo copy and the model load happen before that and can outlast a short TTL,
# which would lapse the lease exactly while the card was loading: the window this is
# meant to protect. The TTL is not a guess either: it is three renewals of slack, or
# twice the load time this account last measured, whichever is longer.
LEASE_ID = '%d-%04x' % (int(time.time()), int.from_bytes(os.urandom(2), 'big'))
LEASE_RENEW_S = 60
# A tunnel is up minutes after the claim, never seconds: the copy and the warm come
# first. Ten minutes is past every good boot measured here, and short enough that a
# broken one stops blocking the pool.
LEASE_URL_GRACE_S = 600
BOOT_STARTED = time.time()
POOL_STATE = 'https://song-pool.bpiersing.workers.dev/state/'
LEASE_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
            '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
live_url = {'value': ''}


def read_state(key):
    try:
        with urllib.request.urlopen(POOL_STATE + key, timeout=10) as answer:
            raw = json.loads(answer.read(4000).decode('utf-8', 'replace'))
        return json.loads(raw.get('value') or 'null')
    except Exception:
        return None


def write_state(key, value):
    try:
        request = urllib.request.Request(
            POOL_STATE + key, data=json.dumps({'value': value}).encode(),
            headers={'content-type': 'application/json', 'user-agent': LEASE_UA,
                     'x-join-key': join_key})
        with urllib.request.urlopen(request, timeout=15) as answer:
            answer.read(200)
        return True
    except Exception as exc:
        say('state:', key, 'not written -', exc, flush=True)
        return False


def lease_ttl():
    measured = 0.0
    try:
        measured = float(read_state('gpu:load_seconds') or 0)
    except (TypeError, ValueError):
        measured = 0.0
    return max(3 * LEASE_RENEW_S, int(measured * 2) + LEASE_RENEW_S)


LEASE_TTL_S = lease_ttl()


def write_lease():
    claim = {'id': LEASE_ID, 'url': live_url['value'],
             'expires': int((time.time() + LEASE_TTL_S) * 1000)}
    return write_state('gpu:lease', json.dumps(claim))


def keep_lease():
    while True:
        time.sleep(LEASE_RENEW_S)
        lost = published_elsewhere()
        if lost:
            lose_the_card(lost)
        if not live_url['value'] and time.time() - BOOT_STARTED > LEASE_URL_GRACE_S:
            # A boot that never reached its tunnel cannot serve, and renewing anyway keeps
            # every other run standing down on a lease the site cannot reach: a run that
            # broke before the tunnel held the card until somebody killed it by hand. The
            # lease is dropped instead, so the next press gets a card.
            say('lease: no tunnel after', LEASE_URL_GRACE_S, 'seconds, so this card cannot',
                'serve - dropping the lease', flush=True)
            stage('lease', 'dropped: no tunnel after %d seconds' % LEASE_URL_GRACE_S)
            write_state('gpu:lease', 'null')
            return
        if not write_lease():
            say('lease: renewing again in', LEASE_RENEW_S, 'seconds', flush=True)


def lease_age_s(claim):
    """How long ago the holder claimed, read from its id ('<epoch>-<hex>'), or 0."""
    try:
        return max(0.0, time.time() - float(str(claim.get('id') or '').split('-')[0]))
    except (TypeError, ValueError):
        return 0.0


def stand_down(holder=''):
    say('lease: another card holds it' + (': %s' % holder if holder else ''),
        '- this run stands down', flush=True)
    stage('lease', 'stood down: %s owns the card' % (holder or 'another run'))
    raise SystemExit(0)


def published_elsewhere():
    """The lease, when a different card has published a URL and so owns the pool.

    A lease with no URL is a boot in progress, and two of those can overlap: the pool
    lets one be replaced while it is still a placeholder, because the one that broke
    last time renews for ever. The card that reaches its tunnel first owns the pool, so
    any other boot reads this as its cue to stop instead of serving a second card.
    """
    held = read_state('gpu:lease') or {}
    if (isinstance(held, dict) and held.get('id') and held.get('id') != LEASE_ID
            and str(held.get('url') or '').strip()
            and float(held.get('expires') or 0) > time.time() * 1000):
        return held
    return None


def lose_the_card(held):
    """End this run: another boot published its tunnel first, so only it serves.

    os._exit rather than SystemExit: the lease thread is a daemon, and a raise here
    would end only the thread and leave the service behind a tunnel the pool does not
    point at - the exact second card this is meant to prevent.
    """
    say('lease:', held.get('id'), 'published', held.get('url'),
        'first - this run stands down instead of serving', flush=True)
    stage('lease', 'stood down: %s published a tunnel first' % held.get('id'))
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)


def claim_lease(attempts=4):
    for _attempt in range(attempts):
        other = read_state('gpu:lease') or {}
        if (isinstance(other, dict) and other.get('id') and other.get('id') != LEASE_ID
                and float(other.get('expires') or 0) > time.time() * 1000):
            # A holder with no URL has published nothing to serve: past the grace it is a
            # boot that broke before its tunnel, and the lease is taken over rather than
            # left to block the pool for as long as that session happens to live.
            if str(other.get('url') or '').strip() or lease_age_s(other) <= LEASE_URL_GRACE_S:
                say('another card is serving this pool:', other.get('url') or other.get('id'),
                    '- this run stands down', flush=True)
                stage('lease', 'stood down: %s owns the card' % other.get('id'))
                raise SystemExit(0)
            say('lease: %s has held it for %d seconds with no tunnel - taking it over'
                % (other.get('id'), int(lease_age_s(other))), flush=True)
            write_state('gpu:lease', 'null')
            continue
        if write_lease():
            say('lease:', LEASE_ID, 'claimed; renewed every', LEASE_RENEW_S,
                'seconds for', LEASE_TTL_S, 'seconds at a time', flush=True)
            threading.Thread(target=keep_lease, name='keep-lease', daemon=True).start()
            return
        # The write was refused with 409: between the read above and this write another
        # run took the lease, so the pool will not let this one have it. Booting anyway
        # left two cards serving and the site pressing whichever the lease named, so a
        # claim that is not granted now ends the run - after a retry, in case the lease
        # lapsed on its own between the read and the write.
        time.sleep(2)
    held = read_state('gpu:lease') or {}
    stand_down(held.get('id') if isinstance(held, dict) else '')


claim_lease()


CODE = os.environ.get('SONG_CODE') or await_mount('repo')
if not CODE or not os.path.isdir(CODE):
    # The dataset may be mounted as zips instead of directories, which is what the
    # first real run hit: the mount existed, repo/ inside it did not.
    code_mount = os.path.join('/kaggle/input', 'song-gpu-code')
    if os.path.isdir(code_mount):
        packed = unzip_all(code_mount, os.path.join(WORK, 'pack'))
        candidate = os.path.join(packed, 'repo')
        if os.path.isdir(candidate):
            CODE = candidate
        else:
            say('extracted', packed, 'but there is no repo/ in it:',
                sorted(os.listdir(packed))[:10])
if not CODE or not os.path.isdir(CODE):
    raise SystemExit('no mounted repository: expected /kaggle/input/<code dataset>/repo or '
                     'repo.zip. Run tools\\kaggle_pack.ps1 and attach song-gpu-code to the kernel.')


# /kaggle/input is read-only, and the service writes inside its own tree (the wav it
# renders, and the weights folder on a machine that has to fetch them), so the
# repository is copied into the working directory and everything runs from the copy.
MOUNTED = CODE
PACKED = os.path.dirname(MOUNTED)

# Said before the copy, not after it: a missing binary used to surface only at the tunnel
# step, once 10 GB had been copied. PACKED is the parent of the repo the boot actually
# resolved, so this looks at the right dataset whether it arrived as directories or as
# repo.zip and was just unpacked, and it needs no wait of its own - await_mount has
# already done that.
packed_binary = ''
for candidate in ('cloudflared-linux-amd64', 'cloudflared.zip'):
    if os.path.isfile(os.path.join(PACKED, candidate)):
        packed_binary = os.path.join(PACKED, candidate)
        break
say('preflight repo:', MOUNTED, '(%d entries)' % len(os.listdir(MOUNTED)))
say('preflight cloudflared:', packed_binary or 'MISSING next to the repo')
if not packed_binary:
    held = (sorted(os.listdir('/kaggle/input'))[:10] if os.path.isdir('/kaggle/input')
            else 'no /kaggle/input in this session')
    raise SystemExit('no cloudflared-linux-amd64 or cloudflared.zip in ' + PACKED
                     + '; /kaggle/input holds ' + repr(held))

REPO = os.path.join(WORK, 'repo')
if os.path.abspath(MOUNTED) != os.path.abspath(REPO):
    say('copying the repository into', REPO, '...')
    shutil.copytree(MOUNTED, REPO, dirs_exist_ok=True)
else:
    REPO = MOUNTED
SERVICE = os.path.join(REPO, 'song_service')
say('repo:', REPO, '(mounted at', MOUNTED + ')')

# --- no network, by design --------------------------------------------------
# Said out loud because the previous failure was a DNS error 30 seconds in, which
# says nothing about what is wrong.
NETWORK = False
try:
    socket.create_connection(('huggingface.co', 443), timeout=5).close()
    NETWORK = True
    say('this kernel does have internet; what is mounted is used first either way')
except Exception:
    say('no internet in this kernel, which is expected here: everything comes from /kaggle/input')

# --- the packages -----------------------------------------------------------
# Not a pip install: the dependencies are already unpacked into a directory beside
# the repo by tools\kaggle_pack.ps1, built for Linux and for this Python, so the
# kernel only has to put them on sys.path. A pip run would need a local wheel index
# and would still have to compile anything without a binary; this needs neither.
PYLIBS = os.path.join(PACKED, 'pylibs')
if os.path.isdir(PYLIBS):
    sys.path.insert(0, PYLIBS)
    say('packages:', PYLIBS, '(' + str(len(os.listdir(PYLIBS))) + ' entries)')
else:
    say('no pylibs beside the repo:', PYLIBS, '- it will use only what Kaggle ships')

ace = os.path.join(PACKED, 'ace-step')
if os.path.isdir(ace):
    sys.path.insert(0, ace)
    say('ACE-Step source:', ace)
else:
    raise SystemExit('no ACE-Step source beside the repo: ' + ace)

# The service runs as a child process, and a child does not inherit sys.path - only
# the environment. Both directories have to be exported or the service cannot see
# them, while this boot process can: that is what `No module named 'flask_cors'`
# was, with the package sitting in pylibs the whole time.
packaged = [p for p in (PYLIBS, ace) if os.path.isdir(p)]
inherited = os.environ.get('PYTHONPATH', '')
os.environ['PYTHONPATH'] = os.pathsep.join(packaged + ([inherited] if inherited else []))
# app.py puts its own vendored checkout on sys.path first, and a copy of that checkout
# inside the repository is not always complete: the packaged one had no acestep/models,
# so the service warmed with "No module named 'acestep.models'" while the mounted tree
# beside it was whole. Naming the mounted tree leaves nothing to chance.
os.environ['ACE_REPO'] = ace
say('ACE_REPO for the services:', ace)
say('PYTHONPATH for the services:', os.environ['PYTHONPATH'])

# --- the weights ------------------------------------------------------------
# Session options -> Persistence -> Files keeps /kaggle/working between sessions,
# and the checkpoint below is what puts the model in it. Once a session has made
# that copy, the next one starts from it: the dataset add is then only watchdog
# work, not the way the model arrives. Without persistence the directory is gone
# and the mounted tree is used, exactly as before.
persisted = os.path.join(WORK, 'models', 'ACE-Step-v1-3.5B')
# A copy that was cut off - a session stopped, a disk filled - leaves a directory that
# looks exactly like a whole one, and serving from it is stale, half a model. The marker
# is written only after copytree returns, and it records how many files that copy had: a
# tree with fewer files than the marker is a partial copy and is not used.
persisted_marker = os.path.join(WORK, 'models', '.copied.json')


def persisted_is_whole():
    """True only for a copy this boot finished writing."""
    try:
        with open(persisted_marker, encoding='utf-8') as handle:
            marker = json.load(handle)
    except (OSError, ValueError):
        return False
    recorded = int(marker.get('files') or 0)
    if recorded <= 0 or not os.path.isdir(persisted):
        return False
    found = 0
    for _folder, _dirs, names in os.walk(persisted):
        found += len(names)
    return found >= recorded


if persisted_is_whole():
    weights = persisted
    say('weights: using the persisted copy at', persisted, flush=True)
elif os.path.isdir(persisted):
    say('weights: %s is not a finished copy, so the mounted tree is used' % persisted)
    weights = mount('ACE-Step-v1-3.5B')
else:
    weights = mount('ACE-Step-v1-3.5B')
weights_mount = ''
if not weights:
    weights_mount = (await_mount('song-gpu-weights')
                     or os.path.join('/kaggle/input', 'song-gpu-weights'))
# A mounted dataset is still being filled while the notebook starts: Kaggle adds it
# to the session, and a press that runs this boot can land before that add has
# finished. The tree then exists with the model folder still missing, and the
# SystemExit below ended the session with "no ACE-Step weights" while 10.59 GiB were
# still arriving - the add is the download, and it is cut off when the boot exits.
# Waiting for the tree is what that press wanted: this same boot is the one that
# warms the model and publishes the card, so the session is kept.
zipped_weights = False
if os.path.isdir(weights_mount):
    try:
        zipped_weights = any(name.lower().endswith('.zip')
                             for name in os.listdir(weights_mount))
    except OSError:
        zipped_weights = False
if not weights and os.path.isdir(weights_mount) and not zipped_weights:
    # The add is a 10.59 GiB download and no clock here can predict it, so the wait is
    # 15-minute windows that renew while the tree is still growing: a boot that ends on
    # one fixed deadline ends mid-download, and the run that does that leaves "no
    # ACE-Step weights" behind while the add is still arriving. A whole window with no
    # new bytes ends the wait instead, so a stalled mount cannot hold the session.
    window = float(os.environ.get('SONG_WAIT_WEIGHTS_MIN') or 15)
    last_bytes = -1
    deadline = time.time() + window * 60
    while not weights:
        seen = 0
        count = 0
        for folder, _dirs, files in os.walk(weights_mount):
            for filename in files:
                count += 1
                try:
                    seen += os.path.getsize(os.path.join(folder, filename))
                except OSError:
                    pass
        say('waiting for the weights to finish arriving: %.1f GB, %d files in %s '
            '(%.0fs left in this %.0f-minute window)'
            % (seen / (1024 ** 3), count, weights_mount,
               deadline - time.time(), window), flush=True)
        if time.time() >= deadline:
            if seen <= last_bytes:
                say('nothing new has arrived in a whole window, so this wait ends')
                break
            say('still arriving: %.1f GB, %d files - another %.0f minutes'
                % (seen / (1024 ** 3), count, window), flush=True)
            stage('weights', 'still arriving: %.1f GB, %d files' % (seen / (1024 ** 3), count))
            deadline = time.time() + window * 60
        last_bytes = max(last_bytes, seen)
        time.sleep(20)
        weights = mount('ACE-Step-v1-3.5B')
if not weights and os.path.isdir(weights_mount):
    # Zipped weights are extracted here too; only the ACE-Step tree is unpacked,
    # because the lyricist is optional and 7.7 GB already fills the working disk.
    packed_weights = unzip_all(weights_mount, os.path.join(WORK, 'weights'), names=('ace-step',))
    for name in sorted(os.listdir(packed_weights)):
        if name.lower().startswith('ace-step'):
            weights = os.path.join(packed_weights, name)
            break
if weights and not os.path.isdir(persisted) and not weights.startswith(WORK):
    # Session options -> Persistence -> Files keeps /kaggle/working between
    # sessions, and this copy is what makes that persistence mean anything: made
    # once, the next session finds it at `persisted` and skips the 10.59 GiB add
    # of the dataset. It is only made when the disk has room for it, so it cannot
    # fill the working disk and take the service down with it.
    room = free_gb(WORK)
    if room >= 10:
        say('copying the model into %s (%.1f GB free)' % (persisted, room))
        stage('copy', 'started into %s (%.1f GB free)' % (persisted, room))
        try:
            shutil.copytree(weights, persisted)
            copies = 0
            for _folder, _dirs, names in os.walk(persisted):
                copies += len(names)
            with open(persisted_marker, 'w', encoding='utf-8') as handle:
                json.dump({'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                           'source': weights, 'files': copies}, handle)
            say('the model is copied:', persisted, '(%d files)' % copies, flush=True)
            stage('copy', 'done: %s (%d files)' % (persisted, copies))
            # Load from the copy in this session too, not only the next one. The mount is
            # a FUSE filesystem, and safetensors maps the weights instead of reading them
            # in one go: 7.9 GB of mapped pages served one fault at a time through FUSE is
            # what held /health at "warming" for 7 minutes with warm_failed still null
            # (the T4 log: warming_seconds 417, loaded false, checkpoint the mount). The
            # copy finished in seconds on the same disk, so the load reads it from there.
            weights = persisted
            say('loading from the copy at', persisted, flush=True)
        except (OSError, shutil.Error) as exc:
            say('the copy did not finish:', exc, flush=True)
            stage('copy', 'failed: %s' % exc)
    else:
        say('not copying the model into %s: %.1f GB free' % (persisted, room))
        stage('copy', 'skipped: %.1f GB free' % room)
stage('weights', weights or 'none')
if not weights and NETWORK:
    # Nothing mounted to read, but this kernel can still fetch: the dataset is the
    # offline path, not the only one. install.py is what a PC runs, so the versions it
    # resolves are the same ones.
    # The music model is the one the service cannot start without, and it is the
    # larger of the two; the lyricist is optional, so it is fetched only when the disk
    # has room for both. Filling the working disk half way through would leave the
    # kernel with nothing to serve, which is worse than starting without lyrics.
    room = free_gb(WORK)
    say('no mounted weights, and the kernel has internet: fetching them from Hugging Face',
        '(%.1f GB free in %s)' % (room, WORK))
    if room < 10:
        raise SystemExit('only %.1f GB free in %s, and the ACE-Step weights are ~8 GB: '
                         'attach the weights dataset instead of downloading them'
                         % (room, WORK))
    os.environ['HF_HOME'] = os.path.join(scratch_dir(12), 'hf')
    say('the Hugging Face cache goes to', os.environ['HF_HOME'],
        'so the output holds one copy of the weights, not two')
    installer = os.path.join(SERVICE, 'install.py')
    only = [] if room >= 14 else ['--only', 'ACE-Step']
    say('fetching:', 'everything the manifest lists' if not only else 'the music model only')
    fetched = subprocess.run([sys.executable, installer, '--weights'] + only, cwd=REPO)
    candidate = os.path.join(SERVICE, 'models', 'ACE-Step-v1-3.5B')
    if fetched.returncode == 0 and os.path.isdir(candidate):
        weights = candidate
    else:
        say('the download did not finish:', fetched.returncode)
if not weights:
    # The datasets are missing from this session, so nothing here can warm a model.
    # Waiting on a mount that is not attached is the silent run this replaces: it asks
    # the site for the batch run that does attach them, prints what came back, and then
    # fails with the reason instead of sitting there.
    say('no ACE-Step weights are mounted in this session, so it cannot serve a song.')
    asked = ask_for_a_run()
    if asked:
        raise SystemExit('no ACE-Step weights here: a run with the datasets attached was '
                         'asked for, and its boot.log and boot.jsonl are what a pull of '
                         'it will get')
    raise SystemExit('no ACE-Step weights: attach the weights dataset to this kernel, '
                     'or run it in one that has the internet')
# --- keep the weights where Kaggle can save them ----------------------------
# /kaggle/working is the only directory a run writes back as its Output, and an
# Output dataset is the one way the weights survive a session without uploading them
# from a PC. Six folders down (repo/song_service/models) they are hard to pick in the
# Output tab, so the directory moves to the root of the output under the name a
# dataset needs, ACE-Step-v1-3.5B at its top. A rename on the same disk: no bytes are
# copied and nothing is fetched again.
os.environ['ACE_CHECKPOINT'] = weights
if weights.startswith(os.path.join(SERVICE, 'models')):
    beside_output = os.path.join(WORK, 'models')
    try:
        if not os.path.isdir(beside_output):
            os.rename(os.path.join(SERVICE, 'models'), beside_output)
        weights = weights.replace(os.path.join(SERVICE, 'models'), beside_output, 1)
        os.environ['ACE_CHECKPOINT'] = weights
        say('weights are in the output at', weights)
        say('stop this run, then New Dataset from the Output tab and pick models/')
    except OSError as exc:
        say('left the weights where they were:', exc)
# The Hub cache keeps its own copy of every file it fetched, and the output is
# capped: two copies of 11 GB crossed that cap while the download was still running.
# The cache now lives on the scratch disk, so this only has to clear what an older
# boot left in the output, and what is left on the scratch disk either way.
cache = os.environ.get('HF_HOME') or ''
if cache and os.path.isdir(cache):
    shutil.rmtree(cache, ignore_errors=True)
    say('dropped the Hugging Face cache now the model is in place')
lyrics = mount('Qwen2.5-1.5B-Instruct')
if not lyrics:
    # The code dataset is uploaded as zips, so unzip_all above already lifted the
    # lyricist into PACKED - but mount() only walks /kaggle/input, so it reported
    # nothing and the boot left SONG_LYRICS_MODEL unset. lyrics.py then fell back to
    # the Hub id, and a fit on a kernel without huggingface.co answered "couldn't
    # connect to 'https://huggingface.co' to load the files".
    candidate = os.path.join(PACKED, 'Qwen2.5-1.5B-Instruct')
    lyrics = candidate if os.path.isdir(candidate) else ''
def point_manifest_at(repo, model_path):
    """Point models.json's lyrics entry at the mounted lyricist.

    lyrics.py resolves the lyric model from models.json: the entry's target is joined
    with the repository root, and when that directory is absent it falls back to the Hub
    repo id. On a card the weights are mounted, never installed under
    song_service/models, so a fit reached huggingface.co and the page answered "couldn't
    connect to 'https://huggingface.co' to load the files". SONG_LYRICS_MODEL was set for
    exactly this and the service never read it; the manifest is what it reads, so the
    manifest is what gets the path. The target may be absolute - os.path.join(repo,
    '/kaggle/input/...') is that path - which is how a mount is named here.
    """
    path = os.path.join(repo, 'song_service', 'models.json')
    try:
        with open(path, encoding='utf-8') as handle:
            manifest = json.load(handle)
    except (OSError, ValueError) as exc:
        say('could not read the model manifest:', exc)
        return False
    pointed = 0
    for model in manifest.get('models') or []:
        if model.get('kind') == 'lyrics':
            model['target'] = model_path
            pointed += 1
    if not pointed:
        say('the model manifest has no lyrics entry, so', model_path, 'is not used')
        return False
    try:
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(manifest, handle, indent=2)
            handle.write('\n')
    except OSError as exc:
        say('could not write the model manifest:', exc)
        return False
    say('lyricist manifest:', path, '->', model_path)
    return True


if lyrics:
    # transformers reads this directory instead of reaching for the hub.
    os.environ['SONG_LYRICS_MODEL'] = lyrics
    os.environ['HF_HOME'] = os.path.join(scratch_dir(2), 'hf')
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    os.environ['HF_HUB_OFFLINE'] = '1'
    # The service reads models.json, not the environment, so the mounted path goes in
    # there too: without it the lyricist is the Hub id and the fit cannot load it.
    point_manifest_at(REPO, lyrics)
say('lyricist:', lyrics or 'not mounted, so writing the lyrics would reach for the hub')
say('weights:', weights)

# --- the service ------------------------------------------------------------
# A warm failure used to end the run there and then. It is retried once at float16
# first: bfloat16 has no kernel on a T4 (compute 7.5), and a load that picked it
# would otherwise cost the whole session for want of a second attempt.
os.environ.update(SONG_PORT=str(PORT), SONG_HOST='0.0.0.0', SONG_WARM='1')
# The device gate compares a browser's key with DEVICE_KEY, else build/device_key - and a
# card has neither, because build/ is not packed. It made its own key, which only its own
# loopback can read, so a browser paired with the PC was refused every song the card
# served: "This device is not authorised for playback and downloads". The cell carries
# the PC's key, so the pairing holds on whichever card answers.
carried_key = (os.environ.get('SONG_DEVICE_KEY') or '').strip()
if carried_key:
    os.environ['DEVICE_KEY'] = carried_key


def publish_device_key(key):
    """Tell the site the key this machine serves, so a card can carry the same one.

    The browser used to publish it, and a browser keeps whatever key it was paired with
    once - so a stale one was written in, every card was then told to use it, and the
    machine that owns the key was the one being refused. This only runs where the key
    file is, which is the machine that owns it, and the join key is what lets it in.
    """
    site = (os.environ.get('SONG_SITE_URL')
            or 'https://browser.bpiersing.workers.dev').strip().rstrip('/')
    if not key or not join_key or not site:
        return False
    try:
        request = urllib.request.Request(
            site + '/api/gpu/device-key', data=json.dumps({'key': key}).encode(),
            headers={'content-type': 'application/json', 'user-agent': BOOT_UA,
                     'x-join-key': join_key, 'x-device-key': key})
        with urllib.request.urlopen(request, timeout=20) as answer:
            took = json.loads(answer.read(400) or b'{}')
        return bool(took.get('ok'))
    except Exception as exc:
        say('could not publish the device key to the site:', exc)
        return False


if not carried_key:
    # A card has no build/ directory; this machine does, so it is the one that says what
    # the key is. Sending it here is what stops a cell pushed from the page using a key
    # that only some old browser remembers.
    try:
        with open(os.path.join(REPO, 'build', 'device_key'), encoding='utf-8') as handle:
            owned = handle.read().strip()
    except OSError:
        owned = ''
    if owned:
        took = publish_device_key(owned)
        say('device key: published this machine\'s key, so a pushed card carries it'
            if took else
            'device key: the site did not take this machine\'s key, so a pushed card will',
            '' if took else 'make its own and refuse this machine\'s browser')
say('device key:', 'the PC key from the cell, so a paired browser works here'
    if carried_key else 'made on this card, so a paired browser will be refused')


def vram_gb():
    """The card's memory, from nvidia-smi: no torch import and no CUDA context here."""
    try:
        out = subprocess.run(
            ['nvidia-smi', '--query-gpu=memory.total', '--format=csv,noheader,nounits'],
            capture_output=True, text=True, timeout=20).stdout
        sizes = [float(token) for token in out.split() if token.replace('.', '', 1).isdigit()]
        return max(sizes) / 1024.0 if sizes else 0.0
    except Exception:  # noqa: BLE001 - a missing nvidia-smi is just an unknown card
        return 0.0


if not (os.environ.get('ACE_CPU_OFFLOAD') or '').strip():
    room = vram_gb()
    if room >= 12:
        # 7.9 GB of weights in a 14.6 GB T4 fit without paging them through the host, and
        # the offload path is where a T4 warm sat at "warming" for minutes with
        # warm_failed still null. Off is the cheaper and more likely correct setting here.
        os.environ['ACE_CPU_OFFLOAD'] = '0'
        say('cpu offload: off - %.1f GB of VRAM holds the 7.9 GB model' % room)
    elif room:
        say('cpu offload: left on - %.1f GB of VRAM does not hold the model' % room)
song_log = os.path.join(WORK, 'song.log')


def show_song_log(tail):
    try:
        say(open(song_log).read()[-tail:])
    except OSError as exc:
        say('  no song.log:', exc)


def patch_huggingface_hub():
    """Put back the name the code beside the wheels still imports.

    The pylibs and the venv they were packed from carry huggingface_hub 0.36.2, which
    no longer exports `is_offline_mode`, while transformers 4.57 and the ACE-Step
    source beside it still do `from huggingface_hub import is_offline_mode`. The warm
    died on exactly that: "cannot import name 'is_offline_mode' from
    'huggingface_hub'". A sitecustomize on PYTHONPATH runs before any of that code in
    the service process, so the name is defined again and answers the same
    HF_HUB_OFFLINE flag the library itself reads.
    """
    shim = os.path.join(WORK, 'sitecustomize.py')
    try:
        with open(shim, 'w', encoding='utf-8') as handle:
            handle.write(
                'import os\n'
                'try:\n'
                '    import huggingface_hub as _hub\n'
                '    if not hasattr(_hub, "is_offline_mode"):\n'
                '        def is_offline_mode():\n'
                '            try:\n'
                '                from huggingface_hub.constants import HF_HUB_OFFLINE\n'
                '                return bool(HF_HUB_OFFLINE)\n'
                '            except Exception:\n'
                '                return str(os.environ.get("HF_HUB_OFFLINE", "")).lower() in ("1", "true", "yes", "on")\n'
                '        _hub.is_offline_mode = is_offline_mode\n'
                '        try:\n'
                '            import huggingface_hub.utils as _utils\n'
                '            _utils.is_offline_mode = is_offline_mode\n'
                '        except Exception:\n'
                '            pass\n'
                'except Exception:\n'
                '    pass\n')
    except OSError as exc:
        say('could not write the huggingface_hub shim:', exc)
        return ''
    current = os.environ.get('PYTHONPATH') or ''
    parts = [WORK]
    if current and WORK not in current.split(os.pathsep):
        parts.append(current)
    os.environ['PYTHONPATH'] = os.pathsep.join(parts)
    return shim


def log_since(offset):
    """What the service wrote to song.log after `offset`, and the new offset.

    Waiting on /health alone cannot say *where* a warm stopped: warming stays true while
    the loader runs, and warm_failed only fills when it raises. On a card the warm sat at
    263 seconds with both of those unchanged, so the loader's own lines are copied into
    this console as they appear - the next run says which file it stopped on.
    """
    try:
        with open(song_log, 'rb') as handle:
            handle.seek(offset)
            chunk = handle.read()
    except OSError:
        return '', offset
    text = chunk.decode('utf-8', 'replace').strip()
    return text, offset + len(chunk)


def boot_service(mode):
    """Start the song service and wait for /health: (proc, health, state)."""
    log = open(song_log, mode)
    proc = subprocess.Popen([sys.executable, 'app.py', '--role', 'song'], cwd=SERVICE,
                            stdout=log, stderr=subprocess.STDOUT)
    health = ''
    state = {}
    offset = 0
    for attempt in range(36):
        answered = False
        try:
            with urllib.request.urlopen('http://127.0.0.1:%d/health' % PORT, timeout=5) as answer:
                health = answer.read().decode()
            answered = True
        except Exception:
            pass
        try:
            state = json.loads(health) if health.strip().startswith('{') else {}
        except ValueError:
            state = {}
        # /health answers while the model is still warming, so the first reply proves the
        # service is up and nothing more: stay in the loop until "loaded" is true, or the
        # service stops claiming it is warming, or the three minutes are gone.
        if answered and (state.get('loaded') or not state.get('warming')):
            break
        if attempt and attempt % 6 == 0:
            say('  waiting for', 'the model to load' if answered else '/health', '...',
                str(attempt * 5) + 's')
            if answered:
                say('   ', health_summary(state))
            written, offset = log_since(offset)
            if written:
                say('   song.log:', written[-1200:])
        time.sleep(5)
    return proc, health, state


shim = patch_huggingface_hub()
say('huggingface_hub shim:', shim or 'not written')
proc, health, state = boot_service('w')
if health:
    # The measured load, for the next boot's TTL: a lease that outlives a real load is the
    # whole point, and a guess is what lapsed in the middle of one.
    write_state('gpu:load_seconds', str(int(time.time() - BOOT_STARTED)))
    say('load took', int(time.time() - BOOT_STARTED), 'seconds; recorded for the next lease',
        flush=True)
if not health:
    say('the service did not answer within 3 minutes. End of song.log:')
    show_song_log(2500)
    raise SystemExit(2)
say('service:', health_summary(state))

if not state.get('loaded') and state.get('warm_failed'):
    say('the model failed to load, so a song would not render yet.')
    say('what the loader said:', state.get('warm_failed'))
    say('the card:', card_facts(state))
    say('end of song.log:')
    show_song_log(3000)
    say('trying the load once more with ACE_DTYPE=float16 ...')
    proc.terminate()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
    # The port has to be free before the retry binds it again.
    time.sleep(3)
    os.environ['ACE_DTYPE'] = 'float16'
    proc, health, state = boot_service('a')
    if not health:
        say('the retry did not answer within 3 minutes. End of song.log:')
        show_song_log(2500)
        raise SystemExit(2)
    say('service:', health_summary(state))

if not state.get('loaded'):
    if state.get('warm_failed'):
        say('the model failed to load on both attempts, so a song would not render.')
        say('what the loader said:', state.get('warm_failed'))
        say('the card:', card_facts(state))
        say('end of song.log:')
        show_song_log(3000)
        # A machine that cannot load is not a pool machine. Staying alive holds the
        # card for twelve hours and spends the week's quota on nothing, so the run
        # ends here - which is also what saves this version's output.
        proc.terminate()
        say('stopping this run: the GPU would be held by a machine that cannot render')
        stage('failed', 'the model did not load on either attempt')
        # Ending 0, not 4: papermill reports a non-zero SystemExit as a failed
        # notebook, so the console ended in a traceback instead of this reason. The
        # reason is above, in boot.log and in the stage record, and the card is freed
        # either way.
        raise SystemExit(0)
    else:
        say('the model is not loaded yet; the first song request will load it (song.log has the warm)')
else:
    say('model loaded on', state.get('gpu') or state.get('device'), '- songs can render now')

# --- the voice service ------------------------------------------------------
voice_log = open(os.path.join(WORK, 'voice.log'), 'w')
subprocess.Popen([sys.executable, 'app.py'], cwd=os.path.join(REPO, 'voice_service'),
                 stdout=voice_log, stderr=subprocess.STDOUT,
                 env=dict(os.environ, VOICE_PORT=str(VOICE_PORT)))

# --- the video downloader ---------------------------------------------------
# Started only when this boot can actually complete a download, and said out loud
# either way instead of leaving /pc to accept a job that can never finish. Two
# things decide it: yt-dlp has to be importable (the packed wheels beside the repo
# are built from song_service and voice_service, so it usually is not), and the
# kernel has to have the network - the normal case here is none at all, which is
# why the song stack boots from mounted files in the first place. The online boot,
# public/song_gpu_cell.py, is where a downloader always starts.
DOWNLOAD_PORT = 8080
say()
missing_download_package = ''
try:
    import flask_cors  # noqa: F401
    import imageio_ffmpeg  # noqa: F401
    import yt_dlp  # noqa: F401
except ModuleNotFoundError as missing:
    missing_download_package = missing.name

if not NETWORK:
    # The normal case for a kernel pushed through the API: no network at all, so
    # yt-dlp could not fetch a video even with its package sitting in pylibs.
    say('video downloads: not started - this kernel has no internet, so a download')
    say('                 could not complete here. Songs and the voice are unaffected.')
elif missing_download_package:
    # A kernel that does have internet can fetch the downloader's own packages: the
    # packed wheels beside the repo are built from song_service and voice_service, so
    # these are normally absent. gunicorn is skipped - app.py runs on its own here.
    say('video downloads: installing its packages (' + missing_download_package, 'is missing) ...')
    download_specs = []
    for line in open(os.path.join(REPO, 'downloader_service', 'requirements.txt')):
        line = line.split('#')[0].strip()
        if line and not line.lower().startswith('gunicorn'):
            download_specs.append(line)
    fetched = subprocess.run([sys.executable, '-m', 'pip', 'install', '-q'] + download_specs)
    if fetched.returncode != 0:
        say('video downloads: pip could not install them (' + str(fetched.returncode) + ')')
        missing_download_package = 'still missing'
    else:
        # Cleared only when the import works: pip exits 0 for a wheel built for a
        # different Python too, and the start below keys off this name, so an empty
        # name here has to mean "it imports", not "pip said ok".
        try:
            import importlib
            importlib.invalidate_caches()
            import yt_dlp  # noqa: F401
            missing_download_package = ''
        except Exception as exc:
            say('video downloads: pip finished but the import still fails:', exc)
            missing_download_package = 'still unusable'

if NETWORK and not missing_download_package:
    say('starting the video downloader on 8080 ...')
    download_log = open(os.path.join(WORK, 'downloads.log'), 'w')
    download_proc = subprocess.Popen([sys.executable, 'app.py'],
                                     cwd=os.path.join(REPO, 'downloader_service'),
                                     stdout=download_log, stderr=subprocess.STDOUT,
                                     env=dict(os.environ, PORT=str(DOWNLOAD_PORT),
                                              MAX_HEIGHT='720'))
    download_health = ''
    for attempt in range(15):
        try:
            with urllib.request.urlopen('http://127.0.0.1:%d/health' % DOWNLOAD_PORT,
                                        timeout=5) as answer:
                download_health = answer.read().decode()
            break
        except Exception:
            if attempt and attempt % 5 == 0:
                say('  waiting for the downloader ...', str(attempt * 2) + 's')
            time.sleep(2)
    if download_health:
        say('downloads:', download_health[:220])
    else:
        say('the downloader did not answer on 8080 within 30s. End of downloads.log:')
        try:
            say(open(os.path.join(WORK, 'downloads.log')).read()[-1200:])
        except OSError as exc:
            say('no log at all:', exc)

# --- the tunnel -------------------------------------------------------------
binary = os.path.join(PACKED, 'cloudflared-linux-amd64')
if not os.path.isfile(binary):
    # The code dataset carries cloudflared as cloudflared.zip: Kaggle's uploader dies on a
    # loose 20 MB binary from this machine, so the zip is what gets published and the boot
    # unpacks it. Kaggle gives datasets no execute permission, so it lands in WORK anyway.
    packed_zip = os.path.join(PACKED, 'cloudflared.zip')
    if os.path.isfile(packed_zip):
        import zipfile
        say('cloudflared is a zip in this dataset; unpacking it ...')
        with zipfile.ZipFile(packed_zip) as archive:
            members = [n for n in archive.namelist()
                       if n.rsplit('/', 1)[-1] == 'cloudflared-linux-amd64']
            if members:
                binary = os.path.join(WORK, 'cloudflared-linux-amd64')
                with archive.open(members[0]) as source, open(binary, 'wb') as target:
                    shutil.copyfileobj(source, target)
                say('unpacked', os.path.getsize(binary) // 1048576, 'MB to', binary)
if not os.path.isfile(binary):
    raise SystemExit('no cloudflared binary next to the repo: ' + binary)
# /kaggle/input is read-only: chmod on the mounted copy fails with EROFS ([Errno 30]),
# so copy the binary into the working directory before making it executable. The
# mount often arrives executable already, in which case it is used where it is.
try:
    os.chmod(binary, 0o755)
except OSError:
    local_binary = os.path.join(WORK, 'cloudflared-linux-amd64')
    if not os.path.isfile(local_binary):
        say('copying cloudflared out of the read-only mount ...')
        shutil.copyfile(binary, local_binary)
    os.chmod(local_binary, 0o755)
    binary = local_binary
tunnel_log = os.path.join(WORK, 'tunnel.log')


def launch_tunnel():
    # A fresh log per attempt: the URL is read out of it, and the previous attempt's
    # log would be read as this attempt's tunnel.
    with open(tunnel_log, 'w') as handle:
        return subprocess.Popen([binary, 'tunnel', '--no-autoupdate', '--url',
                                 'http://127.0.0.1:%d' % PORT],
                                stdout=handle, stderr=subprocess.STDOUT)


def tunnel_url():
    try:
        found = re.findall(r'https://[a-z0-9-]+[.]trycloudflare[.]com', open(tunnel_log).read())
    except OSError:
        return ''
    return found[-1] if found else ''


def tunnel_said():
    try:
        text = open(tunnel_log).read()
    except OSError:
        return ''
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return lines[-1][:200] if lines else ''


url = ''
# Quick Tunnels are rate limited at the edge, and this boot asked once: the first
# 429 ([10000] Tunnelstore request failed) ended a run with the service up on 8090
# and nothing able to reach it. The attempts below wait that throttle out instead.
for attempt, pause in enumerate((0, 45, 90, 180)):
    if pause:
        say('  no tunnel yet; trying again in', str(pause) + 's', '- attempt',
            str(attempt + 1), 'of 4')
        time.sleep(pause)
    tunnel = launch_tunnel()
    for _ in range(20):
        time.sleep(3)
        url = tunnel_url()
        if not url:
            continue
        try:
            with urllib.request.urlopen(url + '/health', timeout=8) as answer:
                if answer.status == 200:
                    break
                url = ''
        except urllib.error.HTTPError as exc:
            # The edge answering with a 5xx means the tunnel exists and has not
            # reached this origin yet, which is a moment in a boot rather than a
            # dead tunnel: the URL is kept so the join below can wait for it.
            say('  the tunnel answers', exc.code, '- waiting for it to reach the service')
            if exc.code < 500:
                url = ''
        except Exception:
            url = ''
    if url:
        break
    # A refused tunnel has to be stopped before the next attempt, or two of them
    # race to publish and the one that loses writes over the log.
    try:
        tunnel.terminate()
    except Exception:
        pass
    said = tunnel_said()
    if said:
        say('  the edge said:', said)

if not url:
    say('the tunnel did not come up; the service is still running on', PORT)
    # The reason was only ever in the tunnel's own log, which nothing printed: a run
    # ended at SystemExit 3 with no word about what cloudflared said.
    try:
        say('end of tunnel.log:')
        say(open(tunnel_log).read()[-1200:])
    except OSError as exc:
        say('  no tunnel.log:', exc)
    raise SystemExit(3)
say('tunnel:', url)
stage('tunnel', url)

# --- join the pool ----------------------------------------------------------
# join_key was read at the top, before the lease, and that is the value used here too.
if not join_key:
    say('no join key in this kernel, so the card is not in the pool: use', url)
else:
    reached = False
    for attempt in range(10):
        try:
            with urllib.request.urlopen(url + '/health', timeout=10):
                pass
        except Exception as exc:
            say('  the tunnel is not answering yet:', exc)
            time.sleep(10)
            continue
        reached = True
        tell_pool(url, join_key)
        # The pool may have refused the join because another boot published first: the
        # lease says so, and this run stops before it serves a second card.
        other = published_elsewhere()
        if other:
            lose_the_card(other)
        # Started whether or not the first post landed: it is the same address, and a
        # refused post is exactly the case the repeat exists to repair.
        keep_joined(url, join_key)
        break
    if not reached:
        say('the card never answered through the tunnel, so the pool was not told about it')

say('ready: the service is on', PORT, 'behind', url)
stage('serving', '%s behind %s' % (PORT, url))
# The kernel has to stay alive for the tunnel and the service to keep serving, and
# Kaggle uploads a session's Output only when it ends - so a card runs until it is
# stopped, not until the boot is done. SONG_SERVE_MIN makes a run end by itself: it
# serves that many minutes, breaks, the session finishes and its boot.log and
# boot.jsonl upload, which is what `kaggle kernels output` then gets. Unset means serve
# until stopped, which is what the pool wants: a healthy card stays up for hours and the
# lease is what keeps a duplicate from starting, not a timer that ends the card that is
# doing the work. SONG_SERVE_MIN=8 is for a diagnostic run whose only job is to upload
# its log.
serve_minutes = float(os.environ.get('SONG_SERVE_MIN') or 0)
serve_until = time.time() + serve_minutes * 60 if serve_minutes > 0 else 0
if serve_until:
    say('serving for %.0f minutes, then this run ends so its Output can be pulled'
        % serve_minutes)
while True:
    time.sleep(60)
    lost = published_elsewhere()
    if lost:
        lose_the_card(lost)
    if proc.poll() is not None:
        say('the song service exited; nothing left to serve')
        break
    if serve_until and time.time() >= serve_until:
        say('the serve window is over; ending this run so boot.log and boot.jsonl upload')
        stage('ended', 'served %.0f minutes' % serve_minutes)
        break
