(()=>{
const $=s=>document.querySelector(s), root=document.documentElement;
const mark=`<a href="index.html" class="jbrand" aria-label="Jig home"><svg viewBox="0 20.47 81 40.05" width="88" height="44" aria-hidden="true" class="logo"><path d="m18.67 26.33v4.99c0 0.23-0.19 0.41-0.42 0.41h-5.2c-0.6 0-1.07 0.42-1.07 0.99v5.21c0 0.29-0.22 0.51-0.51 0.51h-5.57c-0.25 0-0.43-0.18-0.43-0.43v-8.99c0-0.5 0.18-0.95 0.53-1.28l1.25-1.22c0.36-0.35 0.86-0.57 1.38-0.57h9.62c0.23 0 0.42 0.16 0.42 0.38z" fill="var(--ink)"></path><path d="m21.03 26.33v4.99c0 0.23 0.19 0.41 0.42 0.41h5.16c0.6 0 1.09 0.42 1.09 0.99v5.15c0 0.32 0.23 0.57 0.55 0.57h5.55c0.24 0 0.41-0.15 0.41-0.39v-9.03c0-0.5-0.18-0.95-0.53-1.28l-1.25-1.22c-0.36-0.35-0.86-0.57-1.38-0.57h-9.6c-0.23 0-0.42 0.16-0.42 0.38z" fill="var(--ink)"></path><path d="m18.67 53.29v-4.92c0-0.24-0.19-0.42-0.42-0.42h-5.17c-0.61 0-1.1-0.49-1.1-1.1v-5.07c0-0.26-0.2-0.44-0.45-0.44h-5.61c-0.25 0-0.45 0.18-0.45 0.44v8.76c0 0.52 0.21 1.02 0.58 1.39l1.2 1.18c0.38 0.37 0.93 0.6 1.48 0.6h9.52c0.23 0 0.42-0.19 0.42-0.42z" fill="var(--ink)"></path><path d="m21.03 53.29v-4.92c0-0.24 0.19-0.42 0.42-0.42h5.16c0.62 0 1.11-0.46 1.11-1.07v-5.07c0-0.26 0.19-0.47 0.45-0.47h5.62c0.24 0 0.42 0.15 0.42 0.4v8.8c0 0.52-0.21 1.02-0.58 1.39l-1.2 1.21c-0.36 0.37-0.88 0.57-1.4 0.57h-9.58c-0.23 0-0.42-0.19-0.42-0.42z" fill="var(--ink)"></path><rect x="14.16" y="34.07" width="11.42" height="11.52" rx=".6523" fill="var(--accent)"></rect><path d="m46.76 28.42v13.57c0 1.79-0.9 2.6-1.98 2.6-1.11 0-1.76-0.79-1.69-2.1h-4.37c-0.38 3.82 1.57 6.48 5.9 6.48 4.23 0 7.14-2.52 7.14-6.73v-13.82h-5z" fill="var(--ink)"></path><circle cx="55.86" cy="29.63" r="2.683" fill="var(--ink)"></circle><rect x="53.58" y="33.84" width="4.763" height="14.77" fill="var(--ink)"></rect><path d="m70.71 33.84v1.33c-0.95-1.13-2.39-1.75-4.07-1.75-3.88 0-6.79 3.06-6.79 7.34 0 4.57 3.32 7.51 6.98 7.51 1.61 0 3.02-0.64 3.85-1.58v1.13c0 1.87-1.54 3.17-3.14 3.17-1.31 0-2.35-0.69-2.65-1.55l-4.56 0.7c0.43 2.61 3.58 4.81 7.14 4.81 4.34 0 7.9-2.64 7.9-7.28v-13.83h-4.66zm-3.11 10.2c-1.8 0-3.12-1.45-3.12-3.28 0-1.85 1.37-3.21 3.12-3.21 1.73 0 3.16 1.36 3.16 3.21 0 1.86-1.4 3.28-3.16 3.28z" fill="var(--ink)"></path></svg></a>`, icon=d=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`,path=d=>icon(`<path d="${d}"/>`),
glass=icon('<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>'), cross=path('M6 6l12 12M6 18 18 6'), menu=path('M3 6h18M3 12h18M3 18h18');
const current=location.pathname.split('/').pop()||'index.html',site='https://jig-harness.dev/',git='https://github.com/jig-harness/jig';
const visitor=[['One change','index.html','Follow an issue from pickup to merge'],['Whole factory','system.html','See what happens when changes run side by side'],['Station map','atlas.html','Explore design and delivery, handoffs and roles'],['Factory guides','explore.html','Explore the software factory through interactive examples'],['Docs','docs.html','Set up, configure and run Jig'],['Configure','builder/index.html','Configuration builder · Pick settings and preview the resulting YAML']];
const review=[['Design system','language.html','Explore Relay’s design principles and live components'],['Visualization map','visuals.html','See the diagrams and the questions they answer'],['Content map','sitemap.html','Review the full navigation and publishing model']];
const design=review.some(([,href])=>href===current);
const entries=design?[...review,['Visitor site →','index.html','Back to the prototype']]:visitor;
const footer=design?entries:[['Factory in practice','cases.html'],['Dashboard','index.html#dashboard'],['Get started','docs.html#start'],['Run the line','docs.html#operate'],['Configuration','config.html'],['Configuration builder','builder/index.html'],['Reference','docs.html#reference'],['Updates','docs.html#updates'],['GitHub ↗',git]];
$('#site-head').innerHTML=`<a class="jskip" href="#main">Skip to content</a><div class="wrap">${mark}<nav id="jnav" aria-label="Main">${entries.map(([t,h])=>`<a href="${h}" ${current===h?'aria-current="page"':((current==='config.html'&&h==='docs.html')||(current==='cases.html'&&h==='explore.html')?'aria-current="true"':'')}>${t}</a>`).join('')}${design?'':`<a class="jmobile" href="cases.html">Factory in practice</a><a class="jmobile" href="index.html#dashboard">Dashboard</a><a class="jmobile" href="docs.html#start">Get started</a><a class="jmobile" href="config.html">Configuration</a><a class="jmobile" href="${git}">GitHub ↗</a>`}</nav>
<div class="jtools"><button class="jtool jsearchopen" aria-label="Search Jig" aria-haspopup="dialog">${glass}<span>Search</span><kbd>/</kbd></button><button id="jtheme" class="jtool"></button><a class="jtool jgithub" href="${git}" aria-label="GitHub" title="GitHub">${path('M9 22v-3c-3.5 1-3.5-2-5-2.5M15 22v-4c0-.9-.3-1.6-.9-2 3.9-.5 6-2.6 6-6 0-1.5-.5-2.7-1.5-3.7.4-1.2.4-2.3 0-3.5-1.6 0-2.9.9-3.7 1.4a11 11 0 0 0-6 0c-.8-.5-2.1-1.4-3.7-1.4-.4 1.2-.4 2.3 0 3.5-1 1-1.5 2.2-1.5 3.7 0 3.4 2.1 5.5 6 6-.6.4-.9 1.1-.9 2v1') }</a><button class="jtool" id="jmenu" aria-controls="jnav" aria-expanded="false" aria-label="Menu">${menu}</button></div></div>`
$('#site-foot').innerHTML=`<div class="wrap">${mark}${footer.map(([t,h])=>`<a href="${h}">${t}</a>`).join('')}</div>`;
const nav=$('#jnav'),toggle=$('#jmenu'),btn=$('#jtheme');
function showMenu(open){toggle.setAttribute('aria-expanded',open);toggle.innerHTML=open?cross:menu;nav.toggleAttribute('data-open',open);if(open){nav.scrollTop=0;nav.querySelector('a').focus()}}
document.addEventListener('focusin',e=>{if(nav.hasAttribute('data-open')&&!e.target.closest('#site-head'))showMenu(false)})
toggle.onclick=()=>showMenu(!nav.hasAttribute('data-open'));
document.addEventListener('click',e=>{if(nav.hasAttribute('data-open')&&!toggle.contains(e.target)&&!e.composedPath().includes(toggle))showMenu(false)});
function theme(light){
root.dataset.theme=light?'light':'dark';window.dispatchEvent(new Event('jigtheme'));
btn.title='Use '+(light?'dark':'light')+' theme';btn.setAttribute('aria-label',btn.title);
btn.innerHTML=light?path('M21 13A9 9 0 1 1 11 3a7.7 7.7 0 0 0 10 10Z'):icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>')
try{localStorage.setItem('jig-relay-theme',root.dataset.theme)}catch{}
}
let initial;try{initial=localStorage.getItem('jig-relay-theme')}catch{}
theme((new URLSearchParams(location.search).get('theme')||initial)==='light');
btn.onclick=()=>theme(root.dataset.theme!=='light')
document.addEventListener('click',e=>{
const a=e.target.closest('a[href]');if(!a||!a.getAttribute('href').match(/^(index|system|atlas|explore|cases|config|docs|language|visuals|sitemap|builder\/(index|coverage))\.html/))return
const url=new URL(a.href);if(location.protocol==='file:'&&url.pathname!==location.pathname){url.searchParams.set('theme',root.dataset.theme);a.href=url.href}
})
document.body.insertAdjacentHTML('beforeend',`<dialog id="jsearch" aria-label="Search Jig"><div>${glass}<input type="search" autocomplete="off" placeholder="Search Jig…" aria-label="Search Jig" autofocus><button class="jtool" aria-label="Close search">${cross}</button></div><div class="jresults" aria-live="polite"></div></dialog>`)
const dialog=$('#jsearch'), input=$('#jsearch input'), results=$('.jresults')
const start=[['Configuration catalog','builder/coverage.html','Browse settings by feature, file and access'],['Dashboard preview','index.html#dashboard','Work, Merge, Inbox and Health on phone and desktop'],['Export as CSV','index.html#issue','Follow issue #42'],['Build','index.html#build','Open a pull request'],['Failed check','index.html#check','A comma splits the name Rivera, Ana'],['Repair','index.html#repair','Quote the name and rerun the tests'],['Review','index.html#review','An independent reviewer checks the fix'],['Merge','index.html#merge','Decide whether to merge the latest revision'],['Audit a repository ↗',site+'adopt/existing/','Start with an existing project']];
// The builder owns the catalog. Only load it when someone searches.
let fieldResults=[]
function loadFields(){
 const script=document.createElement('script')
 script.src='builder/generated/catalog.js'
 script.onload=()=>{
   const {fields,scopes}=window.CATALOG
   fieldResults=fields.flatMap(field=>field.scopes.map(scope=>[
     field.key,
     'builder/index.html#'+scope+'/'+encodeURIComponent(field.key),
     (field.readOnly?'Reference':'Builder')+' · '+scopes[scope].title+' · '+field.title,
     [field.key,field.title,scopes[scope].title].join(' ').toLowerCase()
   ]))
   if(dialog.open && input.value.trim() && document.activeElement===input)search()
 }
 document.head.append(script)
}
function search(){
const all=[...visitor,...(design?review:[]),...start,...(window.atlasSearch||[]),...(window.systemSearch||[]),...(window.docsSearch||[])], words=input.value.toLowerCase().trim().split(/\s+/)
results.replaceChildren()
const matches=row=>words.every(w=>row.join(' ').toLowerCase().includes(w))
const pages=all.filter(matches)
const settings=words[0]?fieldResults.filter(row=>words.every(w=>row[3].includes(w))):[]
const exact=row=>row[0].toLowerCase()===words[0]
for(const [title,href,desc] of [...settings.filter(exact),...pages.filter(exact),...pages.filter(row=>!exact(row)),...settings.filter(row=>!exact(row))]){
const a=document.createElement('a');a.textContent=title;a.href=href;const small=document.createElement('small');small.textContent=desc||'';a.append(small);a.onclick=()=>dialog.close();results.append(a)
}
if(!results.children.length){const empty=document.createElement('p');empty.textContent='No matches for “'+input.value+'”. Try “review” or “repair”.';empty.style.overflowWrap='anywhere';results.append(empty)}
results.scrollTop=0
}
for(const type of ['atlas','system','docs']){const script=document.createElement('script');script.src=type+'-search.js';script.onload=search;document.head.append(script)}
$('.jsearchopen').addEventListener('click',loadFields,{once:true})
$('.jsearchopen').onclick=()=>{input.value='';search();dialog.showModal();input.focus()}
$('#jsearch button').onclick=()=>dialog.close()
dialog.onclick=e=>{if(e.target===dialog)dialog.close()}
input.oninput=search
function searchKey(e){
if(e.key==='Escape'){e.preventDefault();dialog.close();return}
if(e.key==='Enter'&&e.target===input)results.firstElementChild?.click()
if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();const links=[input,...results.querySelectorAll('a')];links[(links.indexOf(document.activeElement)+(e.key==='ArrowUp'?-1:1)+links.length)%links.length].focus()}
}
document.addEventListener('keydown',e=>{
if(dialog.open)return searchKey(e)
if(e.key==='Escape'&&nav.hasAttribute('data-open')){showMenu(false);toggle.focus()}
if(document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable]'))return
if(e.key==='/'||((e.metaKey||e.ctrlKey)&&e.key==='k')){e.preventDefault();$('.jsearchopen').click()}
})
})()
