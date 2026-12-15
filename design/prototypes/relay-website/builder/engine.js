/* Offline preview. The running Jig readers are authoritative for each environment. */
(() => {
  'use strict';
  const C = window.CATALOG, Y = window.jsyaml;
  const has = (o,k) => Object.hasOwn(o,k);
  const map = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const copy = x => structuredClone(x);
  const registry = new Map(), files = {}, bases = {};
  const pair = {local:'repo',repo:'local',machine:'hostLocal',hostLocal:'machine'};
  const strict = new Set(["gc","changelog","changelog.release","pull_requests","issue_tracker.states","issue_tracker.labels","issue_tracker.github","issue_tracker.github.priority_labels","issue_tracker.jira","issue_tracker.jira.priorities","issue_tracker.jira.resolutions","issue_tracker.jira.link_types","issue_tracker.jira.blocked_fields","issue_tracker.linear","issue_tracker.linear.app","docs.index","plan_epic","resolve_conflicts","review.lenses","reflection","code_stats","followup","docs","dispatch","dispatch.overlap","priorities.start_policy","specs","file_issue","file_issue.sweep","work_batch","work_batch.ranking","orca.board","routing","routing.raise","verify"]);
  for (const f of C.fields) {
    for (const scope of f.scopes) {
      if (!registry.has(scope)) registry.set(scope,new Map());
      registry.get(scope).set(f.key,f);
    }
  }
  function reset(scope) {
    if (scope != null && !registry.has(scope)) throw Error('Unknown file.');
    for (const id of scope ? [scope] : registry.keys()) {
      files[id] = {};
      bases[id] = {};
    }
  }
  reset();
  const field = (scope,key) => registry.get(scope)?.get(key);
  const allowed = (scope,key) => !!field(scope,key) && !field(scope,key).readOnly && scope !== 'env';
  function at(obj,path) {
    for (const k of path.split('.')) {
      if (!map(obj) || !has(obj,k)) return undefined;
      obj = obj[k];
    }
    return obj;
  }
  const get = (scope,key) => field(scope,key) ? copy(at(files[scope],key)) : undefined;
  const base = (scope,key) => field(scope,key) ? copy(at(bases[scope],key)) : undefined;
  function keys(scope) {
    return [...(registry.get(scope)?.keys() || [])].filter(k=>at(files[scope],k)!==undefined);
  }
  function inspectEntry(k,item) {
    if (['__proto__','prototype','constructor','<<'].includes(k) || /[\u0000-\u001f]/.test(k)) throw Error('Use plain mapping keys without special names or merge operators.');
    if (/^(?:client_secret|credential|password|token|secret|api_key|access_token)$/i.test(k) &&
        (typeof item!=='string' || !/^[a-z][a-z0-9+.-]*:\/\/\S+$/.test(item)))
      throw Error('Remove secrets. Only example credential references belong here.');
  }
  // Accept only finite, unambiguous records with string keys, numbers, booleans and lists.
  function inspectScalar(v) {
    if (typeof v==='string') {
      if (/(?:-----BEGIN [\w ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-|lin_api_)[\w-]{20,}|:\/\/[^/\s]+:[^/\s]+@)/i.test(v))
        throw Error('Remove sensitive values and use only example data or credential references.');
      return true;
    }
    if (typeof v==='number') {
      if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) throw Error('Enter a finite number within the safe precision range.');
      return true;
    }
    if (v===null || typeof v==='boolean') return true;
    if (typeof v!=='object' || (!Array.isArray(v) && Object.getPrototypeOf(v)!==null && Object.getPrototypeOf(Object.getPrototypeOf(v))!==null)) throw Error('Use plain YAML values. Quote dates and identifiers.');
    return false;
  }
  function inspect(value) {
    let count = 0;
    const seen = new WeakSet();
    function visit(v,d=0) {
      if (++count > 10000 || d>40) throw Error('Use a smaller document with fewer nested values.');
      if (inspectScalar(v)) return;
      if (seen.has(v)) throw Error('Expand YAML aliases before importing.');
      seen.add(v);
      for (const [k,item] of Object.entries(v)) {
        inspectEntry(k,item);
        visit(item,d+1);
      }
    }
    visit(value);
  }
  function parse(text) {
    if (typeof text!=='string' || text.length>512000) throw Error('Paste a single YAML file under 512,000 characters.');
    let value;
    try {
      value = Y.load(text,{schema:Y.CORE_SCHEMA, maxAliasCount:0, maxDepth:40});
    } catch (e) {
      throw Error('Check YAML'+(e.mark ? ' at line '+(e.mark.line+1)+', column '+(e.mark.column+1):'')+'. Use consistent spacing and unique keys.');
    }
    if (value===undefined) throw Error('Add a YAML value before continuing.');
    inspect(value);
    return value;
  }
  function format(v) {
    if (v===undefined) return '';
    inspect(v);
    return Y.dump(v,{lineWidth:-1,noRefs:true,quotingType:"'"}).replace(/\n$/,'');
  }
  function merge(low,high) {
    if (!map(low)||!map(high)) return copy(high);
    const out = copy(low);
    for (const [k,v] of Object.entries(high)) out[k]=merge(has(low,k)?low[k]:undefined,v);
    return out;
  }
  function personalEffective(key,l,r) {
    if (key==='reflection.classes' && Array.isArray(l) && Array.isArray(r)) {
      const slugs = new Map([...l,...r].map(e=>[e?.slug,e]));
      return {source:'repo',value:copy([...slugs.values()]),combined:true};
    }
    if (r!==undefined) return {source:'repo',value:merge(l,r),combined:map(l)&&map(r)};
    if (l!==undefined) return {source:'local',value:copy(l)};
  }
  function mergeRoles(m,override) {
    const value = copy(m);
    for (const [role,opts] of Object.entries(override)) if(map(opts)) {
      const updated = {...value[role],...opts};
      if (has(opts,'account')) delete updated.accounts;
      if (has(opts,'accounts')) delete updated.account;
      value[role] = updated;
    }
    return {source:'hostLocal',value,combined:true};
  }
  function machineEffective(key,m,override) {
    if (override!==undefined) {
      if (key==='accounts' && map(override) && Array.isArray(m)) {
        const value=m.map(a=>({...a,...(has(override,a?.name)?override[a.name]:{})}));
        return {source:'hostLocal',value:copy(value),combined:true};
      }
      if (key==='workers.roles' && map(m) && map(override)) {
        return mergeRoles(m,override);
      }
      return {source:'hostLocal',value:copy(override)};
    }
    if (m!==undefined) return {source:'machine',value:copy(m)};
  }
  function effective(scope,key) {
    const f = field(scope,key) ?? field(pair[scope],key);
    if (!f) return {value:undefined,source:'unknown'};
    const from = id => at(files[id],key);
    let result;
    if (scope==='repo'||scope==='local') result=personalEffective(key,from('local'),from('repo'));
    else if (scope==='machine'||scope==='hostLocal') result=machineEffective(key,from('machine'),from('hostLocal'));
    else if (from(scope)!==undefined) result={source:scope,value:copy(from(scope))};
    if (result) return result;
    return has(f,'default') ? {source:'default',value:copy(f.default)} : {source:'unknown',value:undefined};
  }
  function checkRecord(v,s,label) {
    if (!map(v)) return label+' must be a mapping.';
    for (const k of Object.keys(v)) if (!has(s.fields,k)) return label+' contains unknown key '+k+'.';
    for (const [k,spec] of Object.entries(s.fields)) {
      if (!has(v,k)) {
        if (!s.optional?.includes(k)) return label+' needs '+k+'.';
        continue;
      }
      const msg=check(v[k],spec,label+'.'+k);
      if (msg) return msg;
    }
    return '';
  }
  function checkText(v,s,label) {
    if (typeof v!=='string' || (!v.trim() && !(v===''&&s.allow_empty))) return label+' must contain text.';
    if (s.pattern && !(new RegExp(s.pattern)).test(v)) return label+' must match '+s.pattern+'.';
    if (s.type==='regex') try {new RegExp(v)} catch {return label+' needs a valid regular expression.'}
    if (s.type==='duration' && !duration(v)) return label+' needs a duration such as 30s or 5m, up to 24d.';
    return '';
  }
  function checkNumber(v,s,label) {
    if (s.values?.includes(v)) return '';
    if (!Number.isFinite(v) || (s.type==='integer'&&!Number.isSafeInteger(v))) return label+' must be a '+(s.type==='integer'?'whole number':'number')+(s.values?.length?' or '+s.values.join(', '):'')+'.';
    if (s.min!==undefined && v<s.min) return label+' must be at least '+s.min+'.';
    if (s.max!==undefined && v>s.max) return label+' cannot exceed '+s.max+'.';
    if (s.excluded?.includes(v)) return label+' excludes '+v+'.';
    return '';
  }
  function checkList(v,s,label) {
    if (!Array.isArray(v)) return label+' must be a YAML list.';
    if (s.nonempty && !v.length) return label+' needs at least one entry.';
    if (s.distinct && new Set(v.map(x=>JSON.stringify(x))).size!==v.length) return label+' needs distinct entries.';
    for (const [i,item] of v.entries()) {
      const msg=check(item,s.items||'any',label+'['+(i+1)+']');
      if (msg) return msg;
    }
    return '';
  }
  function checkMap(v,s,label) {
    if (!map(v)) return label+' must be a YAML mapping.';
    if (s.nonempty && !Object.keys(v).length) return label+' needs at least one entry.';
    for (const [k,item] of Object.entries(v)) {
      if (s.keys && !s.keys.includes(k)) return label+' contains unknown key '+k+'.';
      const msg=check(item,s.values_type||'string',label+'.'+k);
      if (msg) return msg;
    }
    return '';
  }
  function check(v,s,label='Value') {
    if (typeof s==='string') s={type:s};
    if (!s) return '';
    if (v===null && s.nullable) return '';
    if (s.one_of) return s.one_of.some(o=>!check(v,o)) ? '' :
      label+' must match '+s.one_of.map(o=>o.type||o).join(' or ')+'.';
    if (s.or && !check(v,s.or)) return '';
    if (s.fields) return checkRecord(v,s,label);
    if (['string','text','path','command','regex','duration'].includes(s.type)) return checkText(v,s,label);
    return checkTyped(v,s,label);
  }
  function checkTyped(v,s,label) {
    switch (s.type) {
      case 'enum': return s.values?.includes(v) ? '' : label+' must be one of '+s.values?.join(', ')+'.';
      case 'boolean': return typeof v==='boolean' ? '' : label+' must be true or false.';
      case 'number': case 'integer': return checkNumber(v,s,label);
      case 'list': return checkList(v,s,label);
      case 'map': return checkMap(v,s,label);
    }
    return '';
  }
  function duration(value) {
    const m=typeof value==='string' && /^(\d+)\s*([smhd])$/.exec(value.trim());
    if (!m) return 0;
    const n=Number(m[1])*({s:1,m:60,h:3600,d:86400}[m[2]]);
    return n>0 && n<=24*86400?n:0;
  }


  const accountKeys = ['max_per_account','model','context_window','stages','tiers','pass_timeout','escalate_repairs','outside_consumers','reserve'];
  function invalidPattern(value) {
    try { new RegExp(value); return false; } catch { return true; }
  }
  function checkTrigger(v) {
    for (const [lens,trigger] of Object.entries(v)) for (const [entry,rules] of Object.entries(trigger)) {
      if (!['paths','exclude','added_lines','removed_lines'].includes(entry)) return lens+' has an unknown trigger '+entry+'.';
      if (entry.endsWith('_lines') && rules.some(invalidPattern)) return lens+' needs valid line patterns.';
    }
    return '';
  }
  function checkWebhook(v) {
    if (Object.keys(v).some(k=>!['app','owners'].includes(k))) return 'Use app or owners for this webhook.';
    if (v.owners!==undefined && (!Array.isArray(v.owners)||!v.app)) return 'List owners alongside the app mapping.';
    if (v.app && !(Number.isSafeInteger(v.app.id)&&v.app.id>0&&typeof v.app.private_key==='string'&&v.app.private_key.length>0)) return 'Name a positive app id and the path to its private key file.';
    return '';
  }
  function checkHub(key,v) {
    if (key==='webhooks.github') return checkWebhook(v);
    if (key==='feed.listen') return 'A port requires a host-managed secret. Choose a feed socket or finish this configuration on the host.';
    if (key==='feed.grants') for (const [label,grants] of Object.entries(v)) if (!label.trim() || !(grants==='all'||(Array.isArray(grants)&&grants.every(r=>typeof r==='string'&&/^[^/\s]+\/[^/\s]+$/.test(r))))) return 'Map each viewer to all or a list of owner/repository names.';
    return '';
  }
  function checkDashboardFront(v) {
    try {
      const url=new URL(v);
      if (url.protocol!=='https:'||url.search||url.hash||url.username||url.password||url.hostname==='localhost'||/^(127\.|\[::1\])/.test(url.hostname)) return 'Use a non-loopback HTTPS origin without credentials or a query string.';
    } catch {return 'Use a valid HTTPS address.'}
    return '';
  }
  function checkProbe(scope,key,v) {
    if (scope==='machine' && key==='change_probe' && typeof v!=='boolean') {
      if (!map(v) || Object.entries(v).some(([k,x])=>!['forge','linear','jira'].includes(k)||(x!==false && !duration(x)))) return 'Use a boolean, or map forge, linear or jira to a duration or false.';
    }
    if (scope==='machine' && key==='local_loop' && typeof v!=='boolean') {
      if (!map(v) || Object.keys(v).some(k=>k!=='interval') || (v.interval!=null && (duration(v.interval)<10||duration(v.interval)>3600))) return 'Use a boolean or an interval from 10s to 1h.';
    }
    return '';
  }
  function checkIPv4(ip) {
    const octets=ip.split('.');
    if (octets.length!==4 || octets.some(n=>!/^(?:0|[1-9]\d{0,2})$/.test(n)||+n>255)) return 'Use a valid IPv4 address.';
    const [a,b]=octets.map(Number);
    if (!(a===127||a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127))) return 'Use a private or loopback address.';
    return '';
  }
  function checkIPv6(ip,host) {
    try { ip = new URL('http://['+ip+']/').hostname.slice(1,-1); } catch {return 'Use a valid IPv6 address.'}
    if (ip!=='::1'&&!/^(?:f[cd][0-9a-f]{2}:|::ffff:7f[0-9a-f]{2}:)/i.test(ip)&&!(!host&&/^fe[89ab][0-9a-f]:/i.test(ip))) return 'Use a private or loopback address.';
    return '';
  }
  function checkAddress(address,host) {
    const match=/^(?:\[([a-f0-9:.]+)\]|([0-9.]+))(?::(\d+))?$/i.exec(address);
    let ip = match?.[1]||match?.[2];
    if (!ip && !host && /^[a-f0-9:.]+$/i.test(address) && address.includes('::')) ip=address;
    if (!ip || (host&&!match?.[3]) || (match?.[3] && (+match[3]<(host?0:1)||+match[3]>65535))) return 'Use a private IP address with a valid port.';
    return ip.includes(':') ? checkIPv6(ip,host) : checkIPv4(ip);
  }
  function checkListener(v,host) {
    const entries=Array.isArray(v)?v:[v];
    if (!entries.length) return 'Enter a private listener address.';
    for (const address of entries) {
      const problem=checkAddress(address,host);
      if (problem) return problem;
    }
    return '';
  }
  function checkStages(accounts,row,name) {
    if (row.stages!=null) {
      const names=accounts?['pickup','rearm','followup','steward']:['pickup','rearm','followup','steward','notify','steer'];
      if (!Array.isArray(row.stages) || (accounts&&!row.stages.length)) return name+' needs a list of stages.';
      const list=row.stages.map(k=>k==='drive'?'rearm':k);
      if (new Set(list).size!==list.length || list.some(x=>!names.includes(x))) return name+' needs distinct stages from '+names.join(', ')+'.';
    }
    return '';
  }
  function checkRow(accounts,row,name) {
    if (!map(row)) return name+' needs a mapping.';
    const required = !accounts ? ['path'] : row.kind==='provider'?['name','harness','provider','credential']:['name','vendor','identity','config_dir'];
    for (const k of required) if (typeof row[k]!=='string'||!row[k].trim()) return name+' needs '+k+'.';
    const path=accounts ? row.config_dir : row.path;
    if (path!==undefined && !/^(?:~?\/|[A-Za-z]:[\\/])/.test(path)) return name+' needs an absolute path.';
    if (row.max_per_account!==undefined && (!Number.isSafeInteger(row.max_per_account)||row.max_per_account<0)) return name+' needs a nonnegative account limit.';
    return checkStages(accounts,row,name);
  }
  function checkRows(key,v) {
    const accounts = key==='accounts';
    const seen = new Set();
    for (const [i,row] of v.entries()) {
      const name = 'Entry '+(i+1);
      const problem=checkRow(accounts,row,name);
      if (problem) return problem;
        const id=accounts?row.name:row.path;
        if (seen.has(id)) return 'Use each '+(accounts?'account name':'repository path')+' once.';
        seen.add(id);
    }
    return '';
  }
  function checkAccountOverrides(v) {
    for (const [name,opts] of Object.entries(v)) {
      if (!map(opts)) return name+' needs a settings mapping.';
      for (const k of Object.keys(opts)) if (!accountKeys.includes(k)) return name+' cannot override '+k+' in this file.';
      if (has(opts,'max_per_account') && (!Number.isSafeInteger(opts.max_per_account)||opts.max_per_account<0)) return 'Use a nonnegative account limit.';
    }
    return '';
  }
  function checkMachine(scope,key,v) {
    if (key==='accounts' && map(v) && scope==='hostLocal') return checkAccountOverrides(v);
    if (['repositories','accounts'].includes(key) && Array.isArray(v)) return checkRows(key,v);
    if (key==='dashboard.acts') {
      if (!Array.isArray(v.logins)||!v.logins.length||v.logins.some(s=>typeof s!=='string'||!s.trim())||Object.keys(v).some(k=>k!=='logins')) return 'Specify only a nonempty logins list.';
    }
    if (key==='dashboard.front') return checkDashboardFront(v);
    if (key==='dashboard.listen') return checkListener(v,false);
    if (key==='local_loop.interval' && (duration(v)<10||duration(v)>3600)) return 'Choose an interval from 10s to 1h.';
    if (['interval','wall_backoff','runtime_timeout','workspace_timeout','unclaimed_after','workers.ttl','workers.default_timeout','failures.backoff','failures.backoff_max','credential_timeout'].includes(key)&&!duration(v)) return 'Use a positive duration such as 90s, 5m or 1h, up to 24d.';
    return checkProbe(scope,key,v);
  }
  function specific(scope,key,v) {
    if (v===null) return '';
    if (key==='review.lenses.triggers') return checkTrigger(v);
    if (scope==='hub') return key.endsWith('.listen') ? checkListener(v,true) : checkHub(key,v);
    if (scope==='machine' || scope==='hostLocal') return checkMachine(scope,key,v);
    if (key==='reflection.classes') {
      if (new Set(v.map(o=>o.slug)).size!==v.length) return 'Use each class slug once per layer.';
      if (v.some(o=>!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(o.slug)||/[\r\n]/.test(o.shape))) return 'Use lowercase hyphenated slugs and one line per shape.';
    }
    if (key==='clones' && map(v) && Object.keys(v).some(k=>!/^[^/\s]+\/[^/\s]+$/.test(k))) return 'Use owner/repository for each clone name.';
    return '';
  }
  function validate(scope,key,v) {
    if (!allowed(scope,key)) return field(scope,key)?.readOnly || 'This file cannot set '+key+'.';
    try {
      inspect({[key.split('.').at(-1)]:v});
      return check(v,field(scope,key)) || specific(scope,key,v);
    } catch (e) {return e.message}
  }
  function set(scope,key,v) {
    if (!allowed(scope,key)) return validate(scope,key,v);
    try {inspect({[key.split('.').at(-1)]:v})} catch (e) {return e.message}
    let node=files[scope];
    const parts=key.split('.');
    for (const k of parts.slice(0,-1)) {
      if (!has(node,k)) node[k]={};
      if (!map(node[k])) return 'Cannot replace a value with a section. Remove '+k+' first.';
      node=node[k];
    }
    node[parts.at(-1)]=copy(v);
    return validate(scope,key,v);
  }
  function remove(scope,key) {
    if (!field(scope,key)) return;
    function drop(node,parts) {
      const [k,...rest]=parts;
      if (!map(node)||!has(node,k)) return;
      if (rest.length) {
        drop(node[k],rest);
        if (map(node[k])&&!Object.keys(node[k]).length) delete node[k];
      } else delete node[k];
    }
    drop(files[scope],key.split('.'));
  }
  function unsupported(scope,data) {
    const known=registry.get(scope);
    const all=[...known.keys(),...(registry.get(pair[scope])?.keys()||[])];
    const messages=[];
    const isUser = scope==='repo'||scope==='local';
    function checkImport(name,v) {
      if (!allowed(scope,name)) throw Error('Remove '+name+' before import. '+(field(scope,name).readOnly||'This field is for reference only.'));
      if (name.startsWith('issue_tracker.linear.app.') && validate(scope,name,v)) throw Error('Use an example credential reference for '+name+'.');
    }
    function checkUnknown(name,prefix) {
      if (!isUser || strict.has(prefix) || name==='do_issue') throw Error('Unknown or refused key '+name+'. Check this file and version.');
      messages.push({key:name,message:name+' is unrecognized in this version. Preserved by value and excluded from the controls.'});
    }
    function walk(node,prefix) {
      for (const [k,v] of Object.entries(node)) {
        const name=prefix ? prefix+'.'+k:k;
        if (k.includes('.') && (known.has(name)||field(pair[scope],name))) throw Error('Use nested YAML for '+name+' instead of a dotted key.');
        if (known.has(name)) checkImport(name,v);
        else if (field(pair[scope],name)) throw Error(name+' belongs in '+C.scopes[pair[scope]].path+'.');
        else if (all.some(s=>s.startsWith(name+'.'))) {
          if (!map(v)) throw Error(name+' must contain settings. Replace the section with a mapping.');
          walk(v,name);
        } else checkUnknown(name,prefix);
      }
    }
    walk(data,'');
    return messages;
  }
  function load(scope,text,mergeDraft=false) {
    if (!registry.has(scope) || scope==='env') throw Error('Choose a writable file.');
    const data=parse(text);
    if (!map(data)) throw Error('A file should contain a YAML mapping.');
    const next=mergeDraft ? merge(files[scope],data) : data;
    const retained=unsupported(scope,next);
    files[scope]=next;
    if (!mergeDraft) bases[scope]=copy(next);
    return retained;
  }
  function checkRequired(scope,data,error) {
    for (const f of registry.get(scope).values()) {
      if (f.required===true && allowed(scope,f.key) && at(data,f.key)===undefined) error(f.key,'Add this required setting.');
    }
  }
  function checkActive(scope,data,active,error,note) {
    for (const key of active) {
      const f=field(scope,key),raw=at(data,key),msg=validate(scope,key,raw);
      if (msg) error(key,msg);
      if (scope==='local' && at(files.repo,key)!==undefined) note(key,effective(scope,key).combined?'The repository also contributes to this value.':'The repository value overrides this personal setting.');
      if (scope==='machine' && at(files.hostLocal,key)!==undefined) note(key,'Host overrides affect the running value.');
    }
  }
  function trackerRules({scope,value,error,note}) {
    const adapter=effective(scope,'issue_tracker.adapter'),team=value('issue_tracker.team');
    const needsRepo=scope==='repo'?error:note;
    if (team && adapter.source==='default') error('issue_tracker.adapter','Set an explicit adapter alongside issue_tracker.team.');
    if (team && adapter.value==='github' && adapter.source!=='default') note('issue_tracker.team','GitHub Issues uses a repository instead of a team key.');
    if (['linear','jira'].includes(adapter.value) && !team) needsRepo('issue_tracker.team','Add issue_tracker.team in the repository file for '+adapter.value+'.');
    if (adapter.value==='jira' && !value('issue_tracker.jira.site')) needsRepo('issue_tracker.jira.site','Add the Jira site URL in the repository file.');
    if (adapter.value==='github' && value('issue_tracker.github.states_from')==='project' && !value('issue_tracker.github.project')) needsRepo('issue_tracker.github.project','Choose the GitHub project that supplies states.');
  }
  function reviewRules({value,active,error,note}) {
    if (value('ci.hold_label') && !value('ci.required_checks')?.length && active.includes('ci.hold_label')) error('ci.hold_label','Add a nonempty ci.required_checks list first.');
    if (active.includes('ci.advisory_checks') && value('ci.advisory_checks')?.length && Array.isArray(value('autonomy.park_classes')) && !value('autonomy.park_classes').includes('reviewer-posture')) note('ci.advisory_checks','The policy omits reviewer-posture. Advisory-only failures cannot park.');
    if (active.some(k=>k==='review.repo_label'||k==='review.taxonomy.repos') && value('review.repo_label') && Array.isArray(value('review.taxonomy.repos')) && !value('review.taxonomy.repos').includes(value('review.repo_label'))) error('review.repo_label','Choose a label in review.taxonomy.repos.');
  }
  function policyRules({value,active,error,note}) {
    if (active.some(k=>k.startsWith('issue_tracker.linear.app.'))) for (const part of ['client_id','client_secret']) {
      const key='issue_tracker.linear.app.'+part;
      if (!value(key)) error(key,'The application needs both credential references.');
    }
    if (value('reflection.store')==='notion'&&!value('reflection.notion.database') && active.some(k=>k.startsWith('reflection.'))) error('reflection.notion.database','A Notion store needs a database.');
    if (active.some(k=>k.startsWith('reflection.classes'))) note('reflection.classes','The preview combines inline class slugs. Values in external class files are unavailable.');
    if (active.some(k=>k.startsWith('pull_requests.merge.'))) note('pull_requests.merge','The default branch and GitHub permissions determine merge authority. A local draft cannot grant it.');
    if (active.some(k=>k==='drive.max_rounds'||k==='drive.max_total_rounds') && value('drive.max_rounds')>value('drive.max_total_rounds')) note('drive.max_total_rounds','A pull request may reach its distinct revision limit before this run exhausts its rounds.');
  }
  function fleetRules({value,error}) {
    if (value('signals.ceremony_ratio.high_at') < value('signals.ceremony_ratio.suspect_at')) error('signals.ceremony_ratio.high_at','High must reach or exceed the suspect threshold.');
    if (value('signals.review_carousel.min_rounds') <= value('ceremony.free_rounds')) error('signals.review_carousel.min_rounds','Set the minimum above ceremony.free_rounds.');
    if (value('signals.review_carousel.high_rounds') < value('signals.review_carousel.min_rounds')) error('signals.review_carousel.high_rounds','High must reach or exceed the minimum rounds.');
  }
  function dashboardRules({data,value,error}) {
    if (value('dashboard.require_token')===false && !/^(?:127(?:\.\d+){3}|\[::1\]|::1)(?::\d+)?$/.test(value('dashboard.listen'))) error('dashboard.require_token','A tokenless dashboard requires a loopback listener and an authenticating front.');
    if (value('dashboard.front') && value('dashboard.require_token')!==false && !value('dashboard.socket')) error('dashboard.front','Configure a private dashboard socket or a tokenless loopback listener.');
    if (data.dashboard?.socket && !data.dashboard.listen) error('dashboard.socket','Add dashboard.listen as the first listener.');
    if (data.dashboard?.acts && (!data.dashboard.socket || !data.dashboard.front || !Array.isArray(data.dashboard.acts.logins) || !data.dashboard.acts.logins.length)) error('dashboard.acts','Add dashboard.socket, dashboard.front and a nonempty logins list.');
  }
  function hostRules({data,value,error}) {
    if (data.dashboard?.acts && data.dashboard.hub) error('dashboard.acts','A hub dashboard is read-only. Choose local actions or a hub feed.');
    if (data.dashboard?.hub?.viewer && data.dashboard.require_token===false) error('dashboard.hub','A named viewer requires token authentication.');
    if (map(data.dashboard?.hub) && !!data.dashboard.hub.socket===!!data.dashboard.hub.url) error('dashboard.hub','Choose exactly one socket or URL.');
    if (map(data.serve_defaults)) {
      const paths=new Set(Array.isArray(data.repositories)?data.repositories.map(v=>v?.path):[]);
      if (Object.values(data.serve_defaults).some(p=>!paths.has(p))) error('serve_defaults','Add each default repository path to repositories.');
    }
    if (!!value('hub.url')!==!!value('hub.fingerprint')) error('hub','Supply the hub URL and fingerprint together.');
  }
  function workerRules({scope,active,value,error},accounts,listed) {
    const roles=value('workers.roles');
    if (!active.includes('workers.roles') || !map(roles)) return;
    for (const [role,row] of Object.entries(roles)) {
      if (!map(row)) error('workers.roles',role+' needs a mapping.');
      else if (has(row,'account') && has(row,'accounts')) error('workers.roles',role+' can use either account or accounts.');
      else if (scope==='machine' || Array.isArray(accounts)) {
        const names=Array.isArray(row.accounts)?row.accounts:[row.account];
        if (names.some(name=>!listed.has(name))) error('workers.roles','Check the base account for '+role+'.');
      }
    }
  }
  function machineRules(context) {
    const {scope,data,error,note}=context;
    if (scope==='machine') {
      dashboardRules(context);
      hostRules(context);
    }
    const accounts = files.machine.accounts;
    const listed=new Set(Array.isArray(accounts)?accounts.map(a=>a?.name):[]);
    if (scope==='hostLocal' && map(data.accounts)) for (const name of Object.keys(data.accounts)) {
      if (Array.isArray(accounts) && !listed.has(name)) error('accounts','No base account named '+name+'.');
      if (!Array.isArray(accounts)) note('accounts','Import your example dispatcher file to check account names.');
    }
    workerRules(context,accounts,listed);
  }
  function rules(scope) {
    const errors=[],notes=[];
    const error=(key,message)=>errors.push({key,message});
    const note=(key,message)=>notes.push({key,message});
    if (!registry.has(scope)||scope==='env') return {errors,notes};
    const data=files[scope];
    const active=keys(scope);
    const value=k=>effective(scope,k).value;
    if (!Object.keys(data).length) return {errors,notes};
    try {inspect(data)} catch (e) {error('',e.message)}
    notes.push(...unsupported(scope,data));
    checkRequired(scope,data,error);
    checkActive(scope,data,active,error,note);
    const context={scope,active,data,value,error,note};
    if (scope==='local'||scope==='repo') {
      if (active.some(k=>k.startsWith('issue_tracker.'))) trackerRules(context);
      reviewRules(context);
      policyRules(context);
    }
    if (scope==='fleet') fleetRules(context);
    if (scope==='machine'||scope==='hostLocal') machineRules(context);
    if (scope!=='local' && scope!=='repo') note('', 'Only basic file checks run here. Verify this draft with the owning Jig command before use.');
    return {errors,notes};
  }
  function annotate(out,f,path,pad) {
    if (f) {
      const description=(f.description||f.title||path).replace(/\s+/g,' ').trim();
      for (const line of description.match(/.{1,76}(?:\s+|$)|\S+\s*/g) || []) out.push(pad+'# '+line.trim());
    }
  }
  // Serialize each recognized leaf as a whole, leaving multiline values intact.
  function yaml(scope,annotated=true) {
    if (!registry.has(scope)||scope==='env') return '';
    const out=[];
    const emit=(node,prefix,pad)=>{
      for (const [k,v] of Object.entries(node)) {
        const path=prefix?prefix+'.'+k:k, f=field(scope,path);
        if (annotated) annotate(out,f,path,pad);
        if (!f && map(v) && Object.keys(v).length && [...registry.get(scope).keys()].some(key=>key.startsWith(path+'.'))) {
          out.push(pad+format({[k]:null}).replace(/ null$/,''));
          emit(v,path,pad+'  ');
        } else {
          for (const line of format({[k]:v}).split('\n')) out.push(pad+line);
        }
      }
    };
    emit(files[scope],'','');
    return out.length ? out.join('\n')+'\n' : '{}\n';
  }
  function diff(scope) {
    if (!registry.has(scope)) return '';
    const lines=[];
    function append(prefix,value) {
      if (value===undefined) return;
      for (const line of format(value).split('\n')) lines.push(prefix+line);
    }
    function compare(a,b,prefix) {
      if (JSON.stringify(a)===JSON.stringify(b)) return;
      if (map(a)&&map(b)&&!field(scope,prefix)) {
        for (const key of new Set([...Object.keys(a),...Object.keys(b)])) compare(a[key],b[key],prefix?prefix+'.'+key:key);
      } else {
        lines.push('@@ '+prefix+' @@');
        append('- ',a);
        append('+ ',b);
      }
    }
    compare(bases[scope],files[scope],'');
    return lines.join('\n');
  }
  window.Engine={set,get,base,remove,allowed,validate,keys,parse,format,load,reset,yaml,diff,effective,
    issues:scope=>rules(scope).errors,warnings:scope=>rules(scope).notes};
})();
