import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateFlow,
  evaluateCondition,
  runFlow,
  summarize,
  sampleWelcomeFlow,
  buildCohort,
  seededRng,
  getField,
} from '../src/logic.js';

/* ---------------------------------------------------------------- */
/* Helpers                                                          */
/* ---------------------------------------------------------------- */

function flowOf(nodes, edges) {
  return { nodes, edges };
}

const chain = () =>
  flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 's1', type: 'send', template: 'hello' },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 's1' },
      { from: 's1', to: 'x1' },
    ],
  );

const codes = (result) => result.errors.map((e) => e.code);

/* ---------------------------------------------------------------- */
/* Validation                                                       */
/* ---------------------------------------------------------------- */

test('validation accepts the sample welcome flow', () => {
  const result = validateFlow(sampleWelcomeFlow());
  assert.deepEqual(result, { ok: true, errors: [] });
});

test('validation rejects a flow with no trigger', () => {
  const flow = flowOf(
    [{ id: 's1', type: 'send', template: 'hello' }],
    [],
  );
  const result = validateFlow(flow);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('no_trigger'));
});

test('validation rejects unreachable nodes', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'x1', type: 'exit' },
      { id: 'orphan', type: 'tag', tag: 'lonely' },
    ],
    [{ from: 't1', to: 'x1' }],
  );
  const result = validateFlow(flow);
  assert.equal(result.ok, false);
  const unreachable = result.errors.find((e) => e.code === 'unreachable_node');
  assert.ok(unreachable);
  assert.equal(unreachable.detail, 'orphan');
});

test('validation rejects an edge pointing at a missing node', () => {
  const flow = flowOf(
    [{ id: 't1', type: 'trigger' }],
    [{ from: 't1', to: 'ghost' }],
  );
  const result = validateFlow(flow);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('missing_edge_target'));
  assert.match(result.errors.find((e) => e.code === 'missing_edge_target').detail, /ghost/);
});

test('validation rejects wait nodes with a missing or non positive delay', () => {
  const missing = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'w1', type: 'wait' },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 'w1' },
      { from: 'w1', to: 'x1' },
    ],
  );
  const zero = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'w1', type: 'wait', delayHours: 0 },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 'w1' },
      { from: 'w1', to: 'x1' },
    ],
  );
  assert.ok(codes(validateFlow(missing)).includes('invalid_wait'));
  assert.ok(codes(validateFlow(zero)).includes('invalid_wait'));
});

test('validation rejects a send node without a template', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 's1', type: 'send' },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 's1' },
      { from: 's1', to: 'x1' },
    ],
  );
  const result = validateFlow(flow);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('missing_template'));
});

test('validation detects a two node cycle and reports the path', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'a', type: 'wait', delayHours: 1 },
      { id: 'b', type: 'wait', delayHours: 1 },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 'a' },
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
      { from: 'b', to: 'x1' },
    ],
  );
  const result = validateFlow(flow);
  assert.equal(result.ok, false);
  const cycle = result.errors.find((e) => e.code === 'cycle');
  assert.ok(cycle);
  assert.equal(cycle.detail, 'a -> b -> a');
});

test('runFlow refuses to execute an invalid flow', () => {
  const flow = flowOf([{ id: 's1', type: 'send', template: 'x' }], []);
  assert.throws(() => runFlow(flow, []), /invalid flow/);
});

/* ---------------------------------------------------------------- */
/* Conditions                                                       */
/* ---------------------------------------------------------------- */

test('condition operators behave as specified', () => {
  const user = {
    plan_tier: 'trial',
    engagement_score: 42,
    country: 'AE',
    tags: ['beta', 'vip'],
    email: 'sam@example.com',
  };

  assert.equal(evaluateCondition({ field: 'plan_tier', op: 'eq', value: 'trial' }, user), true);
  assert.equal(evaluateCondition({ field: 'plan_tier', op: 'eq', value: 'paid' }, user), false);
  assert.equal(evaluateCondition({ field: 'engagement_score', op: 'gt', value: 40 }, user), true);
  assert.equal(evaluateCondition({ field: 'engagement_score', op: 'lt', value: 40 }, user), false);
  assert.equal(evaluateCondition({ field: 'country', op: 'in', value: ['AE', 'GB'] }, user), true);
  assert.equal(evaluateCondition({ field: 'country', op: 'in', value: ['US'] }, user), false);
  assert.equal(evaluateCondition({ field: 'email', op: 'contains', value: '@example' }, user), true);
  assert.equal(evaluateCondition({ field: 'tags', op: 'contains', value: 'vip' }, user), true);
});

