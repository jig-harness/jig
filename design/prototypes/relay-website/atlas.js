(()=>{
const $=q=>document.querySelector(q), all=q=>[...document.querySelectorAll(q)];
const stations=new Map(all(".entry").map(el=>[el.id.slice(8),el]))
for(const view of all(".view"))view.removeAttribute("id")
for(const link of all(".mxrow .name"))link.removeAttribute("id")
for(const item of stations.values())item.removeAttribute("id")
const aliases={"design-level":"a1","line-level":"b4",execution:"b4","execution-level":"b4",line:"b4",design:"a1",levels:"b4","figure-1":"b4","figure-2":"b4","figure-3":"matrix","mx-cap":"matrix","fx-cap":"b4"}
const medium=matchMedia("(max-width:760px)")
function revealMap(){
 if(medium.matches)$(".switch").scrollIntoView()
 else window.scrollTo(0,0)
}
function navigateReturn(){
 revealMap()
 const node=$(".view:not([hidden]) .stop[aria-current],.view:not([hidden]) .callout[aria-current]") || $(".switch [aria-current]")
 node.focus({preventScroll:true})
}
function selectView(matrix,view,active){
 const selected=matrix?"matrix":view==="a"?"design-level":"line-level"
 for(const tab of all(".switch a")){if(tab.dataset.tab===selected)tab.setAttribute("aria-current","page");else tab.removeAttribute("aria-current")}
 for(const pane of all(".view"))pane.hidden=pane.dataset.map!==view
 $(".details").hidden=matrix
 for(const item of stations.values())item.hidden=item!==active
}
function highlight(id,route){
 for(const node of all(".stop,.callout")){if(node.hash==="#station-"+id)node.setAttribute("aria-current","step");else node.removeAttribute("aria-current")}
 for(const row of all(".mxrow")){
  const selected=route==="actor-"+row.dataset.key
  row.classList.toggle("active",selected)
  row.querySelector(".name").setAttribute("aria-expanded",selected)
 }
}
function showActor(row) {
 row.querySelector(".name").focus({preventScroll:true})
 const intro=$(".mxintro")
 if(row.getBoundingClientRect().bottom-intro.getBoundingClientRect().top<innerHeight-35) intro.scrollIntoView()
 else row.scrollIntoView({block:"center"})
}
function focusEntry(active){
 active.scrollIntoView({block:"start"})
 active.focus({preventScroll:true})
}
function showBoard(active){
 if(medium.matches)return focusEntry(active)
 const board=$(".board").getBoundingClientRect()
 if(board.bottom>innerHeight)window.scrollBy(0,Math.max(0, Math.min(board.top-10,board.bottom-innerHeight+20)))
}
function focusFromSource(source,active){
 if(source.closest(".switch")){
   if($(".switch").getBoundingClientRect().top<0)$(".switch").scrollIntoView()
 }else if(source.closest(".stop,.legend,.callout")){
   showBoard(active)
 }else if(source.closest(".pager")){
   const nav=active.querySelectorAll(".pager a")
   nav[source.textContent==="←"?0:nav.length-1]?.focus({preventScroll:true})
   if(active.getBoundingClientRect().top<0)active.scrollIntoView({block:"start"})
 }else{
   revealMap()
   $(".view:not([hidden]) .stop[aria-current]")?.focus({preventScroll:true})
 }
}
function selectReading(hash,source,active){
 if(hash==="record"){
  $("#record").open=true
  $("#record").scrollIntoView()
  $("#record summary").focus({preventScroll:true})
  return
 }
 const row=$(".mxrow.active")
 if(row)return showActor(row)
 if(medium.matches&&/^(station-|line-[ab])/.test(hash)&&(!source||source.closest(".mxrows,.lower")))return focusEntry(active)
 if(source)return focusFromSource(source,active)
 if(hash && hash!=="main"&&document.readyState==="complete")revealMap()
}
function navigate(source){
 const hash=location.hash.slice(1)
 const route=Object.hasOwn(aliases,hash)?aliases[hash]:hash.replace(/^(station-|line-)/,'')
 const id=stations.has(route)?route:"b4"
 const active=stations.get(id)
 const matrix=route=="matrix"||route.startsWith("actor-")
 const view=matrix?"matrix":(id==="band"?"a":id[0])
 selectView(matrix,view,active)
 highlight(id,route)
 selectReading(hash,source,active)
}
const modified=event=>event.defaultPrevented||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey
document.addEventListener("click",event=>{
 const link=event.target.closest('a[href^="#"]')
 if(!link?.closest("#main")||modified(event))return
 event.preventDefault()
 if(link.matches(".return")){navigateReturn();return}
 const target=link.matches(".name[aria-expanded=true]") ? "#matrix" : link.hash
 if(target!==location.hash)history.pushState(null,"",target)
 if(link.matches(".name")&&target==="#matrix"){
  link.closest(".mxrow").classList.remove("active")
  link.setAttribute("aria-expanded",false)
  return
 }
 navigate(link)
})
window.addEventListener("hashchange",()=>navigate())
for(const button of all(".motion"))button.onclick=()=>{
 const paused=$(".board").classList.toggle("paused")
 for(const b of all(".motion")){b.textContent=paused?"▷  Play":"Ⅱ  Pause";b.setAttribute("aria-pressed",paused)}
}
document.addEventListener("keydown",event=>{
 const stop=event.target.closest(".stop")
 if(!stop||event.metaKey||event.ctrlKey||event.altKey||!["ArrowLeft","ArrowRight"].includes(event.key))return
 event.preventDefault()
 const list=all(".view:not([hidden]) .stop")
 const next=list[(list.indexOf(stop)+(event.key==="ArrowLeft"?-1:1)+list.length)%list.length]
 next.focus()
 next.click()
})
document.documentElement.classList.add("enhanced")
navigate()
})()
