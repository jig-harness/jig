/* From this directory run node verify-engine.cjs. Tests use synthetic documents only. */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const context={structuredClone,URL};
context.window=context;
vm.createContext(context);
for (const file of ['generated/catalog.js','index.html','engine.js']) {
  const text=fs.readFileSync(path.join(__dirname,file),'utf8');
  const source=file==='index.html'?text.match(/<script>([\s\S]*?)<\/script>/)?.[1]:text;
  assert(source,'Expected an inline offline YAML parser');
  vm.runInContext(source,context,{filename:file});
}
const {Engine:E,CATALOG:C}=context;
assert.equal(JSON.stringify(C.strict), JSON.stringify([
  'gc','changelog','changelog.release','pull_requests','issue_tracker.states','issue_tracker.labels','issue_tracker.github','issue_tracker.github.priority_labels','issue_tracker.jira','issue_tracker.jira.priorities','issue_tracker.jira.resolutions','issue_tracker.jira.link_types','issue_tracker.jira.blocked_fields','issue_tracker.linear','issue_tracker.linear.app','docs.index','plan_epic','resolve_conflicts','review.lenses','reflection','code_stats','followup','docs','dispatch','dispatch.overlap','priorities.start_policy','specs','file_issue','file_issue.sweep','work_batch','work_batch.ranking','orca.board','routing','routing.raise','verify'
]));
const coverage={};
for(const f of C.fields) {
  for (const scope of f.scopes) {
    E.reset();
    if (f.readOnly||scope==='env') {
      assert(!E.allowed(scope,f.key),f.id);
      continue;
    }
    const label=scope+' '+f.key;
    assert(E.allowed(scope,f.key),label);
    assert.equal(E.set(scope,f.key,f.starter),'',label);
    for(const annotated of [true,false]) {
      const file=E.yaml(scope,annotated);
      const data=E.parse(file);
      const actual=f.key.split('.').reduce((n,k)=>n[k],data);
      assert.equal(JSON.stringify(actual),JSON.stringify(f.starter),label);
      E.load(scope,file);
      assert.equal(E.diff(scope),'',label);
      assert.equal(JSON.stringify(E.base(scope,f.key)),JSON.stringify(f.starter),label);
      E.remove(scope,f.key);
      assert.equal(E.get(scope,f.key),undefined,label);
      assert(E.diff(scope).includes('- '),label);
      E.set(scope,f.key,f.starter);
    }
    coverage[scope]=(coverage[scope]||0)+1;
  }
}
E.reset();
assert.equal(E.effective('local','drive.max_rounds').value,10);
E.set('local','drive.max_rounds',4);
E.set('repo','drive.max_rounds',6);
assert.equal(E.effective('local','drive.max_rounds').value,6);
assert.equal(E.effective('repo','drive.max_rounds').source,'repo');
E.remove('repo','drive.max_rounds');
assert.equal(E.effective('repo','drive.max_rounds').value,4);
E.set('repo','drive.max_rounds',0);
assert(E.issues('repo').some(x=>x.key==='drive.max_rounds'));
assert(E.set('local','ci.rerun_failed_once',true));
assert.equal(E.get('local','ci.rerun_failed_once'),undefined);
assert(E.validate('repo','review.required_checks',['a','a']));
assert(E.validate('repo','reflection.classes',[{slug:'bad key',shape:'one'}]));
assert(E.validate('repo','reflection.classes',[{slug:'a'}]));
assert(E.validate('repo','reflection.classes',[{slug:'a',shape:3}]));
assert(E.validate('repo','review.job_pattern','['));
E.reset();
E.load('repo','other:\n  message: "yes"\n  flag: false\n  note: |\n    first line\n    second line\n');
assert(E.warnings('repo').some(x=>x.key==='other'));
E.load('repo','drive:\n  max_rounds: 5',true);
const baseline=E.yaml('repo');
assert(E.diff('repo').includes('5'));
const imported=E.parse(baseline);
assert.equal(imported.other.message,'yes');
assert.equal(imported.other.flag,false);
assert.equal(imported.other.note,'first line\nsecond line\n');
for (const bad of ['__proto__: x','x: {constructor: {polluted: true}}','x: .nan','x: .inf','x: &ref [*ref]','review: {required_checks: [A], required_checks: []}','x: 99999999999999999','clones: {}','drive.max_rounds: 1','docs: {unknown_key: 4}']) {
  assert.throws(()=>E.load('repo',bad),bad);
  assert.equal(E.yaml('repo'),baseline);
}
const repeated='value: &long '+'x'.repeat(100000)+'\nlist: ['+Array(10).fill('*long').join(', ')+']\n';
assert.throws(()=>E.load('repo',repeated),/fewer repeated or nested values/);
assert.equal(E.yaml('repo'),baseline);
assert.equal(E.parse('value: &short example\nlist: [*short, *short]\n').list.length,2);
const repeatedKeys='value: &long '+'x'.repeat(100000)+'\nlist: ['+Array(10).fill('{*long : 1}').join(', ')+']\n';
assert.throws(()=>E.parse(repeatedKeys),/fewer repeated or nested values/);
// List positions are not document content and do not count toward the size limit.
assert.equal(E.parse('list: ['+Array(9000).fill('x'.repeat(54)).join(',')+']\n').list.length,9000);
assert.throws(()=>E.load('local','ci:\n  rerun_failed_once: true'));
E.reset();
E.set('local','reflection.classes',[{slug:'one',shape:'personal'},{slug:'two',shape:'second'}]);
E.set('repo','reflection.classes',[{slug:'one',shape:'team'}]);
assert.equal(E.effective('repo','reflection.classes').value.length,2);
assert.equal(E.effective('local','reflection.classes').value[0].shape,'team');
E.set('repo','ci.hold_label','waiting');
assert(E.issues('repo').length);
E.set('repo','ci.required_checks',['test']);
assert.equal(E.issues('repo').length,0);
E.reset();
E.set('machine','accounts',[{name:'example',vendor:'codex',config_dir:'~/.codex',identity:'example@example.org',max_per_account:2}]);
E.set('hostLocal','accounts',{example:{max_per_account:1}});
assert.equal(E.effective('machine','accounts').value[0].max_per_account,1);
assert.equal(E.get('machine','accounts')[0].max_per_account,2);
assert.equal(E.issues('hostLocal').length,0);
E.set('hostLocal','accounts',{unknown:{max_per_account:2}});
assert(E.issues('hostLocal').length);
assert(E.validate('hostLocal','accounts',{example:{identity:'someone'}}));
E.reset();
E.set('machine','dashboard.require_token',false);
assert(E.issues('machine').length);
E.set('machine','dashboard.listen','127.0.0.1:8765');
assert.equal(E.issues('machine').length,0);
console.log('Annotated and plain YAML round trips by destination',coverage);
console.log('Layer, shape, import, validation and preservation checks passed.');

E.reset();
E.set('repo','issue_tracker.team','TEAM');
assert(E.issues('repo').some(x=>x.key==='issue_tracker.adapter'));
E.set('repo','issue_tracker.adapter','jira');
assert(E.issues('repo').some(x=>x.key==='issue_tracker.jira.site'));
E.set('repo','issue_tracker.jira.site','https://example.atlassian.net');
assert.equal(E.issues('repo').length,0);
E.reset();
for(const f of C.fields.filter(f=>f.scopes.includes('machine')&&E.allowed('machine',f.key)))E.set('machine',f.key,f.starter);
assert(E.issues('machine').some(x=>x.key==='dashboard.acts'));
E.remove('machine','dashboard.acts');
assert.equal(E.issues('machine').length,0);
console.log('Tracker and machine interactions passed.');
