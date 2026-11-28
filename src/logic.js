/**
 * marketing-automation-flows: domain logic.
 *
 * Pure functions only. No DOM, no timers, no I/O, no dependencies.
 * A flow is validated statically, then executed against a list of users on a
 * virtual clock. Nothing here reads the wall clock, so every run is
 * reproducible from its inputs.
 */

const NODE_TYPES = new Set(['trigger', 'condition', 'wait', 'send', 'tag', 'exit']);
const CONDITION_OPS = new Set(['eq', 'neq', 'gt', 'lt', 'in', 'contains']);

/* ------------------------------------------------------------------ */
/* Seeded randomness                                                   */
/* ------------------------------------------------------------------ */

/**
 * mulberry32: 32 bit seeded PRNG. Returns a function producing floats in
 * [0, 1). Same seed, same sequence, on every machine.
 */
export function seededRng(seed = 1) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer in [min, max] inclusive, drawn from a seeded RNG. */
export function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

/** Pick one element from an array using a seeded RNG. */
export function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

/* ------------------------------------------------------------------ */
/* Field access                                                        */
/* ------------------------------------------------------------------ */

/**
 * Resolve a field on a plain object. Supports "a.b.c" paths. Never throws:
 * anything that cannot be resolved comes back as undefined.
 */
