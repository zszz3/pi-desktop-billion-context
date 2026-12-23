import { createHash } from 'node:crypto';
import {
  activeBlocks, assignRefs, blockDocs, coveredMessageIds, createCore,
  createInitialState, deactivateBlock, defaultConfig, messageDocs, searchBlocks,
} from 'acp-kernel';

const core = createCore();
const key = 'acp-v2';
const foldedText = block => `[Folded history ${block.blockId}]\n${block.summary}`;

// Host entry ids hash timestamps and usage, so they do not survive a reload.
// Bind folds to content plus occurrence: history only grows at the end, so a
// later identical result cannot take over or undo an earlier fold.
function rowsOf(entries) {
  const rows = entries.map((entry, index) => ({
    id: createHash('sha256').update(`${entry.kind}\0${entry.text}`).digest('base64url').slice(0, 22),
    entryId: entry.id, index, text: entry.text, contentType: 'text',
    role: entry.kind === 'user' ? 'user' : 'assistant',
    foldable: entry.removable && (entry.kind === 'assistant' || entry.kind === 'transaction') && !!entry.text.trim(),
    removable: entry.removable,
  }));
  const seen = new Map();
  for (const row of rows) {
    const nth = seen.get(row.id) ?? 0;
    seen.set(row.id, nth + 1);
    row.id += `:${nth}`;
  }
  return rows;
}

const serialize = state => JSON.stringify({
  blocks: activeBlocks(state), nextBlockId: state.nextBlockId, nextRunId: state.nextRunId,
});

function viewOf(rows, saved) {
  const state = createInitialState();
  if (saved) {
    const data = JSON.parse(saved);
    const ids = new Set(rows.map(row => row.id));
    state.blocks = data.blocks.filter(block => block.effectiveMessageIds.every(id => ids.has(id)));
    state.nextBlockId = data.nextBlockId;
    state.nextRunId = data.nextRunId;
  }
  state.messageRefs = assignRefs(rows, { existing: state.messageRefs, nextIndex: 1 }).map;
  const covered = coveredMessageIds(state);
  const protectedRefs = new Set(rows.filter(row => !row.foldable || covered.has(row.id))
    .map(row => state.messageRefs.byRaw[row.id]));
  return { rows, state, protectedRefs };
}

// Operations must be contiguous. A fold interrupted by a kept user message is
// one summary followed by omissions.
function runs(rows) {
  const out = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && last.at(-1).index === row.index - 1) last.push(row);
    else out.push([row]);
  }
  return out;
}

function planFolds({ rows, state }) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const operations = [];
  for (const block of activeBlocks(state)) {
    const group = block.effectiveMessageIds.map(id => byId.get(id)).sort((a, b) => a.index - b.index);
    if (!group.length || group.some(row => !row.foldable)) continue;
    runs(group).forEach((run, i) => operations.push({
      at: run[0].index, kind: i ? 'omit' : 'summarize', ids: run.map(row => row.entryId),
      ...(i ? {} : { text: foldedText(block) }),
    }));
  }
  return operations.sort((a, b) => a.at - b.at).map(({ at, ...operation }) => operation);
}

// The host refuses an empty plan for explicit compression and the plugin has no
// model of its own, so unfolded work falls back to labelled excerpts.
const excerpt = (row, size) => row.text.length <= size ? row.text
  : `${row.text.slice(0, size)} [... ${row.text.length - size} characters dropped]`;
const digest = (rows, size) => '[Automatic excerpts, not a model-written summary]\n' +
  rows.map(row => `${row.role}: ${excerpt(row, size)}`).join('\n');

function planRequested(view) {
  const folds = planFolds(view);
  if (folds.length) return folds;
  return runs(view.rows.filter(row => row.foldable)).map(run => ({
    kind: 'summarize', ids: run.map(row => row.entryId), text: digest(run, 400),
  }));
}

function planManual({ rows, state }) {
  const removable = rows.filter(row => row.removable);
  const covered = coveredMessageIds(state);
  const rest = removable.filter(row => !covered.has(row.id));
  const text = [...activeBlocks(state).map(foldedText), ...(rest.length ? [digest(rest, 400)] : [])].join('\n\n');
  return [{ kind: 'summarize', ids: removable.map(row => row.entryId), text }];
}

function search(query, { rows, state }) {
  const owners = new Map();
  for (const block of activeBlocks(state)) {
    for (const id of block.effectiveMessageIds) owners.set(id, block.blockId);
  }
  const originals = rows.filter(row => owners.has(row.id)).map(row => ({
    ref: state.messageRefs.byRaw[row.id], text: row.text, role: row.role, blockId: owners.get(row.id),
  }));
  return searchBlocks([...blockDocs(state), ...messageDocs(originals)], query, { limit: 5, previewLength: 200 });
}

