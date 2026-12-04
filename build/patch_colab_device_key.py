"""Put the device-key hand-off into the Colab notebook's service cell.

The Colab card has no build/device_key, so the service invented one that only its own
loopback can read, and a browser paired with the PC was refused every download it asked
for. The key is looked for exactly where the join key is: a quoted value in the cell, the
environment, or a Colab secret - never shipped in the file, which is public.

Run from the repository root. Writes both copies of the notebook, keeping their own
formatting so the diff is only the block that was added.
"""

import json
import os
import sys

CELL = 6
ANCHOR = "os.environ.update(SONG_PORT='8090'"

BLOCK = '''# The device key, so a browser paired with the PC is accepted on this card too. A Colab
# box has no build/device_key, so without one the service invents a key that only its own
# loopback can read - and every download a paired browser asks for is refused with "This
# device is not authorised for playback and downloads". Looked for in the same three
# places as the join key, first one wins:
#   1. between the quotes below (a copy of this notebook, not the public one);
#   2. SONG_DEVICE_KEY in the environment;
#   3. the Colab secret named SONG_DEVICE_KEY (key icon, left edge): one paste there and
#      every run of this notebook pairs by itself - no editing this cell.
# It is not written into this file: the notebook is public, and the key is what stands
# between the card's /pc routes and anyone who finds the tunnel address. The key is the
# one "Pair device" shows on the PC.
DEVICE_KEY = ''


def device_key():
    """The key this card must accept, or '' to make its own.

    The same value the PC's service holds. It is handed to the service as DEVICE_KEY,
    which is the name app.py reads before it looks at its own key file.
    """
    typed = (globals().get('DEVICE_KEY') or '').strip()
    if typed:
        print('device key: from DEVICE_KEY in this cell', flush=True)
        return typed
    from_env = (os.environ.get('SONG_DEVICE_KEY') or '').strip()
    if from_env:
        print('device key: from SONG_DEVICE_KEY in the environment', flush=True)
        return from_env
    try:
        from google.colab import userdata
        secret = (userdata.get('SONG_DEVICE_KEY') or '').strip()
        if secret:
            print('device key: from the Colab secret SONG_DEVICE_KEY', flush=True)
            return secret
    except Exception:
        pass
    return ''


CARD_DEVICE_KEY = device_key()
if CARD_DEVICE_KEY:
    os.environ['DEVICE_KEY'] = CARD_DEVICE_KEY
    print('a browser paired with the PC will be accepted here', flush=True)
else:
    print('device key: none set, so this card makes its own and refuses a browser paired '
          'with the PC - add the SONG_DEVICE_KEY Colab secret to change that', flush=True)

'''


def patch(path):
    with open(path, encoding='utf-8', newline='') as handle:
        raw = handle.read()
    ended_with_newline = raw.endswith('\n')
    notebook = json.loads(raw)
    source = ''.join(notebook['cells'][CELL]['source'])
    if 'CARD_DEVICE_KEY' in source:
        print(path, 'already carries the block')
        return False
    lines = source.splitlines(keepends=True)
    where = next((i for i, line in enumerate(lines) if ANCHOR in line), None)
    if where is None:
        raise SystemExit('%s: the service cell no longer holds %r' % (path, ANCHOR))
    # Right before the service is configured: the key has to be in the environment this
    # process inherits, and the block uses `os`, imported at the top of the cell.
    notebook['cells'][CELL]['source'] = (lines[:where]
                                         + BLOCK.splitlines(keepends=True)
                                         + lines[where:])
    text = json.dumps(notebook, indent=1, ensure_ascii=False)
    if ended_with_newline:
        text += '\n'
    newline = '\r\n' if '\r\n' in raw[:400] else '\n'
    with open(path, 'w', encoding='utf-8', newline=newline) as handle:
        handle.write(text)
    print(path, 'patched, cell %d is now %d lines'
          % (CELL, len(notebook['cells'][CELL]['source'])))
    return True


if __name__ == '__main__':
    changed = [patch(path) for path in sys.argv[1:]]
    raise SystemExit(0 if any(changed) else 1)
