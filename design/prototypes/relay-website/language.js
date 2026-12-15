(()=>{
const $=s=>document.querySelector(s), $$=s=>Array.from(document.querySelectorAll(s))
for(const el of $$('.l-logo div'))el.append($('.jbrand svg').cloneNode(true))
const palette=[{"bg": "#08111c", "panel": "#0e1e2b", "panel2": "#142837", "line": "#273d50", "text": "#f4f9ff", "muted": "#a9bdce", "mint": "#81ffe0", "blue": "#8acaff", "amber": "#ffbf77", "red": "#ff9e92", "btn-ink": "#06201e"}, {"bg": "#f4f9fc", "panel": "#ffffff", "panel2": "#e8f1f5", "line": "#c5d8e2", "text": "#091d30", "muted": "#465e72", "mint": "#006e60", "blue": "#095dad", "amber": "#944e04", "red": "#b13126", "btn-ink": "#ffffff"}]
const labels={bg:'Canvas',panel:'Surface',panel2:'Raised surface',line:'Divider',text:'Reading',muted:'Secondary',mint:'Action or pass',blue:'Review or context',amber:'Attention',red:'Failure','btn-ink':'On mint'}
function lum(hex){
 const values=hex.match(/\w\w/g).map(d=>parseInt(d,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
 return .2126*values[0]+.7152*values[1]+.0722*values[2]
}
function ratio(a,b){
 let x=lum(a)+.05,y=lum(b)+.05
 return (Math.max(x,y)/Math.min(x,y)).toFixed(1)+'∶1'
}
$('#l-palette').innerHTML='<div>Role</div><div>Dark</div><div>Light</div>'+Object.entries(labels).map(([key,title],idx)=>`<div><span>${title}<small><code>--${key}</code></small></span></div>`+palette.map(p=>`<div><i style="background:${p[key]}"></i><span><code>${p[key]}</code><small>${idx>=4?ratio(p[key],key==='btn-ink'?p.mint:p.bg):''}</small></span></div>`).join('')).join('')
$('#l-space').innerHTML=[4,8,12,16,24,32,48,64,84].map(v=>`<div><i style="height:${v}px"></i>${v}</div>`).join('')
const icons={Issue:'M4 3h16v18H4ZM8 9h8M8 14h6',Build:'M7 6l-6 6 6 6M17 6l6 6-6 6M15 3L9 21',Check:'M8 3h8M10 3v6L3 20h18L14 9V3M7 14h10',Repair:'M20 5l-4 4-2-2 4-4a6 6 0 0 0-8 7l-7 7a2.8 2.8 0 0 0 4 4l7-7a6 6 0 0 0 6-9Z',Review:'M17 17l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0M6 10l3 3 5-6',Person:'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21q0-7 8-7t8 7Z'}
$('#l-icons').innerHTML=Object.entries(icons).map(([name,d])=>`<div><svg aria-hidden="true" viewBox="0 0 24 24"><path d="${d}"/></svg>${name}</div>`).join('')
for(const shape of $$('.l-routes svg'))shape.setAttribute('aria-hidden','true')
const notes={pass:'One name, one cell. The test passes and the change moves to review.',fix:'A comma splits the name. The agent fixes the export and reruns the test.',wait:'A decision needs your input. The change waits for a reply.'}
const route=$('#route'),packet=$('#l-ticket'),reduce=matchMedia('(prefers-reduced-motion: reduce)')
let frameId
function run(lane){
 route.dataset.state=lane
 $('#l-note').textContent=notes[lane]
 route.setAttribute('aria-label',notes[lane])
 for(const b of $$('[data-lane]'))b.setAttribute('aria-pressed',b.dataset.lane===lane)
 cancelAnimationFrame(frameId)
 packet.style.display='none'
 if(reduce.matches)return
 const from=$('#l-paths path'),to=$('#l-paths path.l-'+(lane==='pass'?'through':lane)),start=performance.now(),length=from.getTotalLength(),total=to.getTotalLength()+length
 function frame(now){
  const progress=Math.min(1,Math.max(0,(now-start)/2200)),len=progress*total
  const at=len<length?from.getPointAtLength(len):to.getPointAtLength(len-length)
  packet.setAttribute('transform',`translate(${at.x} ${at.y})`)
  packet.style.display=progress===1?'none':'block'
  if(progress<1&&!reduce.matches)frameId=requestAnimationFrame(frame)
 }
 frameId=requestAnimationFrame(frame)
}
for(const b of $$('[data-lane]'))b.onclick=()=>run(b.dataset.lane)
$('#l-play').onclick=()=>run(route.dataset.state||'fix')
function motion(){
 $('#l-play').hidden=reduce.matches
 if(reduce.matches){cancelAnimationFrame(frameId);packet.style.display='none'}
}
motion();reduce.addEventListener('change',motion)
for(const b of $$('[data-width]'))b.onclick=()=>{
 const w=Number(b.dataset.width),box=$('#l-grid')
 for(const x of $$('[data-width]'))x.setAttribute('aria-pressed',x===b)
 box.toggleAttribute('data-small',w<=860)
 box.style.width=w<=390?Math.round(w*.64)+'px':w<=768?'82%':'100%'
 box.style.maxWidth='100%'
 box.firstElementChild.textContent=w<=800?'Menu':'Header'
 $('#l-grid-note').textContent=w+' px · '+(w>860?'1240 px content. Full navigation, copy and diagram side by side, paired dashboard views.':Math.min(585,w*.9)+' px hero. Compact menu, copy above diagram, phone and desktop views switch in place.')
}
$('#l-find').onclick=()=>{
 $('.jsearchopen').click()
 const d=$('#jsearch')
 d.addEventListener('close',()=>$('#l-find').focus(),{once:true})
}
function current(){
 const active=$$('.l-chapters section').filter(el=>el.getBoundingClientRect().top<=100).pop()||$('#identity')
 for(const a of $$('.l-nav a')){if(a.hash==='#'+active.id)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current')}
}
current();addEventListener('scroll',current,{passive:true})
})()
