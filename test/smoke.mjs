import assert from 'node:assert/strict';
import test from 'node:test';
import activate from '../index.js';

const note = 'Concluded the fixture audit. Preserve the exact metrics for the final report.';
const user = text => ({ kind: 'user', text });
const assistant = text => ({ kind: 'assistant', text });
const work = text => ({ kind: 'transaction', text });
const bulk = (word, size = 6000) => `${word} `.repeat(Math.ceil(size / (word.length + 1)));

// A small host for context strategy API v1. test/desktop runs the real one.
async function start(entries, { store = new Map(), budget = {} } = {}) {
  let strategy, hook, prompt, projections = 0;
  const tools = new Map();
  await activate({
    registerContextStrategy: value => { strategy = value; },
    registerTool: () => assert.fail('Tools belong to the strategy scope'),
    on: (name, handler) => { assert.equal(name, 'context'); hook = handler; },
  });
  await strategy.activate({ setPrompt: text => { prompt = text; }, registerTool: tool => tools.set(tool.name, tool) });
  return {
    tools, store, prompt,
    hook: messages => hook({ type: 'context', messages }),
    async project(reason = 'request') {
      projections++;
      // Entry ids change between requests, as they do after a Desktop reload.
      const view = entries.map((row, i) => ({ removable: row.kind !== 'user' || reason === 'manual', ...row, id: `p${projections}-${i}` }));
      const staged = new Map(store);
      const { operations } = await strategy.project(
        { reason, entries: view, budget: { tokens: 1000, hardLimit: 100_000, compactAt: 90_000, ...budget } },
        { state: { get: async key => staged.get(key), set: async (key, value) => { staged.set(key, value); } } });
      const out = [];
      let next = 0;
      for (const operation of operations) {
        const at = view.findIndex(row => row.id === operation.ids[0]);
        assert.ok(at >= next, 'operations must be ordered and must not overlap');
        operation.ids.forEach((id, i) => {
          assert.equal(view[at + i].id, id, 'operations must be contiguous');
          assert.ok(view[at + i].removable, 'protected entries must stay');
        });
        out.push(...view.slice(next, at).map(row => row.text), ...(operation.text ? [operation.text] : []));
        next = at + operation.ids.length;
      }
      for (const [key, value] of staged) store.set(key, value);
      return [...out, ...view.slice(next).map(row => row.text)];
    },
    async run(name, args = {}) {
      return JSON.parse((await tools.get(name).execute('call', args)).content[0].text);
    },
  };
}
const texts = entries => entries.map(entry => entry.text);
const fold = (startRef, endRef = startRef, summary = note) => ({ startRef, endRef, summary });

test('work folds, survives a restart, can be searched and restores exactly', async () => {
  const entries = [user('Inspect'), work(`exactMetric ${bulk('data')}`), assistant('Done'), user('Continue')];
  const plugin = await start(entries);
  assert.deepEqual(await plugin.project(), texts(entries));
  assert.deepEqual((await plugin.run('acp_status')).candidates.map(item => item.ref), ['m00002', 'm00003']);
  assert.equal((await plugin.run('compress', fold('m00002', 'm00003'))).blockId, 'b1');
  const folded = ['Inspect', `[Folded history b1]\n${note}`, 'Continue'];
  assert.deepEqual(await plugin.project(), folded);
  assert.ok(![...plugin.store.values()].join('').includes('exactMetric'), 'raw history must not be stored');

  const restarted = await start(entries, { store: plugin.store });
  assert.deepEqual(await restarted.project(), folded);
  assert.match(JSON.stringify(await restarted.run('search_context', { query: 'exactMetric' })), /b1/);
  await restarted.run('decompress', { blockId: 'b1' });
  assert.deepEqual(await restarted.project(), texts(entries));
  assert.deepEqual(await (await start(entries, { store: plugin.store })).project(), texts(entries));
});

test('a fold the host did not save is staged again on the next request', async () => {
  const entries = [user('Start'), work(bulk('data')), user('Next')];
  const plugin = await start(entries);
  await plugin.project();
  await plugin.run('compress', fold('m00002'));
  await plugin.project();
  plugin.store.clear();
  assert.equal((await plugin.project())[1], `[Folded history b1]\n${note}`);
  assert.equal(plugin.store.size, 1);
});

test('edited text drops its fold', async () => {
  const entries = [user('Start'), work(bulk('data')), user('Next')];
  const plugin = await start(entries);
  await plugin.project();
  await plugin.run('compress', fold('m00002'));
  await plugin.project();
  entries[1] = work('replacement');
  assert.deepEqual(await plugin.project(), texts(entries));
});

