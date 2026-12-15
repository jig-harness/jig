(() => {
  const $ = sel => document.querySelector(sel)
  const rows = [...document.querySelectorAll('.lane')]
  const stage = $('.stage')
  const retrigger = (node,key) => {
    node.classList.remove(key)
    void node.offsetWidth
    node.classList.add(key)
  }
  function select(key){
    for(const row of rows){
      const on = row.dataset.row===key
      if(on) row.setAttribute('aria-current','true')
      else row.removeAttribute('aria-current')
      $(row.querySelector('.issue').hash).hidden = !on
    }
  }
  for(const row of rows){
    row.querySelector('.issue').onclick = event => {
      if(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)return
      event.preventDefault()
      select(row.dataset.row)
      if(location.hash!==row.querySelector('.issue').hash) history.pushState(null,'',row.querySelector('.issue').hash)
    }
  }
  function sync(){
    select(rows.find(row=>row.querySelector('.issue').hash===location.hash)?.dataset.row || 'export')
  }
  addEventListener('hashchange',sync)
  sync()
  $('.replay').onclick=()=>retrigger(stage,'play')
  retrigger(stage,'play')
  const answer = $('#answered'), available = $('#available')
  for(const input of [answer,available])input.onchange=()=>{
    $('#tick-label').textContent = 'Previous result · Run again'
  }
  function run(){
    const replied=answer.checked, free=available.checked
    $('#tick-label').textContent='Tick result · Example'
    $('#records').textContent=replied
      ? 'The dispatcher finds the reply on #46. Its session log shows #48 already has an agent.'
      : 'The tracker, pull requests and session log show #46 waiting for an answer. #48 already has an agent.'
    $('#space').textContent=free
      ? 'A session is free. The dispatcher skips #48 to avoid starting it twice.'
      : 'The account has no free sessions. #48 keeps running in its own workspace.'
    $('#action').textContent=!replied?'Ask a person':free?'Restart review':'Wait for capacity'
    $('#why').textContent=!replied
      ? 'The question stays open on #46. A person can answer it on the pull request.'
      : free?'The dispatcher records the launch. The agent can use your answer to continue #46. A person still decides when to merge.'
      : 'The reply stays on #46. A later tick can start the review when a session becomes free.'
    $('.results').classList.toggle('go',replied&&free)
    retrigger($('.results'),'running')
  }
  $('#run').onclick=()=>{
    run()
    if(matchMedia('(max-width:780px)').matches) $('.controls').scrollIntoView({block:'start'})
  }
  $('#reset').onclick=()=>{
    answer.checked=false
    available.checked=true
    run()
    $('#tick-label').textContent='Example result'
  }
  function replay(fixed){
    $('#fixed').setAttribute('aria-pressed',String(fixed))
    $('#broken').setAttribute('aria-pressed',String(!fixed))
    $('#csv').textContent=fixed?'"Rivera, Ana",12':'Rivera, Ana,12'
    $('#cells').innerHTML=fixed?'<span>Rivera, Ana</span><span>12</span>':'<span>Rivera</span><span>Ana</span><span>12</span>'
    $('#verdict').textContent=fixed?'✓  Passes · One name and one identifier.':'✕  Fails · Expected two fields, got three.'
    $('#verdict').classList.toggle('pass',fixed)
  }
  $('#fixed').onclick=()=>replay(true)
  $('#broken').onclick=()=>replay(false)
  document.documentElement.classList.add('active')
})()
;(() => {
  const events = [
    [
      [1,'A workspace for the export','An agent takes #42 and opens a separate copy of the code. The other changes can keep moving.'],
      [4,'A name splits in two','The pull request is open. A test reads three fields where the export promises two. The change needs a repair.'],
      [5,'Quote the name','The agent uses a CSV writer. The new revision keeps the comma inside one field and needs fresh checks.'],
      [4,'Review the new revision','The test now passes. A reviewer checks the fix against the requirement and records the outcome.'],
      [6,'Ready for your decision','The evidence covers this revision. A new commit or a conflict can take it out of the ready queue.']
    ],
    [
      [1,'Remember a preference','An agent starts #46 in its own workspace. The request asks to remember a person’s last team.'],
      [3,'Show the new default','The agent opens a pull request. A reviewer spots a case the ticket leaves open.'],
      [4,'Pause for a product decision','Should the last team appear on a shared device? The question stays on the pull request until someone answers.']
    ],
    [
      [1,'A separate branch','The agent takes #48. It can change the shortcut without disturbing the export or the team preference.'],
      [4,'Two actions share a key','A check on the pull request shows that the browser opens a tab before the app can respond.'],
      [5,'Try another shortcut','A repair round tries a different key. Review checks the revised code. If attempts run out, the agent reports why it stopped.']
    ]
  ]
  const names=['','Pick up','Build','Open','Drive','Repair','Merge']
  const jobs=['','Give a ready ticket a branch and a workspace.','','Open a pull request so others can inspect the change.','Keep the change moving through checks and review.','Fix a failure or conflict and run the checks again.','Decide whether the verified change can join the main branch.']
  let current, timer, pinned=false, restoring=false
  const clear=()=>clearTimeout(timer)
  function close(restore=false){
    clear()
    if(!current)return
    const {trigger,panel}=current
    current=null
    pinned=false
    trigger.setAttribute('aria-expanded','false')
    panel.hidden=true
    if(restore){restoring=true;trigger.focus({preventScroll:true});restoring=false}
  }
  function place(){
    if(!current)return
    const {trigger,panel}=current, r=trigger.getBoundingClientRect()
    const avail=document.documentElement.clientWidth, height=window.innerHeight
    const left=Math.max(12,Math.min(avail-panel.offsetWidth-12,r.left+r.width/2-panel.offsetWidth/2))
    panel.style.left=left+'px'
    const t=trigger.parentElement.getBoundingClientRect()
    const y=t.top>panel.offsetHeight+12?t.top-panel.offsetHeight:t.bottom
    panel.style.top=Math.max(12,Math.min(height-12-panel.offsetHeight,y))+'px'
  }
  function show(trigger,panel,selectTicket){
    clear()
    if(current?.trigger===trigger) return
    close()
    current={trigger,panel,selectTicket}
    trigger.setAttribute('aria-expanded','true')
    panel.hidden=false
    place()
  }
  function leave(){
    clear()
    if(!pinned)timer=setTimeout(()=>{if(!current?.panel.contains(document.activeElement)&&current?.trigger!==document.activeElement)close()},220)
  }
  document.querySelectorAll('.lane').forEach((row,i)=>{
    const holder=row.querySelector('.track'), ticket=row.querySelector('small').textContent
    holder.querySelectorAll('circle,rect').forEach((shape,j)=>{
      const [n,title,text]=events[i][j], id='event-'+i+'-'+j
      const x=shape.cx?.baseVal.value??284,y=shape.cy?.baseVal.value??36
      const b=document.createElement('button'), panel=document.createElement('div')
      b.type='button'
      b.className='dot'
      b.style.setProperty('--x',(x/440*100)+'%')
      b.style.setProperty('--y',(y/72*100)+'%')
      if(shape.classList.contains('spur'))b.dataset.detour=''
      b.setAttribute('aria-label',ticket+' · '+names[n]+' · '+title)
      b.setAttribute('aria-controls',id)
      b.setAttribute('aria-expanded','false')
      b.setAttribute('aria-describedby',id+'-summary')
      panel.id=id
      panel.hidden=true
      panel.className='stopbox'
      panel.role='group'
      panel.setAttribute('aria-label',title)
      panel.innerHTML='<div class="eyebrow">'+ticket+' &nbsp;/&nbsp; '+names[n]+'</div><strong>'+title+'</strong><p id="'+id+'-summary">'+jobs[n]+'</p><p style="margin-top:8px;color:var(--text)">'+text+'</p><a href="atlas.html#station-b'+n+'">Explore '+names[n]+' →</a><button type="button" aria-label="Close station">×</button>'
      const open=()=>show(b,panel)
      b.onpointerenter=e=>{if(e.pointerType==='mouse'&&!pinned)open()}
      b.onpointerleave=leave
      panel.onpointerenter=clear
      panel.onpointerleave=leave
      b.onfocus=()=>{if(!restoring&&b.matches(':focus-visible'))open()}
      b.onclick=()=>{
        if(pinned&&current?.trigger===b){close();return}
        open(); pinned=true
        row.querySelector('.issue').click()
      }
      panel.querySelector('button').onclick=()=>close(true)
      holder.append(b,panel)
    })
  })
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&current){const inside=current.panel.contains(document.activeElement);close(inside)}})
  for(const name of ['pointerdown','focusin']) document.addEventListener(name,e=>{
    if(current&&!current.panel.contains(e.target)&&current.trigger!==e.target)close()
  },true)
  window.addEventListener('resize',place)
  window.addEventListener('scroll',()=>{if(!current)return;const r=current.trigger.getBoundingClientRect();if(r.bottom<0||r.top>innerHeight)close();else place()},{passive:true})
})()