test('missing fields fail safely: false everywhere except neq', () => {
  const user = { plan_tier: 'trial' };

  for (const op of ['eq', 'gt', 'lt', 'in', 'contains']) {
    assert.equal(
      evaluateCondition({ field: 'missing_field', op, value: 'anything' }, user),
      false,
      `op ${op} on a missing field must be false`,
    );
  }
  assert.equal(
    evaluateCondition({ field: 'missing_field', op: 'neq', value: 'anything' }, user),
    true,
  );
  assert.equal(evaluateCondition({ field: 'a.b.c', op: 'eq', value: 1 }, null), false);
  assert.equal(evaluateCondition(null, user), false);
  assert.equal(evaluateCondition({ field: 'plan_tier', op: 'nope', value: 'trial' }, user), false);
});

test('getField resolves dotted paths and never throws', () => {
  assert.equal(getField({ a: { b: { c: 7 } } }, 'a.b.c'), 7);
  assert.equal(getField({ a: null }, 'a.b'), undefined);
  assert.equal(getField(undefined, 'a'), undefined);
});

/* ---------------------------------------------------------------- */
/* Execution                                                        */
/* ---------------------------------------------------------------- */

test('suppression blocks sends but still allows conditions and tags', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'c1', type: 'condition', field: 'plan_tier', op: 'eq', value: 'trial' },
      { id: 'g1', type: 'tag', tag: 'nurture_trial' },
      { id: 's1', type: 'send', template: 'welcome' },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 'c1' },
      { from: 'c1', to: 'g1', label: 'yes' },
      { from: 'c1', to: 's1', label: 'no' },
      { from: 'g1', to: 's1' },
      { from: 's1', to: 'x1' },
    ],
  );

  const [run] = runFlow(flow, [
    { id: 'u1', suppression: 'unsubscribed', props: { plan_tier: 'trial' } },
  ]);

  assert.deepEqual(run.tags, ['nurture_trial']);
  assert.deepEqual(
    run.timeline.map((e) => e.action),
    ['trigger', 'condition', 'tag', 'suppressed', 'exit'],
  );
  assert.equal(run.timeline[1].detail, 'yes');
  assert.equal(run.timeline[3].detail, 'welcome');
});

test('a repeated template is skipped the second time it would send', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 's1', type: 'send', template: 'promo' },
      { id: 's2', type: 'send', template: 'promo' },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 's1' },
      { from: 's1', to: 's2' },
      { from: 's2', to: 'x1' },
    ],
  );

  const [run] = runFlow(flow, [{ id: 'u1', suppression: 'active', props: {} }]);
  assert.deepEqual(
    run.timeline.map((e) => [e.action, e.detail]),
    [
      ['trigger', undefined],
      ['sent', 'promo'],
      ['duplicate_skipped', 'promo'],
      ['exit', undefined],
    ],
  );
});

test('wait nodes advance the virtual clock on the timeline', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'w1', type: 'wait', delayHours: 24 },
      { id: 'w2', type: 'wait', delayHours: 48 },
      { id: 'x1', type: 'exit' },
    ],
    [
      { from: 't1', to: 'w1' },
      { from: 'w1', to: 'w2' },
      { from: 'w2', to: 'x1' },
    ],
  );

  const [run] = runFlow(flow, [{ id: 'u1', suppression: 'active', props: {} }], { now: 0 });
  assert.deepEqual(
    run.timeline.map((e) => [e.action, e.atHours]),
    [
      ['trigger', 0],
      ['wait', 24],
      ['wait', 72],
      ['exit', 72],
    ],
  );
  assert.equal(run.journeyHours, 72);
});

test('exit ends the journey so later nodes never execute', () => {
  const flow = flowOf(
    [
      { id: 't1', type: 'trigger' },
      { id: 'x1', type: 'exit' },
      { id: 's1', type: 'send', template: 'after_exit' },
    ],
    [
      { from: 't1', to: 'x1' },
      { from: 'x1', to: 's1' },
    ],
  );

  const [run] = runFlow(flow, [{ id: 'u1', suppression: 'active', props: {} }]);
  assert.deepEqual(
    run.timeline.map((e) => e.action),
    ['trigger', 'exit'],
  );
  assert.equal(run.tags.length, 0);
});

/* ---------------------------------------------------------------- */
/* Full welcome flow fixture                                        */
/* ---------------------------------------------------------------- */

const fixtureUsers = [
  { id: 'u_trial_active', suppression: 'active', props: { plan_tier: 'trial' } },
  { id: 'u_paid_active', suppression: 'active', props: { plan_tier: 'growth' } },
  { id: 'u_trial_unsub', suppression: 'unsubscribed', props: { plan_tier: 'trial' } },
];

