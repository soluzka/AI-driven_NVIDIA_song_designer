import fs from 'node:fs';

const code = fs.readFileSync('build/_bookmarklet.js', 'utf8').trim();
if (code.includes('"')) {
  console.log('the code holds a double quote, which would break the href');
  process.exit(1);
}
new Function(code);

let page = fs.readFileSync('public/index.html', 'utf8');
const startMarker = '                <a class="fit-act install-act" id="startInEditorBookmarklet"';
const start = page.indexOf(startMarker);
const end = page.indexOf('</a>', start);
if (start < 0 || end < 0) {
  console.log('anchor not found');
  process.exit(1);
}
const anchor = '                <a class="fit-act install-act" id="startInEditorBookmarklet"\n'
  + '                   href="javascript:' + code + '">\n'
  + '                    Start it in the editor (bookmarklet)\n'
  + '                </a>';
page = page.slice(0, start) + anchor + page.slice(end + 4);
fs.writeFileSync('public/index.html', page, 'utf8');
console.log('bookmarklet replaced, ' + code.length + ' chars, parses and has no double quote');
