import {
  sampleWelcomeFlow,
  validateFlow,
  runFlow,
  summarize,
  buildCohort,
} from './logic.js';

/* ------------------------------------------------------------------ */
/* Tiny DOM helpers                                                    */
/* ------------------------------------------------------------------ */

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

const TYPE_LABELS = {
  trigger: 'trigger',
  condition: 'condition',
  wait: 'wait',
  send: 'send',
  tag: 'tag',
  exit: 'exit',
};

function describeNode(node) {
  switch (node.type) {
    case 'trigger':
      return `on ${node.event || 'entry'}`;
    case 'condition':
      return `${node.field} ${node.op} ${JSON.stringify(node.value)}`;
    case 'wait':
      return `hold ${node.delayHours}h`;
    case 'send':
      return `template ${node.template}`;
    case 'tag':
      return `tag ${node.tag}`;
    case 'exit':
      return 'end journey';
    default:
      return node.type;
  }
}

/* ------------------------------------------------------------------ */
/* State                                                              */
/* ------------------------------------------------------------------ */

const state = {
  seed: 1337,
  flow: sampleWelcomeFlow(),
  users: [],
  runs: [],
  stats: null,
};

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ */
/* Flow panel                                                         */
/* ------------------------------------------------------------------ */

function renderFlow() {
  const host = $('flow-nodes');
  clear(host);
  const validation = validateFlow(state.flow);

  const badge = $('flow-status');
  badge.textContent = validation.ok
    ? `valid flow, ${state.flow.nodes.length} nodes, ${state.flow.edges.length} edges`
    : conflictText(validation);
  badge.className = `status ${validation.ok ? 'ok' : 'bad'}`;

  for (const node of state.flow.nodes) {
    const card = h('div', `node node-${node.type}`);
    const head = h('div', 'node-head');
    head.append(h('span', `pill pill-${node.type}`, TYPE_LABELS[node.type] || node.type));
    head.append(h('code', 'node-id', node.id));
    card.append(head);
    card.append(h('div', 'node-detail', describeNode(node)));

    const outs = state.flow.edges.filter((edge) => edge.from === node.id);
    if (outs.length > 0) {
      const list = h('ul', 'edges');
      for (const edge of outs) {
        const item = h('li');
        item.append(h('span', 'arrow', 'to'));
        item.append(h('code', null, edge.to));
        if (edge.label) item.append(h('span', `branch branch-${edge.label}`, edge.label));
        list.append(item);
      }
      card.append(list);
    }
    host.append(card);
  }
}

function conflictText(validation) {
  return validation.errors.map((e) => `${e.code}: ${e.detail}`).join(' | ');
}

/* ------------------------------------------------------------------ */
/* Cohort and stats                                                   */
/* ------------------------------------------------------------------ */

function suppressedLabel(user) {
  return user.suppression === 'active' ? 'active' : user.suppression;
}

function renderStats() {
  const stats = state.stats;
  const host = $('kpis');
  clear(host);

  const cards = [
    ['cohort', stats.users, 'seeded users'],
    ['messages sent', stats.messagesSent, 'past suppression and dedupe'],
    ['suppressed', stats.suppressed, 'sends blocked by consent'],
    ['duplicate skips', stats.duplicateSkips, 'repeat template guarded'],
    ['median journey', `${stats.medianJourneyHours}h`, 'virtual clock'],
    ['completed', `${stats.completedJourneys}/${stats.users}`, 'reached an exit node'],
  ];

  for (const [label, value, note] of cards) {
    const card = h('div', 'kpi');
    card.append(h('div', 'kpi-label', label));
    card.append(h('div', 'kpi-value', String(value)));
    card.append(h('div', 'kpi-note', note));
    host.append(card);
  }

  const cohortHost = $('cohort');
  clear(cohortHost);

  const total = state.users.length;
  const trial = state.users.filter((u) => u.props.plan_tier === 'trial').length;
  const suppressed = state.users.filter((u) => u.suppression !== 'active').length;
  const unsub = state.users.filter((u) => u.suppression === 'unsubscribed').length;
  const bounced = state.users.filter((u) => u.suppression === 'bounced').length;

  const rows = [
    ['trial accounts', trial, total],
    ['paid accounts', total - trial, total],
    ['unsubscribed', unsub, total],
    ['bounced', bounced, total],
    ['eligible for sends', total - suppressed, total],
  ];

  for (const [label, count, base] of rows) {
    const row = h('div', 'bar-row');
    row.append(h('span', 'bar-label', label));
    const track = h('div', 'bar-track');
    const fill = h('div', 'bar-fill');
    fill.style.width = `${base === 0 ? 0 : Math.round((count / base) * 100)}%`;
    track.append(fill);
    row.append(track);
    row.append(h('span', 'bar-value', `${count}`));
    cohortHost.append(row);
  }
}

