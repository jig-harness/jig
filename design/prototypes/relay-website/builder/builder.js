(()=>{
'use strict';
const $=q=>document.querySelector(q), $$=q=>[...document.querySelectorAll(q)];
const {scopes,groups,fields,revision,version}=CATALOG, E=Engine;
const group=id=>groups.find(g=>g.id===id), field=id=>fields.find(f=>f.id===id);
const home='https://github.com/jig-harness/jig/blob/'+revision+'/plugin/CONFIGURATION.md';
const esc=x=>String(x??'').replace(/[<>&"']/g,t=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[t]));
const art={
 search:'M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0M16 16l6 6',grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 file:'M6 3H15l5 5v13H5V3H6M14 3v6h6M9 13h7M9 17h4',repo:'M19 21H6q-3 0-3-3V6q0-3 3-3h13v13H6q-3 0-3 3M17 16v5M7 7h8',
 user:'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21q0-7 8-7t8 7',up:'M12 16V3M7 8l5-5 5 5M3 15v6h18v-6',down:'M12 3v13M7 11l5 5 5-5M3 16v5h18v-5',info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v6M12 7v.5',
 sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4',moon:'M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10Z',close:'M6 6l12 12M18 6L6 18',copy:'M9 9h12v12H9zM15 5V3H3v12h2',reset:'M4 10a8 8 0 1 1 .5 6M4 4v6h6',
 next:'M10 6l6 6-6 6',tune:'M3 7h5m5 0h8M3 17h9m5 0h4M8 5h5v4H8zM12 15h5v4h-5z',check:'M3 12l6 6L21 6',shield:'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 11l3 3 5-6',fork:'M5 5v13M5 14q13 0 13-9M8 4a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 4a3 3 0 1 1-6 0 3 3 0 1 1 6 0M8 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0',timer:'M21 13a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 13l4-4M9 1h6',eye:'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',arrow:'M3 12h17M14 6l6 6-6 6',plus:'M5 12h14M12 5v14',minus:'M5 12h14',expand:'M4 9V4h5M15 4h5v5M4 15v5h5M15 20h5v-5'
};
const icon=name=>`<svg class="i" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${art[name]}"/></svg>`;
$$('[data-icon]').forEach(x=>x.insertAdjacentHTML('afterbegin',icon(x.dataset.icon)));
const goals=[
 ['limits','Review limits','Choose when an agent stops working on a pull request. Try a limit and see which rule wins.','timer','drive.max_rounds drive.max_total_rounds drive.max_wall_clock_hours ci.rerun_failed_once drive.churn_rounds drive.ci_repair_rounds'],
 ['ship','Open a change','Set the base branch, the first review state and branch conventions.','fork','repository.base_branch pull_requests.open_as pull_requests.mark_ready pull_requests.branch_name pull_requests.issue_link pull_requests.title_format pull_requests.labels pull_requests.stacking pull_requests.max_stack_depth'],
 ['checks','Keep checks green','Choose required checks, recognize reviewers and retry eligible failures.','check','gates.command gates.dispatch_fast ci.required_checks ci.rerun_failed_once ci.advisory_checks review.bots review.required_checks review.code_scanning_severities'],
 ['people','Keep people in control','Identify decisions that need a person. Keep changes to autonomy and merge policy deliberate.','shield','autonomy.level autonomy.max_level autonomy.park_classes autonomy.off_hours.level autonomy.off_hours.schedule pull_requests.merge.mode pull_requests.merge.protected_paths'],
 ['queue','Choose the next task','Connect an issue tracker and narrow the queue of work eligible for pickup.','grid','issue_tracker.adapter issue_tracker.team issue_tracker.github.repository dispatch.identity dispatch.pool.states dispatch.pool.types dispatch.pool.include_labels dispatch.pool.exclude_labels dispatch.pickup_within'],
 ['agents','Match agents to tasks','Pick the right model, delegate work and set launch preferences.','tune','do_item.agents.default do_item.agents.catalog do_item.agents.labels routing.types routing.models routing.stages drive.pass_model drive.pass_args'],
 ['docs','Keep a release record','Choose where to write and discover release notes, then set the versioning rules.','file','changelog.file changelog.format changelog.notes_dir changelog.version changelog.release_paths changelog.tag_prefix changelog.release.push docs.root docs.stale_after_days']
].map(([id,title,description,icon,keys])=>({id:'goal-'+id,title,description,icon,items:keys.split(' ').map(field).filter(Boolean)}));
const validScopes=Object.keys(scopes);
const at=(s,k)=>fields.find(f=>f.key===k&&f.scopes.includes(s));
const primary=s=>s==='repo'||s==='local';
const count=n=>`<span class="count">${n}</span>`;
const kind=f=>f.fields?'record':f.one_of?'choice':f.type||'string';
const obj=v=>v!==null&&typeof v==='object';
const isComplex=f=>['map','list','record','any','choice'].includes(kind(f))||!!f.nullable;
const short=v=>{let s=obj(v)?JSON.stringify(v):v===''?'""':String(v);return s.length>90?s.slice(0,87)+'…':s};
const modal=$('#modal');
const plural=(n,w,m=w+'s')=>n+' '+(n===1?w:m);
let scope='repo',view='goal-limits',query='',tab='yaml',annotated=true,sample=true,toastClock,
    lastKey='',highlight='',activeMobile=false,previewed=0;
const describe=s=>scopes[s]?.title||({'unknown':'When unset','default':'Default'}[s]||s);
const file=s=>scopes[s].path;
const selected=(f,s=scope)=>E.get(s,f.key)!==undefined;
const visible=(s=scope)=>fields.filter(f=>f.scopes.includes(s));
const groupList=s=>groups.filter(g=>visible(s).some(f=>f.group===g.id));
const draftCount=s=>E.keys(s).length;
const applicable=f=>f.scopes.includes(scope);
function goScope(s){return applicable(s)?scope:s.scopes[0]}
function toast(text){$('#toast').textContent=text;clearTimeout(toastClock);toastClock=setTimeout(()=>$('#toast').textContent='',3700)}
function show(title,html,fn){
 modal.innerHTML=`<div class="modalhead"><h2 id="modalTitle">${esc(title)}</h2><button aria-label="Close dialog" data-dismiss class="close">${icon('close')}</button></div>${html}`;
 modal.setAttribute('aria-labelledby','modalTitle');if(!modal.open)modal.showModal();modal.scrollTop=0;fn?.();
}
modal.onclick=e=>{if(e.target.closest('[data-dismiss]'))modal.close()};
const btn=(a,t,c='btn')=>`<button class="${c}" data-act="${esc(a)}">${t}</button>`;
const nav=(id,title,num,i)=>`<button class="navitem ${id===view&&!query?'active':''}" aria-pressed="${id===view&&!query}" data-nav="${esc(id)}">${i?icon(i):''}<span>${esc(title)}</span>${num!==null?count(num):''}</button>`;
function filesBar(){
 const more=primary(scope)?'More files':describe(scope);
 $('#dest').innerHTML=['repo','local'].map(s=>`<button class="chip" aria-pressed="${scope===s}" data-scope="${s}">${icon(s==='repo'?'repo':'user')}${describe(s)}${count(draftCount(s))}</button>`).join('')+`<button class="chip" aria-pressed="${!primary(scope)}" data-act="files">${more} ⌄</button>`;
 $('#toolrow').innerHTML=`<span class="label">${sample?'Example loaded':'In this tab only'}</span>${btn('sample',icon('reset')+(sample?'Reset':'Load example'),'link')}${btn('clear','Start empty','link')}`;
 $('#import').disabled=scope==='env';
 $('#version').textContent='Jig v'+version;
 $('#manual').href=home;
}
function sidebar(){
 let content=nav('draft','In this file',draftCount(scope),'file');
 if(primary(scope))content+='<div class="eyebrow">Start with a goal</div>'+goals.filter(g=>g.items.some(applicable)).map(g=>nav(g.id,g.title,null,g.icon)).join('');
 content+='<div class="eyebrow">Browse '+esc(describe(scope))+'</div>'+nav('all','All settings',visible().length)+groupList(scope).map(g=>nav(g.id,g.title,visible().filter(f=>f.group===g.id).length)).join('');
 $('#nav').innerHTML=content;
}
function filesDialog(){
 const sections=[['Repository & personal',['repo','local','triage','fleet','priorities','individual']],['Operations',['machine','hostLocal','hub','weights','capacity']],['Reference',['env']]];
 show('Choose a destination',sections.map(([title,ids])=>`<p class="eyebrow">${title}</p>${ids.filter(id=>scopes[id]).map(id=>`<button class="clickrow" data-scope="${id}"><div><strong>${esc(describe(id))} ${id===scope?' · Selected':''}</strong><code class="keyname">${esc(file(id))}</code><small>${esc(scopes[id].description)}</small></div>${draftCount(id)?count(draftCount(id)):''}${icon('next')}</button>`).join('')}`).join(''));
}
function numberControl(f,val,a){
 if(f.values?.length)return `<input type="text" value="${val}" ${a} placeholder="Number or ${esc(f.values.join(', '))}">`;
 return `<input type="number" step="${f.type==='integer'?1:'any'}" ${f.min!=null?'min="'+f.min+'"':''} ${f.max!=null?'max="'+f.max+'"':''} value="${val}" ${a}>`
}
function formatInput(f,v,a=''){
 const val=esc(v??'');
 if(f.type==='boolean'||f.type==='enum'){
  const opts=f.type==='boolean'?[true,false]:f.values||[];
  return `<select ${a}>${opts.map((o,i)=>`<option value="${i}" ${o===v?'selected':''}>${esc(f.type==='boolean'?(o?'On':'Off'):o)}</option>`).join('')}</select>`
 }
 if(f.type==='integer'||f.type==='number')return numberControl(f,val,a);
 if(typeof v==='string'&&v.includes('\n'))return `<textarea ${a} rows="3">${val}</textarea>`;
 return `<input spellcheck="false" type="text" value="${val}" ${a}>`;
}
function inputValue(el,f){
 if(f.type==='boolean')return el.value==='0';
 if(f.type==='enum')return f.values?.[Number(el.value)];
 if(f.type==='number'||f.type==='integer')return el.value.length&&Number.isFinite(+el.value)?Number(el.value):el.value;
 return el.value;
}
function inFileLabel(f){
 const example=f.default===undefined&&!['number','integer','boolean'].includes(f.type)&&
   JSON.stringify(f.starter)===JSON.stringify(E.get(scope,f.key));
 const label=example?'Check example value':'In this file';
 return `<span class="ok">${label}</span>${f.default!==undefined?' · Default '+esc(short(f.default)):''}`;
}
function lineSource(f){
 const {value,source,combined}=E.effective(scope,f.key);
 const display=value===undefined?f.defaultLabel||'Set by the reader':short(value);
 const masked=selected(f)&&![scope,'default','unknown'].includes(source);
 const lower=scope==='repo'?'local':scope==='hostLocal'?'machine':null;
 const before=lower&&E.get(lower,f.key);
 if(combined)return `<span class="ok">Combined · ${esc(display)}</span>`;
 if(selected(f)&&lower&&before!==undefined)return `<span class="ok">${esc(describe(lower))} ${esc(short(before))} → ${esc(display)}</span>`;
 if(f.key==='autonomy.level'&&selected(f))return '<span class="warning">Subject to repository policy</span>';
 if(masked)return `<span class="warning">${esc(describe(source))} wins · ${esc(display)}</span>`;
 if(selected(f))return inFileLabel(f);
 return `${esc(describe(source))} · ${esc(display)}`
}
function details(f){
 const long=(f.details||'').split('\n').filter(Boolean).map(line=>{
 const cut=line.indexOf(' — ');
 return cut>0&&cut<150?`<details class="subdoc"><summary>${esc(line.slice(0,cut))}</summary><p>${esc(line.slice(cut+3))}</p></details>`:'<p>'+esc(line)+'</p>'
 }).join('');
 const link=`<a href="${esc(f.source||home)}" target="_blank" rel="noopener noreferrer">Source ↗</a>`;
 const readers=f.read_by?.length?`<p>Read by <code>${esc([].concat(f.read_by).join(', '))}</code></p>`:'';
 return `<details class="why"><summary>How it works</summary>
 ${f.details&&f.details!==f.description?long:''}
 <p>${esc(f.shape||f.type)}${f.since?' · Since '+esc(f.since):''} · ${esc(f.scopes.map(describe).join(' / '))}</p>
 ${readers}${f.defaultLabel?'<p>When omitted · '+esc(f.defaultLabel)+'</p>':''}${link} · <a href="#${esc(scope)}/${encodeURIComponent(f.key)}">Link to this setting</a></details>`;
}
function editorFor(f,id,v){
 if(isComplex(f)){
  const label=Array.isArray(v)?plural(v.length,'item'):obj(v)?plural(Object.keys(v).length,'entry','entries'):'value';
  return `<button class="btn" data-complex="${id}">${icon('tune')}Edit ${label}</button>`;
 }
 const editor=formatInput(f,v,`data-set="${id}" aria-label="${esc(f.title)}"`);
 if(!['drive.max_rounds','drive.max_total_rounds'].includes(f.key))return editor;
 return editor+`<input type="range" min="1" max="${f.max||Math.max(20,v||1)}" value="${esc(v)}" data-slider="${id}" aria-label="Adjust ${esc(f.title)}">`;
}
function itemHTML(f){
 const v=E.get(scope,f.key), on=v!==undefined,lock=f.readOnly||f.deprecated||!E.allowed(scope,f.key);
 const id=esc(f.id);
 const control=lock?'':on?
 `<button type="button" class="btn add remove" data-remove="${id}" aria-label="Remove ${esc(f.title)}">− Remove</button>`:
 `<button type="button" class="btn add" data-add="${id}" aria-label="Add ${esc(f.title)}">+ Add</button>`;
 const editor=on&&!lock?editorFor(f,id,v):'';
 return `<article data-field="${id}" class="${f.id===highlight?'focusfield':''}">
 <div class="row"><div class="fieldhead"><h3>${esc(f.title)}</h3><span class="keyname">${esc(f.key)}</span></div>${control}</div>
 <p>${esc(f.description)}</p>${lock?'<p class="warn">'+esc(f.readOnly||f.deprecated||'Reference only')+'</p>':''}
 <div class="editline row">${editor}<span class="meta">${lineSource(f)}</span></div>
 <small class="danger">${on?esc(E.validate(scope,f.key,v)):''}</small>${details(f)}</article>`
}
function intro(title,description,label=null){
 return `<div class="lead"><div class="eyebrow">${esc(label||file(scope))}</div><h1>${esc(title)}</h1><p>${esc(description)}</p></div>`
}
function matches(){
 const terms=query.toLowerCase().trim().split(/\s+/);
 const rank=f=>{
  const id=f.key.toLowerCase(), title=f.title.toLowerCase(), text=[id,title,f.description,f.group,group(f.group)?.title,...[].concat(f.read_by||[])].join(' ').toLowerCase();
  if(!terms.every(t=>text.includes(t)))return terms.every(t=>text.includes(t)||String(f.details).toLowerCase().includes(t))?0:-1;
  return (id===terms.join(' ')?20:id.startsWith(terms[0])?7:terms.every(t=>title.includes(t))?5:3)+(applicable(f)?1:0)
 };
 return fields.map(f=>[f,rank(f)]).filter(x=>x[1]>=0).sort((a,b)=>b[1]-a[1]).map(a=>a[0])
}
function result(f){
 return `<button class="clickrow" data-find="${esc(f.id)}"><div><b>${esc(f.title)}</b><span class="keyname">${esc(f.key)}</span><small>${esc(f.description)}</small><small class="ok">${esc(f.scopes.map(describe).join(' · '))}</small></div>${icon('next')}</button>`;
}
function center(){
 const c=$('#center');
 let fs=visible(),head='';
 if(query){
  const found=matches();
  c.innerHTML=intro(found.length+' result'+(found.length===1?'':'s'),found.length?'Select a setting to see its controls and destination.':'Try a field name, a skill or a shorter phrase.','All files')+found.map(result).join('');
  return;
 }
 const g=group(view),goal=goals.find(g=>g.id===view);
 if(goal){
  fs=goal.items.filter(applicable);
  head=intro(goal.title,goal.description);
 }else if(view==='draft'){
  fs=fs.filter(f=>selected(f)); head=intro('In this file',fs.length?'Edit the selected settings below. Open Changes to compare your draft with the imported file.':'Select a feature and add a setting to begin. Imported fields that have no dedicated control still appear in the draft.');
 }else if(g){
  fs=fs.filter(f=>f.group===g.id);
  head=intro(g.title,g.description)
 }else{
  head=intro('All settings',scopes[scope].description);
  c.innerHTML=head+groupList(scope).map(g=>`<button class="clickrow" data-nav="${esc(g.id)}"><div><b>${esc(g.title)}</b><small>${esc(g.description)}</small></div>${count(fs.filter(f=>f.group===g.id).length)}${icon('next')}</button>`).join('');
  return
 }
 c.innerHTML=head+fs.map(itemHTML).join('')+
 (goal?`<div class="row wrapline">${[...new Set(fs.map(f=>f.group))].map(id=>`<button class="link" data-nav="${esc(id)}">Browse ${esc(group(id)?.title)} →</button>`).join('')}</div>`:'')
}


function runPreview(){
 const read=k=>E.effective(scope,k).value;
 const budget=read('drive.max_rounds'),ceiling=read('drive.max_total_rounds');
 if(!Number.isInteger(budget)||!Number.isInteger(ceiling)||budget<1||ceiling<1||ceiling>50)return '<p class="danger">Enter valid round limits to preview a run.</p>';
 const spent=Math.min(previewed,ceiling), available=ceiling-spent, rounds=Math.min(available,budget);
 const noun=n=>n===1?'round':'rounds';
 const chips=(n,i)=>`<div class="${n<=spent?'past':n<=spent+rounds?'lit':''} ${n===spent+rounds?'end':''}" title="Revision ${n}" style="animation-delay:${i*17}ms">${n}</div>`;
 const trail=Array.from({length:ceiling},(_,i)=>i+1).filter(n=>ceiling<13||n===1||n===ceiling||Math.abs(n-spent-rounds)<3);
 const tiles=trail.map((n,i)=>(n-trail[i-1]>1?'<div>…</div>':'')+chips(n,i)).join('');
 const limit=read('drive.max_wall_clock_hours'), retry=read('ci.rerun_failed_once');
 return `<div class="eyebrow">Sample review · effective values</div>
 <h2>${rounds?'Up to '+rounds+' '+noun(rounds)+' this run':'No revisions left'}</h2>
 <div class="track" aria-hidden="true">${tiles}</div>
 <p>${budget} ${noun(budget)} per run. ${ceiling} distinct revisions across runs. ${available>budget?`${available-budget} left after this run.`:available===budget?'Both limits coincide.':'The revision limit takes priority.'}</p>
 <details class="why"><summary>Try a restart</summary>
 <p>Assume each round reviews one new revision and nothing else stops the work.</p>
 <label class="row">Revisions already reviewed<input type="number" id="spent" min="0" max="${ceiling}" value="${spent}"></label>
 <p>${limit?'The clock runs for '+esc(limit)+' hours from the first launch.':'No elapsed time limit set.'} ${retry?'Eligible failures get one retry.':'Automatic retries are off.'}</p>
 </details>`;
}
function nextEffect(f,v){
 const guidance={
 'issue_tracker.adapter':{linear:'Supply a team. Jira fields do not apply. Authentication is resolved on the host.',github:'Use GitHub Issues and the signed-in GitHub client. The selected repository and status mapping determine the queue.',jira:'Set the project key and Jira site. Authentication is resolved on the host.'},
 'issue_tracker.github.states_from':{project:'Set the project and status field so Jig can map board columns to work states.',labels:'Use issue labels to map work states.'},
 'pull_requests.open_as':{draft:'New pull requests start as drafts. Some reviewers wait until the change is ready.',ready:'Reviewers can see the pull request as ready from the start.'},
 'pull_requests.merge.mode':{merge:'Request an App merge only if the repository has explicitly delegated it and all checks pass. This file alone cannot grant permission.',shadow:'Record the policy decision without performing the merge.'},
 'ci.rerun_failed_once':{true:'Eligible failed jobs get one retry per revision and check before using repair work.',false:'Skip the automatic retry. Repair and infrastructure recovery have separate limits.'},
 'changelog.release.push':{direct:'The release step pushes directly. Check that the release identity has permission.', 'pull-request':'The release goes through a pull request before reaching the target branch.'},
 'machine:runtime':{process:'Start sessions using the host service manager. Check platform support and environment forwarding.',orca:'Use Orca workspaces and notices for launches.'},
 'reflection.store':{notion:'Choose the destination database. Confirm access separately.',github:'Choose the repository for recording reflections.',filesystem:'Keep reflection records on disk.',command:'Pass the record to the configured command. Check that command on the host.'}
 };
 if(f.key.startsWith('autonomy.'))return 'The reviewed base branch limits this policy. Personal choices, time windows and decisions reserved for people can change the outcome. Wider autonomy is experimental.';
 return guidance[f.id]?.[v]||f.description;
}
function trajectory(f){
 if(!f)return `<div class="eyebrow">${esc(describe(scope))}</div><h2>${visible().length} settings</h2><p>${esc(scopes[scope].description)}</p>`;
 const v=E.effective(scope,f.key);
 const order=primary(scope)?['local','repo']:['machine','hostLocal'].includes(scope)?['machine','hostLocal']:[scope];
 return `<div class="eyebrow">${scope==='env'?'Reference':'Draft value · supplied files'}</div><h2>${esc(f.title)}</h2>
 <div class="row wrapline"><code class="ok">${esc(v.value===undefined?f.defaultLabel:short(v.value))}</code> ${v.combined?'Combined':esc(describe(v.source))}</div>
 <p style="margin-top:10px">${esc(nextEffect(f,v.value))}</p>
 ${scope==='env'?'':order.filter(s=>f.scopes.includes(s)).map(s=>`<div class="row" style="margin-top:9px"><small>${esc(describe(s))}</small><div class="spacer"></div><code class="${s===v.source?'ok':''}">${E.get(s,f.key)===undefined?'—':esc(short(E.get(s,f.key)))}</code></div>`).join('')}`
}
const colorCode=(text,diff=false)=>text.split('\n').map(line=>`<span class="${diff?(line.startsWith('+')?'ok':line.startsWith('-')?'danger':'comment'):line.trimStart().startsWith('#')?'comment':''}">${esc(line)}</span>`).join('\n');
function codePanel(s,open=false){
 const title=scope===s&&tab==='diff'?'Changes':'YAML';
 const text=title==='Changes'?(E.diff(s)||'No changes from the starting file.'):E.yaml(s,annotated);
 const blocked=E.issues(s).length;
 return `<div class="sourcebox">
 <div class="row filetitle"><code>${esc(file(s))}</code>${!open?`<button aria-label="Expand ${title}" data-act="expand">${icon('expand')}</button>`:''}</div>
 <pre tabindex="0" ${open?'style="max-height:55dvh"':''}>${colorCode(text,title==='Changes')}</pre>
 </div>
 <div class="row yamlbar">
 ${title==='Changes'?'<small>Since import or start</small>':'<label class="row"><input type="checkbox" class="annotate" '+(annotated?'checked':'')+'>Explain values</label>'}
 <button class="link" data-copy="${s}" ${blocked?'disabled':''}>${icon('copy')} Copy ${title}</button>
 </div>`;
}
function messageList(list,type){
 return list.map(({key,message})=>{
  const f=at(scope,key);
  return `<p class="${type}" style="font-size:13px;margin:9px 0">${f?`<button class="nav-link" data-find="${esc(f.id)}" style="text-decoration:underline">${esc(key)}</button> · `:key?esc(key)+' · ':''}${esc(message)}</p>`
 }).join('');
}
function previewPanel(errors,notes){
 const items=visible().filter(f=>selected(f));
 let panel='';
 if(tab==='included')panel=items.map(f=>`<button class="clickrow" data-find="${esc(f.id)}"><div><strong>${esc(f.title)}</strong><small>${esc(short(E.get(scope,f.key)))}</small></div>${icon('next')}</button>`).join('')||'<p>Add your first setting to see it here.</p>';
 else if(tab==='checks')panel=`<h3>${errors.length?errors.length+' to review':'Basic checks passed'}</h3>${messageList(errors,'danger')}${messageList(notes,'warning')}<p class="small">Only these drafts are checked. Verify files and permissions with Jig before use.</p>`;
 else panel=codePanel(scope);
 return panel;
}
function checkSummary(errors,notes){
 if(tab==='checks'||!(errors.length||notes.length))return '';
 const message=errors.length?plural(errors.length,'issue')+' to fix':plural(notes.length,'note')+' to review';
 return `<button data-tab="checks" class="link ${errors.length?'danger':'warning'}">${esc(message)} →</button>`;
}
function preview(){
 const box=$('#right');
 const errors=E.issues(scope),notes=E.warnings(scope);
 const f=field(lastKey)||field($('#center article')?.dataset.field);
 const simulate=primary(scope)&&(view==='goal-limits'||f?.key.startsWith('drive.max_'));
 const wasOpen=$('#right .why')?.open;
 const held=box.scrollTop;
 const ref=scope==='env';
 const panel=previewPanel(errors,notes);
 const tabs=[['yaml','YAML'],['diff','Changes'],['included','Added'],['checks','Checks']];
 box.innerHTML=`<div class="preview">${simulate?runPreview():trajectory(f)}</div>${ref?'<div class="filepanel"><p>Environment variables are reference only. Keep credentials outside this builder.</p></div>':`<div class="filepanel">
 <div class="tabs">${tabs.map(([k,t])=>`<button data-tab="${k}" aria-pressed="${tab===k}">${t}</button>`).join('')}</div>
 ${panel}
 ${checkSummary(errors,notes)}
 <p class="small">${sample?'Example drafts. ':''}${esc(scopes[scope].description)}</p></div>`}`;
 if(wasOpen&&$('#right .why'))$('#right .why').open=true;
 box.scrollTop=held;
}
function draw(){
 filesBar();sidebar();center();preview();$('#query').value=query;
}
function mobilePreview(open){
 activeMobile=open;$('#right').classList.toggle('opened',open);$('#center').classList.toggle('hideMobile',open);
 $('#mobileDraft').innerHTML=icon(open?'tune':'file')+(open?'Settings':'View draft');
}
function navigate(id,focusId=''){
 view=id;query='';lastKey=highlight=focusId;activeMobile=false;
 mobilePreview(false);shutNav();draw();$('#right').scrollTop=0;$('#center').focus({preventScroll:true});
 const node=focusId&&$$('article').find(n=>n.dataset.field===focusId);
 if(node){
  node.scrollIntoView({block:'start'});node.querySelector('button,summary')?.focus({preventScroll:true});
 }else if(scrollY>$('.workspace').offsetTop)window.scrollTo(0,$('.workspace').offsetTop-65);
}
function choose(s){
 scope=s;const keep=primary(s)&&goals.find(g=>g.id===view)?.items.some(applicable);
 const next=keep?view:primary(scope)?'goal-limits':groupList(s)[0]?.id||'all';
 navigate(next);if(modal.open)modal.close();$('#side').scrollTop=0;
}
function jump(id){
 const f=field(id);scope=goScope(f);navigate(f.group,id);if(modal.open)modal.close();
}
// Draft values stay in this document. Ask before leaving after an edit,
// but allow ordinary navigation through the untouched example.
const unsaved=new Set();
function warnOnExit(event){
 event.preventDefault();
 event.returnValue=true;
}
function markDraft(destination,dirty){
 if(dirty)unsaved.add(destination);
 else unsaved.delete(destination);
 if(unsaved.size)window.addEventListener('beforeunload',warnOnExit);
 else window.removeEventListener('beforeunload',warnOnExit);
}
function loadSample(){
 E.reset();E.set('repo','drive.max_rounds',6);E.set('local','drive.max_rounds',4);scope='repo';sample=true;previewed=0;
}
function restart(withSample){
 show(withSample?'Load the example?':'Start with empty files?',`<p>This replaces every draft in this tab, including imported values. Export anything you want to keep first.</p><div class="row modalactions"><button class="btn" data-dismiss>Cancel</button><button class="btn primary" id="confirm">${withSample?'Use example':'Clear all drafts'}</button></div>`,()=>{
  $('#confirm').onclick=()=>{modal.close();E.reset();unsaved.clear();markDraft(scope,false);sample=withSample;if(withSample)loadSample();else{previewed=0;scope='repo'}tab='yaml';navigate('goal-limits')}
 })
}
function info(){
 show('How the builder works',`<p class="eyebrow">Offline prototype · Jig v${esc(version)}</p>
 <p>Start empty or work through the example. Choose a goal, add a setting and change its value. Search across ${fields.length} entries, including restricted or retired settings, by name or reader.</p>
 <h3>Which value wins?</h3><p>Repository values override personal defaults for the same key. The example uses six rounds for the repository and four for you. Remove the repository setting to see the personal value take effect.</p>
 <h3>What is a draft?</h3><p>Drafts start in memory. Import an example as your baseline or add values by hand. Each destination is independent. Export only the files you mean to keep. Closing this tab clears all drafts.</p>
 <h3>What can be verified here?</h3><p>The preview uses selected files and available defaults. External files, command-line flags, live permissions and environment overrides can change the outcome. Specialized files have partial checks. Never paste secrets. No commands run and no changes are applied.</p>
 <p><a href="coverage.html" target="_blank" rel="noopener noreferrer">Browse the complete field index ↗</a></p>
 <a href="${home}" target="_blank" rel="noopener noreferrer">Configuration reference, revision ${revision.slice(0,9)} ↗</a>`);
}
function clearExamplePeers(destination){
 for(const [peer,limit] of [['local',4],['repo',6]]){
  if(peer!==destination&&E.get(peer,'drive.max_rounds')===limit)E.remove(peer,'drive.max_rounds');
 }
}
function importFile(){
 show('Import a draft',`<div class="stack"><label>Destination <select id="target">${validScopes.filter(s=>s!=='env').map(s=>`<option value="${s}" ${scope===s?'selected':''}>${esc(file(s))}</option>`).join('')}</select></label>
 <p>Use an example or credential references only. Never paste secrets. This stays in memory. Reformatting replaces source comments.</p>
 <input id="upload" type="file" accept=".yaml,.yml,.txt" aria-label="Choose a YAML file">
 <textarea id="pasted" spellcheck="false" aria-label="YAML to import" placeholder="Paste YAML here" rows="8"></textarea>
 <label class="row"><input type="checkbox" id="merge">Overlay values on this draft instead of replacing it</label>
 <label class="row" id="replaceLine"><input type="checkbox" id="replaceDraft">Replace the current draft for this file</label>
 <label class="row" id="clearSampleLine" ${sample?'':'style="display:none"'}><input id="clearSample" type="checkbox" checked>Remove preloaded example limits from other drafts</label>
 <div class="dialogError" role="alert"></div></div><div class="modalactions row"><button class="btn" data-dismiss>Cancel</button><button id="loadNow" class="btn primary">Import YAML</button></div>`,()=>{
  const replacement=()=>{const s=$('#target').value;$('#replaceLine').style.display=$('#merge').checked||(!draftCount(s)&&!E.diff(s))?'none':'flex';$('#replaceDraft').checked=false};
  $('#merge').onchange=$('#target').onchange=replacement;replacement();
  $('#upload').onchange=async e=>{const f=e.target.files[0];if(f)$('#pasted').value=await f.text()};
  $('#loadNow').onclick=()=>{
   const s=$('#target').value;
   try{
    if(!$('#pasted').value.trim())throw Error('Paste YAML or choose a file first.');
    const overlay=$('#merge').checked;
    if(!overlay&&(draftCount(s)||E.diff(s))&&!$('#replaceDraft').checked)throw Error('Confirm replacement of the current draft or select overlay.');
    const notices=E.load(s,$('#pasted').value,overlay);
    markDraft(s,overlay);
    if(sample&&$('#clearSample').checked)clearExamplePeers(s);
    sample=false;tab='yaml';scope=s;modal.close();navigate('draft');
    toast(notices?.length?'Imported with notes. Check preserved keys.':'Imported as a draft');
    if(notices?.length)show('Imported with notes',notices.map(x=>'<p>'+esc((x.key?x.key+' · ':'')+(x.message||x))+'</p>').join(''));
   }catch(e){$('.dialogError').textContent=e.message}
  }
 });
}
function download(s){
 if(E.issues(s).length)return;
 const url=URL.createObjectURL(new Blob([E.yaml(s,annotated)],{type:'text/yaml'})),a=document.createElement('a');
 a.href=url;a.download=file(s).split('/').pop();a.click();markDraft(s,false);setTimeout(()=>URL.revokeObjectURL(url),1200)
}
function exportFiles(){
 const active=validScopes.filter(s=>s!=='env'&&(draftCount(s)||E.diff(s)||E.yaml(s,false).trim()!=='{}'));
 show('Review your files',`${sample?'<p class="warning">This session began with sample limits. Review the values below or start empty before building a clean file.</p>':''}<p>Each download contains one draft. Place it at the path shown. Local and team settings can share a filename. Rename downloads if your browser adds a number.</p>
 <label class="row"><input type="checkbox" class="annotate" ${annotated?'checked':''}>Include plain-language comments</label>
 ${active.map(s=>{
  const n=E.issues(s).length;
  return `<div class="listitem"><div class="row wrapline"><h3>${esc(describe(s))}</h3><div class="spacer"></div>
  <button class="btn" data-review="${s}">Review</button><button class="btn primary" data-save="${s}" ${n?'disabled':''}>Download</button></div>
  <code class="keyname">${esc(file(s))}</code>
  ${n?'<p class="danger">Resolve '+plural(n,'issue')+' before export.</p>':''}
  <details><summary>Preview file</summary><pre class="exportYaml" data-target="${s}">${esc(E.yaml(s,annotated))}</pre></details></div>`
 }).join('')||'<p>No changes yet. Add a setting to begin.</p>'}
 <p class="small">Only basic checks run here. Verify the draft with Jig. Keep private files out of version control. Files are never applied automatically.</p>`)
}


function spec(x){return typeof x==='string'?{type:x}:x||{type:'string'}}
function seed(input){
 const f=spec(input);
 if(f.default!==undefined)return structuredClone(f.default);
 if(f.or)return seed(f.or);
 if(f.one_of)return seed(f.one_of[0]);
 if(f.fields)return Object.fromEntries(Object.entries(f.fields).filter(([k])=>!f.optional?.includes(k)).map(([k,s])=>[k,seed(s)]));
 switch (f.type){
 case 'enum':return f.values?.[0]??'';
 case 'boolean':return false;
 case 'number':case 'integer':return f.min??1;
 case 'map':return {};
 case 'list':return f.nonempty?[seed(f.items)]:[];
 default:return ''
 }
}
function edit(f,adding=false){
 let draft=adding?structuredClone(f.starter??seed(f)):E.get(scope,f.key);
 let raw=false,text='',events=[],ids=0;
 const action=(title,fn,cls='btn')=>`<button class="${cls}" data-editor="${events.push(fn)-1}">${esc(title)}</button>`;
 function subtree(s,value,assign,name='Value',depth=0){
  s=spec(s);
  if(s.uiItems)s={...s,items:s.uiItems};
  if(s.uiValues)s={...s,values_type:s.uiValues};
  if(depth>12)return 'Use the YAML view for deeply nested data.';
  const i='node'+ids++;
  const switchTo=(label,v)=>action(label,()=>{assign(v);render()},'link');
  if(s.nullable&&value===null)return `<span class="code">null</span> ${switchTo('Set a value',seed({...s,nullable:false,default:undefined}))}`;
  const nullable=s.nullable?switchTo('Use null',null):'';
  if(s.or||s.one_of||(s.type==='any'&&!s.fields&&value!==null))return variantInput(s,value,assign,name,depth,switchTo);
  if(s.fields&&obj(value))return recordInput(s,value,name,depth,nullable);
  if(s.type==='list'&&Array.isArray(value))return listInput(s,value,name,depth,nullable);
  if(s.type==='map'&&obj(value))return mapInput(s,value,name,depth,nullable,i);
  return leafInput(s,value,name,assign,nullable);
 }
 const drop=(value,k)=>action('Remove',()=>{Array.isArray(value)?value.splice(k,1):delete value[k];render()},'link');
 function variantInput(s,value,assign,name,depth,switchTo){
  if(s.or){
   const record=obj(value)&&!Array.isArray(value);
   return subtree(record?{...s,or:null}:s.or,value,assign,name,depth+1)+switchTo(record?'Use shorthand':'Use detailed form',seed(record?s.or:{...s,or:null}));
  }
  if(s.one_of){
   const opts=s.one_of.map(spec);
   const fit=o=>o.type==='integer'?Number.isInteger(value):o.type==='list'?Array.isArray(value):o.type==='map'||o.fields?obj(value)&&!Array.isArray(value):o.type==='enum'?o.values?.includes(value):typeof value===o.type;
   const o=opts.find(fit)||opts[0];
   return subtree(o,value,assign,name,depth+1)+opts.filter(v=>v!==o).map(v=>switchTo('Use '+kind(v),seed(v))).join(' ');
  }
  const t=Array.isArray(value)?'list':obj(value)?'map':typeof value;
  return subtree({type:t,items:'any',values_type:'any'},value,assign,name,depth+1);
 }
 function recordInput(s,value,name,depth,nullable){
   return `<fieldset><legend>${esc(name)}</legend>${Object.entries(s.fields).map(([k,shape])=>{
    const present=Object.hasOwn(value,k);
    const entry=f.details?.split('\n').find(line=>line.split(' — ')[0].split('.').pop()===k);
    const help=entry&&entry.includes(' — ')?`<details class="subdoc"><summary>About ${esc(k)}</summary><p>${esc(entry.slice(entry.indexOf(' — ')+3))}</p></details>`:'';
    return `<div class="nested"><div class="row"><code>${esc(k)}</code><div class="spacer"></div>${!present?action('+ Add',()=>{value[k]=seed(shape);render()},'link'):s.optional?.includes(k)?drop(value,k):''}</div>${present?subtree(shape,value[k],v=>value[k]=v,k,depth+1):''}${help}</div>`
   }).join('')}</fieldset>${nullable}`
 }
 function listInput(s,value,name,depth,nullable){
   return `<fieldset><legend>${esc(name)} · ${value.length}</legend>${value.map((val,idx)=>`<div class="nested"><div class="row"><span class="meta">Item ${idx+1}</span><div class="spacer"></div>${idx?action('Move up',()=>{[value[idx],value[idx-1]]=[value[idx-1],value[idx]];render()},'link'):''}${drop(value,idx)}</div>${subtree(s.items,val,v=>value[idx]=v,'Item '+(idx+1),depth+1)}</div>`).join('')}
   ${action('+ Add item',()=>{value.push(seed(s.items));render()})}</fieldset>${nullable}`
 }
 function mapInput(s,value,name,depth,nullable,i){
   const existing=Object.keys(value),options=s.keys?.filter(k=>!existing.includes(k));
   const control=options?`<select id="${i}" aria-label="New key">${options.map(k=>`<option>${esc(k)}</option>`).join('')}</select>`:`<input id="${i}" type="text" placeholder="New key" aria-label="New key">`;
   return `<fieldset><legend>${esc(name)}</legend>${existing.map(k=>`<div class="nested"><div class="row"><code>${esc(k)}</code><div class="spacer"></div>${drop(value,k)}</div>${subtree(s.values_type,value[k],v=>value[k]=v,k,depth+1)}</div>`).join('')}
   ${!options||options.length?`<div class="row">${control}${action('+ Add key',()=>{
    const k=$('#'+i).value.trim();
    if(!k||['__proto__','constructor','prototype'].includes(k)||Object.hasOwn(value,k))return editorError('Choose a new, nonempty key.');
    value[k]=seed(s.values_type);render();
   })}</div>`:''}</fieldset>${nullable}`
 }
 function leafInput(s,value,name,assign,nullable){
  if(s.type==='any'||obj(value)){
   const idx=events.push(el=>assign(E.parse(el.value)))-1;
   return `<textarea aria-label="${esc(name)} YAML" data-composite="${idx}">${esc(E.format(value))}</textarea>${nullable}`
  }
  const idx=events.push(el=>assign(inputValue(el,s)))-1;
  return formatInput(s,value,`data-composite="${idx}" aria-label="${esc(name)}"`)+' '+nullable;
 }
 function editorError(text){$('.dialogError').textContent=text;$('.dialogError').scrollIntoView({block:'nearest'})}
 function read(){
  if(raw)draft=E.parse($('#raw').value);
  else $$('#tree [data-composite]').forEach(n=>events[n.dataset.composite](n));
 }
 function render(){
  const target=$('#tree');events=[];ids=0;
  target.innerHTML=raw?`<textarea id="raw" aria-label="Field YAML" spellcheck="false" rows="10">${esc(text)}</textarea>`:subtree(f,draft,v=>draft=v,f.key);
  $('.dialogError').textContent='';
  $('#switchEdit').textContent=raw?'Edit visually':'Edit YAML';
 }
 show(f.title,`<div class="row wrapline"><code class="keyname">${esc(f.key)}</code><div class="spacer"></div><button id="switchEdit" class="link"></button></div><p>${esc(f.description)}</p><p class="small">${esc(f.shape||kind(f))}. Replace example values before exporting.</p>
 <div id="tree"></div><div class="dialogError" role="alert"></div><div class="modalactions row editorActions">
 <button class="btn" data-dismiss>Cancel</button><button class="btn primary" id="saveField">${adding?'Add to draft':'Save setting'}</button></div>`,()=>{
  render();
  $('#tree').onclick=e=>{
   const b=e.target.closest('[data-editor]');if(!b)return;
   try{read();events[b.dataset.editor]()}catch(err){editorError(err.message)}
  };
  $('#switchEdit').onclick=()=>{
   try{read();raw=!raw;if(raw)text=E.format(draft);render()}catch(x){editorError(x.message)}
  };
  $('#saveField').onclick=()=>{
   try{
    read();const err=E.validate(scope,f.key,draft);
    if(err)return editorError(err);
    const rejected=E.set(scope,f.key,draft);if(rejected)return editorError(rejected);
    modal.close();lastKey=f.id;refresh(f)
   }catch(x){editorError(x.message)}
  }
 })
}
function refresh(f){
 markDraft(scope,true);
 const article=$$('article').find(n=>n.dataset.field===f.id);
 filesBar();sidebar();
 if(article){
  if(view==='draft'&&!selected(f))center();
  else{
   const opened=article.querySelector('details').open;
   article.outerHTML=itemHTML(f);
   const next=$$('article').find(n=>n.dataset.field===f.id);
   next.querySelector('details').open=opened;
   next.querySelector('[data-set],[data-complex],button')?.focus({preventScroll:true});
  }
 }
 preview();
}
function resetField(scopeId,k){
 if(scopeId===scope)return E.remove(scope,k);
}
function shutNav(){
 $('#side').classList.remove('opened');
 $$('#center,#right,header,.filesbar,footer,.mobilebar').forEach(n=>n.inert=false)
}
function openNav(){
 $('#side').classList.add('opened');
 $$('#center,#right,header,.filesbar,footer,.mobilebar').forEach(n=>n.inert=true);
 $('#query').focus();$('#side').scrollTop=0
}
function searchNow(){
 query=$('#query').value.trim();highlight='';mobilePreview(false);sidebar();center();
 if($('#side').classList.contains('opened')&&query){
  const found=matches();
  $('#nav').innerHTML=`<div class="eyebrow">${found.length} results · all files</div>`+found.map(result).join('')
 }
}
function copyDraft(s){
 if(E.issues(s).length)return;
 const text=tab==='diff'?E.diff(s):E.yaml(s,annotated);
 const done=()=>{if(modal.open)$('#modal [data-copy]').textContent='Copied';else toast('Copied to clipboard')};
 const fallback=()=>{
  const area=document.createElement('textarea');area.value=text;(modal.open?modal:document.body).append(area);area.select();
  if(document.execCommand('copy'))done();else toast('Select the text to copy it.');area.remove()
 };
 if(navigator.clipboard)navigator.clipboard.writeText(text).then(done,fallback);else fallback()
}
function runAction(action){
 if(action==='files')filesDialog();
 if(action==='sample')restart(true);
 if(action==='clear')restart(false);
 if(action==='expand')show(tab==='diff'?'Changes':'Draft YAML',codePanel(scope,true));
}
function addSetting(f){
 lastKey=f.id;
 if(isComplex(f))return edit(f,true);
 const msg=E.set(scope,f.key,f.starter??seed(f));
 if(msg&&!selected(f))toast(msg);
 refresh(f);
}
function reviewDraft(destination){
 scope=destination;
 tab=E.issues(scope).length?'checks':'yaml';
 modal.close();
 navigate('draft');
 if(innerWidth<=760)mobilePreview(true);
}
document.addEventListener('click',e=>{
 const b=e.target.closest('button');
 if(!b)return;
 const d=b.dataset;
 if(d.act)runAction(d.act);
 if(d.scope)choose(d.scope);
 if(d.nav)navigate(d.nav);
 if(d.find)jump(d.find);
 if(d.tab){tab=d.tab;preview();$('#right').querySelector('[aria-pressed=true]')?.focus({preventScroll:true})}
 if(d.review)reviewDraft(d.review);
 if(d.copy)copyDraft(d.copy);
 if(d.save)download(d.save);
 if(d.add)addSetting(field(d.add));
 if(d.remove){const f=field(d.remove);lastKey=f.id;resetField(scope,f.key);refresh(f)}
 if(d.complex)edit(field(d.complex))
});
document.addEventListener('input',e=>{
 const el=e.target,d=el.dataset;
 if(!d.set&&!d.slider)return;
  const f=field(d.set||d.slider),v=d.slider?Number(el.value):inputValue(el,f);
  const err=E.set(scope,f.key,v),row=el.closest('article');
  if(d.slider)row.querySelector('[data-set]').value=v;
  else if(row.querySelector('[data-slider]'))row.querySelector('[data-slider]').value=v;
  row.querySelector('.meta').innerHTML=lineSource(f);
  const refused=err&&JSON.stringify(E.get(scope,f.key))!==JSON.stringify(v);
  row.querySelector('.danger').textContent=(err||'')+(refused?' This input was refused. The previous draft value still applies.':'');
  if(refused)el.value=E.get(scope,f.key)??'';
  else markDraft(scope,true);
  lastKey=f.id;preview();
});
document.addEventListener('change',e=>{
 const el=e.target;
 if(el.id==='spent'){
  previewed=Math.max(0,Math.min(Number(el.max),Math.floor(+el.value)));preview();$('#spent').focus({preventScroll:true})
 }
 if(el.classList.contains('annotate')){
  annotated=el.checked;preview();
  const expanded=$('#modal .sourcebox pre');if(modal.open&&expanded)expanded.innerHTML=colorCode(E.yaml(scope,annotated));
  $$('.exportYaml').forEach(n=>n.textContent=E.yaml(n.dataset.target,annotated))
 }
});
$('#query').oninput=searchNow;
$('#browse').onclick=openNav;
$('#mobileDraft').onclick=()=>{mobilePreview(!activeMobile);window.scrollTo(0,0)};
$('#side').insertAdjacentHTML('afterbegin','<div class="row mobileclose" style="margin-bottom:14px"><h2>Features</h2><div class="spacer"></div><button class="close" id="navClose" aria-label="Close features">'+icon('close')+'</button></div>');
$('#navClose').onclick=()=>{shutNav();$('#query').value='';searchNow();$('#browse').focus()};
document.addEventListener('keydown',e=>{
 if(modal.open)return;
 if(e.key==='Escape'){
  if($('#side').classList.contains('opened'))$('#navClose').click();
  else if(query){$('#query').value='';searchNow();}
 }
 if(e.key==='/'&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.target.closest('input,textarea,select')){
  e.preventDefault();if(innerWidth<=1000)openNav();else $('#query').focus();$('#query').select()
 }
 if(e.key==='Enter'&&e.target.id==='query'&&query&&matches().length){e.preventDefault();jump(matches()[0].id)}
});
window.relayTheme($('#theme'), light=>{
 $('#theme').innerHTML=icon(light?'moon':'sun');
 $('#theme').title='Switch to '+(light?'dark':'light')+' theme';
 $('#theme').setAttribute('aria-label',$('#theme').title);
});
$('#info').onclick=$('#footInfo').onclick=info;
$('#import').onclick=importFile;$('#export').onclick=exportFiles;
window.addEventListener('resize',()=>{if(innerWidth>1000)shutNav()});
function followLink(){
 if(!location.hash)return;
 let path;
 try{
  path=location.hash.slice(1).split('/');
  path[1]=decodeURIComponent(path.slice(1).join('/'));
 }catch{toast('This setting link is incomplete.')}
 if(!path)return;
 const s=path.shift(),k=path[0];
 if(!validScopes.includes(s))return;
 const f=at(s,k);if(!f)return;
 scope=s;tab='yaml';jump(f.id);
}
window.addEventListener('hashchange',followLink);
// A history traversal may restore old form values after rebuilding a page.
// Render the draft again once the browser has finished restoring controls.
window.addEventListener('pageshow',event=>{
 if(event.persisted||performance.getEntriesByType('navigation')[0]?.type==='back_forward'){
  setTimeout(draw,0);
 }
});
loadSample();draw();followLink();
})();
