# Survey workers — one slice per survey

Read this from step 2 before the surveys run: the draft record is sliced
so each survey subagent reads only the modules' criteria its own survey
scores, and a worker never writes the audit's draft. `<skill-dir>` stands
for the directory holding this skill's `SKILL.md`, and `<scratch>` for the
audit's scratch folder.

## Slice the draft

Write the draft record first (step 3), then slice it by survey:

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill audit record slice <scratch>/jig-audit.next.yaml --surveys <scratch>/surveys
```

That writes `<scratch>/surveys/survey-01.yaml` through `survey-04.yaml`,
each holding the draft's criteria for the modules its survey scores. Give
each survey its own slice rather than the full draft.

## Workers are read-only

A survey worker never writes its slice or the draft. It returns its
synthesis and answers for its own modules' open criteria, in the format
`record.ts`'s `fill` operation reads, and the audit writes them.

When a worker must fill its slice itself, hand it a disposable copy
outside the audit's draft and merge that copy back. Editing the draft in
place loses the slicing's saving to a full-draft edit.
