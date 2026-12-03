import fs from 'node:fs';

const token = JSON.parse(fs.readFileSync('build/kaggle.json', 'utf8'));
const answer = await fetch(
  'https://www.kaggle.com/api/v1/kernels/pull?userName=bob21savage&kernelSlug=song-gpu-pool',
  { headers: { Authorization: 'Bearer ' + token.key } },
);
const pulled = await answer.json();
const raw = String((pulled.blob && pulled.blob.source) || '');

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

let nb = null;
try {
  nb = JSON.parse(raw);
  check('the stored text is a JSON document', true, raw.length + ' chars');
} catch (err) {
  check('the stored text is a JSON document', false, String(err && err.message));
}

if (nb) {
  check('nbformat is 4.x', nb.nbformat === 4, 'nbformat ' + nb.nbformat + '.' + nb.nbformat_minor);
  check('there is exactly one cell', Array.isArray(nb.cells) && nb.cells.length === 1,
    (nb.cells || []).length + ' cells');
  const cell = (nb.cells || [])[0] || {};
  check('the cell has an id (nbformat 4.5 needs one)', Boolean(cell.id), String(cell.id));
  check('the cell is code', cell.cell_type === 'code', String(cell.cell_type));
  check('execution_count is null on a saved cell', cell.execution_count === null, String(cell.execution_count));
  check('outputs is empty on a saved cell', Array.isArray(cell.outputs) && !cell.outputs.length,
    JSON.stringify(cell.outputs || null));
  // nbformat's source is a multiline string: an array of lines or one string.
  const lines = Array.isArray(cell.source) ? cell.source : [String(cell.source || '')];
  check('source is a string or an array of lines', typeof cell.source === 'string' || Array.isArray(cell.source),
    Array.isArray(cell.source) ? cell.source.length + ' lines' : 'one string of ' + String(cell.source || '').length + ' chars');
  if (lines) {
    // The line-ending rules belong to a source given as an array; a source given as one
    // string has no "last line" to leave unterminated, and Kaggle stores it that way.
    if (Array.isArray(cell.source)) {
      const allButLast = lines.slice(0, -1).every((line) => line.endsWith('\n'));
      check('every line but the last ends with a newline', allButLast, 'nbformat 4.5 rule');
      check('the last line has no trailing newline', !lines[lines.length - 1].endsWith('\n'),
        JSON.stringify(lines[lines.length - 1]));
    }
    const joined = lines.join('');
    const file = fs.readFileSync('build/kpull/song-gpu-pool.py', 'utf8');
    const tidy = (value) => String(value || '').replace(/\r\n/g, '\n').trim();
    check('the joined source is the version-16 boot', tidy(joined) === tidy(file),
      joined.length + ' vs ' + file.length + ' chars');
    check('it starts with the imports the boot needs', /^import os, runpy, sys/.test(joined.trim()),
      JSON.stringify(joined.trim().slice(0, 30)));
    check('it ends by running the dataset script',
      /runpy\.run_path\(script, run_name='__main__'\)\s*$/.test(joined),
      JSON.stringify(joined.trim().slice(-40)));
  }
  const meta = (nb.metadata || {}).kaggle || {};
  check('kernelspec names the python3 kernel', Boolean((nb.metadata || {}).kernelspec),
    JSON.stringify(((nb.metadata || {}).kernelspec || {}).name));
  check('the run metadata enables the GPU', meta.isGpuEnabled === true, String(meta.isGpuEnabled));
  check('the run metadata enables the internet', meta.isInternetEnabled === true, String(meta.isInternetEnabled));
  check('the accelerator is a T4', String(meta.accelerator || '') === 'nvidiaTeslaT4', String(meta.accelerator));
  check('the metadata source type is a notebook', String(meta.sourceType || '') === 'notebook', String(meta.sourceType));
}

for (const entry of checks) {
  console.log((entry.ok ? 'OK   ' : 'FAIL ') + entry.name + '  [' + entry.detail + ']');
}
const failed = checks.filter((entry) => !entry.ok).length;
console.log('\n' + (checks.length - failed) + ' of ' + checks.length + ' checks pass');
