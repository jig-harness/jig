;(() => {
  const subjects = [...document.querySelectorAll('.subject')]
  const menu = document.getElementById('subjects')
  const compact = matchMedia('(max-width:860px)')
  const links=[...menu.querySelectorAll('a')]
  const layout=document.querySelector('.guide-layout')
  const syncMenu=()=>menu.open=!compact.matches
  compact.addEventListener('change',syncMenu)
  syncMenu()
  function update(fromClick=false) {
    const key=location.hash.slice(1)
    const scene=document.getElementById(key)
    const active=scene?.closest('.subject')||subjects[0]
    const shot=scene?.classList.contains('scene')?scene:active.querySelector('.scene')
    selectScene(active,shot)
    const selected = links.find(l=>l.hash==='#'+active.id)
    menu.querySelector('summary').textContent='Guides   /   '+selected.lastChild.textContent
    document.getElementById('guide-announcement').textContent=shot.querySelector('.caption').innerText
    if(fromClick){
      syncMenu()
      if(layout.getBoundingClientRect().top<0)layout.scrollIntoView()
      active.querySelector('h2').focus({preventScroll:true})
    }
  }
  function selectScene(active,shot) {
    for(const s of subjects)s.hidden=s!==active
    for(const view of active.querySelectorAll('.scene'))view.hidden=view!==shot
    for(const a of document.querySelectorAll('.selections a, #subjects a')){
      if(a.hash==='#'+active.id||a.hash==='#'+shot.id)a.setAttribute('aria-current','true')
      else a.removeAttribute('aria-current')
    }
  }
  layout.addEventListener('click',e=>{
    const a=e.target.closest('a[href^="#"]')
    if(!a||e.metaKey||e.altKey||e.ctrlKey||e.shiftKey)return
    e.preventDefault()
    if(location.hash!==a.hash)history.pushState(null,'',a.hash)
    update(!a.closest('.selections'))
  })
  window.addEventListener('hashchange',()=>update())
  document.documentElement.classList.add('ready')
  update()
  if(location.hash)window.addEventListener('load',()=>requestAnimationFrame(()=>layout.scrollIntoView()),{once:true})
})()
