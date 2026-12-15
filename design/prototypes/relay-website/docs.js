(()=>{
const $=q=>document.querySelector(q), $$=q=>[...document.querySelectorAll(q)];
const side=$('.doc-side details');
if(side){
 const narrow=matchMedia('(max-width:760px)');
 const size=()=>side.open=!narrow.matches;
 size();narrow.addEventListener('change',size);
 side.querySelector('nav').addEventListener('click',e=>{if(narrow.matches&&e.target.closest('a'))side.open=false});
 const nav=$$('.doc-rail a');
 function scroll(){
   let current=nav.filter(a=>$(a.hash).getBoundingClientRect().top<140).pop()||nav[0];
   if(innerHeight+scrollY>=document.documentElement.scrollHeight-4)current=nav.at(-1);
   for(const a of nav)a.classList.toggle('active',a===current)
 }
 scroll();window.addEventListener('scroll',scroll,{passive:true});
}
for(const btn of $$('.doc-copy')){
 const code=btn.closest('.doc-code,.doc-cmd').querySelector('code');
 btn.hidden=false;
 btn.onclick=async()=>{
  try{await navigator.clipboard.writeText(code.textContent);btn.textContent='Copied'}
  catch{const s=window.getSelection();s.selectAllChildren(code);btn.textContent='Selected'}
  setTimeout(()=>btn.textContent='Copy',1500);
 }
}
if($('#layers')){
 const options=$$('#layers input'), reset=$('#reset-values');
 function update(){
  const winner=options.filter(i=>i.checked).at(-1);
  for(const item of options)item.parentElement.classList.toggle('winner',item===winner);
  $('#result').innerHTML=winner?'<strong>'+winner.dataset.v+' rounds</strong> · '+winner.dataset.t+' wins':'<strong>10 rounds</strong> · Plugin default. The separate ceiling can stop it earlier.';
 }
 for(const i of options){i.disabled=false;i.onchange=update}
 reset.hidden=false;
 reset.onclick=()=>{for(const i of options)i.checked=i.defaultChecked;update()};
 update();
}
if($('#filters')){
 const form=$('#filters'), all=$$('.map-group'), toggle=$('#show-all'), found=$('#found');
 form.hidden=toggle.hidden=false;
 const rows=all.map(g=>[g,[...g.querySelectorAll('.map-row')].map(r=>[r,(r.innerText||r.textContent).toLowerCase()])]);
 const visible=()=>all.filter(g=>!g.hidden);
 const updateButton=()=>{toggle.hidden=!visible().length;toggle.textContent=visible().every(g=>g.open)?'Collapse all':'Expand all'};
 function matches(r,txt,title,words,aud,st){
   return words.every(w=>txt.includes(w)||title.includes(w))&&(!aud||r.dataset.user===aud)&&(!st||r.dataset.status===st);
 }
 function filter(){
   const data=new FormData(form), q=data.get('query').trim().toLowerCase(),aud=data.get('Audience'),st=data.get('Status');
   const words=q.split(/\s+/)
   let count=0;
   for(const [g,list] of rows){
    const title=g.querySelector("summary").textContent.toLowerCase()
    let n=0;
    for(const [r,txt] of list){
     r.hidden=!matches(r,txt,title,words,aud,st);
     if(!r.hidden)n++;
    }
    g.hidden=!n;g.open=n>0&&((!!q||!!aud||!!st)||g===all[0]);g.querySelector('summary span').textContent=n;count+=n;
   }
   found.textContent=count?count+' destination'+(count===1?'':'s'):'No matches. Try “drive” or reset the filters.';
   updateButton();
 }
 toggle.onclick=()=>{const open=!visible().every(g=>g.open);for(const g of visible())g.open=open;updateButton()};
 form.oninput=filter;form.onsubmit=e=>e.preventDefault();form.onreset=e=>{e.preventDefault();for(const control of form.querySelectorAll('input,select'))control.value='';filter()};
 for(const g of all)g.addEventListener('toggle',updateButton);
}
})();
