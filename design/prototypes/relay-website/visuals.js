;(() => {
 const filters=document.querySelector('.filters')
 const input=filters.querySelector('input'), scope=filters.querySelector('select')
 function update(){
  const q=input.value.toLowerCase().trim().split(/\s+/)
  let count=0
  for(const entry of document.querySelectorAll('.entry')){
   entry.hidden=!!(scope.value&&entry.dataset.stage!==scope.value)||!q.every(w=>entry.textContent.toLowerCase().includes(w))
   if(!entry.hidden)count++
  }
  for(const s of document.querySelectorAll('main section')){
   s.hidden=!s.querySelector('.entry:not([hidden])')
   document.querySelector('.anchors a[href="#'+s.id+'"]').hidden=s.hidden
  }
  filters.querySelector('output').textContent=count===0?'No matching views':count+' view'+(count===1?'':'s')
 }
 filters.hidden=false
 input.oninput=scope.onchange=update
 update()
})()
