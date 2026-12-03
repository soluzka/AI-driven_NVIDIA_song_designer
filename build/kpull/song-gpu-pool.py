import os, runpy, sys

CODE = None
for _base in (
        '/kaggle/input/song-gpu-code',
        '/kaggle/input/datasets/bob21savage/song-gpu-code'):
    if os.path.isfile(os.path.join(_base, 'public', 'song_gpu_offline.py')):
        CODE = _base
        break
if CODE is None:
    for _root, _dirs, _files in os.walk('/kaggle/input'):
        if 'song_gpu_offline.py' in _files and os.path.basename(_root) == 'public':
            CODE = os.path.dirname(_root)
            break
script = os.path.join(CODE or '', 'public', 'song_gpu_offline.py')
os.environ.setdefault('SONG_CODE', CODE or '')
os.environ['SONG_JOIN_KEY'] = "genre_model.py"
os.environ.setdefault('SONG_WARM_LIMIT_MIN', '8')
try:
    import torch as _torch2
    if _torch2.cuda.is_available() and _torch2.cuda.get_device_capability(0)[0] < 8:
        os.environ['ACE_PIPELINE_DTYPE'] = 'float16'
        print('pipeline dtype: float16 (this card has no bfloat16)', flush=True)
except Exception as _exc2:
    print('pipeline dtype: left at its default (' + str(_exc2) + ')', flush=True)
# cpu_offload streams a 7 GB transformer through the CPU one layer at a time, which
# is what turned a warm on a 15 GB T4 into ten minutes of "warming". Only a card
# that cannot hold the model needs it, so it is switched off when the card can.
try:
    import torch as _torch
    if _torch.cuda.is_available() and _torch.cuda.get_device_properties(0).total_memory >= 12 * 1024 ** 3:
        os.environ['ACE_CPU_OFFLOAD'] = '0'
        print('cpu_offload: off (the card holds the model)', flush=True)
except Exception as _exc:
    print('cpu_offload: left at its default (' + str(_exc) + ')', flush=True)
print('offline boot:', script, flush=True)
os.environ['ACE_CPU_OFFLOAD'] = '1'

print('cpu_offload: on (layers stream from RAM)', flush=True)

if not os.path.isfile(script):
    print('the code dataset is not mounted under /kaggle/input', flush=True)
    print('attach bob21savage/song-gpu-code and bob21savage/song-gpu-weights to this kernel', flush=True)
    sys.exit(2)
sys.path.insert(0, CODE)
os.environ.setdefault('SONG_WARM_LYRICS', '0')

os.environ['ACE_CPU_OFFLOAD'] = '1'

print('cpu_offload: on (layers stream from RAM)', flush=True)

runpy.run_path(script, run_name='__main__')