const fixtureTimelines = {
  u_trial_active: [
    { step: 't1', atHours: 0, action: 'trigger' },
    { step: 'c1', atHours: 0, action: 'condition', detail: 'yes' },
    { step: 'g1', atHours: 0, action: 'tag', detail: 'nurture_trial' },
    { step: 'w1', atHours: 24, action: 'wait', detail: '24h' },
    { step: 's1', atHours: 24, action: 'sent', detail: 'welcome_day1' },
    { step: 'w2', atHours: 96, action: 'wait', detail: '72h' },
    { step: 's2', atHours: 96, action: 'sent', detail: 'tips_1' },
    { step: 'x1', atHours: 96, action: 'exit' },
  ],
  u_paid_active: [
    { step: 't1', atHours: 0, action: 'trigger' },
    { step: 'c1', atHours: 0, action: 'condition', detail: 'no' },
    { step: 'w1', atHours: 24, action: 'wait', detail: '24h' },
    { step: 's1', atHours: 24, action: 'sent', detail: 'welcome_day1' },
    { step: 'w2', atHours: 96, action: 'wait', detail: '72h' },
    { step: 's2', atHours: 96, action: 'sent', detail: 'tips_1' },
    { step: 'x1', atHours: 96, action: 'exit' },
  ],
  u_trial_unsub: [
    { step: 't1', atHours: 0, action: 'trigger' },
    { step: 'c1', atHours: 0, action: 'condition', detail: 'yes' },
    { step: 'g1', atHours: 0, action: 'tag', detail: 'nurture_trial' },
    { step: 'w1', atHours: 24, action: 'wait', detail: '24h' },
    { step: 's1', atHours: 24, action: 'suppressed', detail: 'welcome_day1' },
    { step: 'w2', atHours: 96, action: 'wait', detail: '72h' },
    { step: 's2', atHours: 96, action: 'suppressed', detail: 'tips_1' },
    { step: 'x1', atHours: 96, action: 'exit' },
  ],
};

function normalize(run) {
  return run.timeline.map((e) =>
    e.detail === undefined
      ? { step: e.step, atHours: e.atHours, action: e.action }
      : { step: e.step, atHours: e.atHours, action: e.action, detail: e.detail },
  );
}

test('full welcome flow on three users matches the exact expected timelines', () => {
  const runs = runFlow(sampleWelcomeFlow(), fixtureUsers);

  assert.equal(runs.length, 3);
  for (const run of runs) {
    assert.deepEqual(normalize(run), fixtureTimelines[run.userId], run.userId);
  }
  assert.deepEqual(runs[0].tags, ['nurture_trial']);
  assert.deepEqual(runs[1].tags, []);
  assert.deepEqual(runs[2].tags, ['nurture_trial']);
  assert.equal(runs[0].journeyHours, 96);
  assert.equal(runs[0].endedAtExit, true);
});

test('summarize totals are exact on the welcome fixture', () => {
  const runs = runFlow(sampleWelcomeFlow(), fixtureUsers);
  const stats = summarize(runs);

  assert.deepEqual(stats, {
    users: 3,
    byAction: {
      trigger: 3,
      condition: 3,
      wait: 6,
      sent: 4,
      suppressed: 2,
      duplicate_skipped: 0,
      tag: 2,
      exit: 3,
    },
    messagesSent: 4,
    suppressed: 2,
    duplicateSkips: 0,
    completedJourneys: 3,
    medianJourneyHours: 96,
  });

  const wrapped = summarize({ runs });
  assert.deepEqual(wrapped, stats);
  assert.equal(summarize([]).users, 0);
  assert.equal(summarize([]).medianJourneyHours, 0);
});

test('runs are deterministic and do not mutate the flow or the users', () => {
  const flow = sampleWelcomeFlow();
  const flowSnapshot = JSON.parse(JSON.stringify(flow));
  const userSnapshot = JSON.parse(JSON.stringify(fixtureUsers));

  const first = runFlow(flow, fixtureUsers);
  const second = runFlow(flow, fixtureUsers);

  assert.deepEqual(first, second);
  assert.deepEqual(flow, flowSnapshot);
  assert.deepEqual(fixtureUsers, userSnapshot);
});

/* ---------------------------------------------------------------- */
/* Synthetic cohort                                                 */
/* ---------------------------------------------------------------- */

test('seeded RNG and cohort generation are reproducible', () => {
  const a = seededRng(42);
  const b = seededRng(42);
  const seqA = [a(), a(), a()];
  const seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, [seededRng(43)(), seededRng(43)(), seededRng(43)()]);

  const cohortA = buildCohort({ count: 200, seed: 7 });
  const cohortB = buildCohort({ count: 200, seed: 7 });
  assert.deepEqual(cohortA, cohortB);
  assert.equal(cohortA.length, 200);

  const trial = cohortA.filter((u) => u.props.plan_tier === 'trial').length;
  assert.ok(trial >= 100 && trial <= 140, `trial count ${trial} should be near 60 percent`);

  const suppressed = cohortA.filter((u) => u.suppression !== 'active').length;
  assert.ok(suppressed > 0 && suppressed < 60, `suppressed count ${suppressed}`);

  const runs = runFlow(sampleWelcomeFlow(), cohortA);
  const stats = summarize(runs);
  assert.equal(stats.users, 200);
  assert.equal(stats.completedJourneys, 200);
  assert.equal(stats.medianJourneyHours, 96);
  assert.ok(stats.messagesSent > 0);
  assert.ok(stats.suppressed > 0);
});