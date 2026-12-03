import fs from 'node:fs';

const code = fs.readFileSync('build/_bookmarklet.js', 'utf8').trim();
if (code.includes('"')) {
  console.log('the code holds a double quote');
  process.exit(1);
}
new Function(code);

let page = fs.readFileSync('public/index.html', 'utf8');

const buttonStart = page.indexOf('                <button class="library-song-btn install-btn" id="startGpuBtnPanel"');
const bookmarkStart = page.indexOf('                <a class="fit-act install-act" id="startInEditorBookmarklet"');
if (buttonStart < 0 || bookmarkStart < 0 || bookmarkStart < buttonStart) {
  console.log('the two controls were not found in order');
  process.exit(1);
}
const bookmarkEnd = page.indexOf('</a>', bookmarkStart) + '</a>'.length;

const merged = '                <!-- One control for one start: on this page it opens the editor, and\n'
  + '                     dragged to the bookmarks bar it presses Run All inside that editor,\n'
  + '                     because Kaggle runs a cell only from a script on its own page. -->\n'
  + '                <a class="library-song-btn install-btn" id="startGpuBtnPanel"\n'
  + '                   href="javascript:' + code + '"\n'
  + '                   title="Opens the Kaggle editor on the song GPU notebook, the only place its\n'
  + '                          boot has actually run: set Session options to GPU T4 x2 and press Run All.\n'
  + '                          Drag this button to the bookmarks bar and press it on the editor page to\n'
  + '                          press Run All for you.">\n'
  + '                    Start in the Kaggle editor\n'
  + '                </a>';
page = page.slice(0, buttonStart) + merged + page.slice(bookmarkEnd);

// The handler the button used to call did what the one control now does inline.
const fnStart = page.indexOf('        async function startPoolGpu() {');
if (fnStart < 0) {
  console.log('startPoolGpu not found');
  process.exit(1);
}
const fnEnd = page.indexOf('        async function wakeLocalAI() {', fnStart);
if (fnEnd < 0) {
  console.log('the end of startPoolGpu was not found');
  process.exit(1);
}
page = page.slice(0, fnStart) + page.slice(fnEnd);

fs.writeFileSync('public/index.html', page, 'utf8');
console.log('one control remains: the editor opens from it and Run All is its bookmarklet');
