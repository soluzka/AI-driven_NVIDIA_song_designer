"""Give the Colab service cell the same key adoption the Kaggle cell has.

Kaggle is told the key by the cell the site pushes; Colab runs this notebook straight from
GitHub, so it asks the site for the same value - with the join key it already needs to join
the pool. Both then boot with SONG_DEVICE_KEY in the environment, and a browser paired with
the PC works on either card.

Run from the repository root.
"""

import json
import sys

CELL = 6
OLD_END = """    except Exception:
        pass
    return ''
"""
NEW_END = """    except Exception:
        pass
    # Last, the same place the Kaggle cell is told: the site keeps the key the machine that
    # owns it published, and the join key is what asks for it. This is what makes a Colab
    # run pair with nothing pasted - the join key it already needs is enough.
    join = (os.environ.get('SONG_JOIN_KEY') or '').strip()
    if not join:
        try:
            from google.colab import userdata
            join = (userdata.get('SONG_JOIN_KEY') or '').strip()
        except Exception:
            join = ''
    if not join:
        return ''
    try:
        import json
        request = urllib.request.Request(SITE + '/api/gpu/device-key',
                                         headers={'x-join-key': join})
        with urllib.request.urlopen(request, timeout=15) as answer:
            said = json.loads(answer.read(2000).decode('utf-8', 'replace'))
        found = str(said.get('key') or '').strip()
        if found:
            print('device key: from the site, using the join key', flush=True)
            return found
    except Exception as exc:
        print('device key: the site had none to give (' + str(exc) + ')', flush=True)
    return ''
"""

SITE_LINE = "DEVICE_KEY = ''\n"
SITE_ADDED = ("DEVICE_KEY = ''\n"
              "# Where a notebook that was never handed the key asks for it.\n"
              "SITE = 'https://browser.bpiersing.workers.dev'\n")


def patch(path):
    with open(path, encoding='utf-8', newline='') as handle:
        raw = handle.read()
    notebook = json.loads(raw)
    cell = ''.join(notebook['cells'][CELL]['source'])
    if 'using the join key' in cell:
        print(path, 'already asks the site')
        return False
    if OLD_END not in cell:
        raise SystemExit('%s: the device-key block has changed shape' % path)
    cell = cell.replace(OLD_END, NEW_END, 1).replace(SITE_LINE, SITE_ADDED, 1)
    notebook['cells'][CELL]['source'] = cell.splitlines(keepends=True)
    text = json.dumps(notebook, indent=1, ensure_ascii=False)
    if raw.endswith('\n'):
        text += '\n'
    with open(path, 'w', encoding='utf-8',
              newline='\r\n' if '\r\n' in raw[:400] else '\n') as handle:
        handle.write(text)
    print(path, 'patched')
    return True


if __name__ == '__main__':
    raised = [patch(path) for path in sys.argv[1:]]
    raise SystemExit(0 if any(raised) else 1)
