import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repo = resolve(import.meta.dirname, '..');
const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version as string;

// Runs install.sh from the local clone against a scratch repository. The yaml
// dependency step runs npm offline so the test never touches the network; the
// installer warns instead of failing when the package is not cached.
function install(cwd: string, ...args: string[]): string {
  return execFileSync('bash', [join(repo, 'install.sh'), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, KDE_SOURCE: repo, npm_config_offline: 'true', npm_config_loglevel: 'silent' },
  });
}

function firstLine(file: string): string {
  return readFileSync(file, 'utf8').split('\n')[0];
}

test('installer stamps framework-owned files with the package.json version and reports skew before upgrading', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    const fresh = install(root, 'shop');
    assert.match(fresh, new RegExp(`Installing Knowledge-Driven Engineering ${version.replace(/\./g, '\\.')} into`));
    assert.match(fresh, /add {3}kde\/tools\/knowledge-check\.mts/);
    assert.doesNotMatch(fresh, /WARN {2}framework-owned/);

    for (const tool of ['knowledge-check', 'knowledge-context', 'drift-gate', 'knowledge-hook']) {
      assert.equal(firstLine(join(root, `kde/tools/${tool}.mts`)), `// kde-version: ${version}`);
    }
    assert.equal(firstLine(join(root, '.github/workflows/kde.yml')), `# kde-version: ${version}`);
    // Markdown framework files close their marker comment, so the marker stays invisible when rendered.
    const protocol = join(root, 'kde/tools/backfill-protocol.md');
    assert.equal(firstLine(protocol), `<!-- kde-version: ${version} -->`);
    assert.match(readFileSync(protocol, 'utf8'), /^# Backfill Protocol$/m);
    assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /read `kde\/tools\/backfill-protocol\.md` and follow it/);

    // Second run: everything up to date, nothing rewritten, no warning.
    const again = install(root);
    assert.match(again, new RegExp(`ok {4}kde/tools/knowledge-check\\.mts \\(kde ${version.replace(/\./g, '\\.')}\\)`));
    assert.doesNotMatch(again, /WARN {2}framework-owned/);

    // Simulate a repository that installed an older release, edited a tool locally,
    // and customised a template.
    const check = join(root, 'kde/tools/knowledge-check.mts');
    writeFileSync(check, readFileSync(check, 'utf8').replace(/^.*\n/, '// kde-version: 0.0.9\n'));
    appendFileSync(join(root, 'kde/tools/drift-gate.mts'), '// local edit\n');
    appendFileSync(join(root, 'kde/templates/rfc.md'), '\n## Team Section\n');

    const stale = install(root);
    assert.match(stale, /skip {2}kde\/tools\/knowledge-check\.mts/);
    assert.match(stale, new RegExp(`WARN {2}framework-owned files differ from kde ${version.replace(/\./g, '\\.')} \\(installed: 0\\.0\\.9\\)`));
    assert.match(stale, /- kde\/tools\/knowledge-check\.mts\n\s+- kde\/tools\/drift-gate\.mts/);
    assert.match(stale, /Re-run with --upgrade/);
    assert.equal(firstLine(check), '// kde-version: 0.0.9', 'a run without --upgrade must not rewrite framework files');

    const upgraded = install(root, '--upgrade');
    assert.match(upgraded, new RegExp(`upgrade kde/tools/knowledge-check\\.mts \\(0\\.0\\.9 -> ${version.replace(/\./g, '\\.')}\\)`));
    assert.match(upgraded, /WARN {2}kde\/tools\/drift-gate\.mts had local edits; overwritten with kde /);
    assert.match(upgraded, /note {2}kde\/templates\/rfc\.md differs from kde .* \(yours; not touched\)/);
    assert.match(upgraded, /skip {2}kde\/templates\/spec\.md/, 'an untouched template is not noted');
    assert.doesNotMatch(upgraded, /WARN {2}framework-owned/);
    assert.equal(firstLine(check), `// kde-version: ${version}`);
    assert.doesNotMatch(readFileSync(join(root, 'kde/tools/drift-gate.mts'), 'utf8'), /local edit/);

    // The closing --> is not part of the version: an old markdown marker upgrades like any tool.
    writeFileSync(protocol, readFileSync(protocol, 'utf8').replace(/^.*\n/, '<!-- kde-version: 0.0.9 -->\n'));
    assert.match(install(root), /- kde\/tools\/backfill-protocol\.md/);
    assert.match(install(root, '--upgrade'), new RegExp(`upgrade kde/tools/backfill-protocol\\.md \\(0\\.0\\.9 -> ${version.replace(/\./g, '\\.')}\\)`));
    assert.match(readFileSync(join(root, 'kde/templates/rfc.md'), 'utf8'), /## Team Section/, '--upgrade must not touch adopter-owned templates');

    // A copy from before markers existed is reported as pre-0.1.0, not as current.
    writeFileSync(check, readFileSync(check, 'utf8').replace(/^.*\n/, ''));
    assert.match(install(root), /\(installed: pre-0\.1\.0\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installer refuses a subdirectory of a repository that already runs KDE, and suggests backfill as a next step', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const fresh = install(root, 'shop');
    assert.match(fresh, /Existing codebase\? Recover the behavior that lives only in code[\s\S]*npm run knowledge -- backfill shop[\s\S]*"backfill the shop domain" — it follows kde\/tools\/backfill-protocol\.md/);
    assert.match(fresh, /Starting fresh\? Seed current truth/);

    const nested = join(root, 'apps', 'api');
    mkdirSync(nested, { recursive: true });
    assert.throws(() => install(nested, '--upgrade'), /already runs Knowledge-Driven Engineering; run the installer from there, not from .*apps\/api/);
    assert.equal(existsSync(join(nested, 'knowledge')), false, 'nothing is written in the subdirectory');
    assert.equal(existsSync(join(nested, 'tools')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installer rejects unknown options', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    assert.throws(() => install(root, '--nope'), /unknown option --nope/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a domain argument on an installed repository creates nothing and points at domain add', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    install(root, 'shop');
    const catalog = readFileSync(join(root, 'kde/knowledge/index.yaml'), 'utf8');

    const again = install(root, 'payments');
    assert.match(again, /WARN {2}KDE is already installed here/);
    assert.match(again, /npm run knowledge -- domain add payments/);
    assert.equal(existsSync(join(root, 'kde/knowledge/payments')), false, 'an uncataloged domain folder must not be created');
    assert.equal(readFileSync(join(root, 'kde/knowledge/index.yaml'), 'utf8'), catalog);

    // Re-running the original command stays quiet: the domain already exists.
    assert.doesNotMatch(install(root, 'shop'), /already installed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the installed kde section carries every hard rule of the framework AGENTS.md, and the CONTEXT.md retrieval step', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    install(root, 'shop');
    // This repository runs the root layout; an install names its own paths (kde/tools/...).
    const installed = readFileSync(join(root, 'AGENTS.md'), 'utf8').replaceAll('kde/tools/', 'tools/');
    const own = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
    const rules = own.split('## Hard Rules')[1].split('\n').filter((line) => line.startsWith('- '));
    assert.ok(rules.length > 0);
    // The tools enforce these rules in adopting repositories too; a rule missing here is lost on --upgrade.
    for (const rule of rules) assert.ok(installed.includes(rule), `install.sh kde section is missing the hard rule: ${rule}`);
    assert.match(installed, /Read the domain `CONTEXT\.md` when present/);
    // The artifact-choice rule (DR-019) is read every session too: the installed section carries it verbatim.
    const choosing = own.split('### Choosing the artifact')[1].split('\n## ')[0].split('\n').filter((line) => line.startsWith('- '));
    assert.equal(choosing.length, 3);
    const section = installed.split('<!-- kde:begin -->')[1].split('<!-- kde:end -->')[0];
    assert.match(section, /#### Choosing the artifact/);
    for (const rule of choosing) assert.ok(section.includes(rule), `install.sh kde section is missing the artifact-choice rule: ${rule}`);
    assert.ok(section.includes('draft an RFC listing the open questions and stop. Do not choose an answer on the human\'s behalf, and do not implement against an assumption.'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the kde section of AGENTS.md is framework-owned: reported when stale, replaced only between the markers on --upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), '# Team rules\n\nUse tabs.\n\n');
    install(root, 'shop');
    const agents = join(root, 'AGENTS.md');
    const fresh = readFileSync(agents, 'utf8');
    assert.match(fresh, /Approval in chat is not promotion/);
    assert.match(install(root), /ok {4}AGENTS\.md KDE section/);

    // An older release's section, with adopter text on both sides of it.
    const stale = fresh.replace(/<!-- kde:begin -->[\s\S]*<!-- kde:end -->/, '<!-- kde:begin -->\n## Knowledge-Driven Engineering\n\nOld rules.\n<!-- kde:end -->') + '\n## After\n\nKeep me.\n';
    writeFileSync(agents, stale);
    const plain = install(root);
    assert.match(plain, /WARN {2}framework-owned files differ/);
    assert.match(plain, /- AGENTS\.md:KDE-section/);
    assert.equal(readFileSync(agents, 'utf8'), stale, 'a run without --upgrade must not rewrite the section');

    assert.match(install(root, '--upgrade'), /upgrade AGENTS\.md KDE section/);
    assert.equal(readFileSync(agents, 'utf8'), fresh + '\n## After\n\nKeep me.\n', 'only the text between the markers changes');

    // A damaged section is left alone rather than guessed at.
    writeFileSync(agents, stale.replace('<!-- kde:end -->', ''));
    assert.match(install(root, '--upgrade'), /kde:begin marker without kde:end; section left alone/);
    assert.match(readFileSync(agents, 'utf8'), /Keep me\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the installer downloads the release that matches its own version unless KDE_VERSION says otherwise', () => {
  const script = readFileSync(join(repo, 'install.sh'), 'utf8');
  const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version as string;
  // The curl one-liner in the docs names the tag; a release bumps both together.
  assert.match(script, new RegExp(`^DEFAULT_REF="v${version.replace(/\./g, '\\.')}"$`, 'm'));
  assert.match(script, /^REF="\$\{KDE_VERSION:-\$\{KDE_REF:-\$DEFAULT_REF\}\}"$/m);
  for (const doc of ['README.md', 'ADOPTING.md']) {
    const text = readFileSync(join(repo, doc), 'utf8');
    assert.doesNotMatch(text, /knowledge-driven-engineering\/main\/install\.sh/, `${doc} still installs from main`);
    assert.match(text, new RegExp(`knowledge-driven-engineering/v${version.replace(/\./g, '\\.')}/install\\.sh`), `${doc} does not install from v${version}`);
  }
});

test('KDE_KNOWLEDGE_DIR relocates the knowledge tree and is remembered in kde.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    const out = execFileSync('bash', [join(repo, 'install.sh'), 'shop'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, KDE_SOURCE: repo, KDE_KNOWLEDGE_DIR: 'docs/knowledge/', npm_config_offline: 'true', npm_config_loglevel: 'silent' },
    });
    assert.match(out, /add {3}kde\.json \(dir=kde, knowledge=docs\/knowledge,/);
    assert.equal(existsSync(join(root, 'kde/knowledge')), false, 'the default directory is not created');
    assert.equal(JSON.parse(readFileSync(join(root, 'kde.json'), 'utf8')).knowledge, 'docs/knowledge');
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).kde, undefined, 'kde.json holds the paths, not package.json');
    assert.match(readFileSync(join(root, 'docs/knowledge/index.yaml'), 'utf8'), /path: docs\/knowledge\/shop/);
    assert.ok(existsSync(join(root, 'docs/knowledge/shop/decisions/index.yaml')));
    assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /lives under `docs\/knowledge\/`/);
    assert.match(readFileSync(join(root, 'docs/knowledge/shop/README.md'), 'utf8'), /Read `docs\/knowledge\/index\.yaml`/);

    // A later run without the variable reads the location back from kde.json.
    const again = install(root);
    assert.match(again, /skip {2}docs\/knowledge\/index\.yaml/);
    assert.equal(existsSync(join(root, 'kde/knowledge')), false);

    // A conflicting variable on an installed repository is refused, not applied.
    const moved = execFileSync('bash', [join(repo, 'install.sh')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, KDE_SOURCE: repo, KDE_KNOWLEDGE_DIR: 'elsewhere', npm_config_offline: 'true', npm_config_loglevel: 'silent' },
    });
    assert.match(moved, /WARN {2}kde\.json places knowledge under docs\/knowledge\//);
    assert.equal(existsSync(join(root, 'elsewhere')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('KDE_KNOWLEDGE_DIR rejects dot-directories, which the validator never scans', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    assert.throws(
      () => execFileSync('bash', [join(repo, 'install.sh'), 'shop'], {
        cwd: root,
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, KDE_SOURCE: repo, KDE_KNOWLEDGE_DIR: '.agents/knowledge', npm_config_offline: 'true', npm_config_loglevel: 'silent' },
      }),
      /KDE_KNOWLEDGE_DIR must be a relative directory/,
    );
    assert.equal(existsSync(join(root, '.agents')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// KDE-RFC-021: one framework directory, configured in kde.json.

function installWith(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync('bash', [join(repo, 'install.sh'), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, KDE_SOURCE: repo, npm_config_offline: 'true', npm_config_loglevel: 'silent', ...env },
  });
}

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
// The hook command as it appears inside settings.json (JSON-escaped quotes).
const HOOK = (tools: string) => `node --experimental-strip-types \\"\${CLAUDE_PROJECT_DIR:-.}/${tools}/knowledge-hook.mts\\"`;

// What a repository installed before kde.json looks like: everything at the root.
function toRootLayout(root: string): void {
  for (const dir of ['knowledge', 'tools', 'templates']) renameSync(join(root, 'kde', dir), join(root, dir));
  rmSync(join(root, 'kde'), { recursive: true });
  rmSync(join(root, 'kde.json'));
  const catalog = join(root, 'knowledge/index.yaml');
  writeFileSync(catalog, readFileSync(catalog, 'utf8').replaceAll('kde/knowledge/', 'knowledge/'));
  const pkg = readJson(join(root, 'package.json'));
  for (const name of Object.keys(pkg.scripts)) pkg.scripts[name] = pkg.scripts[name].replace('kde/tools/', 'tools/');
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
  for (const file of ['.github/workflows/kde.yml', '.claude/settings.json', 'AGENTS.md']) {
    writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8').replaceAll('kde/tools/', 'tools/'));
  }
}

test('a fresh install puts everything under kde/ and writes kde.json with a prefix from the project name', () => {
  const parent = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  const root = join(parent, 'entre-versiculos');
  mkdirSync(root);
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'], { cwd: root });
    const out = install(root, 'shop');
    assert.match(out, /add {3}kde\.json \(dir=kde, idPrefix=EV, baseBranch=trunk\)/);
    assert.deepEqual(readJson(join(root, 'kde.json')), { dir: 'kde', idPrefix: 'EV', baseBranch: 'trunk' });
    for (const path of ['kde/knowledge/index.yaml', 'kde/knowledge/shop/decisions/index.yaml', 'kde/tools/knowledge-check.mts', 'kde/templates/rfc.md']) {
      assert.ok(existsSync(join(root, path)), `${path} exists`);
    }
    for (const path of ['knowledge', 'tools', 'templates']) assert.equal(existsSync(join(root, path)), false, `${path}/ is not at the root`);
    assert.match(readFileSync(join(root, 'kde/knowledge/index.yaml'), 'utf8'), /path: kde\/knowledge\/shop/);
    assert.equal(readJson(join(root, 'package.json')).scripts['knowledge:check'], 'node --experimental-strip-types kde/tools/knowledge-check.mts');
    assert.match(readFileSync(join(root, '.github/workflows/kde.yml'), 'utf8'), /strip-types kde\/tools\/drift-gate\.mts/);
    assert.doesNotMatch(readFileSync(join(root, '.github/workflows/kde.yml'), 'utf8'), /strip-types tools\//);
    assert.ok(readFileSync(join(root, '.claude/settings.json'), 'utf8').includes(HOOK('kde/tools')));
    assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /lives under `kde\/knowledge\/`[\s\S]*read `kde\/tools\/backfill-protocol\.md`/);

    // kde.json is adopter-owned: edits survive every later run.
    writeFileSync(join(root, 'kde.json'), JSON.stringify({ dir: 'kde', idPrefix: 'XV', baseBranch: 'trunk' }));
    install(root, '--upgrade');
    assert.equal(readJson(join(root, 'kde.json')).idPrefix, 'XV');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('idPrefix comes from the package name when there is one, and baseBranch falls back to main', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@acme/marketplace' }));
    install(root, 'shop');
    assert.deepEqual(readJson(join(root, 'kde.json')), { dir: 'kde', idPrefix: 'MAR', baseBranch: 'main' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('KDE_DIR chooses the base directory on a fresh install', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    installWith(root, { KDE_DIR: 'docs/kde/' }, 'shop');
    assert.equal(readJson(join(root, 'kde.json')).dir, 'docs/kde');
    assert.ok(existsSync(join(root, 'docs/kde/tools/knowledge.mts')));
    assert.ok(existsSync(join(root, 'docs/kde/knowledge/shop/README.md')));
    assert.throws(() => installWith(mkdtempSync(join(tmpdir(), 'kde-install-test-')), { KDE_DIR: '.kde' }, 'shop'), /KDE_DIR must be a relative directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a repository on the root layout keeps it: no kde.json, nothing moved, tools refreshed in place', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    install(root, 'shop');
    toRootLayout(root);
    const check = join(root, 'tools/knowledge-check.mts');
    writeFileSync(check, readFileSync(check, 'utf8').replace(/^.*\n/, '// kde-version: 0.0.9\n'));

    const out = install(root, '--upgrade');
    assert.match(out, /upgrade tools\/knowledge-check\.mts \(0\.0\.9 -> /);
    assert.match(out, /skip {2}knowledge\/index\.yaml/);
    assert.equal(existsSync(join(root, 'kde.json')), false, 'kde.json is only written on a fresh install');
    assert.equal(existsSync(join(root, 'kde')), false, 'nothing moves');
    assert.equal(readJson(join(root, 'package.json')).scripts.knowledge, 'node --experimental-strip-types tools/knowledge.mts');
    assert.ok(readFileSync(join(root, '.claude/settings.json'), 'utf8').includes(HOOK('tools')));
    assert.doesNotMatch(install(root), /WARN {2}framework-owned/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('moving a root-layout repository into kde/ takes git mv, kde.json and one --upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    install(root, 'shop');
    toRootLayout(root);

    // The documented move.
    mkdirSync(join(root, 'kde'));
    for (const dir of ['knowledge', 'tools', 'templates']) renameSync(join(root, dir), join(root, 'kde', dir));
    const catalog = join(root, 'kde/knowledge/index.yaml');
    writeFileSync(catalog, readFileSync(catalog, 'utf8').replaceAll('knowledge/', 'kde/knowledge/'));
    writeFileSync(join(root, 'kde.json'), JSON.stringify({ dir: 'kde' }));

    // Without --upgrade the callers that still name tools/ are reported, not rewritten.
    const plain = install(root);
    assert.match(plain, /- \.github\/workflows\/kde\.yml/);
    assert.match(plain, /- \.claude\/settings\.json:KDE-hooks/);
    assert.match(plain, /- AGENTS\.md:KDE-section/);

    install(root, '--upgrade');
    const settings = readFileSync(join(root, '.claude/settings.json'), 'utf8');
    assert.equal(settings.match(/knowledge-hook\.mts/g)?.length, 2, 'one PostToolUse and one Stop entry, the old ones replaced');
    assert.ok(settings.includes(HOOK('kde/tools')));
    assert.doesNotMatch(readFileSync(join(root, '.github/workflows/kde.yml'), 'utf8'), /strip-types tools\//);
    assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /read `kde\/tools\/backfill-protocol\.md`/);
    assert.equal(readJson(join(root, 'package.json')).scripts['knowledge:check'], 'node --experimental-strip-types kde/tools/knowledge-check.mts');
    assert.doesNotMatch(install(root), /WARN {2}framework-owned/);
    // The installer's own yaml install may fail offline; borrow this repository's.
    if (!existsSync(join(root, 'node_modules/yaml'))) symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
    execFileSync('node', ['--experimental-strip-types', 'kde/tools/knowledge-check.mts'], { cwd: root, stdio: 'pipe' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the installed hook finds the repository through CLAUDE_PROJECT_DIR when the session sits in a subdirectory', () => {
  const root = mkdtempSync(join(tmpdir(), 'kde-install-test-'));
  try {
    install(root, 'shop');
    if (!existsSync(join(root, 'node_modules/yaml'))) symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
    const broken = join(root, 'kde/knowledge/shop/decisions/DR-001-broken.md');
    writeFileSync(broken, '---\nid: DR-001\n---\n\n# Broken\n');
    const command = readJson(join(root, '.claude/settings.json')).hooks.PostToolUse[0].hooks[0].command as string;
    const elsewhere = join(root, 'kde', 'knowledge');
    const run = (env: Record<string, string>) => {
      try {
        execFileSync('bash', ['-c', command], {
          cwd: elsewhere,
          input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_input: { file_path: broken } }),
          env: { ...process.env, ...env },
          stdio: 'pipe',
        });
        return 0;
      } catch (error) {
        return (error as { status: number }).status;
      }
    };
    // Run from a subdirectory, as Claude Code does after the session cd's into one:
    // the hook resolves itself and the catalog through CLAUDE_PROJECT_DIR and blocks the invalid edit.
    assert.equal(run({ CLAUDE_PROJECT_DIR: root }), 2);
    // Without the variable the relative fallback cannot find the hook; node fails, it does not block silently as valid.
    assert.notEqual(run({ CLAUDE_PROJECT_DIR: '' }), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
