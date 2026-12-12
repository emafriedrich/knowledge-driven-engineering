import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';

import { checkKnowledge } from '../tools/knowledge-check.mts';
import { CommandError, commandAccept, commandBackfill, commandDomainAdd, commandDone, commandNew, commandPromote, commandRenumber, commandSupersede, run } from '../tools/knowledge.mts';

const repo = resolve(import.meta.dirname, '..');
const CATALOG = 'domains:\n  test:\n    path: knowledge/test\n    description: Test domain.\n';

function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-cmd-test-'));
  cpSync(join(repo, 'templates'), join(root, 'templates'), { recursive: true });
  mkdirSync(join(root, 'knowledge/test'), { recursive: true });
  for (const [path, content] of Object.entries({ 'knowledge/index.yaml': CATALOG, ...files })) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function withFixture(files: Record<string, string>, assertion: (root: string) => void): void {
  const root = fixture(files);
  try {
    assertion(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function front(file: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, 'utf8'))!;
  return Object.fromEntries(match[1].split('\n').map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
}

function only(dir: string, prefix: string): string {
  const names = readdirSync(dir).filter((name) => name.startsWith(prefix));
  assert.equal(names.length, 1, `expected one ${prefix}* in ${dir}, got ${names.join(', ')}`);
  return join(dir, names[0]);
}

test('new: a human decision costs six lines plus the author, and the repository stays valid', () => {
  withFixture({}, (root) => {
    const result = commandNew(root, 'decision', 'test', 'Orders are immutable after payment', { author: 'ema' });
    const file = only(join(root, 'knowledge/test/decisions'), 'DR-001-');
    assert.match(file, /DR-001-orders-are-immutable-after-payment\.md$/);
    const data = front(file);
    assert.equal(data.status, 'draft');
    assert.equal(data.scope, '[test]');
    assert.equal(data.authors, '[ema]');
    assert.equal(data.drafted_by, undefined);
    assert.match(readFileSync(file, 'utf8'), /# DR-001: Orders are immutable after payment/);
    assert.deepEqual(checkKnowledge(root).errors, []);
    assert.ok(result.changed.includes('knowledge/test/CONTEXT.md'), 'manifest regenerated');
  });
});

test('new: an agent RFC declares itself and leaves motivated_by as a placeholder the validator rejects', () => {
  withFixture({}, (root) => {
    const result = commandNew(root, 'rfc', 'test', 'Split fulfillment', { by: 'agent' });
    const data = front(only(join(root, 'knowledge/test/rfcs'), 'RFC-001-'));
    assert.equal(data.drafted_by, 'agent');
    assert.equal(data.approved_by, '[]');
    assert.match(data.motivated_by, /^<.*>$/);
    assert.match(checkKnowledge(root).errors.join('\n'), /RFC-001-split-fulfillment\.md still holds a template placeholder in motivated_by/);
    assert.match(result.notes.join('\n'), /write motivated_by/);
  });
});

test('new: the id prefix follows what the domain already uses', () => {
  withFixture({
    'knowledge/test/decisions/T-DR-004-existing.md': '---\nid: T-DR-004\ntitle: Existing\nstatus: draft\ncreated: 2026-09-01\nupdated: 2026-09-01\nscope: [test]\n---\n',
  }, (root) => {
    commandNew(root, 'decision', 'test', 'Next one');
    assert.ok(existsSync(join(root, 'knowledge/test/decisions/T-DR-005-next-one.md')));
    assert.throws(() => commandNew(root, 'decision', 'nowhere', 'Lost'), /domain nowhere is not in any catalog — create it: npm run knowledge -- domain add nowhere/);
    assert.throws(() => commandNew(root, 'poem', 'test', 'Lost'), CommandError);
  });
});

test('promote: sets the active status, records the approver, indexes the topic, and refuses invalid documents', () => {
  withFixture({}, (root) => {
    commandNew(root, 'decision', 'test', 'Categories first');
    const result = commandPromote(root, 'DR-001', { by: 'ema' });
    const data = front(only(join(root, 'knowledge/test/decisions'), 'DR-001-'));
    assert.equal(data.status, 'accepted');
    assert.equal(data.approved_by, '[ema]');
    assert.equal(data.authors, '[ema]', 'approver becomes the accountable author when none was given');
    assert.match(readFileSync(join(root, 'knowledge/test/decisions/index.yaml'), 'utf8'), /current:\n  categories-first: DR-001\n/);
    assert.deepEqual(checkKnowledge(root).errors, []);
    assert.match(result.notes.join('\n'), /topic: categories-first/);
    assert.deepEqual(commandPromote(root, 'DR-001', { by: 'ema' }).changed, [], 'idempotent');

    commandNew(root, 'rfc', 'test', 'Needs motivation', { by: 'agent' });
    assert.throws(() => commandPromote(root, 'RFC-001', { by: 'ema' }), /promote refused:\n- .*placeholder in motivated_by/);
    assert.equal(front(only(join(root, 'knowledge/test/rfcs'), 'RFC-001-')).status, 'draft', 'rolled back');
    assert.throws(() => commandPromote(root, 'DR-001', {}), /promotion is human-only/);
  });
});

test('promote: a spec without an anchor is refused with the validator reason', () => {
  withFixture({}, (root) => {
    commandNew(root, 'spec', 'test', 'Checkout behavior');
    assert.throws(() => commandPromote(root, 'SPEC-001', { by: 'ema' }), /promote refused:\n- .*SPEC-001/);
    assert.equal(front(only(join(root, 'knowledge/test/specs'), 'SPEC-001-')).status, 'draft');
  });
});

test('supersede: promotes a draft replacement under the old topic, links both records, and lists dependents', () => {
  withFixture({}, (root) => {
    commandNew(root, 'decision', 'test', 'Use ADR name');
    commandPromote(root, 'DR-001', { by: 'ema' });
    commandNew(root, 'spec', 'test', 'Naming spec');
    const spec = only(join(root, 'knowledge/test/specs'), 'SPEC-001-');
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('depends_on: []', 'depends_on: [DR-001]'));
    commandNew(root, 'decision', 'test', 'Use Decision Record name');

    assert.throws(() => commandSupersede(root, 'DR-001', { by: 'DR-002' }), /pass --approved-by <human>/);
    const result = commandSupersede(root, 'DR-001', { by: 'DR-002', approvedBy: 'ema' });
    assert.equal(front(only(join(root, 'knowledge/test/decisions'), 'DR-001-')).status, 'superseded');
    assert.equal(front(only(join(root, 'knowledge/test/decisions'), 'DR-001-')).superseded_by, '[DR-002]');
    const replacement = front(only(join(root, 'knowledge/test/decisions'), 'DR-002-'));
    assert.equal(replacement.status, 'accepted');
    assert.equal(replacement.supersedes, '[DR-001]');
    assert.match(readFileSync(join(root, 'knowledge/test/decisions/index.yaml'), 'utf8'), /use-adr-name: DR-002/);
    assert.match(result.notes.join('\n'), /review documents that depend on DR-001: SPEC-001/);
    assert.deepEqual(checkKnowledge(root).errors, []);
  });
});

test('promote: an accepted Decision Record missing from the index is indexed, honouring --topic, without touching the record', () => {
  withFixture({}, (root) => {
    const indexFile = join(root, 'knowledge/test/decisions/index.yaml');
    commandNew(root, 'decision', 'test', 'Lost record');
    commandPromote(root, 'DR-001', { by: 'ema' });
    writeFileSync(indexFile, 'current: {}\n');
    const record = readFileSync(only(join(root, 'knowledge/test/decisions'), 'DR-001-'), 'utf8');

    const result = commandPromote(root, 'DR-001', { by: 'someone-else', topic: 'foo' });
    assert.match(result.notes.join('\n'), /already accepted and missing from the decision index/);
    assert.deepEqual(parseYaml(readFileSync(indexFile, 'utf8')), { current: { foo: 'DR-001' } });
    assert.equal(readFileSync(only(join(root, 'knowledge/test/decisions'), 'DR-001-'), 'utf8'), record);

    // Indexed now: a further promote changes nothing and says where the record stands.
    const again = commandPromote(root, 'DR-001', { by: 'ema', topic: 'bar' });
    assert.deepEqual(again.changed, []);
    assert.match(again.notes.join('\n'), /already accepted, indexed under foo/);
  });
});

// A spec needs a promoted decision to depend on before `promote` accepts it.
function anchoredSpec(root: string, title: string): string {
  if (!existsSync(join(root, 'knowledge/test/decisions'))) {
    commandNew(root, 'decision', 'test', 'Anchor');
    commandPromote(root, 'DR-001', { by: 'ema' });
  }
  commandNew(root, 'spec', 'test', title, { author: 'ema' });
  const dir = join(root, 'knowledge/test/specs');
  const file = join(dir, readdirSync(dir).filter((name) => name.includes(title.toLowerCase().replace(/ /g, '-')))[0]);
  writeFileSync(file, readFileSync(file, 'utf8').replace('depends_on: []', 'depends_on: [DR-001]'));
  return file;
}

test('promote --topic on a spec declares it under current: in the catalog, keeping comments, and the manifest lists it (DR-020)', () => {
  withFixture({ 'knowledge/index.yaml': `# Catalog, keep me.\n${CATALOG}    current: {}\n` }, (root) => {
    const spec = anchoredSpec(root, 'Checkout behavior');
    const result = commandPromote(root, 'SPEC-001', { by: 'ema', topic: 'checkout' });
    assert.equal(front(spec).status, 'current');
    const catalog = readFileSync(join(root, 'knowledge/index.yaml'), 'utf8');
    assert.match(catalog, /^# Catalog, keep me\./);
    assert.deepEqual((parseYaml(catalog) as { domains: { test: { current: unknown } } }).domains.test.current, { checkout: 'SPEC-001' });
    assert.match(result.notes.join('\n'), /catalog anchor: test\.current\.checkout/);
    assert.ok(result.changed.includes('knowledge/index.yaml'));
    assert.match(readFileSync(join(root, 'knowledge/test/CONTEXT.md'), 'utf8'), /checkout[^\n]*SPEC-001/);
    const checked = checkKnowledge(root);
    assert.deepEqual(checked.errors, []);
    assert.deepEqual(checked.warnings.filter((warning) => /declares under current/.test(warning)), []);
  });
});

test('promote without --topic still promotes a spec but says it is not declared; re-running with --topic anchors it without touching the spec', () => {
  withFixture({}, (root) => {
    const spec = anchoredSpec(root, 'Checkout behavior');
    const plain = commandPromote(root, 'SPEC-001', { by: 'ema' });
    assert.match(plain.notes.join('\n'), /not declared in the test catalog entry[\s\S]*--topic <name>/);
    assert.match(checkKnowledge(root).warnings.join('\n'), /\(SPEC-001\) is a current spec that no domain declares under current:/);
    const before = readFileSync(spec, 'utf8');

    const anchored = commandPromote(root, 'SPEC-001', { by: 'someone-else', topic: 'checkout' });
    assert.match(anchored.notes.join('\n'), /already current; only the catalog anchor was added/);
    assert.equal(readFileSync(spec, 'utf8'), before, 'the spec is untouched');
    assert.match(readFileSync(join(root, 'knowledge/index.yaml'), 'utf8'), /current:\n {6}checkout: SPEC-001\n/);
    assert.deepEqual(checkKnowledge(root).warnings.filter((warning) => /declares under current/.test(warning)), []);

    const again = commandPromote(root, 'SPEC-001', { by: 'ema', topic: 'checkout' });
    assert.deepEqual(again.changed, []);
    assert.match(again.notes.join('\n'), /already current and anchored as checkout/);
  });
});

test('promote --topic refuses a role held by another document, a bad name, and types with no current status, and writes nothing', () => {
  withFixture({}, (root) => {
    anchoredSpec(root, 'Checkout behavior');
    const second = anchoredSpec(root, 'Refund behavior');
    commandPromote(root, 'SPEC-001', { by: 'ema', topic: 'orders' });
    const catalog = readFileSync(join(root, 'knowledge/index.yaml'), 'utf8');

    assert.throws(() => commandPromote(root, 'SPEC-002', { by: 'ema', topic: 'orders' }), /test already anchors orders to SPEC-001 — pick another --topic/);
    assert.equal(front(second).status, 'draft', 'the spec is left as it was');
    assert.equal(readFileSync(join(root, 'knowledge/index.yaml'), 'utf8'), catalog, 'the catalog is left as it was');
    assert.throws(() => commandPromote(root, 'SPEC-002', { by: 'ema', topic: 'two words' }), /--topic two words must be letters, digits, dashes and underscores/);

    commandNew(root, 'rfc', 'test', 'Some question', { by: 'agent' });
    assert.throws(() => commandPromote(root, 'RFC-001', { by: 'ema', topic: 'x' }), /--topic names a decision topic or the catalog anchor of a current document; rfc documents have neither/);
  });
});

test('promote --topic on an implemented spec anchors it and keeps it implemented', () => {
  withFixture({}, (root) => {
    const spec = anchoredSpec(root, 'Checkout behavior');
    writeFileSync(spec, readFileSync(spec, 'utf8').replace(/```acceptance[\s\S]*?```/, '```acceptance\ntest -f knowledge/index.yaml\n```'));
    commandPromote(root, 'SPEC-001', { by: 'ema', to: 'implemented' });
    assert.equal(front(spec).status, 'implemented');

    commandPromote(root, 'SPEC-001', { by: 'ema', topic: 'checkout' });
    assert.equal(front(spec).status, 'implemented');
    assert.match(readFileSync(join(root, 'knowledge/index.yaml'), 'utf8'), /checkout: SPEC-001/);
    assert.deepEqual(checkKnowledge(root).errors, []);
  });
});

test('promote and supersede edit a decision index written in multi-line flow style, keeping its comments', () => {
  withFixture({}, (root) => {
    const indexFile = join(root, 'knowledge/test/decisions/index.yaml');
    commandNew(root, 'decision', 'test', 'Old way');
    commandPromote(root, 'DR-001', { by: 'ema' });
    // The shape early installs wrote.
    writeFileSync(indexFile, '# Keep me.\ncurrent: {\n  old-way: DR-001,\n  other: DR-001\n}\n');

    commandNew(root, 'decision', 'test', 'New way');
    commandPromote(root, 'DR-002', { by: 'ema' });
    let index = readFileSync(indexFile, 'utf8');
    assert.match(index, /^# Keep me\.$/m);
    assert.match(index, /^current:\n  old-way: DR-001\n  other: DR-001\n  new-way: DR-002\n/m, 'rewritten in block style, one current key');
    assert.deepEqual(parseYaml(index), { current: { 'old-way': 'DR-001', other: 'DR-001', 'new-way': 'DR-002' } });

    commandSupersede(root, 'DR-001', { by: 'DR-002' });
    assert.deepEqual(parseYaml(readFileSync(indexFile, 'utf8')), { current: { 'new-way': 'DR-002' } });

    commandNew(root, 'decision', 'test', 'Newest way');
    commandSupersede(root, 'DR-002', { by: 'DR-003', approvedBy: 'ema' });
    index = readFileSync(indexFile, 'utf8');
    assert.deepEqual(parseYaml(index), { current: { 'new-way': 'DR-003' } });
    assert.match(index, /^# Keep me\.$/m);
    assert.deepEqual(checkKnowledge(root).errors, []);
  });
});

test('supersede: when the replacement already has its own topic, the old topic is retired', () => {
  withFixture({}, (root) => {
    commandNew(root, 'decision', 'test', 'Old way');
    commandPromote(root, 'DR-001', { by: 'ema' });
    commandNew(root, 'decision', 'test', 'New way');
    commandPromote(root, 'DR-002', { by: 'ema' });
    const result = commandSupersede(root, 'DR-001', { by: 'DR-002' });
    const index = readFileSync(join(root, 'knowledge/test/decisions/index.yaml'), 'utf8');
    assert.doesNotMatch(index, /old-way/);
    assert.match(index, /new-way: DR-002/);
    assert.match(result.notes.join('\n'), /retired topic old-way/);
  });
});

test('domain add: catalog entry, README and empty decision index in one step, ready for new', () => {
  withFixture({}, (root) => {
    commandDomainAdd(root, 'orders', { description: 'Order lifecycle', codePaths: ['src/orders/'] });
    const catalog = readFileSync(join(root, 'knowledge/index.yaml'), 'utf8');
    assert.match(catalog, /  orders:\n    path: knowledge\/orders\n    description: Order lifecycle\n    decision_index: knowledge\/orders\/decisions\/index.yaml\n    code_paths: \[src\/orders\/\]\n/);
    assert.ok(existsSync(join(root, 'knowledge/orders/README.md')));
    assert.match(readFileSync(join(root, 'knowledge/orders/decisions/index.yaml'), 'utf8'), /current: \{\}/);
    assert.ok(existsSync(join(root, 'knowledge/orders/CONTEXT.md')));
    assert.deepEqual(checkKnowledge(root).errors, []);
    commandNew(root, 'decision', 'orders', 'First');
    assert.ok(existsSync(join(root, 'knowledge/orders/decisions/DR-001-first.md')));
    assert.throws(() => commandDomainAdd(root, 'orders', { description: 'again' }), /already in knowledge\/index.yaml/);
    assert.throws(() => commandDomainAdd(root, 'Bad Name', { description: 'x' }), CommandError);
  });
});

test('renumber: rewrites the id in the document, its file name, references and the decision index', () => {
  withFixture({}, (root) => {
    commandNew(root, 'decision', 'test', 'Base');
    commandPromote(root, 'DR-001', { by: 'ema' });
    commandNew(root, 'spec', 'test', 'Dependent');
    const spec = only(join(root, 'knowledge/test/specs'), 'SPEC-001-');
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('depends_on: []', 'depends_on: [DR-001]'));
    commandPromote(root, 'SPEC-001', { by: 'ema' });

    const result = commandRenumber(root, 'DR-001', 'DR-010');
    assert.ok(existsSync(join(root, 'knowledge/test/decisions/DR-010-base.md')));
    assert.ok(!existsSync(join(root, 'knowledge/test/decisions/DR-001-base.md')));
    assert.equal(front(join(root, 'knowledge/test/decisions/DR-010-base.md')).id, 'DR-010');
    assert.equal(front(spec).depends_on, '[DR-010]');
    assert.match(readFileSync(join(root, 'knowledge/test/decisions/index.yaml'), 'utf8'), /base: DR-010/);
    assert.deepEqual(checkKnowledge(root).errors, []);
    assert.match(result.changed.join('\n'), /DR-001-base\.md -> knowledge\/test\/decisions\/DR-010-base\.md/);
    assert.throws(() => commandRenumber(root, 'DR-010', 'SPEC-001'), /already used/);
    assert.throws(() => commandRenumber(root, 'DR-010', 'dr-11'), /not a valid id/);
  });
});

test('backfill: the first run scaffolds the session and the baseline decision; re-runs report the remainder', () => {
  withFixture({}, (root) => {
    const result = commandBackfill(root, 'test');
    const baseline = only(join(root, 'knowledge/test/decisions'), 'DR-001-');
    const data = front(baseline);
    assert.equal(data.status, 'draft');
    assert.equal(data.drafted_by, 'agent');
    assert.equal(data.tags, '[decision, backfill]');
    assert.match(readFileSync(baseline, 'utf8'), /observed behavior at the time KDE was adopted/);
    const sessionFile = join(root, 'knowledge/test/backfill.yaml');
    assert.ok(existsSync(sessionFile));
    assert.deepEqual(parseYaml(readFileSync(sessionFile, 'utf8')), { rules: [] });
    assert.match(result.notes.join('\n'), /backfill session opened for test: baseline DR-001 \(draft\), state in knowledge\/test\/backfill\.yaml/);
    assert.match(result.notes.join('\n'), /the audit is your coding agent's job:\n {2}ask it to "backfill the test domain"; it follows tools\/backfill-protocol\.md/);
    assert.match(result.notes.join('\n'), /tools\/backfill-protocol\.md is missing — refresh the framework files with install\.sh --upgrade/);
    assert.doesNotMatch(readFileSync(baseline, 'utf8') + readFileSync(join(root, 'knowledge/test/backfill.yaml'), 'utf8'), /KDE-RFC|DR-0\d\d \(/, 'generated adopter text cites no framework ids');
    assert.deepEqual(checkKnowledge(root).errors, []);

    // A re-run creates nothing new and reports the (empty) session.
    const again = commandBackfill(root, 'test');
    assert.deepEqual(again.changed, []);
    assert.match(again.notes.join('\n'), /0 rules — 0 approved, 0 rejected, 0 pending/);
    assert.match(again.notes.join('\n'), /ask it to "backfill the test domain"/, 'an unaudited session says the next move is the agent\'s');
    assert.equal(readdirSync(join(root, 'knowledge/test/decisions')).filter((name) => name.startsWith('DR-')).length, 1, 'one baseline only');

    // Resumability: dispositions recorded in the session file drive what a re-run reports.
    writeFileSync(sessionFile, [
      'rules:',
      '  - rule: Price tolerance is 2 percent',
      '    evidence: order-price-tolerance.ts',
      '    disposition: approved',
      '    spec: SPEC-001',
      '  - rule: Pickup orders skip delivering',
      '    evidence: none',
      '    disposition: pending',
      '  - rule: Orders expire after a day',
      '    evidence: none found',
      '    disposition: rejected',
      '',
    ].join('\n'));
    const resumed = commandBackfill(root, 'test');
    assert.match(resumed.notes.join('\n'), /3 rules — 1 approved, 1 rejected, 1 pending/);
    assert.match(resumed.notes.join('\n'), /pending: Pickup orders skip delivering/);
    assert.match(resumed.notes.join('\n'), /baseline DR-001 is a draft — promote/);
    assert.match(resumed.notes.join('\n'), /ask it to "continue the backfill of the test domain"/);
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools/backfill-protocol.md'), '# Backfill Protocol\n');
    assert.doesNotMatch(commandBackfill(root, 'test').notes.join('\n'), /is missing/);

    // The full loop stays valid: promote the baseline, anchor a feature spec to it.
    commandPromote(root, 'DR-001', { by: 'ema' });
    commandNew(root, 'spec', 'test', 'Order pricing', { by: 'agent' });
    const spec = only(join(root, 'knowledge/test/specs'), 'SPEC-001-');
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('depends_on: []', 'depends_on: [DR-001]'));
    commandPromote(root, 'SPEC-001', { by: 'ema' });
    assert.deepEqual(checkKnowledge(root).errors, []);
    const done = commandBackfill(root, 'test');
    assert.match(done.notes.join('\n'), /baseline: DR-001 \(accepted\)/);

    // Malformed session state is refused with its location, not silently skipped.
    writeFileSync(sessionFile, 'rules:\n  - rule: Something\n    disposition: maybe\n');
    assert.throws(() => commandBackfill(root, 'test'), /rules\[0\] disposition must be pending, approved or rejected, got maybe/);
    writeFileSync(sessionFile, 'rules:\n  - disposition: pending\n');
    assert.throws(() => commandBackfill(root, 'test'), /rules\[0\] has no rule text/);
    writeFileSync(sessionFile, 'notes: []\n');
    assert.throws(() => commandBackfill(root, 'test'), /must have a rules list/);
    assert.throws(() => commandBackfill(root, 'nowhere'), /not in any catalog/);
  });
});

test('backfill: a complete session says so, and approved rules without a spec are flagged', () => {
  withFixture({}, (root) => {
    commandBackfill(root, 'test');
    writeFileSync(join(root, 'knowledge/test/backfill.yaml'), [
      'rules:',
      '  - rule: Rule with a home',
      '    disposition: approved',
      '    spec: SPEC-001',
      '  - rule: Rule without a home',
      '    disposition: approved',
      '',
    ].join('\n'));
    const notes = commandBackfill(root, 'test').notes.join('\n');
    assert.match(notes, /no pending rules — the session is complete/);
    assert.match(notes, /1 approved rule\(s\) name no spec/);
  });
});

test('prompt: new scaffolds from the template and promote sets current — prompts are lifecycle citizens (DR-013)', () => {
  withFixture({}, (root) => {
    commandNew(root, 'prompt', 'test', 'Backfill session protocol', { by: 'agent' });
    const file = only(join(root, 'knowledge/test/prompts'), 'PROMPT-001-');
    assert.equal(front(file).status, 'draft');
    assert.equal(front(file).drafted_by, 'agent');
    const result = commandPromote(root, 'PROMPT-001', { by: 'ema' });
    assert.equal(front(file).status, 'current');
    assert.equal(front(file).approved_by, '[ema]');
    assert.equal(front(file).authors, '[ema]');
    assert.ok(result.changed.some((name) => name.includes('PROMPT-001')));
    assert.deepEqual(checkKnowledge(root).errors, []);
  });
});

test('a command run where the catalog has no domains says the directory may be the wrong one', () => {
  withFixture({ 'knowledge/index.yaml': 'domains: {}\n' }, (root) => {
    assert.throws(() => commandBackfill(root, 'orders'), /has no domains at all — if this repository runs KDE from another directory, run the command there/);
  });
});

test('cli: usage errors are CommandErrors, and flags with several values are collected', () => {
  withFixture({}, (root) => {
    assert.throws(() => run(root, ['promote']), /usage:/);
    assert.throws(() => run(root, ['dance']), /usage:/);
    run(root, ['domain', 'add', 'pay', '--description', 'Payments', '--code-paths', 'src/pay/', 'src/billing/']);
    assert.match(readFileSync(join(root, 'knowledge/index.yaml'), 'utf8'), /code_paths: \[src\/pay\/, src\/billing\/\]/);
    run(root, ['new', 'decision', 'pay', 'Charge', 'on', 'dispatch', '--author', 'ema']);
    assert.ok(existsSync(join(root, 'knowledge/pay/decisions/DR-001-charge-on-dispatch.md')));
  });
});

test('done: closes a task, refuses non-tasks, and names the tracker ticket when there is one', () => {
  withFixture({}, (root) => {
    commandNew(root, 'task', 'test', 'Wire the checkout button', { author: 'ema' });
    const file = only(join(root, 'knowledge/test/tasks'), 'TASK-001-');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^external_ref:.*$/m, 'external_ref: jira:PD-123'));
    const result = commandDone(root, 'TASK-001');
    assert.equal(front(file).status, 'done');
    assert.match(result.notes.join('\n'), /close jira:PD-123 there as well/);
    assert.deepEqual(checkKnowledge(root).errors, []);
    assert.deepEqual(commandDone(root, 'TASK-001').changed, [], 'idempotent');

    commandNew(root, 'task', 'test', 'Anonymous task');
    assert.throws(() => commandDone(root, 'TASK-002'), /done refused:\n- .*no authors/);
    assert.equal(front(only(join(root, 'knowledge/test/tasks'), 'TASK-002-')).status, 'draft', 'rolled back');
    commandDone(root, 'TASK-002', { by: 'ema' });
    assert.equal(front(only(join(root, 'knowledge/test/tasks'), 'TASK-002-')).status, 'done');

    commandNew(root, 'decision', 'test', 'Not a task');
    assert.throws(() => commandDone(root, 'DR-001'), /done closes tasks/);
  });
});

test('accept: runs the acceptance fence and reports per command; promote --to implemented is gated on it', () => {
  withFixture({}, (root) => {
    commandNew(root, 'decision', 'test', 'Anchor');
    commandPromote(root, 'DR-001', { by: 'ema' });
    commandNew(root, 'spec', 'test', 'Checkout behavior', { author: 'ema' });
    const spec = only(join(root, 'knowledge/test/specs'), 'SPEC-001-');
    const withAnchor = readFileSync(spec, 'utf8').replace('depends_on: []', 'depends_on: [DR-001]');

    // The template ships a placeholder command; it must fail loudly, not pass.
    writeFileSync(spec, withAnchor);
    assert.throws(() => commandAccept(root, { id: 'SPEC-001' }), /FAIL {2}npm test -- --grep "<capability>"[\s\S]*accept failed: SPEC-001 failed acceptance/);
    assert.throws(() => commandPromote(root, 'SPEC-001', { by: 'ema', to: 'implemented' }), /promote refused: acceptance checks of SPEC-001 failed/);
    assert.equal(front(spec).status, 'draft');

    writeFileSync(spec, withAnchor.replace(/```acceptance[\s\S]*?```/, '```acceptance\n# comment lines are skipped\ntest -f knowledge/index.yaml\necho checked\n```'));
    const accepted = commandAccept(root, { id: 'SPEC-001' });
    assert.match(accepted.notes.join('\n'), /ok {4}test -f knowledge\/index\.yaml\n {2}ok {4}echo checked/);

    const promoted = commandPromote(root, 'SPEC-001', { by: 'ema', to: 'implemented' });
    assert.equal(front(spec).status, 'implemented');
    assert.match(promoted.notes.join('\n'), /acceptance checks passed/);
    assert.deepEqual(checkKnowledge(root).errors, []);

    writeFileSync(spec, readFileSync(spec, 'utf8').replace(/```acceptance[\s\S]*?```\n/, '').replace('status: implemented', 'status: current'));
    assert.throws(() => commandPromote(root, 'SPEC-001', { by: 'ema', to: 'implemented' }), /has no acceptance block/);
    assert.throws(() => commandPromote(root, 'DR-001', { by: 'ema', to: 'current' }), /--to accepts only implemented/);
    // implemented belongs to specs (DR-016): a decision is accepted until superseded.
    assert.throws(() => commandPromote(root, 'DR-001', { by: 'ema', to: 'implemented' }), /implemented belongs to specs/);
    assert.throws(() => commandAccept(root, {}), /accept needs a <SPEC-ID>/);
  });
});

test('domain add and new follow package.json kde.knowledge when no --catalog is given', () => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-cmd-test-'));
  cpSync(join(repo, 'templates'), join(root, 'templates'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ kde: { knowledge: 'docs/knowledge' } }));
  try {
    const added = commandDomainAdd(root, 'checkout', { description: 'Checkout.' });
    assert.ok(added.changed.includes('docs/knowledge/index.yaml'));
    assert.equal(existsSync(join(root, 'knowledge')), false, 'nothing lands in the default directory');
    assert.match(readFileSync(join(root, 'docs/knowledge/index.yaml'), 'utf8'), /path: docs\/knowledge\/checkout/);

    const created = commandNew(root, 'decision', 'checkout', 'Carts expire', { by: 'human' });
    assert.ok(created.changed.some((file) => file.startsWith('docs/knowledge/checkout/decisions/DR-001-')), created.changed.join(', '));
    assert.deepEqual(checkKnowledge(root).errors, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('kde.json: new takes templates from the configured directory and puts idPrefix on a domain with no ids yet', () => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-cmd-test-'));
  try {
    cpSync(join(repo, 'templates'), join(root, 'kde/templates'), { recursive: true });
    mkdirSync(join(root, 'kde/knowledge/checkout'), { recursive: true });
    writeFileSync(join(root, 'kde.json'), JSON.stringify({ dir: 'kde', idPrefix: 'EV' }));
    writeFileSync(join(root, 'kde/knowledge/index.yaml'), 'domains:\n  checkout:\n    path: kde/knowledge/checkout\n    description: Checkout.\n  legacy:\n    path: kde/knowledge/legacy\n    description: Legacy.\n');
    mkdirSync(join(root, 'kde/knowledge/legacy/decisions'), { recursive: true });
    writeFileSync(join(root, 'kde/knowledge/legacy/decisions/DR-007-old.md'), '---\nid: DR-007\ntitle: Old\nstatus: draft\ncreated: 2026-01-01\nupdated: 2026-01-01\nscope: [legacy]\ntags: [decision]\n---\n\n# DR-007: Old\n');

    const created = commandNew(root, 'decision', 'checkout', 'Carts expire', { by: 'human' });
    assert.ok(created.changed.some((file) => file.startsWith('kde/knowledge/checkout/decisions/EV-DR-001-')), created.changed.join(', '));
    // A domain that already numbers its records keeps its own prefix.
    const legacy = commandNew(root, 'decision', 'legacy', 'Still bare', { by: 'human' });
    assert.ok(legacy.changed.some((file) => file.startsWith('kde/knowledge/legacy/decisions/DR-008-')), legacy.changed.join(', '));
    assert.deepEqual(checkKnowledge(root).errors, []);

    rmSync(join(root, 'kde/templates'), { recursive: true });
    assert.throws(() => commandNew(root, 'decision', 'checkout', 'No templates', { by: 'human' }), /template kde\/templates\/decision-record\.md is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