// Remind at 60% of the point where Desktop would compact on its own, and only
// when folding could free roughly a tenth of the window (4 characters a token).
const REMIND_AT = 0.6;
function reminder({ rows, state, protectedRefs }, budget) {
  if (budget.tokens < budget.compactAt * REMIND_AT) return;
  const chars = rows.reduce((sum, row) =>
    sum + (protectedRefs.has(state.messageRefs.byRaw[row.id]) ? 0 : row.text.length), 0);
  if (chars < Math.max(5000, budget.hardLimit * 0.4)) return;
  return `[Automatic reminder from the Billion Context plugin, not from the user] Context is at ${
    Math.round(budget.tokens / budget.hardLimit * 100)}% of its limit and about ${Math.round(chars / 1000)}k characters of ` +
    'finished work can be folded. First fold what the current request does not need: use ToolSearch to activate acp_status ' +
    'and compress if they are not callable, call acp_status, then compress. After that, continue with the user\'s request.';
}

export default function register(pi) {
  if (typeof pi.registerContextStrategy !== 'function') return;
  // Tools run between projections, and only a projection can write state. A
  // change stays pending until a later projection reads it back from the host.
  let view;
  let budget;
  let pending;
  let remindedTurn;

  // This hook shapes one request only. Appending keeps the cached prefix, which
  // a changed setPrompt would invalidate. Without a projection the strategy is
  // not selected, so there is nothing to remind about.
  pi.on('context', ({ messages }) => {
    const turn = messages.findLast(message => message.role === 'user')?.timestamp;
    if (!view || turn === undefined || turn === remindedTurn) return;
    const text = reminder(view, budget);
    if (!text) return;
    remindedTurn = turn;
    return { messages: [...messages, { role: 'user', content: [{ type: 'text', text }], timestamp: turn }] };
  });

  function stage(state) {
    const json = serialize(state);
    if (Buffer.byteLength(json) > 220 * 1024) throw new Error('ACP storage full. Decompress an old block first.');
    pending = json;
    view = viewOf(view.rows, json);
  }

  pi.registerContextStrategy({
    id: 'billion-context',
    async project(request, context) {
      const saved = await context.state.get(key);
      if (pending === saved) pending = undefined;
      const next = viewOf(rowsOf(request.entries), pending ?? saved);
      if (pending !== undefined) await context.state.set(key, pending);
      if (request.reason === 'manual') return { operations: planManual(next) };
      view = next;
      budget = request.budget;
      return { operations: request.reason === 'requested' ? planRequested(next) : planFolds(next) };
    },
    activate(scope) {
      scope.setPrompt('If acp_status, compress, search_context or decompress is not callable yet, activate it by name with ToolSearch. ' +
        'Use acp_status before context fills. Fold only finished work with compress. ' +
        'Preserve decisions, exact identifiers and open tasks. Search folded text with search_context and restore it with decompress.');
      function tool(name, description, fields, run) {
        const properties = Object.fromEntries(Object.entries(fields).map(([field, constraints]) =>
          [field, { type: 'string', ...constraints }]));
        scope.registerTool({
          name, label: name, description, executionMode: 'sequential',
          parameters: { type: 'object', properties, required: Object.keys(fields), additionalProperties: false },
          async execute(_id, args, signal) {
            signal?.throwIfAborted();
            if (!view) throw new Error('No request has been projected yet');
            return { content: [{ type: 'text', text: JSON.stringify(run(args, view)) }], details: {} };
          },
        });
      }
      tool('acp_status', 'List older assistant and tool groups, their compression refs and active blocks.', {},
        (_args, { state, rows, protectedRefs }) => ({
          usage: { tokens: budget.tokens, hardLimit: budget.hardLimit },
          blocks: activeBlocks(state).map(block => block.blockId),
          candidates: rows.filter(row => !protectedRefs.has(state.messageRefs.byRaw[row.id])).slice(0, 80)
            .map(row => ({ ref: state.messageRefs.byRaw[row.id], chars: row.text.length, preview: row.text.slice(0, 80) })),
        }));
      const ref = { pattern: '^m[0-9]{5,}$' };
      tool('compress', 'Fold a range from acp_status (at least 5000 characters total). Supply a 50-20000 character summary.',
        { startRef: ref, endRef: ref, summary: { minLength: 50, maxLength: 20000 } },
        ({ startRef, endRef, summary }, { state, rows, protectedRefs }) => {
          const { state: next, result } = core.applyCompression({
            state, messages: rows, ranges: [{ startRef, endRef, summary }], protectedMessageIds: protectedRefs,
            config: defaultConfig(budget.hardLimit),
          });
          if (result.errors.length || !result.blocksCreated) throw new Error(result.errors.join('; ') || 'Nothing folded');
          const block = next.blocks.at(-1);
          const effective = new Set(block.effectiveMessageIds);
          const sourceLength = rows.reduce((sum, row) => sum + (effective.has(row.id) ? row.text.length : 0), 0);
          if (foldedText(block).length >= sourceLength) {
            throw new Error('Provide a shorter summary. The fold must shrink the eligible source text including its marker.');
          }
          stage(next);
          return { blockId: block.blockId, warnings: result.warnings };
        });
      tool('search_context', 'Find a block by words in its summary or original text.',
        { query: { minLength: 1, maxLength: 256 } }, ({ query }, current) => search(query, current));
      tool('decompress', 'Restore the entire block in the next request. Check remaining context space first.',
        { blockId: { pattern: '^b[0-9]+$' } }, ({ blockId }, { state }) => {
          if (!core.decompress(blockId, state)?.active) throw new Error('Unknown active block');
          stage(deactivateBlock(state, [blockId], { deep: true }));
          return { restored: blockId };
        });
    },
  });
}
