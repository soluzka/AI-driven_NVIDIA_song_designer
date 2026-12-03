(function(){
if(!/kaggle\.com$/i.test(location.hostname)){
  try{window.open('/edit','_blank','noopener')}catch(e){location.href='/edit'}
  try{
    fetch('/api/gpu/start',{method:'POST'}).then(function(a){return a.json()}).then(function(s){
      if(typeof showToast!=='function')return;
      showToast('info','The Kaggle editor is open',(s&&s.note)||'Set Session options to GPU T4 x2 and press Run All there. Drag this button to the bookmarks bar and press it on the editor page to do that for you.');
    });
  }catch(e){}
  if(typeof refreshPoolBadge==='function')refreshPoolBadge();
  if(typeof refreshKaggleDetails==='function')refreshKaggleDetails();
  return;
}
var done=false,editTried=false,navTried=false,started=Date.now();
var text=function(e){return ((e.getAttribute&&(e.getAttribute('aria-label')||e.getAttribute('title')))||'')+' '+(e.textContent||'')};
var clickable=function(){return [].slice.call(document.querySelectorAll('button,[role=button],[role=menuitem],a'))};
var frames=function(){var out=[];[].slice.call(document.querySelectorAll('iframe')).forEach(function(f){try{if(f.contentDocument&&f.contentDocument.body)out.push(f.contentDocument)}catch(e){}});return out};
var confirmDialog=function(){
  setTimeout(function(){
    var dialog=[].slice.call(document.querySelectorAll('[role=dialog] button,[role=dialog] [role=button]'));
    var go=dialog.filter(function(e){return /^(run|start|ok|save|commit|continue)/i.test(((e.textContent||'').replace(/\s+/g,' ').trim()))});
    if(go.length&&!done){go[go.length-1].click()}
  },900);
};
var press=function(){
  var all=clickable();
  var run=all.filter(function(e){return /run all/i.test(text(e))||/fast_forward/i.test(text(e))});
  if(run.length){run[0].click();confirmDialog();return true}
  var menu=all.filter(function(e){return (e.textContent||'').trim()==='Run'});
  if(menu.length){
    menu[0].click();
    setTimeout(function(){
      var item=clickable().filter(function(e){return /run all/i.test(text(e))});
      if(item.length){item[0].click();confirmDialog()}
    },600);
    return true;
  }
  return false;
};
var openEditor=function(){
  if(editTried)return false;
  editTried=true;
  var edit=clickable().filter(function(e){return /^edit$/i.test(((e.textContent||'').replace(/\s+/g,' ').trim()))||/^edit$/i.test((e.getAttribute&&e.getAttribute('aria-label'))||'')});
  if(edit.length){edit[0].click();return true}
  return false;
};
var step=function(){
  if(done)return;
  if(press()){done=true;observer.disconnect();return}
  if(openEditor()){return}
  if(!navTried&&location.pathname.indexOf('/edit')<0&&Date.now()-started>4000){
    navTried=true;
    var m=location.pathname.match(/^\/code\/([^\/]+)\/([^\/]+)/);
    if(m&&confirm('This is the notebook view, and it has no Run control. Open /code/'+m[1]+'/'+m[2]+'/edit? That is the editor when you are signed in as the notebook owner.')){
      location.href='https://www.kaggle.com/code/'+m[1]+'/'+m[2]+'/edit';
    }
    return;
  }
  if(Date.now()-started<120000){setTimeout(step,700);return}
  done=true;observer.disconnect();
  var seen=[];
  clickable().slice(0,40).forEach(function(e){
    var t=text(e).replace(/\s+/g,' ').trim();
    if(t&&seen.indexOf(t.slice(0,40))<0)seen.push(t.slice(0,40));
  });
  var body=document.body.innerText||'';
  var state=/session is starting/i.test(body)?'session is starting':(/queued/i.test(body)?'queued':(/commit/i.test(body)?'commit view':(/is now running/i.test(body)?'running':'no session text')));
  alert('No Run control after two minutes ('+state+'). The controls on this page read: '+(seen.slice(0,15).join(' | ')||'none')+'. Paste that list back and the selector can be fixed.');
};
var observer=new MutationObserver(function(){if(!done)step()});
observer.observe(document.documentElement,{childList:true,subtree:true});
setTimeout(step,400);
})()