export function getField(user, field) {
  if (user === null || typeof user !== 'object' || typeof field !== 'string') {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(user, field)) return user[field];
  let cursor = user;
  for (const part of field.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

/* ------------------------------------------------------------------ */
/* Conditions                                                          */
/* ------------------------------------------------------------------ */

function isScalar(v) {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

/**
 * Evaluate a condition node against a user object.
 *
 * Missing fields fail safely: every operator returns false on undefined,
 * except 'neq', which returns true (an absent field is indeed not equal to
 * the compared value). Nothing here throws on odd input.
 */
export function evaluateCondition(node, user) {
  if (node === null || typeof node !== 'object') return false;
  const op = node.op;
  if (!CONDITION_OPS.has(op)) return false;

  const actual = getField(user, node.field);
  const expected = node.value;

  if (actual === undefined) {
    return op === 'neq';
  }

  switch (op) {
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'gt': {
      if (typeof actual === 'number' && typeof expected === 'number') {
        return actual > expected;
      }
      if (typeof actual === 'string' && typeof expected === 'string') {
        return actual > expected;
      }
      return false;
    }
    case 'lt': {
      if (typeof actual === 'number' && typeof expected === 'number') {
        return actual < expected;
      }
      if (typeof actual === 'string' && typeof expected === 'string') {
        return actual < expected;
      }
      return false;
    }
    case 'in': {
      if (!Array.isArray(expected)) return false;
      return expected.some((candidate) => candidate === actual);
    }
    case 'contains': {
      if (typeof actual === 'string') {
        return typeof expected === 'string' && actual.includes(expected);
      }
      if (Array.isArray(actual)) {
        return actual.some((candidate) => candidate === expected);
      }
      return false;
    }
    default:
      return false;
  }
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function buildIndex(flow) {
  const nodes = new Map();
  const order = [];
  const errors = [];
  for (const node of flow.nodes) {
    if (node === null || typeof node !== 'object' || typeof node.id !== 'string' || !node.id) {
      errors.push({ code: 'invalid_node', detail: 'node without a string id' });
      continue;
    }
    if (nodes.has(node.id)) {
      errors.push({ code: 'duplicate_node_id', detail: node.id });
      continue;
    }
    nodes.set(node.id, node);
    order.push(node.id);
  }
  return { nodes, order, errors };
}

/**
 * Depth first search over the edge graph. Returns the first cycle found as
 * a node id path (with the repeated closing node), or null.
 */
function findCycle(order, adjacency) {
  const state = new Map(); // 0 = unvisited, 1 = on stack, 2 = done
  const stack = [];
  let cycle = null;

  const visit = (id) => {
    if (cycle) return;
    state.set(id, 1);
    stack.push(id);
    for (const next of adjacency.get(id) || []) {
      if (cycle) return;
      const s = state.get(next) || 0;
      if (s === 1) {
        const start = stack.indexOf(next);
        cycle = stack.slice(start).concat(next);
        return;
      }
      if (s === 0) visit(next);
    }
    stack.pop();
    state.set(id, 2);
  };

  for (const id of order) {
    if (cycle) break;
    if ((state.get(id) || 0) === 0) visit(id);
  }
  return cycle;
}

/**
 * Static validation. Runs before any user is touched so a malformed flow is
 * rejected at design time instead of halfway through a send.
 *
 * Returns { ok, errors: [{ code, detail }] }.
 */
export function validateFlow(flow) {
  if (flow === null || typeof flow !== 'object' || !Array.isArray(flow.nodes)) {
    return { ok: false, errors: [{ code: 'invalid_flow', detail: 'flow.nodes must be an array' }] };
  }
  if (!Array.isArray(flow.edges)) {
    return { ok: false, errors: [{ code: 'invalid_flow', detail: 'flow.edges must be an array' }] };
  }

  const { nodes, order, errors } = buildIndex(flow);

  const triggers = order.filter((id) => nodes.get(id).type === 'trigger');
  if (triggers.length === 0) {
    errors.push({ code: 'no_trigger', detail: 'flow needs exactly one trigger node' });
  } else if (triggers.length > 1) {
    errors.push({ code: 'multiple_triggers', detail: triggers.join(', ') });
  }

  for (const id of order) {
    const node = nodes.get(id);
    if (!NODE_TYPES.has(node.type)) {
      errors.push({ code: 'unknown_node_type', detail: `${id}: ${String(node.type)}` });
    }
    if (node.type === 'wait') {
      const delay = node.delayHours;
      if (typeof delay !== 'number' || !Number.isFinite(delay) || delay <= 0) {
        errors.push({ code: 'invalid_wait', detail: `${id}: delayHours must be a positive number` });
      }
    }
    if (node.type === 'send') {
      if (typeof node.template !== 'string' || node.template.trim() === '') {
        errors.push({ code: 'missing_template', detail: `${id}: send node needs a template` });
      }
    }
    if (node.type === 'condition') {
      if (!CONDITION_OPS.has(node.op)) {
        errors.push({ code: 'invalid_condition', detail: `${id}: unknown op ${String(node.op)}` });
      }
    }
  }

  const adjacency = new Map();
  for (const id of order) adjacency.set(id, []);

  const seenEdges = new Set();
  for (const edge of flow.edges) {
    if (edge === null || typeof edge !== 'object') {
      errors.push({ code: 'invalid_edge', detail: 'edge must be an object' });
      continue;
    }
    const from = edge.from;
    const to = edge.to;
    const key = `${from}->${to}->${edge.label || ''}`;
    if (seenEdges.has(key)) {
      errors.push({ code: 'duplicate_edge', detail: key });
      continue;
    }
    seenEdges.add(key);
    if (!nodes.has(from)) {
      errors.push({ code: 'unknown_edge_source', detail: `${String(from)} -> ${String(to)}` });
      continue;
    }
    if (!nodes.has(to)) {
      errors.push({ code: 'missing_edge_target', detail: `${String(from)} -> ${String(to)}` });
      continue;
    }
    adjacency.get(from).push(to);
  }

  if (triggers.length === 1) {
    const reachable = new Set();
    const queue = [triggers[0]];
    while (queue.length > 0) {
      const id = queue.shift();
      if (reachable.has(id)) continue;
      reachable.add(id);
      for (const next of adjacency.get(id) || []) {
        if (!reachable.has(next)) queue.push(next);
      }
    }
    for (const id of order) {
      if (!reachable.has(id)) {
        errors.push({ code: 'unreachable_node', detail: id });
      }
    }
  }

  const cycle = findCycle(order, adjacency);
  if (cycle) {
    errors.push({ code: 'cycle', detail: cycle.join(' -> ') });
  }

  return { ok: errors.length === 0, errors };
}

/* ------------------------------------------------------------------ */
/* Execution                                                           */
/* ------------------------------------------------------------------ */

const ACTION_KEYS = [
  'trigger',
  'condition',
  'wait',
  'sent',
  'suppressed',
  'duplicate_skipped',
  'tag',
  'exit',
];

function nextNodeId(edges, node, branch) {
  if (node.type === 'condition') {
    const wanted = branch ? String(branch).toLowerCase() : null;
    const match = edges.find((e) => String(e.label || '').toLowerCase() === wanted);
    return match ? match.to : null;
  }
  return edges.length > 0 ? edges[0].to : null;
}

function runUser(flow, index, user, startAt) {
  const triggerId = index.order.find((id) => index.nodes.get(id).type === 'trigger');
  const timeline = [];
  const tags = [];
  const tagSet = new Set();
  const sentTemplates = new Set();
  let clock = startAt;
  let ended = false;
  let steps = 0;
  let current = triggerId;

  const suppression = typeof user?.suppression === 'string' ? user.suppression : 'active';
  const view = Object.assign({}, user?.props || {}, {
    id: user?.id,
    suppression,
  });

  const limit = index.order.length * 4 + 16;

  while (current && !ended && steps < limit) {
    steps += 1;
    const node = index.nodes.get(current);
    if (!node) break;
    const edges = index.adjacency.get(current) || [];

    switch (node.type) {
      case 'trigger': {
        timeline.push({ step: current, atHours: clock, action: 'trigger' });
        current = nextNodeId(edges, node, null);
        break;
      }
      case 'condition': {
        const result = evaluateCondition(node, view);
        timeline.push({
          step: current,
          atHours: clock,
          action: 'condition',
          detail: result ? 'yes' : 'no',
        });
        current = nextNodeId(edges, node, result ? 'yes' : 'no');
        break;
      }
      case 'wait': {
        clock += node.delayHours;
        timeline.push({
          step: current,
          atHours: clock,
          action: 'wait',
          detail: `${node.delayHours}h`,
        });
        current = nextNodeId(edges, node, null);
        break;
      }
      case 'send': {
        const template = node.template;
        if (suppression !== 'active') {
          timeline.push({
            step: current,
            atHours: clock,
            action: 'suppressed',
            detail: template,
          });
        } else if (sentTemplates.has(template)) {
          timeline.push({
            step: current,
            atHours: clock,
            action: 'duplicate_skipped',
            detail: template,
          });
        } else {
          sentTemplates.add(template);
          timeline.push({ step: current, atHours: clock, action: 'sent', detail: template });
        }
        current = nextNodeId(edges, node, null);
        break;
      }
      case 'tag': {
        const tag = node.tag;
        if (typeof tag === 'string' && tag && !tagSet.has(tag)) {
          tagSet.add(tag);
          tags.push(tag);
        }
        timeline.push({ step: current, atHours: clock, action: 'tag', detail: tag });
        current = nextNodeId(edges, node, null);
        break;
      }
      case 'exit': {
        timeline.push({ step: current, atHours: clock, action: 'exit' });
        ended = true;
        current = null;
        break;
      }
      default:
        current = null;
    }
  }

  return {
    userId: user?.id,
    timeline,
    tags,
    journeyHours: clock - startAt,
    endedAtExit: ended,
  };
}

/**
 * Execute a validated flow against users on a virtual clock.
 *
 * Users are independent: each starts at `now` and only advances through its
 * own wait nodes. Output is an array of per user records, in input order.
 */
export function runFlow(flow, users, options = {}) {
  const startAt = typeof options.now === 'number' ? options.now : 0;
  const validation = validateFlow(flow);
  if (!validation.ok) {
    const codes = validation.errors.map((e) => `${e.code} (${e.detail})`).join('; ');
    throw new Error(`invalid flow: ${codes}`);
  }

  const index = buildIndex(flow);
  index.adjacency = new Map();
  for (const id of index.order) index.adjacency.set(id, []);
  for (const edge of flow.edges) index.adjacency.get(edge.from).push(edge);

  const list = Array.isArray(users) ? users : [];
  return list.map((user) => runUser(flow, index, user, startAt));
}

/* ------------------------------------------------------------------ */
/* Summary                                                             */
/* ------------------------------------------------------------------ */

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Roll up runFlow output. Accepts the array or { runs: [...] }.
 */
export function summarize(runs) {
  const list = Array.isArray(runs) ? runs : Array.isArray(runs?.runs) ? runs.runs : [];
  const byAction = Object.fromEntries(ACTION_KEYS.map((k) => [k, 0]));
  let messagesSent = 0;
  let suppressed = 0;
  let duplicateSkips = 0;
  let completed = 0;

  for (const run of list) {
    for (const entry of run.timeline || []) {
      if (!(entry.action in byAction)) byAction[entry.action] = 0;
      byAction[entry.action] += 1;
      if (entry.action === 'sent') messagesSent += 1;
      if (entry.action === 'suppressed') suppressed += 1;
      if (entry.action === 'duplicate_skipped') duplicateSkips += 1;
    }
    if (run.endedAtExit) completed += 1;
  }

  return {
    users: list.length,
    byAction,
    messagesSent,
    suppressed,
    duplicateSkips,
    completedJourneys: completed,
    medianJourneyHours: median(list.map((r) => r.journeyHours || 0)),
  };
}

/* ------------------------------------------------------------------ */
/* Sample flow and synthetic cohort                                    */
/* ------------------------------------------------------------------ */

/**
 * A welcome series: everyone is admitted, trial accounts get the
 * nurture_trial tag on their way through, and both tracks receive day 1 and
 * the tips follow up.
 *
 * trial -> tag -> wait 24h -> welcome_day1 -> wait 72h -> tips_1 -> exit
 * paid  ->       wait 24h -> welcome_day1 -> wait 72h -> tips_1 -> exit
 */
export function sampleWelcomeFlow() {
  return {
    name: 'Welcome series',
    nodes: [
      { id: 't1', type: 'trigger', event: 'signup_completed' },
      { id: 'c1', type: 'condition', field: 'plan_tier', op: 'eq', value: 'trial' },
      { id: 'g1', type: 'tag', tag: 'nurture_trial' },
      { id: 'w1', type: 'wait', delayHours: 24 },
      { id: 's1', type: 'send', template: 'welcome_day1' },
      { id: 'w2', type: 'wait', delayHours: 72 },
      { id: 's2', type: 'send', template: 'tips_1' },
      { id: 'x1', type: 'exit' },
    ],
    edges: [
      { from: 't1', to: 'c1' },
      { from: 'c1', to: 'g1', label: 'yes' },
      { from: 'g1', to: 'w1' },
      { from: 'c1', to: 'w1', label: 'no' },
      { from: 'w1', to: 's1' },
      { from: 's1', to: 'w2' },
      { from: 'w2', to: 's2' },
      { from: 's2', to: 'x1' },
    ],
  };
}

/**
 * Build a deterministic synthetic cohort. Sixty percent trial accounts, a
 * realistic spread of countries and engagement scores, and a small share of
 * unsubscribed and bounced addresses so suppression is exercised.
 */
export function buildCohort(options = {}) {
  const count = Number.isInteger(options.count) ? options.count : 200;
  const trialShare = typeof options.trialShare === 'number' ? options.trialShare : 0.6;
  const rng = seededRng(options.seed ?? 1337);
  const countries = ['AE', 'GB', 'US', 'DE', 'IN', 'SG', 'BR'];
  const plans = ['trial', 'starter', 'growth', 'scale'];
  const users = [];

  for (let i = 0; i < count; i += 1) {
    const isTrial = rng() < trialShare;
    const plan = isTrial ? 'trial' : pick(rng, plans.slice(1));
    const roll = rng();
    let suppression = 'active';
    if (roll < 0.06) suppression = 'unsubscribed';
    else if (roll < 0.1) suppression = 'bounced';

    users.push({
      id: `u_${String(i + 1).padStart(3, '0')}`,
      suppression,
      props: {
        plan_tier: plan,
        country: pick(rng, countries),
        engagement_score: randInt(rng, 0, 100),
        signup_day: randInt(rng, 0, 30),
      },
    });
  }
  return users;
}