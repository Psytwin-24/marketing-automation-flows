# marketing-automation-flows

A marketing automation flow engine with static validation, consent aware sends, and a
virtual clock. Define a journey as a graph of triggers, conditions, waits, sends, tags,
and exits, validate it before a single user touches it, then execute it against a cohort
with fully reproducible results.

This is an original implementation of the journey orchestration category that tools such
as n8n and Mautic occupy. There are no dependencies, no build step, and no services to
start. The engine is a few hundred lines of plain JavaScript modules and the browser demo
imports the same functions the tests exercise.

## Why this exists

Journey builders are easy to draw and hard to run correctly. The interesting failures are
not syntax errors, they are semantic ones: a branch that points at a deleted node, a wait
with no delay, a cycle that would keep sending forever, a suppressed contact who still
receives a campaign because the suppression check lived in a different service. This
engine puts those rules in one place and makes them observable.

## What This Proves

- **Flow validation before runtime.** `validateFlow` checks for a missing trigger, unreachable nodes, edges that point at nothing, waits without a positive delay, sends without a template, and cycles. Cycles are reported with the actual path, for example `a -> b -> a`, not just a boolean. A flow that fails validation cannot be executed: `runFlow` throws instead of half sending a series.
- **Suppression as a first class rule.** Consent is not a filter applied to the export. Every send consults the user record at the moment of send, so a contact who unsubscribes mid journey is blocked on the next message while still being allowed through conditions, tags, and waits. Suppressed sends are recorded as `suppressed` actions rather than silently disappearing.
- **Virtual clock determinism.** Waiting advances a per user counter, not a wall clock. Two runs over the same inputs produce identical timelines, which makes journey behaviour testable with `deepEqual` instead of timing hacks. The synthetic cohort is generated from a seeded PRNG, so the demo numbers also repeat.
- **Duplicate send discipline.** Each user carries a set of templates already sent. A second send of the same template in the same journey is recorded as `duplicate_skipped`. This is the small guard that prevents a loop or a reconverging branch from double mailing a contact.

## Run the tests

Requires Node 20 or newer.

```sh
npm test
```

The suite covers every validation error class, the condition operator table including
missing field behaviour, suppression, duplicate sends, clock advancement, exit semantics,
an exact timeline fixture for three hand built users, summary totals, and run to run
determinism.

## Run the browser demo

ES modules need an HTTP origin, so serve the folder rather than opening the file directly:

```sh
python3 -m http.server 8080
```

Then open `http://localhost:8080`. The page renders the sample welcome flow with its edges,
builds 200 seeded users (60 percent trial), runs the flow, and shows summary statistics,
cohort suppression breakdown, and the full timelines of an active trial user, an active
paid user, and a suppressed user. Change the seed and rebuild the cohort to see the same
rules produce a different, still reproducible, population.

## The flow model

A flow is `{ nodes, edges }`. Every node has an `id` and a `type`. Supported types:

- `trigger` admits every user once. A valid flow has exactly one.
- `condition` reads a field from the user and branches on the `yes` or `no` labelled edge.
- `wait` advances that user's clock by `delayHours`.
- `send` enqueues a template unless the user is suppressed or already received that template.
- `tag` adds a tag to the user's final tag list. Repeats are collapsed.
- `exit` ends the journey. Nodes after an exit are not executed for that user.

Conditions support `eq`, `neq`, `gt`, `lt`, `in`, and `contains`. Fields resolve through
plain properties and dotted paths. A missing field never throws: every operator returns
`false` except `neq`, which returns `true`, because an absent field really is not equal to
the compared value.

Edges are directional and may carry a label. Non conditional nodes follow their first
outgoing edge in declaration order, which keeps execution deterministic even when a node
has several children.

## Reading a run

`runFlow(flow, users, { now })` returns one record per user, in input order:

```js
{
  userId: 'u_001',
  timeline: [
    { step: 't1', atHours: 0, action: 'trigger' },
    { step: 'c1', atHours: 0, action: 'condition', detail: 'yes' },
    { step: 'g1', atHours: 0, action: 'tag', detail: 'nurture_trial' },
    { step: 'w1', atHours: 24, action: 'wait', detail: '24h' },
    { step: 's1', atHours: 24, action: 'sent', detail: 'welcome_day1' }
    // ...
  ],
  tags: ['nurture_trial'],
  journeyHours: 96,
  endedAtExit: true
}
```

`step` is the node id and `atHours` is the user's clock at that step, so a timeline can be
read top to bottom as a schedule. `summarize(runs)` rolls the records up into counts per
action, messages sent, suppressed sends, duplicate skips, completed journeys, and the
median journey length in hours.

Users are processed independently. There is no shared mutable state between them, no
global message index, and no ordering dependency, which is exactly what allows the same
function to run a test fixture and a 200 user cohort without special cases.

## Project layout

```
index.html                    browser demo, inline CSS, no frameworks
src/logic.js                  validation, conditions, executor, summary, seeded data
src/app.js                    demo wiring, imports logic.js directly
tests/logic.test.mjs          node:test suite
.github/workflows/ci.yml      Node 22, npm test on push and pull request
```

## Trade-offs at production scale

The engine is honest about being a single process simulation. A real deployment needs:

- **Persistence across restarts.** Journey state, pending waits, and the sent template ledger must survive deploys. Here they live in memory for the length of one call, so a crash loses in flight journeys.
- **Timezone aware delays.** `delayHours` is a duration, not a schedule. Real campaigns need quiet hours, local send windows, and daylight saving behaviour, which means storing an absolute next run time plus a zone.
- **Channel rate limits.** Sends are counted, not throttled. Production needs per channel quotas, provider backoff, and a queue that can absorb a spike without dropping the journey.
- **Backpressure and ordering.** One pass over 200 users is instant. Millions of users need chunked workers, idempotent send keys, and a durable retry policy so a failed provider call is neither lost nor duplicated.
- **Event triggered entry.** The trigger here admits a supplied list. Production entry is usually an event stream with deduplication, re entry rules, and a decision about whether an in flight journey restarts or resumes.

## License

MIT. See `LICENSE`.