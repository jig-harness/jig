# Set up teams with an agent

A [team](../../packages/hub/README.md#teams) shows some of the shared machines to
the people of some groups of your identity provider. This page is for an
administrator who lets an agent set teams up, with calls to the
[Hub](../../GLOSSARY.md#hub-instance) instead of commands on its server. There
is no screen for it.

You need: a Hub where people [sign in with the company](../../packages/hub/README.md#people-of-the-companys-identity-provider),
its settings for the groups, and the installed harness on the agent's machine.

## 1. Give one person the right

On the Hub's server, name everything that the person may do, because `allow`
replaces what they had. The right needs every machine and `fleet.read` beside it:

```json
{
  "capabilities": ["fleet.read", "teams.configure"],
  "repositories": ["acme/app"],
  "fleetScope": "all"
}
```

```sh
bun main.js allow hub.json front:alice@example.com --scope teams.json
```

It goes to a person and never to a group or a service. Before you give it,
update every dashboard and every `jig hub` that this person uses: an earlier one
does not know the right and refuses the Hub's whole answer.

## 2. Make a token for this task

```sh
bun main.js token hub.json front:alice@example.com --class human-cli \
  --label "set up teams" --capability fleet.read --capability teams.configure \
  --hours 1
```

A token has the right only when it is asked for by name. Give the agent this
token for this task only, for an hour or less. An agent that also reads issues or
comments may be told there to change a team, so do not give it to one.

## 3. The calls, in order

Every write carries an `idempotencyKey` that you choose. Send the same key again
when an answer was lost: the write is made once, and the first answer comes back.

Give the agent the address of the Hub and the token as `JIG_HUB_URL` and
`JIG_HUB_TOKEN`. The answers below are the `payload` of what the Hub prints. Your
IDs, times and cursors differ.

**Read the teams.** Here there is none yet:

```sh
jig hub teams list --json
```

```json
{ "teams": [], "nextCursor": null }
```

The IDs of the machines are in `jig hub fleet hosts --json`. A team has shared
machines only.

**Try it.** With `dryRun` the Hub makes every check and stores nothing:

```sh
jig hub teams create --json --payload '{"teamId":"north","groups":["engineering"],"hostIds":["136a9329ef5cf98e0b9b419659c11c17"],"idempotencyKey":"north-1","dryRun":true}'
```

```json
{
  "applied": false,
  "groups": [
    {
      "group": "engineering",
      "gains": ["136a9329ef5cf98e0b9b419659c11c17"],
      "loses": []
    }
  ],
  "withoutGrant": ["engineering"]
}
```

`gains` and `loses` count every team together. `withoutGrant` names the groups
that would still see nothing: no entry of `groupGrants` in the Hub's settings
names them, says `"fleetScope": "team-scoped"` and gives `fleet.read` or
`health.read`. Only the Hub's administrator changes that, on the server.

**Create the team.** The same call without `dryRun`. The trial did not use up its
key:

```sh
jig hub teams create --json --payload '{"teamId":"north","groups":["engineering"],"hostIds":["136a9329ef5cf98e0b9b419659c11c17"],"idempotencyKey":"north-1"}'
```

```json
{
  "applied": true,
  "team": {
    "teamId": "north",
    "teamRevision": 1,
    "status": "active",
    "groups": ["engineering"],
    "hostIds": ["136a9329ef5cf98e0b9b419659c11c17"]
  }
}
```

**Replace it.** Name the revision that you read, and every group and machine that
the team is to have. What you leave out is gone:

```sh
jig hub teams replace --json --payload '{"teamId":"north","groups":["engineering","support"],"hostIds":["136a9329ef5cf98e0b9b419659c11c17"],"idempotencyKey":"north-2","expectedTeamRevision":1}'
```

```json
{
  "applied": true,
  "team": {
    "teamId": "north",
    "teamRevision": 2,
    "status": "active",
    "groups": ["engineering", "support"],
    "hostIds": ["136a9329ef5cf98e0b9b419659c11c17"]
  }
}
```

**Somebody else was first.** A write on a revision that has passed changes
nothing. Read the list again, and decide again:

```sh
jig hub teams replace --json --payload '{"teamId":"north","groups":["engineering"],"hostIds":[],"idempotencyKey":"north-3","expectedTeamRevision":1}'
```

```json
{
  "code": "stale-revision",
  "reason": "The team has another revision, or its name is in use: read the list again"
}
```

**Remove it.** Whoever saw a machine only by this team has lost it before the
answer, and their open page starts over:

```sh
jig hub teams remove --json --payload '{"teamId":"north","idempotencyKey":"north-4","expectedTeamRevision":2}'
```

```json
{
  "applied": true,
  "team": {
    "teamId": "north",
    "teamRevision": 3,
    "status": "removed",
    "groups": [],
    "hostIds": []
  }
}
```

**Read what was done,** the newest change first. A change that somebody made with
`team` on the server has `{ "administrator": "<their account>" }` in `by`:

```sh
jig hub teams history --json --payload '{"limit":1}'
```

```json
{
  "changes": [
    {
      "teamId": "north",
      "teamRevision": 3,
      "atMs": 1798442441995,
      "by": {
        "principalId": "front:alice@example.com",
        "tokenId": "e39b201f38684a8aafbc88d3e68e84aa"
      },
      "before": {
        "groups": ["engineering", "support"],
        "hostIds": ["136a9329ef5cf98e0b9b419659c11c17"]
      },
      "after": null,
      "damaged": false
    }
  ],
  "nextCursor": "pDPbeQLoRI_l_BdwLzvgfluRb"
}
```

Give `nextCursor` back as `pageCursor` for the next page. It is null on the last
one.

## What is refused

| Answer | What it means |
| --- | --- |
| `outside-scope` | The token does not name the right, or its person does not hold it with every machine. Nothing is said about any team |
| `stale-revision` | Somebody changed the team, or the name is in use. Read the list again |
| `not-found` | There is no team of this name to replace or remove |
| `invalid-request` | The reason names what is wrong, such as a machine that is not enrolled or is a personal one |
| `key-reused` | The key was used for something else. A trial with the key of a write that was made says so too |
| `rate-limited` | 60 writes in an hour. Wait |
| `quarantine-active` | The Hub was just restored and admits nothing new. Removing a team works |
| `grant-changed` | The person's rights changed while the call was made |

A write never gives a repository or a capability. Those stay in the Hub's settings
and in `allow`. The history keeps each change for 24 months, and the newest one of
each team for good.

## Take the right back

Run `allow` again without `teams.configure`, or end the token alone with
`revoke hub.json token <token ID>`. Both count at once.
