(function(){
var done=false,seenPressed=false;
var text=function(e){return ((e.getAttribute&&(e.getAttribute('aria-label')||e.getAttribute('title')))||'')+' '+(e.textContent||'')};
var clickable=function(){return [].slice.call(document.querySelectorAll('button,[role=button],[role=menuitem]'))};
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
var scan=function(){
  if(done)return;
  if(press()){done=true;observer.disconnect();return}
  var docs=frames();
  for(var i=0;i<docs.length;i++){
    var b=[].slice.call(docs[i].querySelectorAll('button,[role=button]')).filter(function(e){return /run all|fast_forward/i.test(text(e))});
    if(b.length&&!done){b[0].click();confirmDialog();done=true;observer.disconnect();return}
  }
};
var report=function(){
  if(done)return;
  done=true;observer.disconnect();
  var seen=[];
  clickable().slice(0,40).forEach(function(e){
    var t=text(e).replace(/\s+/g,' ').trim();
    if(t&&seen.indexOf(t.slice(0,40))<0)seen.push(t.slice(0,40));
  });
  var body=document.body.innerText||'';
  var state=/session is starting/i.test(body)?'session is starting':(/queued/i.test(body)?'queued':(/commit/i.test(body)?'commit view':(/is now running/i.test(body)?'running':'no session text')));
  alert('No Run control after 90 seconds ('+state+'). The controls on this page read: '+(seen.slice(0,15).join(' | ')||'none')+'. Paste that list back and the selector can be fixed.');
};
var observer=new MutationObserver(function(){scan()});
observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true});
setTimeout(scan,300);
setTimeout(report,90000);
})()
