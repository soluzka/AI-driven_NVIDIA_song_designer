import fs from 'node:fs';

let worker = fs.readFileSync('worker.js', 'utf8');

const broken = "    'os.environ.setdefault(\\'SONG_WARM_LIMIT_MIN\\', \"8\"\"),',";
const fixed = '    "os.environ.setdefault(\'SONG_WARM_LIMIT_MIN\', \'8\')",';
if (!worker.includes(broken)) {
  console.log('the broken line was not found as written');
  process.exit(1);
}
worker = worker.replace(broken, fixed);
fs.writeFileSync('worker.js', worker, 'utf8');

// The checked-in copy of the boot carries the same line.
const pyPath = 'build/kpull/song-gpu-pool.py';
let py = fs.readFileSync(pyPath, 'utf8');
const pyBroken = "os.environ.setdefault('SONG_WARM_LIMIT_MIN', \"8\"\"),\n";
if (!py.includes(pyBroken)) {
  console.log('the checked-in copy does not carry the line as written');
  process.exit(1);
}
py = py.replace(pyBroken, "os.environ.setdefault('SONG_WARM_LIMIT_MIN', '8')\n");
fs.writeFileSync(pyPath, py, 'utf8');

// The generated cell, read from the generator itself rather than assumed.
const start = worker.indexOf('function gpuKernelScript(');
let depth = 0;
let end = -1;
for (let i = worker.indexOf('{', start); i < worker.length; i += 1) {
  if (worker[i] === '{') depth += 1;
  if (worker[i] === '}') {
    depth -= 1;
    if (depth === 0) {
      end = i + 1;
      break;
    }
  }
}
const source = worker.slice(start, end);
let generated = '';
try {
  const fn = new Function('return (' + source + ')')();
  generated = fn('genre_model.py', 'bob21savage/song-gpu-code', 'bob21savage/song-gpu-weights', 'NvidiaTeslaT4');
  fs.writeFileSync('build/_generated_boot.py', generated, 'utf8');
} catch (err) {
  console.log('the generator could not be run on its own: ' + (err && err.message));
}

if (generated) {
  const line = generated.split('\n').find((l) => l.includes('SONG_WARM_LIMIT_MIN')) || '(missing)';
  console.log('generated line: ' + line);
  const doubles = generated.split('\n').filter((l) => l.includes('""'));
  console.log('lines with a doubled quote: ' + doubles.length);
  const bad = generated.split('\n').filter((l) => /\w"[^"]*"\)\s*,?$/.test(l) && /""/.test(l));
  console.log('lines that still end a string twice: ' + bad.length);
  console.log('generated chars: ' + generated.length);
}
console.log('the warm limit line is fixed in the generator and in the checked-in copy');