test('the current turn is neither offered nor folded', async () => {
  const entries = [user('Start'), { ...work(bulk('data')), removable: false }];
  const plugin = await start(entries);
  await plugin.project();
  assert.deepEqual((await plugin.run('acp_status')).candidates, []);
  await assert.rejects(plugin.run('compress', fold('m00002')));
  assert.deepEqual(await plugin.project(), texts(entries));
  assert.equal(plugin.store.size, 0);
});

test('a later identical result neither joins nor undoes a fold', async () => {
  const entries = [user('Start'), work(bulk('data')), user('Again')];
  const plugin = await start(entries);
  await plugin.project();
  await plugin.run('compress', fold('m00002'));
  await plugin.project();
  entries.push(work(entries[1].text), user('Latest'));
  assert.deepEqual(await plugin.project(), ['Start', `[Folded history b1]\n${note}`, 'Again', entries[1].text, 'Latest']);
});

test('a range across a user message keeps that message', async () => {
  const entries = [user('Start'), work(bulk('one', 3000)), user('Correction'), work(bulk('two', 3000)), user('Latest')];
  const plugin = await start(entries);
  await plugin.project();
  await plugin.run('compress', fold('m00002', 'm00004'));
  assert.deepEqual(await plugin.project(), ['Start', `[Folded history b1]\n${note}`, 'Correction', 'Latest']);
});

test('a fold must be smaller than the text it replaces', async () => {
  const entries = [user('Start'), assistant('A'.repeat(6000)), user('Keep '.repeat(4000)), user('Latest')];
  const plugin = await start(entries);
  await plugin.project();
  for (const size of [7000, 6000, 5999]) {
    await assert.rejects(plugin.run('compress', fold('m00002', 'm00003', 'S'.repeat(size))), /shorter/);
  }
  assert.deepEqual(await plugin.project(), texts(entries));
});

test('explicit compaction labels excerpts and keeps folded summaries', async () => {
  const entries = [user('Start'), work(bulk('one')), work(bulk('two')), user('Latest')];
  const plugin = await start(entries);
  const requested = await plugin.project('requested');
  assert.equal(requested.length, 3);
  assert.match(requested[1], /Automatic excerpts[\s\S]*characters dropped/);
  await plugin.project();
  await plugin.run('compress', fold('m00002'));
  await plugin.project();
  const manual = await plugin.project('manual');
  assert.equal(manual.length, 1);
  assert.ok(manual[0].includes(note) && manual[0].includes('two') && !manual[0].includes('one one'));
});

test('a reminder is appended once per turn, only under pressure and with work to fold', async () => {
  const finished = [user('Start'), work(bulk('data', 48_000)), user('Next')];
  const turn = timestamp => [{ role: 'user', content: 'Next', timestamp }, { role: 'toolResult', content: [], timestamp: timestamp + 1 }];
  const calm = await start(finished, { budget: { tokens: 53_000 } });
  assert.equal(calm.hook(turn(1)), undefined, 'no projection yet');
  await calm.project();
  assert.equal(calm.hook(turn(1)), undefined, 'below the threshold');

  const small = await start([user('Start'), work(bulk('data', 20_000)), user('Next')], { budget: { tokens: 60_000 } });
  await small.project();
  assert.equal(small.hook(turn(1)), undefined, 'too little to gain');

  const full = await start(finished, { budget: { tokens: 60_000 } });
  await full.project();
  const messages = turn(1);
  const result = full.hook(messages).messages;
  assert.deepEqual(result.slice(0, -1), messages);
  assert.equal(messages.length, 2, 'the run context must not change');
  assert.match(result.at(-1).content[0].text, /not from the user\] Context is at 60%.*ToolSearch/);
  assert.equal(full.hook(messages), undefined, 'one reminder per turn');
  assert.ok(full.hook(turn(9)), 'a new turn may remind again');
  await full.run('compress', fold('m00002'));
  assert.equal(full.hook(turn(20)), undefined, 'nothing left to fold');
});

test('tools run sequentially and the prompt explains activation', async () => {
  const { tools, prompt } = await start([]);
  assert.deepEqual([...tools.keys()], ['acp_status', 'compress', 'search_context', 'decompress']);
  for (const tool of tools.values()) assert.equal(tool.executionMode, 'sequential');
  assert.match(prompt, /ToolSearch/);
});

test('a Desktop without strategy support registers nothing', () => {
  activate({ registerTool: () => assert.fail('registered a tool'), on: () => assert.fail('registered a hook') });
});
