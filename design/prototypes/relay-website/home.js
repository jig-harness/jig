(()=>{
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)], ids=['issue','build','check','repair','review','merge']
const steps=[
['One request, in writing','A team wants to export contacts to a spreadsheet. You write the requirement in an issue. A coding agent takes it and reads the rules in your repository.','Issue #42 · Export as CSV','Each contact gets one row. The name belongs in one cell, even when it contains a comma.','See the build'],
['The agent opens a pull request','The agent adds an export button and joins each name and number with a comma. It opens a pull request so the team can inspect the code and run its checks.','First revision · 4a9bd8f','<code>Rivera, Ana,12</code><br>What will a spreadsheet make of this row?','Run the check'],
['A comma breaks the test','The test reads the exported file back in. The reader treats both commas as separators, splitting one name across two cells. The change can’t move on yet.','Failed · Expected 2 fields, got 3','<code>Rivera, Ana,12</code><div class="cells"><span>Rivera</span><span>Ana</span><span>12</span></div>','Follow the repair','--red'],
['The name stays together','An agent follows the failure back to the code. It uses a CSV writer to put quotes around the name. The checks run again on this new revision.','Passed · 2 fields · 8bc219e','<code>"Rivera, Ana",12</code><div class="cells"><span>Rivera, Ana</span><span>12</span></div>','See the review','--amber'],
['Fresh eyes on the fix','An independent reviewer compares the new code with the issue. The test now covers the comma. A finding would send the change back for another repair.','Review · 8bc219e','The name stays in one cell. The number still reads 12. No findings remain.','Decide what ships','--blue'],
['You decide when to merge','By default, you make the final call. The checks and review cover this exact revision. If another commit lands on the branch, you need fresh evidence.','Ready for a decision · 8bc219e','Checks passed · Review complete · No conflicts<br><a href="#merged">Try merging</a> &nbsp; / &nbsp; <a href="#wait">Wait and look around</a>','See parallel work','--blue']
]
$('#pause').hidden=false;
const oldPause=$('#pause').innerHTML;
$('#pause').onclick=e=>{
const btn=e.currentTarget,off=document.documentElement.dataset.motion!=='off'
document.documentElement.dataset.motion=off?'off':'on'
btn.title=off?'Resume motion':'Pause motion';btn.setAttribute('aria-label',btn.title)
btn.innerHTML=off?'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 3v18l15-9Z"/></svg>':oldPause
}
function presentStep(i,merged,wait){

const [title,copy,meta,body,action,tone]=merged?['The test stays behind','You merge the example change. The export button ships with a test that can catch the same bug next time.','Example merged · #42','<a href="system.html#learning">See what the factory learns →</a>','Before the merge']:wait?['The change can wait','You leave the export ready for a decision. A separate change has a question that only a person can answer.','Issue #46 · Remember last team','Should we remember the last team on a shared device?','See parallel work','--amber']:steps[i]
$('#story').innerHTML=`<h2>${title}</h2><p>${copy}</p><div class="evidence" style="--evidence:var(${tone||'--mint'})"><small>${meta}</small>${body}</div>`
const station=merged?7:[1,2,4,5,4,6][i]
$('#station').href='atlas.html#station-b'+station
$('#station').textContent=['','Pick up','Build','Open','Drive','Repair','Merge','Follow up'][station]+' station →'
$('#counter').textContent='EXAMPLE  /  0'+(i+1)+' OF 06'
$('#prev').href='#'+(merged||wait?'merge':ids[i-1]||'overview')
 $('#next').textContent=action+' →';$('#next').href=merged?'atlas.html#station-b6':i===5?'system.html#parallel':'#'+ids[i+1]
}
function focusStep(changed){
if(changed&&!document.activeElement.closest('.labels, .controls'))$('#next').focus({preventScroll:true})
if(!matchMedia('(prefers-reduced-motion: reduce)').matches&&document.documentElement.dataset.motion!=='off')$('#story').animate([{opacity:.2,transform:'translateY(6px)'},{opacity:1,transform:'translateY(0)'}],{duration:270,easing:'ease-out'})
}
function draw(changed){
const key=location.hash.slice(1), merged=key==='merged', wait=key==='wait', i=merged||wait?5:ids.indexOf(key)
$('#intro').hidden=i>=0;$('#journey').hidden=i<0
$$('.labels a').forEach((a,j)=>{if(j===i)a.setAttribute('aria-current','step');else a.removeAttribute('aria-current')})
$('.art').dataset.at=i
$$('.machine').forEach((m,j)=>{m.classList.toggle('dim',i>=0&&i!==j);m.classList.toggle('on',i===j)})
if(i>=0){
 presentStep(i,merged,wait)
 focusStep(changed)
}else if(changed&&key==='overview')$('#intro a').focus({preventScroll:true})
if(changed&&scrollY>84&&(key==='overview'||i>=0))window.scrollTo(0,0)
}
draw(false);window.addEventListener('hashchange',()=>draw(true))
const allowStep=e=>!e.altKey&&!e.ctrlKey&&!e.metaKey&&!$('dialog[open]')&&!e.target.closest('a,button,input,textarea,select,[contenteditable]')&&$('.stage').getBoundingClientRect().bottom>=100
document.addEventListener('keydown',e=>{
if(!allowStep(e))return
const i=ids.indexOf(location.hash.slice(1))
if(e.key==='ArrowRight'&&i<5)location.hash=ids[i+1]
if(e.key==='ArrowLeft'&&i>=0)location.hash=ids[i-1]||'overview'
})
})()
;(()=>{
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)]
const gallery=$('.dash-device'),dialog=$('#dash-lightbox'),large=$('.dash-pan img'), zoom=$('#dash-zoom')
const views={
work:['A failing check blocks Account schema. The CSV export and other changes can still move ahead.','Replay a review queue','cases.html#queue','The work queue with priorities, review history and blocked changes'],
merge:['See why one change comes first. Merging it could free up other work or send another change back for checks.','Try a merge order','cases.html#merge','Suggested merge order with waiting work and rechecks'],
inbox:['Should a shared device remember the last team? A person can answer while the other changes keep moving.','Compare interruptions','cases.html#interruptions','Inbox with an open question about a shared device'],
health:['See how much work is moving and which reports are out of date. A missing report leaves a gap in the totals.','Trace a missing report','cases.html#silence','Factory health with recent merges and reports from each machine']
}
let view='work'
function refresh(){
  const [copy,label,href,alt]=views[view];
  $('#dash-copy').textContent=copy
  $('#dash-guide').textContent=label+' →'
  $('#dash-guide').href=href
  for(const a of $$('.dash-screen')){
    a.href='view-'+view+'-'+document.documentElement.dataset.theme+'-'+a.dataset.device+'.png'
    a.querySelector('img').src=a.href
    a.querySelector('img').alt=alt+' on '+(a.dataset.device==='phone'?'a phone':'desktop')
    a.setAttribute('aria-haspopup','dialog')
  }
}
$('.dash-chooser').hidden=false
refresh()
window.addEventListener('jigtheme',refresh)
for(const b of $$('[data-view]'))b.onclick=()=>{
  view=b.dataset.view
  for(const x of $$('[data-view]'))x.setAttribute('aria-pressed',x===b)
  refresh()
}
for(const b of $$('[data-screen]'))b.onclick=()=>{
  gallery.dataset.size=b.dataset.screen
  for(const x of $$('[data-screen]'))x.setAttribute('aria-pressed',x===b)
}
function resize(on){
  dialog.classList.toggle('zoom',on)
  zoom.textContent=on?'Fit screen':'Zoom in'
  large.parentElement.scrollTo(0,0)
}
for(const a of $$('.dash-screen'))a.onclick=e=>{
  if(e.ctrlKey||e.metaKey||e.shiftKey)return
  e.preventDefault()
  const src=a.querySelector('img')
  large.alt=src.alt;large.src=src.src
  $('#dash-caption').textContent= $('[data-view][aria-pressed=true]').textContent+' · '+a.dataset.device+' · Prototype with sample data'
  resize(false);dialog.showModal()
}
zoom.onclick=large.onclick=()=>resize(!dialog.classList.contains('zoom'))
$('#dash-close').onclick=()=>dialog.close()
dialog.onclick=e=>{if(e.target===dialog)dialog.close()}
const topics={issue:['Where do the rules come from?','rules'],build:['How do agents work in parallel?','workspaces'],review:['How does a review progress?','review'],merge:['Who decides what ships?','roles'],wait:['Which decisions need a person?','trust']}
function topic(){
 const guide=$('#guide'),entry=topics[location.hash.slice(1)]
 guide.hidden=!entry
 if(entry){guide.href='explore.html#'+entry[1];guide.textContent=entry[0]+' →'}
}
topic();window.addEventListener('hashchange',topic)
})()
