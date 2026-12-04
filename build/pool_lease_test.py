"""Exercise the pool's lease rule against the live Worker.

Writes real leases, so it clears the key first and again at the end. Prints the
status code of each write and whether it matched what the rule promises.
"""
import json
import time
import urllib.request

BASE = 'https://song-pool.bpiersing.workers.dev'


# Cloudflare answers 1010 to urllib's own User-Agent, the same reason the boot sends one.
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')


def post(path, body=None, ticket=None):
    headers = {'user-agent': UA, **({'x-join-ticket': ticket} if ticket else {})}
    data = None
    if body is not None:
        headers['content-type'] = 'application/json'
        data = json.dumps(body).encode()
    request = urllib.request.Request(BASE + path, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=20) as answer:
            return answer.status, json.loads(answer.read(400).decode() or '{}')
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read(400).decode() or '{}')


ticket = post('/ticket')[1].get('ticket', '')
if not ticket:
    raise SystemExit('no ticket minted')

later = int((time.time() + 300) * 1000)


def lease(name, url, when=None):
    return {'value': json.dumps({'id': name, 'url': url, 'expires': when or later})}


def clear():
    return post('/state/gpu:lease', {'value': 'null'}, ticket)[0]


now = int(time.time())
stale = now - 700          # past the pool's ten-minute placeholder grace

cases = []
clear()
cases.append(('first claim, no url', post('/state/gpu:lease', lease('%d-aa' % now, ''), ticket)[0], 200))
cases.append(('another boot while that one is fresh',
              post('/state/gpu:lease', lease('%d-bb' % now, ''), ticket)[0], 409))
cases.append(('the same id renews its own placeholder',
              post('/state/gpu:lease', lease('%d-aa' % now, ''), ticket)[0], 200))
cases.append(('same id publishes its url',
              post('/state/gpu:lease', lease('%d-aa' % now, 'https://a.test'), ticket)[0], 200))
cases.append(('another id against a serving lease',
              post('/state/gpu:lease', lease('%d-cc' % now, ''), ticket)[0], 409))
cases.append(('another id with a url against a serving lease',
              post('/state/gpu:lease', lease('%d-cc' % now, 'https://c.test'), ticket)[0], 409))
cases.append(('clear', clear(), 200))
cases.append(('stale placeholder (a boot that broke)',
              post('/state/gpu:lease', lease('%d-dd' % stale, ''), ticket)[0], 200))
cases.append(('a fresh boot takes the stale placeholder',
              post('/state/gpu:lease', lease('%d-ee' % now, ''), ticket)[0], 200))
cases.append(('clear', clear(), 200))

ok = True
for label, got, want in cases:
    verdict = 'ok  ' if got == want else 'FAIL'
    ok = ok and got == want
    print('%s %-46s %s (wanted %s)' % (verdict, label, got, want))

final = urllib.request.urlopen(
    urllib.request.Request(BASE + '/state/gpu:lease', headers={'user-agent': UA}),
    timeout=15).read().decode()
print('lease left as:', final)
raise SystemExit(0 if ok else 1)
