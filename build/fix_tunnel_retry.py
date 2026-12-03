import io
import re
import sys

path = 'public/song_gpu_offline.py'
source = io.open(path, encoding='utf-8').read()

start_marker = "tunnel_log = os.path.join(WORK, 'tunnel.log')"
start = source.index(start_marker)
end_marker = "if not url:\n    say('the tunnel did not come up; the service is still running on', PORT)"
end = source.index(end_marker)

replacement = '''tunnel_log = os.path.join(WORK, 'tunnel.log')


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

'''

source = source[:start] + replacement + source[end:]
io.open(path, 'w', encoding='utf-8', newline='\n').write(source)
print('the tunnel step retries four times before it ends the run')
sys.exit(0)
