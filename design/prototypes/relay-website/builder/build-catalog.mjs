// From any Jig checkout with revision 760af669d available, run
// bun design/prototypes/relay-website/builder/build-catalog.mjs
// The generator reads versioned files via git show, with replacement objects
// off so a replace ref cannot change them, and `--` so git does not look for
// a working-tree file of the same name. The release snapshot is independent of later edits to the live manual.
// All line references are pinned to this revision. Review the tables, fields, reader
// exceptions, scope rules and descriptions before changing revision.
import {execFileSync} from "node:child_process"
import {readFileSync,writeFileSync,mkdirSync} from "node:fs"
import {join} from "node:path"
const revision="760af669d64643a486cc4315aa521cc6b83f3087"
const load=(p)=>execFileSync("git",["--no-replace-objects","show",revision+":plugin/"+p,"--"],{encoding:"utf8",maxBuffer:10e6})
const doc=load('CONFIGURATION.md').split('\n')
const schema=Bun.YAML.parse(load('skills/audit/config-schema.yaml'))
const base='https://github.com/jig-harness/jig/blob/'+revision+'/plugin/'
const url=(n)=>base+'CONFIGURATION.md#L'+n
const lines=doc.map((line,i)=>{const a=line.split(/(?<!\\)\|/).slice(1,-1).map(s=>s.trim());return {n:i+1,a,keys:Array.from(a[0]?.matchAll(/`([^`]+)`/g)??[]).map(m=>m[1])}}).filter(({a,keys})=>a.length&&keys.length)
const row=(key,from=0,to=9999)=>lines.find(r=>r.keys.includes(key)&&r.n>=from&&r.n<=to)
const fieldrow=(key)=>lines.find(r=>r.keys.includes(key)&&r.a.length===5&&r.n<2636)

const scopes=Object.fromEntries([
['repo','Repository','.config/jig.yaml','Shared by everyone working in this repository. A repository value overrides a personal default. Dispatch reads the default branch.'],
['local','Personal','~/.jig/jig.yaml','Your defaults across repositories. A repository can override a shared field.'],
['machine','Dispatcher','~/.jig/dispatch.yaml','The host sets its own accounts, limits and repositories. Review the draft before opting into scheduled work.'],
['hostLocal','Live overrides','~/.jig/dispatch.local.yaml','Replace selected dispatcher settings for this host. Existing account names only. Keep this file private and out of version control.'],
['triage','Review triage','.config/review-triage.yaml','Which comments still warrant changes in later review rounds. Invalid or absent settings turn off this policy.'],
['fleet','Fleet health','.config/fleet-health.yaml','Set your own thresholds for delivery overhead. The repository can change this path with fleet_health.config.'],
['priorities','Team priorities','.config/priorities.yaml','Define team objectives on the default branch. Dispatch uses the ranking for pickups only with priorities.enforce.'],
['individual','My priorities','~/.jig/priorities.local.yaml','Override the team’s priorities for named repositories on this host. Keep this file private.'],
['weights','Launch weights','~/.jig/weights.local.yaml','Divide launches among lanes and accounts. Changes apply at the next tick. Keep this file private.'],
['capacity','Plan catalog','~/.jig/capacity-plans.yaml','Extend the simulator’s plans or replace them. Pricing belongs to your own estimates.'],
['hub','Hub','~/.jig/hub/settings.yaml','For the hub user only. Settings require file mode 0600 and database directory mode 0700. Keep credentials outside this builder.'],
['env','Run variables','Environment','Reference only. A single run can override file settings. Supported command-line flags have the last word.'],
].map(([id,title,path,description])=>[id,{id,title,path,description}]))
const groups=(`drive|Review limits|Control how long review continues, when checks run and when to ask for help.
pull_requests|Pull requests|Decide how changes open, who reviews them and when merge delegation applies.
review|Reviewers & labels|Recognize review activity, bot feedback, severity and the labels your team uses.
ci|Build checks|Choose required checks and how failed jobs get a second chance.
autonomy|Decision rights|Choose which decisions always need a person and what can proceed on a schedule.
repository|Repository identity|Set the integration branch, remote and icon.
gates|Quality gates|Tell Jig how to verify the work before handing it on.
issue_tracker|Issue tracking|Connect GitHub, Linear or Jira and map workflow states and labels.
do_item|Picking up work|Choose agents, instructions and starting conditions for a ticket.
dispatch|Dispatcher|Control what enters the queue, when to wait and what happens after a stall.
priorities|Start policy|Decide whether unallocated work and bugs may start.
routing|Models & effort|Choose models for each workflow stage and adjust effort by task.
followup|After merge|Identify outstanding work and decide who can act.
verify|Verification records|Keep check results and decide when they expire.
reflection|Learning from work|Collect recurring findings and choose when to escalate.
changelog|Release notes|Gather change notes, set version rules and define the release process.
docs|Documentation|Set conventions for documents, indexes and freshness checks.
gc|Cleanup|Declare eligible files and the host’s limits on collecting them.
specs|Specifications|Tell Jig where to read acceptance and verification requirements.
orca|Workspaces|Choose the board for tracking active work.
work_batch|Batch planning|Assign point budgets and ranking rules to groups of tasks.
file_issue|Filing issues|Control what happens to findings when filing a ticket.
fleet_health|Health reports|Find the team’s health settings and select a snapshot directory.
adr|Decision records|Define where architecture decisions and rules belong.
sheets|Cross-project sheets|Find repositories for shared explanation sheets.
descar|Documentation checks|Select a command for checking documentation.
promote_memory|Promoting knowledge|Move durable lessons into the team’s written guidance.
fix_ci|Repair checks|Rebuild generated files when repairing a failed check.
resolve_conflicts|Merge conflicts|Handle generated files, migration order and verification steps.
github_actions|GitHub Actions|Point automation work to your workflow conventions.
design_brief|Design handoffs|Choose design references, review sizes and handoff requirements.
decide|Making decisions|Find policies, roles and escalation paths for hard choices.
explain|Explaining a system|Set where explanations are recorded and what they should reference.
plan_epic|Planning an epic|Organize dependencies and recognize work outside the agreed scope.
code_stats|Code statistics|Classify files by area, type and module.
personal|Personal setup|Locate other repositories and manage automatic updates.
host_accounts|Accounts & providers|Configure subscription and provider accounts, credentials by reference and launch limits.
host_launch|Launch behavior|Choose repositories, timers and how this host starts work.
host_load|Capacity limits|Reserve memory, processor time, storage and verification capacity.
host_health|Failures & recovery|Control retry timing, escalation and the scope of automatic recovery.
host_serve|People & dashboard|Choose who can read work and answer a question.
host_workers|Worker roles|Give isolated workers an account, model, time budget and concurrency limit.
hub|Hub services|Set private listeners, viewer permissions and delivery routes.
weights|Launch shares|Balance account use and different kinds of work.
plans|Simulation plans|Give the capacity simulator a plan catalog and account assignments.
goals|Objectives|Choose what should advance and how much work each objective should receive.
fleet|Measuring health|Measure progress and the effort spent keeping work moving.
triage|Review triage|Decide which findings deserve another round.
env|Run variables|Look up one-run overrides, diagnostics and runtime signals.`).split('\n').map(l=>{const [id,title,description]=l.split('|');return {id,title,description}})
const clean=(s='')=>s.replace(/!?\[([^\]]+)\]\([^\)]+\)/g,'$1').replace(/\x60|\*\*/g,'').replace(/\\\|/g,'|').replace(/\s+/g,' ').trim()
const cut=(s,n)=>s.length<=n?s:s.slice(0,n).replace(/\s+\S*$/,'').replace(/[.,;:]+$/,'')+'…'
const display=x=>typeof x==='string'?(x||'Empty string'):JSON.stringify(x)
const nameOf=k=>{const s=k.replace(/_/g,' ').replace(/\./g,' · ').replace(/\b(ci|id|api|url|ttl|pr|gc|sha|adr|yaml|ops)\b/g,v=>v.toUpperCase()).replace(/\bgithub\b/g,'GitHub').replace(/\blinear\b/g,'Linear').replace(/\bjira\b/g,'Jira').replace(/\bmax\b/g,'maximum').replace(/\bmin\b/g,'minimum');return s.charAt(0).toUpperCase()+s.slice(1)}
const titleMap={
'drive.max_rounds':'Limit each review run','drive.max_total_rounds':'Cap the entire pull request','drive.max_wall_clock_hours':'Bound elapsed time','ci.rerun_failed_once':'Retry a failed check','drive.reviews_drafts':'Review drafts','pull_requests.open_as':'Open as a draft or ready for review','autonomy.level':'Choose who decides','autonomy.max_level':'Set the highest permitted autonomy','review.bots':'Identify automated reviewers','issue_tracker.adapter':'Select an issue tracker','dispatch.identity':'Assign a factory identity','dispatch.person':'Route unanswered questions','dispatch.pool.states':'Choose eligible ticket states','gates.command':'Run quality checks','repository.base_branch':'Set the integration branch','load.enforce':'Enforce capacity limits'
}
const starters={
'dispatch.red_base_resume_at':'0'.repeat(40),'dispatch.person':'maintainer','dispatch.identity':'automation','review.repo_slug':'example/project','pull_requests.branch_name':'work/{key_lower}','repository.icon':'assets/icon.svg','pull_requests.title_pattern':'{key} {title}','pull_requests.commit_prefix':'{key} ','issue_tracker.team':'TEAM','issue_tracker.github.repository':'example/project','issue_tracker.github.project':'https://github.com/orgs/example/projects/1','issue_tracker.jira.site':'https://example.atlassian.net','issue_tracker.jira.api_base':'https://api.atlassian.com/ex/jira/cloud-id','issue_tracker.linear.app.client_secret':'op://vault/app/secret','issue_tracker.linear.app.client_id':'op://vault/app/id','reflection.github.repository':'example/project','issue_tracker.person_checks':'required','ci.repair_skill':'jig:fix-ci','repository.base_branch':'main','repository.remote':'origin','reflection.classes_from':'.config/classes.yaml','dispatch.states':['todo'],'dispatch.pool.states':['todo'],'dispatch.allowed_providers':['provider'],'dispatch.overlap.patience':{high:'30m'},'dispatch.notices_branch':'main','dispatch.followup_command':'/jig:followup','dispatch.labels.prefix':'status','issue_tracker.states':{todo:'Todo'},'review.bots':['reviewer'],'drive.max_rounds':6,'drive.max_total_rounds':8,'drive.max_wall_clock_hours':4,'gates.command':'bun run gates','autonomy.off_hours.schedule':['Mon-Fri 18:00-07:00'],'reflection.command':['echo'],'gc.kinds':['scratch'],'priorities.start_policy.unallocated':'start','review.lenses.dir':'.config/lenses','specs.body_section':'Requirements','specs.verification_section':'Verification','review.code_scanning_severities':{error:'high'},'pull_requests.merge.mode':'shadow','pull_requests.merge.classes':[{name:'docs',authors:['reviewer'],paths:['docs/**'],max_size:'small',max_changed_lines:50,required_checks:['verify'],reviewer_check:'review'}],'issue_tracker.labels.pattern_prefix':'type','issue_tracker.labels.bug':['bug'],'changelog.version':{tags:true},'followup.arms':[{id:'docs',instructions:'docs/review.md'}],'design_brief.handback.widths':[320,390,1440],'issue_tracker.adapter':'github','routing.models':{},'routing.stages':{},'routing.subagents':{},'routing.efforts':{},'routing.types':{},'routing.family_tiers':{},'routing.model_tiers':{},'routing.raise.flags':[],'docs.index.order':[],'plan_epic.ops_check_command':false,'plan_epic.scope.follow_up_type':'task'
}
const generate=(spec)=>{
 if(typeof spec==='string') spec={type:spec}
 if(!spec)return 'example'
 if('default'in spec)return spec.default
 if(spec.one_of)return generate(spec.one_of[0])
 if(spec.or)return generate(spec.or)
 if(spec.fields)return Object.fromEntries(Object.entries(spec.fields).filter(([k])=>!spec.optional?.includes(k)).map(([k,v])=>[k,generate(v)]))
 return generateTyped(spec)
}
function generateTyped(spec){
 switch(spec.type){
 case 'enum':return spec.values[0]
 case 'list':return [generate(spec.items)]
 case 'map':return {[spec.keys?.[0]??'example']:generate(spec.values_type)}
 case 'integer':case 'number':return spec.excluded?.includes(spec.min??1)?2:spec.min??1
 case 'boolean':return false
 case 'path':return 'docs/guide.md'
 case 'regex':return '^review'
 case 'command':return 'bun run check'
 default:return spec.pattern?.includes('2073600')?'1h':'example'
 }
}
const fields=[]
function add(key,spec,opts){
 const {scopes,group,n,details,description,title,...other}=opts
 const field={id:['repo','local'].includes(scopes[0])?key:scopes[0]+':'+key,key,group,scopes,title:title??titleMap[key]??nameOf(key.startsWith(group+'.')?key.slice(group.length+1):key),description:description??cut(details.split(/(?<=\.)\s+(?=[A-Z])/)[0],175),details,source:url(n),defaultLabel:'default' in spec?cut(display(spec.default),80):'Not set',starter:starters[key]??generate(spec),...spec,...other}
 if(spec.deprecated) field.readOnly='Retired setting. '+spec.deprecated
 fields.push(field)
}
for(const [key,spec] of Object.entries(schema.fields)){
 const {a,n}=row(key)
 const group=key.split('.')[0]
 const mixed=['gc','dispatch','priorities'].includes(group)
 const full=clean(a[2])
 const details=mixed?full:clean(a.at(-1))
 const desc=mixed?full.replace(/^[^:;]{1,60}[:;] /,'').replace(/^./,s=>s.toUpperCase()):details
 add(key,spec,{group,n,details,description:cut(desc.split(/(?<=\.)\s+(?=[A-Z])/)[0],165),defaultLabel:cut(mixed?(spec.default===undefined?full.split(/[:;]/)[0]:display(spec.default)):full,95),scopes:spec.repository_only?['repo']:spec.user_only?['local']:['repo','local'],shape:clean(a[1]),origin:'fields'})
}


const bool=(d)=>({type:'boolean',default:d})
const num=(d,min=0,max=undefined)=>({type:'number',...(d!=null?{default:d}:{}),min,max})
const int=(d,min=1,max=undefined)=>({...num(d,min,max),type:'integer'})
const opt=(...values)=>({type:'enum',values})
const list=(items='string',d=undefined)=>({type:'list',items,...(d?{default:d}:{})})
const map=(values_type='any')=>({type:'map',values_type})
const str=(d=undefined)=>({type:'string',...(d!=null?{default:d}:{})})
const duration=d=>({...str(d),pattern:schema.fields['dispatch.stalled_after'].pattern})
const capitalize=s=>s[0].toUpperCase()+s.slice(1)
const rowsIn=(lo,hi)=>lines.filter(r=>r.n>=lo&&r.n<=hi)
const joined=(lo,hi)=>rowsIn(lo,hi).map(r=>r.keys.join(', ')+' — '+clean(r.a.at(-1))).join('\n')
const need='Required'
function host(key,spec,desc,over={}){
 const group=key.startsWith('gc.')?'gc':'personal'
 const r=row(key.split('.').slice(1).join('.')||key,group==='gc'?2121:2000,group==='gc'?2157:2055)
 if(!r)throw Error(key)
 add(key,{...spec,user_only:true},{scopes:['local'],group,n:r.n,details:clean(r.a.at(-1)),description:desc,read_by:group==='gc'?['gc']:key==='clones'?['drive-pr']:['upgrade'],...over})
}
host('clones',map('path'),'Map a repository name to the local clone used for cross-project reviews.',{starter:{'example/web':'~/work/web'}})
host('upgrade.every',{...str('1h'),pattern:'^[1-9][0-9]*[mhd]$'},'Wait at least this long between automatic upgrade attempts, even if an attempt failed.')
host('upgrade.enabled',bool(true),'Allow scheduled jobs to check for a new plugin version before starting.')
host('gc.repositories',list('any',[]),'Register the repositories and bounds this host is allowed to clean.',{readOnly:'Confirm these entries through jig install gc so the installer records the repository and its boundaries.'})
host('gc.disabled',list('string',[]),'Skip these cleanup kinds even if a repository enables them.')
host('gc.idle_days',map(int(null,7,365)),'Set how many idle days to wait before cleanup by kind.',{starter:{worktrees:14},defaultLabel:'7 days per kind'})
host('gc.receipts',bool(false),'Allow the daily job to collect old receipts.')
host('gc.receipts_days',int(30),'Keep receipts for this many days, always retaining the latest of each kind.')
host('gc.hour',int(4,0,23),'Choose the local hour for the daily job.')
host('gc.collect_day',int(0,0,6),'Choose the weekly collection day. Sunday is 0.')
host('gc.min_free_bytes',int(429496729600,0),'Allow an extra collection when free space falls below this many bytes.')
host('gc.archive_max_bytes',int(67108864,0),'Limit the archive of ignored worktree content. Zero keeps such worktrees in place.')
host('gc.verifier_roots',list('path',[]),'Allow file verifiers only under these protected installation directories.')
host('gc.orca.command',{type:'path',pattern:'^/'},'Locate the application used to close managed workspaces and idle run tabs.',{starter:'/usr/bin/orca-ide'})
host('gc.orca.terminal_idle_hours',int(24,24,8760),'Wait this many hours of inactivity before closing a tab with no running command.')
const limits=['wall_backoff','priorities.enforce','load.enforce','load.load_per_core','load.memory_free','load.lock_waiters','load.validation','load.disk_free_gb']
const positive=Number.MIN_VALUE
function machine(group,key,spec,description,options={}){
 const machine=schema.machine_fields[key]
 const raw=row(key==='serve'?'serve[]':key==='notify.channels'?'notify.channels[]':key==='load.reservations_gb'?'load.reservations_gb.<kind>':key.replace(/^workers\./,''),key.startsWith('workers.')?3015:2778)
 const shared=limits.includes(key)||key.startsWith('workers.')
 const n=raw?.n??({accounts:2794,repositories:2789,provider_profiles:3139,'workers.roles':3027,'workers.model_families':3030,tracker_share:2839})[key]
 if(!n)throw Error(key)
 add(key,machine??spec,{group,scopes:shared?['machine','hostLocal']:['machine'],n,description,details:clean(raw?.a.at(-1)??description),read_by:['dispatch'],...(machine?{origin:'machine_fields'}:{}),...options})
}
const A='host_accounts',L='host_launch',G='host_load',H='host_health',S='host_serve',W='host_workers'
machine(L,'repositories',list('any',[]),'List absolute checkout paths and opt each repository into specific stages.',{starter:[{path:'~/work/project',stages:[],owner:false}],details:joined(2789,2793)})
machine(S,'hub.url',str(),'Identify the hub for this host. Pair this address with the pinned fingerprint.',{starter:'https://hub.example.org'})
machine(S,'hub.fingerprint',{...str(),pattern:'^[a-f0-9]{64}$'},'Verify the hub’s identity using its public key fingerprint at enrollment.',{readOnly:'Obtain this fingerprint from verified hub enrollment.'})
machine(S,'serve',list('any',[]),'Connect a person’s forge logins to their tracker identities on this host.',{starter:[{name:'member',forge:['member'],tracker:{github:'member'}}]})
machine(S,'serve_defaults',map('path'),'Route unlabeled work from a shared tracker namespace to a single checkout.',{starter:{'linear:TEAM':'~/work/project'},defaultLabel:'No fallback checkout'})
machine(H,'steward.enabled',bool(false),'Run the steward for repositories that have opted into its stage.')
machine(H,'steward.remit',null,'Choose additional recovery proposals that a steward can make.')
machine(H,'steward.every',duration('20m'),'Previously requested a schedule for the steward.',{readOnly:'Ignored. New work in the judgment backlog triggers the steward.',defaultLabel:'Ignored'})
machine(H,'progress_review.enabled',bool(false),'Run a trial progress review after ranking work on each owned repository.')
machine(H,'progress_review.every',duration('6h'),'Set the minimum interval before the next scheduled progress review.')
machine(H,'progress_review.policy.no_movement',duration('72h'),'Flag ready work that has not moved for this long.')
machine(H,'progress_review.policy.epics_factor',int(2),'Compare open epics to this multiple of the number closed in the previous 28 days.')
machine(H,'progress_review.policy.epics_floor',int(3),'Never recommend fewer active epics below this threshold.')
machine(A,'accounts',list('any',[]),'Name the subscription or provider accounts and their launch limits. Credentials must be references.',{starter:[{name:'example',vendor:'codex',config_dir:'~/.codex',identity:'operator@example.org',max_per_account:1}],details:joined(2794,2806)+'\n'+rowsIn(3118,3288).filter(r=>r.keys[0].startsWith('accounts[')).map(r=>r.keys.join(', ')+' — '+clean(r.a.at(-1))).join('\n')})
add('accounts',map({type:'map',values_type:'any',keys:['max_per_account','stages','tiers','escalate_repairs','pass_timeout','model','context_window','outside_consumers','reserve']}),{group:A,scopes:['hostLocal'],n:2955,description:'Adjust an existing account by name. A cap of zero stops new launches.',details:clean(doc.slice(2953,2969).join(' ')),starter:{example:{max_per_account:1}},defaultLabel:'From dispatch.yaml',read_by:['dispatch']})
machine(A,'credential_command',{...list(),nonempty:true},'Set the command used to resolve provider credential references on this host.',{starter:['op','read','--no-newline']})
machine(A,'credential_timeout',duration('10s'),'Limit the time allowed to resolve a credential reference.')
machine(A,'credential_env',list('string',[]),'Allow these variable names in the credential command’s environment. Never supply their values.')
machine(A,'provider_hosts',map(list()),'Allow extra provider host names for custom endpoints.',{starter:{example:['gateway.example.org']}})
machine(A,'provider_profiles',null,'Add a named provider protocol, credential variable and allowed hosts.',{details:clean(doc.slice(3138,3154).join(' ')),starter:{example:{protocol:'openai-responses',credential_env:'OPENAI_API_KEY',allowed_hosts:['gateway.example.org']}}})
machine(L,'interval',duration('5m'),'Set how often the scheduler checks for new work. Installation requires whole minutes.')
machine(L,'wall_backoff',duration('1h'),'Wait after encountering a quota limit before admitting new sessions on that account.')
machine(L,'runtime',opt('process','orca'),'Choose how this machine opens and runs isolated sessions.',{starter:'process',defaultLabel:'Process on Linux and macOS'})
machine(L,'process.path',str(),'Set the program search path used by scheduled ticks.',{starter:'/usr/local/bin:/usr/bin'})
machine(L,'process.env_keep',list('string',[]),'Pass additional named environment variables through to the scheduled process.')
machine(L,'runtime_timeout',duration('1m'),'Bound runtime calls other than opening a workspace.')
machine(L,'workspace_timeout',duration(),'Limit how long the runtime can take to open a workspace.',{defaultLabel:'Workspace tool limit',starter:'10m'})
machine(L,'opens_per_tick',int(4),'Limit how many workspaces can open in one scheduled check.')
machine(L,'followup_opens_per_tick',int(2),'Reserve a separate limit for follow-up workspace opens per tick.')
machine(L,'followup_concurrency',int(2),'Limit simultaneous follow-up passes across this host.')
machine(L,'receipts_days',int(30),'Keep dispatcher records and completed launch details for this many days.')
machine(H,'unclaimed_after',duration('15m'),'Ask a person when a launched session has not claimed its work by this deadline.')
machine(H,'redrive_max',int(1,0),'Cap automatic restarts requested by any repository on this host.')
machine(H,'failures.backoff',duration('2m'),'Wait before retrying after two failures. The delay doubles after each later failure.')
machine(H,'failures.backoff_max',duration('1h'),'Cap the retry delay. This cannot be shorter than the initial delay.')
machine(H,'failures.notify_after',int(3),'Notify a person after this many consecutive failures.')
machine(H,'failures.rerun_died',int(1,0,1),'Allow at most one retry when a follow-up session dies without leaving a result.')
machine(H,'failures.startup_threshold',null,'Pause the account after repeated startup failures.')
machine(H,'failures.group',{...opt('cause','scope'),default:'cause'},'Group failures by shared cause or by the affected part of the host.')
machine(H,'not_settled.backoff',duration('15m'),'Wait before retrying a review that could not yet reach a verdict.')
machine(H,'not_settled.notify_after',int(3,1,10),'Ask for judgment after this many consecutive unsettled reviews on the same revision.')
machine(L,'records.shared',{...opt('forge'),default:'forge'},'Publish shared records to the forge for other dispatcher hosts.')
machine(L,'send',bool(true),'Allow this machine to send a request to a station.')
machine(L,'detach_idle_holders',bool(false),'Allow detaching an unused checkout with all commits pushed while preserving local changes.')
machine(L,'rescue_unpushed',bool(false),'Preserve unpushed commits on a local rescue branch before detaching an idle checkout. Requires detach_idle_holders.')
machine(L,'change_probe',{type:'any',default:true},'Set change detection for all services or map forge, linear and jira to individual intervals.')
machine(G,'probe_share',num(.1,positive,1),'Limit the fraction of each hourly service budget available to change probes.')
machine(L,'local_loop',{type:'any',default:true},'Enable local checks, disable them or provide an interval between 10 seconds and one hour.')
machine(G,'outbound_share',num(.5,positive,1),'Cap the portion of a tracker or forge budget used by dispatcher calls.')
machine(G,'tracker_share',{...num(null,positive,1),deprecated:'Use outbound_share instead.'},'Older name for outbound_share. The reader rejects both names together.')
machine(L,'preflight',{...list(opt('tracker'),['tracker']),distinct:true},'Choose checks that run before launching a stage that needs its issue tracker.')
machine(S,'notify.channels',null,'Deliver notices to webhook destinations configured through environment variable names.',{starter:[{name:'team',kind:'webhook',url_env:'JIG_NOTIFY_TEAM_URL',format:'text'}],details:joined(2841,2845),default:[],defaultLabel:'No channels'})
machine(L,'priorities.enforce',bool(false),'Start eligible work in priority order. When off, ranking is informational.')
machine(G,'load.enforce',bool(false),'Hold new launches that exceed the host’s limits. When off, the dispatcher only reports them.')
machine(G,'load.memory_free',num(.15,positive,1),'Reserve this fraction of host memory after a launch.')
machine(G,'load.load_per_core',num(.9,positive),'Set the one-minute processor load limit per core.')
machine(G,'load.lock_waiters',int(2),'Pause new pickup and drive passes when this many jobs are waiting for the test lock.')
machine(G,'load.validation',null,'Limit the share of forecast verification capacity available to one launch.')
machine(G,'load.disk_free_gb',num(10,positive),'Require this much free storage in GiB before opening a workspace.')
machine(G,'load.forge_floor',num(.1,positive,1),'Reserve this fraction of the forge budget for other operations.')
machine(G,'load.reservations_gb',{...map(num(null,positive)),keys:['pickup','drive','followup','steward'],default:{pickup:2,drive:1.5,followup:1,steward:1}},'Estimate memory per role before that role has enough samples.',{n:2854,details:clean(doc[2853])})
machine(S,'dashboard.listen',str(),'Bind the dashboard to a loopback or private address and port.',{starter:'127.0.0.1:8765'})
machine(S,'dashboard.require_token',bool(true),'Require the dashboard token. Turning this off needs a loopback listener with a trusted front.')
machine(S,'dashboard.allowed_hosts',list('string',[]),'List the host names forwarded by a trusted dashboard front.')
machine(S,'dashboard.front',str(),'Advertise a private front’s token-free HTTPS address.',{starter:'https://dashboard.example.org'})
machine(S,'dashboard.socket',{type:'path',pattern:'^/'},'Create a private local socket for the dashboard front.',{starter:'/run/user/1000/dashboard.sock'})
machine(S,'dashboard.acts',map(list()),'Permit named logins to act through the local socket. Incompatible with dashboard.hub.',{starter:{logins:['operator@example.org']}})
machine(S,'dashboard.hub',map('string'),'Read a shared hub feed through a socket or private URL. Incompatible with dashboard.acts.',{starter:{socket:'/run/user/1000/feed.sock'}})
machine(W,'workers.max_concurrency',null,'Cap concurrent isolated workers on the host.')
machine(W,'workers.default_timeout',null,'Set a time limit for worker briefs without an explicit deadline.')
machine(W,'workers.ttl',null,'Clean up worker records after this interval.')
machine(W,'workers.roles',null,'Assign each worker role a model, account and time budget.',{starter:{scout:{account:'example',timeout:'180s'}},details:joined(3027,3034)})
machine(W,'workers.model_families',null,'Share guidance across exact model identifiers. Local changes replace the whole family mapping.',{starter:{example:{models:['model-a'],profile:'~/worker-profile.md'}},details:joined(3030,3031)})


function extra(scope,key,spec,description,opts={}){
 const group={capacity:'plans',priorities:'goals',individual:'goals'}[scope]??scope
 const r=row(key,{capacity:3653,weights:3910,triage:253,fleet:1539,hub:3716,priorities:3758,individual:3758}[scope])
 const n=opts.n??r?.n
 if (!n) throw Error(scope+':'+key)
 add(key,spec,{group,scopes:[scope],n,description:description??clean(r.a.at(-1)),details:opts.details??(r?clean(r.a.at(-1)):description),read_by:[{triage:'resolve-review-comments',fleet:'drive-pr',weights:'dispatch',individual:'priorities'}[scope]??scope],...(opts.required?{defaultLabel:'Required'}:{}),...opts})
}
const tri=Bun.YAML.parse(load('skills/resolve-review-comments/__tests__/fixtures/review-triage.yaml'))
const triFields={version:int(null,1,1),severity_order:list(opt('low','medium','high','blocker')),categories:{...list(),nonempty:true,distinct:true},'fail_open.inert_when_unknown':list(opt('severity','category','tier','self_inflicted')),bands:{...list('any'),nonempty:true},'reply.marker':str(),'reply.wont_fix':str(),'reply.deferred':str(),severity_mapping:map('any'),calibration:{type:'any'}}
for(const [key,spec] of Object.entries(triFields)){
 const r=row(key,253,280)
 const starter=key.split('.').reduce((a,k)=>a?.[k],tri)??'Review this after the first month.'
 const desc=({'reply.marker':'Tag replies so review reports can recognize them.','reply.wont_fix':'Explain why the team declined a non-obligatory finding. End with the marker line.','reply.deferred':'Explain which required work is deferred. End with the marker line.',bands:'Define consecutive review rounds and the conditions for accepting a finding in each band.'})[key]
 extra('triage',key,spec,desc??cut(clean(r.a.at(-1)),145),{required:r.a[2]==='yes',starter,shape:clean(r.a[1])})
}
const fleetExamples={'progress.product_areas':['web'],'window.days':28,'ceremony.free_rounds':2,'ceremony.unmeasured':{},'signals.stuck_epic.days':14,'signals.review_carousel.min_rounds':4,'signals.review_carousel.high_rounds':8,'signals.ceremony_ratio.suspect_at':2,'signals.ceremony_ratio.high_at':3,'lifecycle.cooldown_days':7,'signals.followup_depth.max_walk':6,'signals.followup_depth.suspect_at':3}
const fleetDefaults={'ceremony.weights.drive_rearms':1,'signals.tail_blocked.done_share':.8,'signals.tail_blocked.max_open':2,'ledger.closed_state_types':['completed','canceled','duplicate'],'merge_conflicts.coverage_floor':.9}
for(const {n,keys:[key],a} of rowsIn(1551,1585)){
 const shape=clean(a[1]),required=a[2].startsWith('yes'),label=clean(a[2])
 const spec=key==='version'?int(null,1,1):shape.includes('1–366')?int(null,1,366):shape.includes('1–20')?int(null,1,20):shape.includes('whole number')?int(null,shape.includes('≥ 0')?0:1):shape.includes('0–1')?num(null,0,1):shape.includes('number')?num(null):shape.includes('list')?{...list(),nonempty:shape.includes('non-empty'),distinct:shape.includes('distinct')}:shape.includes('map')?map('string'):str()
 if(shape.includes('null'))spec.nullable=true
 if(key in fleetDefaults)spec.default=fleetDefaults[key]
 const starter=fleetExamples[key]??spec.default??(spec.type==='number'?(spec.max===1?.5:1):generate(spec))
 extra('fleet',key,spec,cut(clean(a.at(-1)),145),{required,shape,starter,...(!required&&!(key in fleetDefaults)?{defaultLabel:cut(label.replace(/^no; /,''),70)}:{})})
}
extra('fleet','baselines',map('any'),'Record baseline values per metric and optionally name a file and text that must still contain the figure.',{n:1586,details:joined(1586,1587),starter:{merge_conflict_share:{value:.1}}})
for(const scope of ['priorities','individual']){
 const individual=scope==='individual'
 const opts={required:true,n:individual?3818:3765}
 extra(scope,'format',opt('priorities/v1'),'Identify this document as a version 1 priorities record.',{n:3765})
 extra(scope,'level',opt(individual?'individual':'repository'),'Specify whose objectives apply to this document.',opts)
 extra(scope,'scope',str(),individual?'Name the person represented by this host-local record.':'Identify the team repository by owner and repository name.',{...opts,starter:individual?'me':'example/project'})
 extra(scope,'revision',int(),'Increase the record number whenever the priorities change.',{...opts,starter:1})
 extra(scope,'objectives',{...list('any'),nonempty:true},'List the outcomes you want and identify related work. The first matching objective gets the allocation.',{...opts,details:joined(3789,3799),starter:[{id:'quality',class:'core',owner:'maintainers',purpose:'Improve exports',endState:'All supported exports preserve names',epics:[{scope:'example/project',labels:['export']}]}]})
}
for(const [lane,value] of Object.entries({core:50,tactical:25,peripheral:10,'bug-other':15}))extra('weights','lanes.'+lane,num(value,0,100),'Assign relative weight to '+lane+' work. Zero excludes this lane from weighted rotation.')
extra('weights','accounts',map(num(null,0,100)),'Balance new launches by account name. A weight of zero pauses new launches and leaves running work alone.',{n:3563,defaultLabel:'100 per account',starter:{example:75},details:clean(doc.slice(3567,3578).join(' '))})
extra('capacity','version',int(null,1,1),'Declare the catalog format.',{required:true,starter:1})
extra('capacity','replace_defaults',bool(false),'Drop all shipped plans and traps before loading this catalog.')
extra('capacity','plans',list('any'),'Add plans or replace a shipped plan by its ID. Unknown prices should stay unset.',{n:3696,details:joined(3696,3706),starter:[{id:'example',vendor:'Example',name:'Example plan',billing:'flat',price:{amount:null,currency:'USD'},tiers:['frontier'],weekly_tokens:null,seat_limit_per_person:null,constraints:[]}]})
extra('capacity','traps',list('any',[]),'Show a warning when a model and subscription combination needs attention.')
extra('capacity','accounts',map('string'),'Map dispatcher account names to plan IDs to start the simulation from the right mix.',{starter:{example:'example'}})
const secret='Manage confidential inputs on the host. This prototype does not accept raw secrets.'
extra('hub','user',str('jig-hub'),'Run the hub under a dedicated operating-system account.')
extra('hub','database',{type:'path'},'Choose a private directory for the hub database.',{starter:'~/.jig/hub/data',defaultLabel:'~/.jig/hub/data'})
extra('hub','host.listen',list('string',['127.0.0.1:7461']),'Set loopback or private addresses for the host API.')
extra('hub','webhooks.listen',str('127.0.0.1:7462'),'Set the private webhook endpoint targeted by the forwarding service.')
extra('hub','webhooks.github',map('any'),'Accept GitHub deliveries. Configure application credentials by file reference and restrict installation owners.',{starter:{},details:joined(3732,3734)})
extra('hub','webhooks.linear.queues',list('string',[]),'Select the Linear teams whose webhook deliveries should be accepted.')
extra('hub','webhooks.linear.token_file',{type:'path'},'Locate the hub user’s protected token file for Linear issue reads.',{starter:'~/.jig/hub/secrets/linear-token'})
extra('hub','feed.socket',{type:'path'},'Place the private feed socket in a directory controlled by the hub user.',{starter:'~/.jig/hub-feed/feed.sock',defaultLabel:'~/.jig/hub-feed/feed.sock'})
extra('hub','feed.group',str(),'Restrict feed directory access to members of this operating-system group.',{starter:'hub-readers'})
extra('hub','feed.listen',str(),'Use a local loopback port instead of the socket. Requires feed.secret on the host.',{starter:'127.0.0.1:7463'})
extra('hub','feed.secret',str(),'Authenticate feed requests when using a loopback listener instead of a socket.',{readOnly:secret,starter:null})
extra('hub','feed.grants',map('any'),'Limit the repositories each verified viewer can read. Restart the hub to apply a change.',{starter:{'reader@example.org':['example/project']},default:{},defaultLabel:'No viewer granted'})
for(const [key,spec,description,starter] of [
 ['collector.endpoint',str(),'Send hub logs and metrics to this OpenTelemetry collector. Keep credentials and query parameters out of the endpoint.','https://telemetry.example.org'],
 ['collector.headers',map('string'),'Provide collector headers only through the protected host file.',null],
 ['monitor.url',str(),'Set an external heartbeat monitor address. Keep secret monitor URLs on the host.','https://monitor.example.org/heartbeat'],
 ['spend_baseline',map(num(null,positive)),'Compare daily hub requests with a single-host request baseline for each repository.',{'example/project':1000}]
])extra('hub','observability.'+key,spec,description,{n:3716,source:base+'hub/process/settings-observability.ts#L1',starter,...(starter==null?{readOnly:secret}:{})})
function env(key,n,details,source=url(n),label='Per run'){
 if(fields.some(f=>f.group==='env'&&f.key===key))return
 const internal=/set by the (line|driver)/i.test(details)
 const reason=internal?'Managed by the running process.':'Reference only. Configure this outside the settings files.'
 add(key,{type:'string'},{title:key,group:'env',scopes:['env'],n,source,details,description:cut(details,150),readOnly:reason,defaultLabel:label,starter:null})
}
for(const {keys,n,a} of rowsIn(1946,1999))for(const key of keys)if(!key.endsWith('*'))env(key,n,clean(a[1]))
load('skills/drive-pr/README.md').split('\n').forEach((l,i)=>{
 const v=l.match(/^\| \x60(DRIVE_PR_[A-Z_]+)\x60\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|$/)
 if(v)env(v[1],0,clean(v[2]),base+'skills/drive-pr/README.md#L'+(i+1),clean(v[3]))
})
env('JIRA_ALLOWED_HOSTS',2191,'Allow a Jira server outside Atlassian Cloud on the host and in the matching CI check.')


const overrides={
 'drive.max_rounds':'Stop this review run after the selected number of rounds.',
 'drive.max_total_rounds':'Count distinct reviewed revisions across runs. Reaching this limit pauses work for a person.',
 'drive.max_wall_clock_hours':'Start the clock at the first launch. A restart keeps the original start time.',
 'ci.rerun_failed_once':'Retry eligible failed jobs once per revision and check before starting a repair.',
 'gc.verified_files':'Require the specified verifier to check each ignored file before cleanup.',
 'gc.kinds':'Choose which tool state, scratch files or worktrees the host may clean up.',
 'gc.worktree_roots':'Tell the collector where this machine keeps the repository’s worktrees.',
 'gc.scratch_prefixes':'Identify scratch directories that may be considered for cleanup by path prefix.',
 'priorities.start_policy.unallocated':'Start, hold or filter work that does not belong to an objective.',
 'priorities.start_policy.hold_bug_other':'Pause pickups in this repository’s bug-other lane.',
 'priorities.start_policy.objective_bugs':'Count eligible assigned bugs against their objective instead of the bug-other lane.',
 'dispatch.identity':'Choose the tracker identity that receives work. The dispatcher needs this on the default branch to pick up assigned tickets.',
 'dispatch.person':'Name the fallback recipient for a question when no change-area owner can answer it.',
 'dispatch.states':'Pick up assigned tickets only from these eligible tracker states.',
 'dispatch.followup_command':'Choose the command that checks for outstanding work after merge.',
 'dispatch.stalled_after':'Flag a claimed ticket that has stayed idle for this long.',
 'dispatch.stalled_scope':'Watch verified claims or every assignment to the factory identity for signs of a stall.',
 'dispatch.stalled_relaunch':'Choose whether to allow one finishing attempt when a stalled pickup left local work behind.',
 'dispatch.red_base_failures':'Pause new pickups after this many distinct issues fail the same check on the same starting revision.',
 'dispatch.red_base_window':'Count related failures only within this time window.',
 'dispatch.red_base_resume_at':'Acknowledge the failing base at an exact commit to let pickups resume.',
 'dispatch.missing_priority':'Choose how to handle tickets whose priority is missing.',
 'dispatch.blocked_after':'Report a session that has waited this long for input.',
 'dispatch.drive_rounds_flat':'Flag repeated review rounds that fail to reduce the unresolved thread count.',
 'dispatch.overlap.max_per_file':'Give lower priority to starts exceeding this many simultaneous changes to a file. Zero disables the limit.',
 'dispatch.overlap.patience':'Set how long each priority can wait behind a change that touches the same files.',
 'dispatch.overlap.file_rate':'Estimate conflict risk for a file until enough merged changes provide a measured rate.',
 'dispatch.overlap.area_rate':'Estimate conflict risk when changes share an area or directory without a known file match.',
 'dispatch.overlap.unknown_cost':'Set the estimated cost of a pickup whose affected files are unknown.',
 'dispatch.overlap.ignore':'Exclude matching paths when estimating overlap across unfinished changes.',
 'dispatch.overlap.quiet_after':'Stop counting an inactive pull request toward the file limit while retaining its overlap cost.',
 'dispatch.overlap.bound_patience':'Promote work that has waited too long behind the per-file limit.',
 'dispatch.overlap.expedite':'Let these priorities bypass delays caused by overlap.',
 'dispatch.pickup_within':'Flag a pickup that has not opened a pull request within this time.',
 'dispatch.pickup_deadline':'Stop a headless pickup when it reaches this deadline.',
 'dispatch.followup_within':'Flag slow follow-ups and notify the responsible person of checks that remain pending.',
 'dispatch.followup_stale_after':'Set when a follow-up claim left behind by a stopped run becomes stale.',
 'dispatch.followup_routine':'Choose the routine follow-up decisions that may be settled unattended.',
 'dispatch.notices_linger':'Keep a read notification workspace available for this long before cleanup.',
 'dispatch.notices_branch':'Select a dedicated branch for the repository’s notification workspace.',
 'dispatch.renotify_after':'Repeat a notice after this delay if its cause is still present.',
 'dispatch.reviewer_failures_before_escalation':'Ask for help after repeated review failures on one revision.',
 'dispatch.redrive.stalled':'Limit restarts after review stalls on a revision.',
 'dispatch.redrive.conflict':'Limit restarts after a merge conflict interrupts review.',
 'dispatch.redrive.ci':'Limit restarts after the check-repair budget runs out.',
 'dispatch.allowed_providers':'Choose which providers may receive code and ticket text. An empty list blocks every account.',
 'dispatch.labels.enabled':'Let the dispatcher read and update pull-request state labels.',
 'dispatch.labels.prefix':'Apply this prefix to every dispatcher state label.',
 'dispatch.labels.only_labeled':'Limit dispatch to labeled pull requests. This requires state labels and conflicts with automatic adoption.',
 'dispatch.adopt.enabled':'Start reviewing eligible pull requests from known authors automatically.',
 'dispatch.adopt.authors':'Choose the forge accounts whose pull requests qualify for automatic review.',
 'dispatch.adopt.within':'Ignore pull requests whose latest update is older than this interval.',
 'dispatch.adopt.trusted_automation':'Allow automatic review of eligible bot pull requests from this repository.',
 'dispatch.pool.states':'Open the ready pool to unassigned issues in these tracker states.',
 'dispatch.pool.types':'Only admit pool items whose type is listed.',
 'dispatch.pool.include_labels':'Require at least one of these labels for pool eligibility.',
 'dispatch.pool.exclude_labels':'Exclude issues carrying any of these labels from the ready pool.',
 'dispatch.pool.allow_implicit_todo':'Allow unlabeled GitHub issues in the pool when the tracker infers a to-do state.',
 'review.scanner_apps':'Treat check annotations from these applications as review findings.',
 'review.repo_label':'Apply this label to follow-up issues and require it for grouped work.',
 'review.reviewer_evidence':'Choose how to check that the reviewer examined the current revision.',
 'review.skip_notice_marker':'Recognize a message explaining that a reviewer skipped the revision.',
 'review.skip_excluded_paths':'Allow a reviewer skip only for the specified exact paths.',
 'review.severity_formats':'Translate a reviewer’s severity labels into Jig’s levels for triage.',
 'review.lenses.triggers':'Add path or code patterns that trigger an existing review lens.',
 'repository.remote':'Push to and fetch from this Git remote.',
 'pull_requests.mark_ready':'Choose the review milestone that allows a draft to become ready.',
 'pull_requests.size_budget':'Limit the total number of lines added and deleted against the base branch.',
 'pull_requests.labels_from_issue':'Map ticket labels to labels on the pull request.',
 'pull_requests.reviewers_from_issue':'Request reviewers based on the ticket’s labels.',
 'pull_requests.merge.classes':'Try merge rules in order. A refusal in the first matching rule leaves the decision to a person.',
 'pull_requests.merge.mode':'Preview delegated merges in shadow mode or allow the configured app to perform eligible merges.',
 'drive.churn_rounds':'Stop repeated rounds of non-blocking findings on the same file.',
 'drive.pass_deadline_retries':'Limit restarts of review passes that exceed their deadline or exit early.',
 'drive.pass_model':'Choose the model that runs each review pass on this host.',
 'drive.pass_args':'Supply extra arguments for Claude Code review passes on this machine.',
 'drive.codex_pass_args':'Supply extra arguments for Codex review passes on this machine.',
 'ci.advisory_checks':'Ask a person when only advisory checks fail after review. Requires the reviewer-posture decision class.',
 'ci.repair_skill':'Load a repository-specific repair skill when a build check fails.',
 'issue_tracker.adapter':'Select the service Jig reads for issues, assignments and status changes.',
 'issue_tracker.github.states_from':'Read an open GitHub issue’s status from labels or a project board.',
 'issue_tracker.jira.api_base':'Route Jira requests through the appropriate Atlassian API gateway.',
 'issue_tracker.jira.resolutions':'Set the resolution when Jira moves an issue into one of these states.',
 'issue_tracker.jira.field_labels':'Read Jira field values as labels alongside the issue’s own labels.',
 'issue_tracker.jira.pool_issue_types':'Limit candidate Jira issues to the selected types.',
 'issue_tracker.jira.blocked_fields':'Choose the fields written when a Jira issue is marked blocked.',
 'issue_tracker.linear.app.client_id':'Point to the Linear application client ID through a credential reference.',
 'issue_tracker.linear.app.client_secret':'Point to the Linear client secret through a credential reference. Keep the actual secret outside the file.',
 'issue_tracker.labels.epic':'Identify an epic whose children are delivered in separate pull requests.',
 'issue_tracker.labels.epic_types':'Recognize an epic by its issue type on GitHub or Jira.',
 'issue_tracker.facets':'Select where your tracker stores the type, size and priority of each issue.',
 'issue_tracker.file_command':'Choose how an agent should file a new issue manually.',
 'issue_tracker.taxonomy':'Locate the catalog of labels that your repository allows on issues.',
 'do_item.claim_marker':'Record a visible claim before changing the assignee or state.',
 'do_item.arm_drive':'Choose how review starts after the pull request opens.',
 'work_batch.solo_flags':'Exclude tickets with these additional labels from grouped delivery.',
 'routing.complex_flags':'Mark work bearing these labels as complex regardless of its type and size.',
 'routing.types':'Choose the effort and complexity tier for each work type.',
 'routing.raise.reviews':'Raise effort when a touched area requires a mandatory review.',
 'routing.models':'Select the model used by each runtime for a given complexity tier.',
 'routing.family_tiers':'Provide model tier classifications under the older name. Conflicting definitions are rejected.',
 'routing.model_tiers':'Classify models missing from the built-in tier list.',
 'verify.store':'Choose where to retain verification results for reuse.',
 'adr.directory':'Locate the decisions that agents consult when looking for precedent.',
 'docs.index.frontmatter':'Add metadata above the generated documentation index.',
 'plan_epic.max_plan_age_days':'Flag an old plan for review even if its structure still matches the tracker.',
 'plan_epic.scope.candidates':'Decide what to do with unstarted work that may fall outside the epic’s scope.',
 'plan_epic.scope.destination':'Choose a follow-up epic for work moved out of the original scope.',
 'plan_epic.scope.signs':'Identify possible scope drift from priorities, external blockers or both.',
 'plan_epic.scope.follow_up_type':'Choose the issue type for a new follow-up epic.',
 'changelog.file':'Choose the file where release history is recorded.',
 'changelog.format':'Choose the release-note format and supported change categories.',
 'changelog.version':'Identify the files or release tags that define the current version.',
 'changelog.unreleased':'Keep notes awaiting release under an Unreleased heading.',
 'changelog.release.push':'Publish a release directly or prepare a pull request for review.',
 'changelog.release.rerun_failed_gates':'Limit retries of failed required checks on a release revision.',
 'changelog.consumer_actions':'Require migration instructions with breaking changes.',
}
for(const f of fields){
 if(overrides[f.id])f.description=overrides[f.id]
 if(f.id==='review.lenses.triggers')f.starter={'jig.swallowed-failure':{paths:['src/**']}}
 if(f.id==='machine:hub.url')f.readOnly='Use verified hub enrollment to pin both the URL and the fingerprint.'
 if(f.id==='hub:feed.listen')f.readOnly='Configure a loopback listener and its required feed secret on the host. A socket needs no secret.'
 if(f.id==='dispatch.followup_command')f.defaultLabel='/jig:followup'
 if(f.id==='dispatch.allowed_providers')f.defaultLabel='Claude and OpenAI subscription accounts'
 if(f.id==='dispatch.pool.types')f.defaultLabel='All types'
 if(f.id==='dispatch.pool.include_labels')f.defaultLabel='No required label'
 if(f.id==='dispatch.pool.exclude_labels')f.defaultLabel='No excluded label'
 if(f.id==='dispatch.adopt.authors')f.defaultLabel='Dispatcher’s forge login'
 if(f.id==='dispatch.epic_width')f.defaultLabel='Ignored'
 if(f.group==='env')f.description=cut(f.details.split(/(?<=\.)\s+(?=[A-Z])/)[0],160)
 if(f.group!=='env'&&f.description&&!/[.!?…]$/.test(f.description))f.description+='.'
}


const record=(fields,required=[])=>({type:'map',fields,optional:Object.keys(fields).filter(k=>!required.includes(k))})
const stages=list(opt('pickup','rearm','followup','steward'))
const accountBase={max_per_account:int(null,0),stages,tiers:list(opt('simple','standard','complex')),pass_timeout:duration(),escalate_repairs:{type:'boolean'},model:'string',context_window:int(),outside_consumers:list(),reserve:{...map(num(null,positive,100)),keys:['short','weekly','rolling','monthly']}}
const accountFields={name:'string',kind:opt('subscription','provider'),vendor:opt('codex','claude'),harness:opt('claude-code','codex','opencode'),config_dir:'path',identity:'string',...accountBase,provider:'string',base_url:'string',credential:'string',billing:opt('pay-per-token','flat-rate'),spend_cap:record({daily:'string',per_run:'string',timezone:'string'},['daily']),models:list(record({id:'string',price:record({input:'string',output:'string'},['input','output'])},['id']))}
const priceSource=record({url:'string',read_on:'string'},['url','read_on'])
const planFields={id:'string',vendor:'string',name:'string',billing:opt('flat','per-token'),price:record({amount:{type:'number',nullable:true},currency:'string',source:priceSource},['currency','amount']),token_prices:record({uncached:'number',cache_write:'number',cache_read:'number',output:'number',currency:'string',source:priceSource}),tiers:list(opt('frontier','mid','mechanical')),weekly_tokens:{...num(null,0),nullable:true},seat_limit_per_person:{...int(),nullable:true},allowance:record({text:'string',source:priceSource}),constraints:list(record({text:'string',source:priceSource,applies_above:'integer'}))}
const goals=record({id:'string',class:opt('core','tactical','peripheral'),purpose:'string',endState:'string',owner:'string',epics:list(record({scope:'string',keys:list(),labels:list()},['scope'])),refs:list(record({level:opt('site','repository','individual'),scope:'string',id:'string'},['level','scope','id'])),share:num(null,0,1)},['id','class','purpose','endState','owner'])
const uiItems={
 'machine:accounts':record(accountFields,['name']),
 'machine:repositories':record({path:'path',owner:'boolean',stages:list(opt('pickup','rearm','followup','notify','steer','steward')),followup_since:'string',owner_release_proof:'string'},['path']),
 'machine:serve':record({name:'string',forge:list(),tracker:record({github:'string',linear:'string',jira:'string'})},['name','forge','tracker']),
 'capacity:plans':record(planFields,['id','vendor','name','billing','price','tiers']),
 'capacity:traps':record({id:'string',model:'regex',plans:list(),text:'string',sources:list(priceSource)},['id','model','plans','text','sources']),
 'triage:bands':record({id:'string',from_round:int(),through_round:{...int(),nullable:true},minimal_diff:'boolean',accept_if:record({unconditional:'boolean',min_severity:opt('low','medium','high','blocker'),categories:list(),max_tier:int(null,1,4),self_inflicted:'boolean'})},['id','from_round','through_round','minimal_diff','accept_if']),
 'priorities:objectives':goals,'individual:objectives':goals,
}
const uiValues={
 'hostLocal:accounts':record(accountBase),
 'fleet:baselines':record({value:'number',source:record({file:'path',needle:'string'},['file','needle'])},['value']),
 'triage:severity_mapping':record({priority:int(null,1,4),acceptance:'string'},['priority']),
}
for(const f of fields){
 if(uiItems[f.id])f.uiItems=uiItems[f.id]
 if(uiValues[f.id])f.uiValues=uiValues[f.id]
 if(f.id==='triage:severity_mapping')f.description='Map review severities to tracker priorities and acceptance tiers.'
 if(f.id==='fleet:merge_conflicts.coverage_floor')f.description='Require enough observations before judging how often pull requests encounter a merge conflict.'
}


const polished={
 'review.bots':'Name the accounts whose pull-request comments count as review feedback.',
 'gates.command':'Run these checks before pushing a change.',
 'gates.dispatch_fast':'Let dispatched sessions run targeted checks locally. The CI pipeline still runs the full set.',
 'review.deferral_team':'File deferred findings with this Linear team.',
 'review.taxonomy.repos':'Recognize which repository each labeled ticket belongs to.',
 'review.reviewer_app':'Identify the GitHub App that supplies review results.',
 'review.lenses.off':'Skip these review lenses unless someone requests one explicitly.',
 'pull_requests.title_pattern':'Include the ticket key in titles that follow your custom format.',
 'pull_requests.base_rules':'Select a target branch using the first matching issue-label rule.',
 'pull_requests.commit_prefix':'Require a ticket reference at the start of each commit message.',
 'pull_requests.trusted_automation':'Identify bot pull requests eligible for the repository’s trusted-automation rules.',
 'pull_requests.merge.identity.app_id':'Identify the dedicated GitHub App that performs delegated merges.',
 'pull_requests.issue_link':'Choose whether merging closes the linked issue or only references it.',
 'drive.ci_repair_rounds':'Limit repairs per failing check on each revision. Zero disables diagnosis and repair.',
 'drive.reviews_drafts':'Tell Jig whether the reviewer runs on drafts so it can distinguish a skip from a delay.',
 'drive.codex_bypass':'Control whether a Codex review pass bypasses approval and sandbox checks. Leave off to retain host safeguards.',
 'ci.log_command':'Read failed build logs from a service that only posts a commit status.',
 'ci.required_checks':'List checks that must finish before the current revision can be considered ready.',
 'review.required_checks':'Wait for these reviewer checks to finish before judging a review round.',
 'issue_tracker.labels.hitl':'Recognize tickets that require a decision from a person.',
 'issue_tracker.labels.pattern_prefix':'Prefix labels for recurring findings and learning categories.',
 'issue_tracker.team':'Identify the Linear team or Jira project that owns the tickets.',
 'routing.raise.sizes':'Raise effort one level for work matching these sizes.',
 'verify.timeout_minutes':'Stop a check and its processes at this deadline. The result is recorded as a timeout.',
 'docs.index.order':'Sort categories by name, by number of documents or by a custom order.',
 'resolve_conflicts.hotspot_min_merges':'Flag a path as a hotspot once it has conflicted in this many sampled merges.',
 'changelog.placeholders':'Replace text in the selected files when the release version becomes known.',
 'followup.arms':'Add repository-specific follow-ups before the next step.',
 'autonomy.level':'Choose how much an agent may decide without asking during regular hours.',
 'autonomy.max_level':'Limit how much authority an individual or scheduled session can request.',
 'autonomy.park_classes':'Choose decisions that may pause work for a person. Set this in the repository only.',
 'autonomy.off_hours.level':'Select the decision policy for off-hours windows.',
 'autonomy.off_hours.schedule':'Define off-hours windows in the host’s local time zone.',
 'repository.base_branch':'Choose the branch where pull requests land unless a more specific rule applies.',
 'pull_requests.branch_name':'Build branch names from the issue key and the selected naming pattern.',
 'pull_requests.title_format':'Choose the title convention for new pull requests.',
 'pull_requests.labels':'Add these labels automatically when the pull request opens.',
 'do_item.agents.default':'Choose who picks up a ticket when no routing rule matches.',
 'do_item.agents.catalog':'Translate agent names in the change-area catalog to your repository’s agent names.',
 'do_item.agents.labels':'Route tickets by label when the area catalog has no match.',
 'do_item.work_types':'Customize the delivery checklist shown for each work type. At this release the report does not change station behavior.',
 'changelog.tag_prefix':'Set the text that appears before a version in the release tag.',
 'docs.root':'Choose the directory whose pages follow the documentation rules.',
 'changelog.notes_dir':'Select the folder where contributors leave individual release notes.',
 'routing.stages':'Select a model for one launch stage in place of its shared tier setting.',
 'env:JIG_HOME':'Locate personal settings, the dispatcher’s files and orchestration notebooks.',
 'env:JIG_FORGE_BUDGET':'Control whether GitHub client calls count against the machine’s shared usage record.',
 'env:JIG_AFTER_VERSION_IN_CI':'Allow an explicit release job to run the after-version command.',
 'env:JIRA_BEARER_TOKEN':'Supply the Jira adapter’s bearer credential through a secure environment.',
 'env:JIRA_TOKEN_COMMAND':'Resolve the Jira credential through a command.',
 'env:DRIVE_PR_ATTACH':'Tell a review runner whether the checkout is already prepared.',
 'env:DRIVE_PR_HANDOFF_TELLS_REFUSED':'Make a refused ledger write observable to the driver.',
 'env:DRIVE_PR_LEDGER':'Control whether the review run coordinates through the pull request’s shared record.',
 'env:DRIVE_PR_POLICY_BASE':'Record which base-branch revision supplies the policy for the run.',
 'env:DRIVE_PR_POLICY_BOUND':'Identify the integration branch’s policy revision for stacked reviews.',
 'env:DRIVE_PR_STATE_DIR':'Choose the parent directory for the review database and per-clone logs.',
 'env:JIG_GH_CACHE_DIR':'Choose the directory for reusable GitHub responses.',
 'env:JIG_MARKETPLACE':'Select an alternate plugin marketplace for setup or upgrades.',
 'env:JIG_LOG_FORMAT':'Emit diagnostics in plain text or JSON.',
 'env:JIG_TRACE':'Collect timing information for review work, waits and commands.',
 'env:JIG_TURN_BUDGET':'Control how many turns a session may use before the hook intervenes.',
 'env:JIG_TURN_BUDGET_MARGIN':'Choose how early to warn a session that its turn budget is running out.',
 'env:JIG_TURN_BUDGET_REFIRE':'Set the interval for repeating a turn-budget warning.',
 'env:JIG_LAUNCHER_ROLE':'Indicate whether the launcher is handling a command or a scheduled check.',
 'env:JIG_SCHEDULED_UPGRADE':'Report the result of a scheduled upgrade to a timer job.',
 'env:JIG_STARTED_BY':'Record how the dispatcher check started.',
 'env:JIG_UPGRADE_SCHEDULED':'Identify an upgrade initiated by a scheduled job.',
 'env:JIG_LAUNCH':'Identify the dispatched session or the driver that started this work.',
 'env:JIG_DISPATCHED_FROM':'Identify the launch that started a dispatched review.',
 'env:JIG_SESSION_ID':'Identify the running session when the harness supplies an ID.',
 'env:BASH_MAX_TIMEOUT_MS':'Set the timeout ceiling for unattended commands in Claude Code.',
 'env:DRIVE_PR_CI_REPAIR_ROUNDS':'Override the per-check repair budget for this run.',
 'env:DRIVE_PR_RELEASE_PROOF_ATTEMPTS':'Limit consecutive unreadable release checks before pausing.',
 'env:DRIVE_PR_CONVERGED_CI_MINUTES':'Set how long to monitor the current revision after review converges.',
 'env:DRIVE_PR_FINAL_REGATE_LIMIT':'Limit repeated validation when the latest commit’s status changes during the final check.',
 'env:DRIVE_PR_PASS_TIMEOUT':'Set the duration of a single review pass in seconds.',
 'env:DRIVE_PR_STALL_MIN':'Set the minimum idle time before an active drive appears stuck.',
}
const betterStarters={
 'gc.regenerable_paths':['.fallow'],'gc.verified_files':{'cache/index.json':'/opt/checks/verify-cache'},
 'gc.worktree_roots':['~/worktrees'],'gc.scratch_prefixes':['.scratch/'],
 'dispatch.overlap.ignore':['generated/**'],'dispatch.adopt.authors':['maintainer'],'dispatch.pool.types':['feature'],'dispatch.pool.include_labels':['ready'],'dispatch.pool.exclude_labels':['blocked'],
 'review.required_checks':['review'],'review.deferral_team':'TEAM','review.repo_label':'repo:web','review.taxonomy.types':['bug','feature'],'review.taxonomy.repos':['repo:web'],'review.taxonomy.sizes':['xs','small'],'review.taxonomy.categories':['correctness','tests'],'review.taxonomy.context_prefixes':['area:'],'review.taxonomy.ownership_prefixes':['owner:'],'review.reviewer_app':'reviewer','review.draft_skipping_reviewers':['reviewer'],'review.sticky_marker':'review-summary','review.reviewed_sha_marker':'ai-reviewed-sha','review.skip_notice_marker':'ai-review-skip-notice','review.skip_excluded_paths':['README.md'],'review.severity_formats':[{login:'reviewer',shape:'bold-token',severities:{Major:'high'}}],'review.lenses.off':['jig.swallowed-failure'],
 'pull_requests.labels':['agent-authored'],'pull_requests.labels_from_issue':{bug:'bug'},'pull_requests.reviewers_from_issue':{docs:['reviewer']},'pull_requests.base_rules':[{when:{labels:['maintenance']},base:'maintenance'}],'pull_requests.trusted_automation':['example-bot[bot]'],'pull_requests.merge.protected_paths':['.config/**'],
 'autonomy.park_classes':clean(row('autonomy.park_classes').a[2]).split(', '),
 'ci.required_checks':['build','test'],'ci.hold_label':'ci-hold',
 'issue_tracker.github.priority_labels':{urgent:'priority: urgent',high:'priority: high',medium:'priority: medium',low:'priority: low'},'issue_tracker.jira.subtask_type':'Sub-task','issue_tracker.jira.priorities':{urgent:'Highest',high:'High',medium:'Medium',low:'Low'},'issue_tracker.jira.resolutions':{done:'Done'},'issue_tracker.jira.link_types':{blocks:'Blocks'},'issue_tracker.jira.field_labels':{Size:'size:'},'issue_tracker.jira.states_by_type':{Bug:{todo:'To Do'}},'issue_tracker.jira.pool_issue_types':['Bug'],'issue_tracker.jira.blocked_fields':{reason:'Blocker reason'},'issue_tracker.labels.epic':'epic','issue_tracker.labels.epic_types':['Epic'],'issue_tracker.labels.hitl':'hitl','issue_tracker.labels.manual_ops':'manual-ops','issue_tracker.labels.followup':'pr-followup','issue_tracker.labels.batch_sizes':['xs','small','medium'],'issue_tracker.labels.extractable_tails':['manual-ops'],'issue_tracker.types':{bug:['bug'],feature:['feature']},'issue_tracker.facets':{type:{store:'labels'}},'issue_tracker.file_command':'/jig:file-issue',
 'do_item.agents.default':'general-purpose','do_item.agents.integrator':'general-purpose','do_item.agents.catalog':{web:'frontend'},'do_item.agents.codearea_areas':{'area:web':'web'},'do_item.agents.labels':{docs:'writer'},'do_item.agents.title_keywords':{style:'frontend'},'do_item.scouts':{frontend:['reader']},'do_item.gates':[{labels:['docs'],paths:['docs/**'],skill:'/jig:docs'}],'do_item.work_types':{bug:{test_first:'required'}},'do_item.override_label':'start-override','do_item.post_merge_closer':'A maintainer closes the ticket.',
 'orca.board':{in_progress:'in-progress'},'work_batch.size_points':{xs:1,small:2,medium:6},'work_batch.solo_flags':['migration'],'work_batch.sizes':['xs','small','medium','large','xl'],'work_batch.ranking.sizes':{xs:2,small:1,medium:0},
 'routing.complex_flags':['has-migration','api-change'],'routing.raise.sizes':['large','xl'],'sheets.repositories':{web:'~/work/web'},'docs.index.descriptions':{setup:'Installation and first steps'},'docs.index.frontmatter':{title:'Documentation'},'resolve_conflicts.generated':[{paths:['generated/**'],command:'bun run generate'}],'resolve_conflicts.obligations':[{check:'Verify the resolved output.'}],'design_brief.handback.forbidden_terms':['placeholder'],'decide.architect_agent':'architect','decide.escalation_labels':['decision-needed'],'reflection.classes':[{slug:'missing-test',shape:'A new case needs a regression test.'}],'changelog.release_paths':['src/**'],'changelog.note_paths':['docs/**'],'changelog.placeholders':[{files:['docs/*.md'],from:'next',to:'{version}'}],'code_stats.areas':[{name:'web',paths:['web/**']}],'code_stats.kinds':{code:['src/**']},'code_stats.modules':['packages/ui'],'followup.release_item_labels':['release']
}
for(const f of fields){
 if(polished[f.id])f.description=polished[f.id]
 if(betterStarters[f.id])f.starter=betterStarters[f.id]
 if(f.id==='gc.verified_files')f.defaultLabel='Empty mapping'
 if(f.id==='drive.codex_bypass')f.defaultLabel='Off · use the local approval settings'
 if(f.id==='machine:accounts')f.details=f.details.split('\n').filter(l=>!l.startsWith('accounts[].name,')).join('\n')
 if(f.id==='machine:load.reservations_gb')f.details=clean(doc[2853].split('|')[2])
 if(f.id==='machine:provider_profiles')f.details=clean(doc.slice(3138,3145).join(' '))
 if(f.id==='hostLocal:accounts')f.details=clean(doc.slice(2954,2970).join(' '))
 if(f.id==='machine:workers.roles')f.details=joined(3027,3029)+'\n'+joined(3032,3034)
 if(f.id==='env:JIRA_ALLOWED_HOSTS')f.source=url(doc.findIndex(l=>l.includes('JIRA_ALLOWED_HOSTS'))+1)
 if(f.id==='machine:notify.channels')f.details=joined(2842,2845)
 if(f.id==='machine:repositories')f.details='Repository entries list the checkout path, ownership and permitted stages.\n'+f.details
 if(f.id==='hub:webhooks.github')f.details=joined(3732,3734)
 f.details=f.details.split('\n').map(l=>{
 const limit=f.details.includes('\n')?325:660
 if(l.length<=limit)return l
 const sentence=l.slice(0,limit).match(/.*[.!?](?=\s+[A-Z])/)
 return sentence?.[0]?.length>95?sentence[0]:cut(l,limit)
 }).join('\n')
 if(f.group==='env'&&f.description&&!/[.!?…]$/.test(f.description))f.description+='.'
}


function edit(id, data){
 const f=fields.find(f=>f.id===id)
 if(!f)throw Error(id)
 Object.assign(f,data)
}
edit('fleet_health.config',{description:'Point to the file that defines progress metrics and alert thresholds.',details:'Defaults to .config/fleet-health.yaml. The file is required only when running the fleet-health sensor.'})
edit('autonomy.level',{details:'This sets the regular-hours decision policy. The repository ceiling still applies. Wide autonomy is experimental.'})
edit('followup.arms',{details:'Add a stable ID for each follow-up and optionally give it a title, conditions, instructions, a check command or a skill. Jig checks and records the outcome before choosing the next step.'})
edit('issue_tracker.facets',{starter:{type:{store:'label'}}})
edit('promote_memory.target_dir',{description:'Place promoted pages in year and month subdirectories under this folder.'})
edit('machine:progress_review.policy.epics_floor',{description:'Set the minimum threshold used when recommending fewer active epics.'})

const assert=(ok,what)=>{if(!ok)throw Error('Coverage check failed: '+what)}
for (const area of ['fields','machine_fields']) {
  const keys=fields.filter(f=>f.origin===area).map(f=>f.key).sort()
  assert(JSON.stringify(keys)===JSON.stringify(Object.keys(schema[area]).sort()),area)
}
assert(new Set(fields.map(f=>f.id)).size===fields.length,'field identity')
for (const f of fields) {
  assert(f.scopes.every(s=>s in scopes)&&groups.some(g=>g.id===f.group),f.id)
  assert(f.title&&f.description&&f.source.includes(revision)&&!f.source.includes('undefined'),f.id)
  assert(f.readOnly||f.starter!==undefined,f.id)
}
// One line per field keeps release-to-release changes local in the snapshot.
const metadata={version:'0.427.0',revision,strict:schema.strict,groups:groups.filter(g=>fields.some(f=>f.group===g.id)),scopes}
const records=fields.map(f=>'  '+JSON.stringify(f)).join(',\n')
const result=JSON.stringify(metadata,null,2).slice(0,-2)+',\n  "fields": [\n'+records+'\n  ]\n}'
// file:// pages cannot import an ECMAScript module. Wrap the repository's verified
// vendored build as a classic browser script, keeping its license alongside it.
const vendor=join(import.meta.dir,'../../../../lib/vendor')
const moduleText=readFileSync(join(vendor,'js-yaml.mjs'),'utf8').replaceAll('\r\n','\n')
const footer=/\nexport \{[^}]*yaml as default,[^}]*\};\s*(?:\/\/#[^\n]*)?\s*$/
assert(footer.test(moduleText),'expected js-yaml default export')
const script=moduleText.replace(footer, '\nwindow.jsyaml = yaml;')
function emit(path, content){
 const file=join(import.meta.dir,path)
 if (process.argv.includes('--check')) {
   assert(readFileSync(file,'utf8').replaceAll('\r\n','\n')===content,path+' differs from its sources')
 } else {
   mkdirSync(join(file,'..'),{recursive:true})
   writeFileSync(file,content)
 }
}
const banner='// Generated by builder/build-catalog.mjs.\n'
emit('generated/catalog.js',banner+'window.CATALOG = '+result+';\n')
const notice=readFileSync(join(vendor,'js-yaml.LICENSE'),'utf8').replaceAll('\r\n','\n')
// Keep one offline entry point. The parser is the only inline script.
const template=readFileSync(join(import.meta.dir,'index.html.in'),'utf8').replaceAll('\r\n','\n')
const compact=new Bun.Transpiler({loader:'js',minifyWhitespace:true}).transformSync('(() => {\n'+script+'\n})();')
assert(!/<\/script/i.test(compact+notice),'unexpected inline script terminator')
const parser='<script>/*! js-yaml\n'+notice+'*/\n'+compact+'\n</script>'
const marker='<!-- browser parser -->'
assert(template.split(marker).length===2, 'missing or repeated parser slot')
const page=template.replace('{{revision}}',revision).replace(marker,()=>parser)
assert(!page.includes('{{revision}}'), 'unexpanded revision slot')
emit('index.html',page.replace('<!doctype html>', '<!doctype html>\n<!-- Generated by builder/build-catalog.mjs from index.html.in. -->'))