/* ------------------------------------------------------------------ */
/* Timelines                                                          */
/* ------------------------------------------------------------------ */

function exampleRuns() {
  const trial = state.runs.find((run) => {
    const user = state.users.find((u) => u.id === run.userId);
    return user && user.props.plan_tier === 'trial' && user.suppression === 'active';
  });
  const paid = state.runs.find((run) => {
    const user = state.users.find((u) => u.id === run.userId);
    return user && user.props.plan_tier !== 'trial' && user.suppression === 'active';
  });
  const suppressed = state.runs.find((run) => {
    const user = state.users.find((u) => u.id === run.userId);
    return user && user.suppression !== 'active';
  });
  return [trial, paid, suppressed].filter(Boolean);
}

function renderTimelines() {
  const host = $('timelines');
  clear(host);

  for (const run of exampleRuns()) {
    const user = state.users.find((u) => u.id === run.userId);
    const card = h('article', 'timeline');

    const head = h('div', 'timeline-head');
    head.append(h('code', 'timeline-user', run.userId));
    head.append(
      h('span', `pill ${user.suppression === 'active' ? 'pill-active' : 'pill-suppressed'}`, suppressedLabel(user)),
    );
    head.append(h('span', 'pill pill-plan', String(user.props.plan_tier)));
    head.append(h('span', 'timeline-hours', `${run.journeyHours}h`));
    card.append(head);

    const meta = h('div', 'timeline-meta');
    meta.append(h('span', null, `tags: ${run.tags.length ? run.tags.join(', ') : 'none'}`));
    card.append(meta);

    const table = h('div', 'tl-rows');
    for (const entry of run.timeline) {
      const row = h('div', `tl-row tl-${entry.action}`);
      row.append(h('span', 'tl-hour', `${entry.atHours}h`));
      row.append(h('code', 'tl-step', entry.step));
      row.append(h('span', `tl-action action-${entry.action}`, entry.action.replace('_', ' ')));
      row.append(h('span', 'tl-detail', entry.detail === undefined ? '' : String(entry.detail)));
      table.append(row);
    }
    card.append(table);
    host.append(card);
  }
}

/* ------------------------------------------------------------------ */
/* Run                                                                */
/* ------------------------------------------------------------------ */

function runDemo() {
  state.users = buildCohort({ count: 200, trialShare: 0.6, seed: state.seed });
  state.runs = runFlow(state.flow, state.users);
  state.stats = summarize(state.runs);
  renderStats();
  renderTimelines();
  $('seed-note').textContent = `seed ${state.seed}, 200 users, 60 percent trial`;
}

function wire() {
  $('rerun').addEventListener('click', () => {
    const raw = Number.parseInt($('seed').value, 10);
    state.seed = Number.isFinite(raw) ? raw : 1337;
    $('seed').value = String(state.seed);
    runDemo();
  });

  $('seed').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('rerun').click();
  });
}

renderFlow();
runDemo();
wire();