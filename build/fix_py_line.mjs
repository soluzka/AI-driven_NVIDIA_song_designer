import fs from 'node:fs';

const pyPath = 'build/kpull/song-gpu-pool.py';
let py = fs.readFileSync(pyPath, 'utf8');
const bad = /os\.environ\.setdefault\('SONG_WARM_LIMIT_MIN',\s*"8""\),/;
if (!bad.test(py)) {
  console.log('the broken line is not in the checked-in copy (already fixed?)');
} else {
  py = py.replace(bad, "os.environ.setdefault('SONG_WARM_LIMIT_MIN', '8')");
  fs.writeFileSync(pyPath, py, 'utf8');
  console.log('the checked-in copy is fixed');
}

const worker = fs.readFileSync('worker.js', 'utf8');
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
const fn = new Function('return (' + source + ')')();
const generated = fn('genre_model.py', 'bob21savage/song-gpu-code', 'bob21savage/song-gpu-weights', 'NvidiaTeslaT4');
fs.writeFileSync('build/_generated_boot.py', generated, 'utf8');

const lines = generated.split('\n');
const line = lines.find((l) => l.includes('SONG_WARM_LIMIT_MIN')) || '(missing)';
console.log('generated line   : ' + line);
console.log('doubled quotes   : ' + lines.filter((l) => l.includes('""')).length + ' lines');
const joined = lines.join('\n');
console.log('quote count      : ' + (joined.match(/'/g) || []).length + ' single, '
  + (joined.match(/"/g) || []).length + ' double');
console.log('generated chars  : ' + generated.length);
console.log('starts           : ' + JSON.stringify(generated.slice(0, 22)));
console.log('ends             : ' + JSON.stringify(generated.trim().slice(-46)));

const file = fs.readFileSync(pyPath, 'utf8');
const tidy = (v) => String(v || '').replace(/\r\n/g, '\n').trim();
console.log('generated is the checked-in boot: ' + (tidy(generated) === tidy(file)));
