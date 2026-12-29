'use strict';
// End-to-end tests of cc-release-chain, with stand-ins for the build, the editor and Claude.

const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createSandbox } = require('./helpers');
const { commitBuild, branchBuilds } = require('../bin/lib/github');
const { withVersion, compareDepVersions, setProp, depKey, changedProps, bumpMessage } = require('../bin/lib/props');

const HEADER = "As always, don't forget to backup your world before updating!\n\n";
const props = (mc, mod) => `mod_version=${mod}\nminecraft_version=${mc}\n`;

const TOOLS = {
  // Logs where it ran and with which GRADLE_OPTS; fails in the dir named by CC_TEST_BUILD_FAIL.
  build: '#!/bin/sh\necho "build $(basename "$(dirname "$PWD")") GRADLE_OPTS=[$GRADLE_OPTS]" >> "$CC_TEST_LOG"\n'
    + 'if [ "$(basename "$(dirname "$PWD")")" = "$CC_TEST_BUILD_FAIL" ]; then echo "compile error"; exit 1; fi\n',
  // Logs the prompt (last argument); edits a file when CC_TEST_REVIEW_EDIT is set.
  review: '#!/bin/sh\nfor last; do :; done\necho "review $(basename "$(dirname "$PWD")"): $last" >> "$CC_TEST_LOG"\n'
    + 'if [ -n "$CC_TEST_REVIEW_EDIT" ]; then echo fixed >> src/main/java/A.java; fi\necho "Verdict: fine"\n',
  // Resolves conflicts by taking the incoming side, then commits the merge.
  upmerge: '#!/bin/sh\necho "upmerge-claude $(basename "$(dirname "$PWD")")" >> "$CC_TEST_LOG"\n'
    + 'git diff --name-only --diff-filter=U | xargs git checkout --theirs --\ngit add -A\ngit commit -q --no-edit\n',
  fix: '#!/bin/sh\necho "fix-claude" >> "$CC_TEST_LOG"\n',
  // Appends CC_TEST_EDITOR_APPEND to the file, like a person editing the draft.
  editor: '#!/bin/sh\necho "edit $1" >> "$CC_TEST_LOG"\n'
    + 'if [ -n "$CC_TEST_EDITOR_APPEND" ]; then printf "%s\\n" "$CC_TEST_EDITOR_APPEND" >> "$1"; fi\n',
};

let sb;
afterEach(() => sb && sb.cleanup());

// ModA on 1.20 and 1.21 (both released), with an unreleased fix on 1.20.
// `conflict`: 1.21 changed the same line. `withNew`: a 26 version without releases yet.
// `skip21`: ModA goes from 1.20 straight to a released 26, with no 1.21 branch or checkout.
function setup({ conflict = false, withNew = false, releases = true, skip21 = false } = {}) {
  sb = createSandbox('cc-release-chain-test-');
  const w = sb.newMod('ModA');
  sb.git(w, 'checkout', '-q', '-b', 'master-1.20-lts');
  sb.commit(w, 'Initial', {
    'gradle.properties': props('1.20.1', '1.0.0'),
    'secrets.properties_template': '',
    '.gitattributes': 'gradle.properties merge=ours\nCHANGELOG.md merge=ours\n',
    'src/main/java/A.java': 'a\n',
    'resources/changelog/1.20.1-1.0.0.txt': `${HEADER}Initial 1.20.1 release\n`,
  });
  if (releases) sb.git(w, 'tag', '1.20.1-1.0.0');
  const branches = ['master-1.20-lts'];
  if (skip21) {
    sb.git(w, 'checkout', '-q', '-b', 'master-26');
    sb.commit(w, 'Port to 26', {
      'gradle.properties': props('26.3', '3.0.0'),
      'resources/changelog/26.3-3.0.0.txt': `${HEADER}Initial 26.3 release\n`,
    });
    sb.git(w, 'tag', '26.3-3.0.0');
    branches.push('master-26');
  } else {
    sb.git(w, 'checkout', '-q', '-b', 'master-1.21-lts');
    sb.commit(w, 'Port to 1.21', {
      'gradle.properties': props('1.21.1', '2.0.0'),
      'resources/changelog/1.21.1-2.0.0.txt': `${HEADER}Initial 1.21.1 release\n`,
    });
    if (releases) sb.git(w, 'tag', '1.21.1-2.0.0');
    if (conflict) sb.commit(w, 'Change A on 1.21', { 'src/main/java/A.java': 'a-1.21\n' });
    branches.push('master-1.21-lts');
  }
  if (withNew) {
    sb.git(w, 'checkout', '-q', '-b', 'master-26');
    sb.commit(w, 'Port to 26', { 'gradle.properties': props('26.3', '3.0.0') });
    branches.push('master-26');
  }
  sb.git(w, 'checkout', '-q', 'master-1.20-lts');
  sb.commit(w, 'Fix crash', { 'src/main/java/A.java': 'a-fixed\n' });
  sb.git(w, 'push', '-q', '--tags', 'origin', ...branches);

  const versions = [
    { dir: sb.path('mc20-lts'), branch: 'master-1.20-lts', gradleOpts: { 'org.gradle.java.home': '/jdk17' } },
    { dir: sb.path('mc21-lts'), branch: 'master-1.21-lts' },
  ];
  sb.checkout('mc20-lts', 'ModA', 'master-1.20-lts');
  if (!skip21) sb.checkout('mc21-lts', 'ModA', 'master-1.21-lts');
  sb.write(sb.path('mc21-lts', '.upmerge-src-branch'), 'master-1.20-lts\n');
  if (skip21) {
    versions.push({ dir: sb.path('mc26'), branch: 'master-26' });
    sb.checkout('mc26', 'ModA', 'master-26');
    sb.write(sb.path('mc26', '.upmerge-src-branch'), 'master-1.21-lts\n');
  }
  if (withNew) {
    versions.push({ dir: sb.path('mc26'), branch: 'master-26' });
    sb.checkout('mc26', 'ModA', 'master-26');
    sb.write(sb.path('mc26', '.upmerge-src-branch'), 'master-1.21-lts\n');
  }

  const tool = name => {
    const file = sb.path('tools', name);
    sb.write(file, TOOLS[name]);
    fs.chmodSync(file, 0o755);
    return file;
  };
  sb.write(sb.path('cc-helpers.json'), JSON.stringify({
    versions,
    build: [tool('build')],
    editor: tool('editor'),
    notify: false,
    maxParallelBuilds: 1,
    claude: { review: [tool('review')], upmerge: [tool('upmerge')], fix: [tool('fix')] },
  }));
}

function chain(args, input, env = {}) {
  return sb.run('cc-release-chain', args, {
    input,
    env: {
      CC_HELPERS_CONFIG: sb.path('cc-helpers.json'),
      CC_HELPERS_STATE_DIR: sb.path('state'),
      CC_TEST_LOG: sb.path('log.txt'),
      GRADLE_OPTS: '',
      ...env,
    },
  });
}

const log = () => (fs.existsSync(sb.path('log.txt')) ? sb.read(sb.path('log.txt')) : '');
const originTags = () => sb.git(sb.path('origin', 'ModA.git'), 'tag', '-l').split('\n').filter(Boolean).sort();
const originHead = branch => sb.git(sb.path('origin', 'ModA.git'), 'rev-parse', branch).trim();
const localHead = dir => sb.git(sb.path(dir, 'ModA'), 'rev-parse', 'HEAD').trim();
const changelog = (dir, name) => sb.read(sb.path(dir, 'ModA', 'resources', 'changelog', `${name}.txt`));

test('releases a fix on 1.20 and 1.21, and pushes the upmerge to a version without releases', () => {
  setup({ withNew: true });
  // Start, bump 1.20 (default), bump 1.21 (default), push the 26 upmerge.
  const r = chain(['moda'], 'y\n\n\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);

  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.20.1-1.0.1', '1.21.1-2.0.0', '1.21.1-2.0.1']);
  assert.strictEqual(originHead('master-1.20-lts'), localHead('mc20-lts'));
  assert.strictEqual(originHead('master-1.21-lts'), localHead('mc21-lts'));
  assert.strictEqual(originHead('master-26'), localHead('mc26'));
  assert.strictEqual(changelog('mc20-lts', '1.20.1-1.0.1'), `${HEADER}Fixes:\n* Fix crash\n`);
  // Carried over from the 1.20 release that the chain just made.
  assert.strictEqual(changelog('mc21-lts', '1.21.1-2.0.1'), `${HEADER}Fixes:\n* Fix crash\n`);

  const lines = log().split('\n');
  assert.ok(lines.includes('build mc20-lts GRADLE_OPTS=["-Dorg.gradle.java.home=/jdk17"]'), log());
  assert.ok(lines.includes('build mc21-lts GRADLE_OPTS=[]'), log());
  assert.match(log(), /^review mc21-lts: Was the upmerge in last commit correct\? If not, fix it, but don't git commit it yet\./m);
  assert.match(log(), /^review mc26: /m);
  assert.ok(!log().includes('review mc20-lts'), 'no review without an upmerge');

  assert.match(r.out, /Suggested: patch \(no Additions\)\./);
  assert.ok(!r.out.includes('About to release'), 'no final confirmation without --confirm');
  assert.match(r.out, /1\.20-lts {2}released 1\.20\.1-1\.0\.1 \(patch\), build ok\n/);
  assert.match(r.out, /1\.21-lts {2}released 1\.21\.1-2\.0\.1 \(patch\), build ok, review: no changes\n/);
  assert.match(r.out, /26 {8}upmerge pushed \(there is no 26\.3 release yet\), build ok, review: no changes\n/);
  assert.ok(!fs.existsSync(sb.path('state', 'locks', 'ModA')), 'lock released');
  assert.ok(!fs.existsSync(sb.path('mc21-lts', 'ModA', '.git', 'cc-release-chain', 'state.json')), 'state cleared');
});

test('hands conflicts to Claude, and a failing build can be skipped', () => {
  setup({ conflict: true });
  // Start, bump 1.20, skip the failing 1.21 build, bump 1.21.
  const r = chain(['ModA'], 'y\n\ns\n\n', { CC_TEST_BUILD_FAIL: 'mc21-lts' });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(log(), /^upmerge-claude mc21-lts$/m);
  assert.ok(!log().includes('review mc21-lts'), 'no review after a conflicted upmerge');
  assert.match(r.out, /compile error\n[\s\S]*Build failed after/);
  assert.match(r.out, /1\.21-lts {2}released 1\.21\.1-2\.0\.1 \(patch\), build skipped\n/);
  assert.strictEqual(sb.read(sb.path('mc21-lts', 'ModA', 'src', 'main', 'java', 'A.java')), 'a-fixed\n');
  assert.ok(originTags().includes('1.21.1-2.0.1'));
});

test('commits the fixes of the Claude review, then builds again', () => {
  setup();
  // Start, bump 1.20, commit the review fix with the default message, bump 1.21.
  const r = chain(['ModA'], 'y\n\ny\n\n\n', { CC_TEST_REVIEW_EDIT: '1' });
  assert.strictEqual(r.code, 0, r.out + r.err);
  const repo = sb.path('mc21-lts', 'ModA');
  assert.match(sb.git(repo, 'log', '--format=%s', '-3'), /^Bump mod version\nFix upmerge from master-1\.20-lts\nMerge /);
  assert.strictEqual(log().split('\n').filter(l => l.startsWith('build mc21-lts')).length, 2);
  assert.match(r.out, /review: fixed/);
});

test('can be stopped and continued, keeping the edited changelog draft', () => {
  setup();
  // Stop at the 1.20 bump prompt (input ends there).
  let r = chain(['ModA'], 'y\n', { CC_TEST_EDITOR_APPEND: '* Fix another thing' });
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /Run cc-release-chain ModA again to continue where it stopped\./);
  assert.ok(!fs.existsSync(sb.path('state', 'locks', 'ModA')), 'lock released');
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.21.1-2.0.0']);

  // Continue: start, use the saved draft, bump 1.20, bump 1.21.
  r = chain(['ModA'], 'y\nu\n\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /continuing an earlier run/);
  assert.strictEqual(changelog('mc20-lts', '1.20.1-1.0.1'), `${HEADER}Fixes:\n* Fix crash\n* Fix another thing\n`);
  assert.ok(originTags().includes('1.21.1-2.0.1'));
  // The 1.20 build already passed in the first run.
  assert.strictEqual(log().split('\n').filter(l => l.startsWith('build mc20-lts')).length, 1);
});

test('starts at the given version', () => {
  setup();
  // Start at 1.21: upmerges the unreleased 1.20 fix, releases only 1.21.
  const r = chain(['ModA', '1.21-lts'], 'y\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.21.1-2.0.0', '1.21.1-2.0.1']);
  assert.ok(!log().includes('mc20-lts'));
  assert.strictEqual(changelog('mc21-lts', '1.21.1-2.0.1'), `${HEADER}Fixes:\n* Fix crash\n`);
});

test('upmerges past a version that the mod skips, as origin has no branch for it', () => {
  setup({ skip21: true });
  // Start, bump 1.20, bump 26.
  const r = chain(['ModA'], 'y\n\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /\n {2}26 {8}last release 26\.3-3\.0\.0, 1 to upmerge, upmerged from 1\.20-lts as ModA skips 1\.21-lts\n/);
  assert.match(r.out, /Upmerging origin\/master-1\.20-lts into master-26\.\.\./);
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.20.1-1.0.1', '26.3-3.0.0', '26.3-3.0.1']);
  assert.strictEqual(originHead('master-26'), localHead('mc26'));
  // Carried over from the 1.20 release that the chain just made.
  assert.strictEqual(changelog('mc26', '26.3-3.0.1'), `${HEADER}Fixes:\n* Fix crash\n`);
  assert.match(log(), /^review mc26: /m);
  assert.match(r.out, /26 {8}released 26\.3-3\.0\.1 \(patch\), build ok, review: no changes\n/);
});

test('rehearses past a version that the mod skips', () => {
  setup({ skip21: true });
  const r = chain(['--rehearse', 'ModA'], 'y\n\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /upmerged from 1\.20-lts as ModA skips 1\.21-lts/);
  assert.match(r.out, /tag 26\.3-3\.0\.1, changelog:\n[\s\S]*? {6}\| \* Fix crash\n/);
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '26.3-3.0.0']);
});

test('refuses to upmerge past a missing checkout of a branch that origin has', () => {
  setup({ withNew: true });
  fs.rmSync(sb.path('mc21-lts', 'ModA'), { recursive: true, force: true });
  const r = chain(['ModA'], 'y\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /ModA has no checkout for 1\.21-lts, between 1\.20-lts and 26, but origin has master-1\.21-lts\.\n/);
  assert.ok(r.err.includes(`Clone it into ${sb.path('mc21-lts', 'ModA')} first.`), r.err);
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.21.1-2.0.0']);
});

test('cc-upmerge takes the version below one that origin has no branch for', () => {
  setup({ skip21: true });
  const mc26 = sb.path('mc26', 'ModA');
  const env = { CC_HELPERS_CONFIG: sb.path('cc-helpers.json') };
  let r = sb.run('cc-upmerge', [], { cwd: mc26 });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /origin has no master-1\.21-lts, and without the config it can't tell which branch is below it/);

  r = sb.run('cc-upmerge', [], { cwd: mc26, env });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /origin has no master-1\.21-lts, so this mod skips it: upmerging from master-1\.20-lts\./);
  assert.match(sb.git(mc26, 'log', '--format=%s', '-2'), /^Merge remote-tracking branch 'origin\/master-1\.20-lts' into master-26\nFix crash\n/);

  // The draft carries entries over from the same branch.
  r = sb.run('cc-changelog-draft', [], { cwd: mc26, env });
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Fixes:\n# from master-1\.20-lts, not released there yet\n\* Fix crash\n/);
});

test('cc-upmerge upmerges from the given branch', () => {
  setup({ skip21: true });
  const mc26 = sb.path('mc26', 'ModA');
  const r = sb.run('cc-upmerge', ['master-1.20-lts'], { cwd: mc26 });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(sb.git(mc26, 'log', '--format=%s', '-1'), /^Merge remote-tracking branch 'origin\/master-1\.20-lts' into master-26\n/);
});

test('makes the upmerge commit without opening an editor', () => {
  setup();
  const gitEditor = sb.path('tools', 'git-editor');
  sb.write(gitEditor, '#!/bin/sh\necho "git-editor $1" >> "$CC_TEST_LOG"\nexit 1\n');
  fs.chmodSync(gitEditor, 0o755);
  // GIT_MERGE_AUTOEDIT=yes makes git open the editor, as it does in a terminal.
  const r = chain(['ModA', '1.21-lts'], 'y\n\n', { GIT_MERGE_AUTOEDIT: 'yes', GIT_EDITOR: gitEditor });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.ok(!log().includes('git-editor'), log());
  assert.match(sb.git(sb.path('mc21-lts', 'ModA'), 'log', '--format=%s', '-2'), /\nMerge remote-tracking branch 'origin\/master-1\.20-lts' into master-1\.21-lts\n$/);
});

test('asks before pushing with --confirm, and continues after a no', () => {
  setup();
  // Start, bump 1.20, then say no at the final confirmation.
  let r = chain(['--confirm', 'ModA'], 'y\n\nn\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /About to release ModA 1\.20-lts:\n {2}tag: {7}1\.20\.1-1\.0\.1 \(patch\)\n/);
  assert.match(r.out, /branch: {4}master-1\.20-lts: only the release commit that cc-release makes\n/);
  assert.match(r.out, /build: {5}ok\n/);
  assert.match(r.out, /changelog:\n {4}\| As always, don't forget to backup your world before updating!\n {4}\| \n {4}\| Fixes:\n {4}\| \* Fix crash\n/);
  assert.match(r.out, /Push this release\? \[y\]es \/ \[n\]o \(default: n\)/);
  assert.match(r.out, /Stopped before pushing 1\.20\.1-1\.0\.1\./);
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.21.1-2.0.0']);

  // Continue: start, confirm 1.20, bump 1.21, confirm 1.21.
  r = chain(['--confirm', 'ModA'], 'y\ny\n\ny\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /Continuing with the bump to 1\.0\.1 from an earlier run\./);
  assert.match(r.out, /About to release ModA 1\.21-lts:\n.*\n {2}branch: {4}master-1\.21-lts: 3 commits, plus the release commit that cc-release makes\n {13}[0-9a-f]+ Merge [\s\S]*Fix crash/);
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.20.1-1.0.1', '1.21.1-2.0.0', '1.21.1-2.0.1']);
});

test('rehearses everything on copies, without touching the origin or the checkouts', () => {
  setup({ withNew: true });
  const realOrigin = sb.path('origin', 'ModA.git');
  const refs = () => sb.git(realOrigin, 'for-each-ref', '--format=%(refname) %(objectname)');
  const before = refs();
  const heads = ['mc20-lts', 'mc21-lts', 'mc26'].map(localHead);
  // An ignored local file, like secrets.properties, is copied along.
  const real20 = sb.path('mc20-lts', 'ModA');
  sb.write(path.join(real20, '.git', 'info', 'exclude'), 'secrets.properties\n');
  sb.write(path.join(real20, 'secrets.properties'), 'secret=1\n');

  // Start, bump 1.20, bump 1.21, push the 26 upmerge (all to the stand-in origin).
  const r = chain(['--rehearse', 'ModA'], 'y\n\n\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /Release chain for ModA \(rehearsal\):/);

  assert.strictEqual(refs(), before, 'real origin unchanged');
  assert.deepStrictEqual(['mc20-lts', 'mc21-lts', 'mc26'].map(localHead), heads, 'real checkouts unchanged');
  for (const dir of ['mc20-lts', 'mc21-lts', 'mc26']) {
    assert.ok(!fs.existsSync(sb.path(dir, 'ModA', '.git', 'cc-release-chain')), `no chain state in ${dir}`);
  }

  assert.match(r.out, /Rehearsal results \(nothing was pushed to the real origin\):/);
  assert.match(r.out, /master-1\.20-lts: would push 1 commit\n {6}[0-9a-f]+ Bump mod version\n/);
  assert.match(r.out, /master-26: would push \d+ commits/);
  assert.match(r.out, /tag 1\.20\.1-1\.0\.1, changelog:\n[\s\S]*? {6}\| \* Fix crash\n/);
  assert.match(r.out, /tag 1\.21\.1-2\.0\.1, changelog:/);

  const rehearsals = fs.readdirSync(sb.path('state', 'rehearsals'));
  assert.strictEqual(rehearsals.length, 1);
  const root = sb.path('state', 'rehearsals', rehearsals[0]);
  assert.ok(r.out.includes(`Rehearsal copies: ${root}`));
  assert.strictEqual(sb.read(path.join(root, 'mc20-lts', 'ModA', 'secrets.properties')), 'secret=1\n');
  assert.ok(fs.existsSync(path.join(root, 'mc20-lts', 'ModA', '.git', 'cc-release-chain', 'build.log')), 'built in the copy');
  const standIn = sb.git(path.join(root, 'origin', 'ModA.git'), 'tag', '-l').split('\n').filter(Boolean).sort();
  assert.deepStrictEqual(standIn, ['1.20.1-1.0.0', '1.20.1-1.0.1', '1.21.1-2.0.0', '1.21.1-2.0.1']);
});

test('sets up submodules in rehearsal copies, from the checkouts', () => {
  setup();
  // An API submodule, like CommonCapabilitiesAPI in several mods.
  const api = sb.newMod('Api');
  sb.commit(api, 'API', { 'Api.java': 'api\n' });
  sb.git(api, 'push', '-q', 'origin', 'main');
  const w = sb.path('work', 'ModA');
  sb.git(w, 'checkout', '-q', 'master-1.20-lts');
  sb.git(w, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sb.path('origin', 'Api.git'), 'src/api');
  sb.commit(w, 'Add API submodule');
  sb.git(w, 'push', '-q', 'origin', 'master-1.20-lts');
  const real = sb.path('mc20-lts', 'ModA');
  sb.git(real, 'pull', '-q', '--ff-only');
  sb.git(real, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
  // Without the API origin, only the checkout's submodule can provide it.
  fs.rmSync(sb.path('origin', 'Api.git'), { recursive: true });

  const r = chain(['--rehearse', 'ModA', '1.20-lts'], 'n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.ok(!r.out.includes('could not be set up'), r.out);
  const root = sb.path('state', 'rehearsals');
  assert.deepStrictEqual(fs.readdirSync(root), [], 'declined, so removed again');

  // Keep the copies this time, by stopping at the bump prompt.
  const kept = chain(['--rehearse', 'ModA', '1.20-lts'], 'y\n');
  assert.strictEqual(kept.code, 1);
  const [dir] = fs.readdirSync(root);
  assert.strictEqual(sb.read(path.join(root, dir, 'mc20-lts', 'ModA', 'src', 'api', 'Api.java')), 'api\n');
});

test('refuses to rehearse when a release tag differs from origin', () => {
  setup();
  const w = sb.path('work', 'ModA');
  sb.git(w, 'tag', '-f', '1.20.1-1.0.0', 'master-1.20-lts');
  sb.git(w, 'push', '-q', '-f', 'origin', 'refs/tags/1.20.1-1.0.0');
  const r = chain(['--rehearse', 'ModA'], 'y\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /mc20-lts\/ModA: tag 1\.20\.1-1\.0\.0 differs from origin \(to use the ones from origin: git fetch --tags --force origin\)/);
  assert.match(r.err, /as a real chain would refuse to start too/);
  assert.deepStrictEqual(fs.readdirSync(sb.path('state', 'rehearsals')), []);
});

test('removes a rehearsal that ends before doing anything', () => {
  setup();
  const rehearsals = () => fs.readdirSync(sb.path('state', 'rehearsals'));
  // Declined at the start.
  let r = chain(['--rehearse', 'ModA'], 'n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(rehearsals(), []);
  // Nothing to release, after really releasing everything.
  r = chain(['ModA'], 'y\n\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  r = chain(['--rehearse', 'ModA'], '');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /Nothing to release for ModA\./);
  assert.deepStrictEqual(rehearsals(), []);
});

test('only upmerges a mod without releases, like a compat mod', () => {
  setup({ releases: false });
  // Start, push the 1.21 upmerge.
  const r = chain(['ModA'], 'y\n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /1\.21-lts {2}only upmerged \(no releases\), 1 to upmerge\n/);
  assert.deepStrictEqual(originTags(), []);
  assert.strictEqual(originHead('master-1.21-lts'), localHead('mc21-lts'));
  assert.match(sb.git(sb.path('mc21-lts', 'ModA'), 'log', '--format=%s', '-3'), /^Merge .*\nFix crash\n/);
  assert.ok(!log().includes('edit '), 'no changelog to edit');
  assert.ok(!r.out.includes('== ModA 1.20-lts'), 'nothing to do on the lowest version');
  assert.match(r.out, /1\.21-lts {2}upmerge pushed \(this mod is only upmerged, it has no releases\), build ok, review: no changes\n/);
});

// Stand-in for GitHub's REST API, in its own process as the chain runs synchronously: answers
// for the commits of a branch and their runs from a JSON file ({ branch: [{ oid, runs }] }), and
// logs the requests.
const GITHUB = `const fs = require('fs');
const file = process.argv[2];
require('http').createServer((req, res) => {
  fs.appendFileSync(file + '.log', req.url + '\\n');
  const url = new URL(req.url, 'http://localhost');
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = all.repos ? all.repos[url.pathname.split('/')[3]] || {} : all;
  const runs = Object.entries(data).flatMap(([branch, commits]) => commits
    .flatMap(c => (c.runs || []).map(r => ({ ...r, head_sha: c.oid, head_branch: branch }))))
    .map((r, i) => ({ ...r, id: i + 1 }));
  let body;
  if (url.pathname.endsWith('/commits')) {
    const commits = data[url.searchParams.get('sha')];
    if (!commits) { res.writeHead(404); return res.end('{}'); }
    body = commits.map(c => ({ sha: c.oid }));
  } else if (url.pathname.endsWith('/actions/runs')) {
    body = { workflow_runs: runs.filter(r => r.head_branch === url.searchParams.get('branch')).map(({ jobs, ...r }) => r) };
  } else {
    body = { jobs: runs.find(r => r.id === Number(/runs\\/(\\d+)\\/jobs/.exec(url.pathname)[1])).jobs };
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}).listen(0, '127.0.0.1', function () { console.log(this.address().port); });
`;

async function startGithub(builds) {
  const file = sb.path('github.json');
  sb.write(file, JSON.stringify(builds));
  sb.write(sb.path('github.js'), GITHUB);
  const child = spawn(process.execPath, [sb.path('github.js'), file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', d => resolve(Number(String(d).trim())));
    child.once('error', reject);
  });
  return {
    stop: () => child.kill(),
    env: { GH_TOKEN: 'secret', CC_HELPERS_GITHUB_API: `http://127.0.0.1:${port}/graphql` },
    queries: () => (fs.existsSync(`${file}.log`) ? sb.read(`${file}.log`) : ''),
  };
}

// A push run of CI, with its Maven step.
const ciRun = (runNumber, maven = 'success', status = 'completed') => ({
  run_number: runNumber,
  event: 'push',
  name: 'CI',
  status,
  conclusion: status === 'completed' ? 'success' : null,
  jobs: [{ steps: [{ name: 'Build', conclusion: 'success' }, { name: 'Deploy to Maven', conclusion: maven }] }],
});

// ModA (without releases) depends on Mod-Compat, which gets a Maven build on every push. On 1.20,
// a compat bump moves ModA to a newer build of Mod-Compat, and also to a newer JEI.
// `compatUpmerged`: Mod-Compat's 1.21 has what its 1.20 has.
function setupCompat({ compatUpmerged = true } = {}) {
  setup({ releases: false });
  fs.appendFileSync(sb.env.GIT_CONFIG_GLOBAL, `[url "${sb.path('origin')}/"]\n\tinsteadOf = https://github.com/Test/\n`);
  const c = sb.newMod('Mod-Compat');
  sb.git(c, 'checkout', '-q', '-b', 'master-1.20-lts');
  sb.commit(c, 'Initial', { 'gradle.properties': props('1.20.1', '1.0.0'), 'src/main/java/C.java': 'c\n' });
  sb.git(c, 'checkout', '-q', '-b', 'master-1.21-lts');
  sb.commit(c, 'Port to 1.21', { 'gradle.properties': props('1.21.1', '1.0.0') });
  sb.git(c, 'checkout', '-q', 'master-1.20-lts');
  sb.commit(c, 'Fix fluid dupe', { 'src/main/java/C.java': 'c-fixed\n' });
  if (compatUpmerged) {
    sb.git(c, 'checkout', '-q', 'master-1.21-lts');
    sb.git(c, 'merge', '-q', '--no-edit', 'master-1.20-lts');
  }
  sb.git(c, 'push', '-q', 'origin', 'master-1.20-lts', 'master-1.21-lts');
  for (const [dir, branch] of [['mc20-lts', 'master-1.20-lts'], ['mc21-lts', 'master-1.21-lts']]) {
    sb.git(sb.dir, 'clone', '-q', '-b', branch, 'https://github.com/Test/Mod-Compat.git', sb.path(dir, 'Mod-Compat'));
  }

  const a = sb.path('work', 'ModA');
  const deps = (compat, jei) => `modcompat_version=${compat}\njei_version=${jei}\n`;
  sb.git(a, 'checkout', '-q', 'master-1.20-lts');
  sb.commit(a, 'Use Mod-Compat', { 'gradle.properties': props('1.20.1', '1.0.0') + deps('1.20.1-1.0.0-10', '15.1') });
  sb.git(a, 'checkout', '-q', 'master-1.21-lts');
  sb.git(a, 'merge', '-q', '--no-edit', 'master-1.20-lts');
  sb.commit(a, 'Use Mod-Compat on 1.21', { 'gradle.properties': props('1.21.1', '2.0.0') + deps('1.21.1-neoforge:1.0.0-11', '19.5') });
  sb.git(a, 'checkout', '-q', 'master-1.20-lts');
  sb.commit(a, 'Bump compat version\n\n* Fix fluid dupe', { 'gradle.properties': props('1.20.1', '1.0.0') + deps('1.20.1-1.0.0-12', '15.2') });
  sb.git(a, 'push', '-q', 'origin', 'master-1.20-lts', 'master-1.21-lts');
  return sb.git(c, 'rev-parse', 'origin/master-1.21-lts').trim();
}

const originProps = branch => sb.git(sb.path('origin', 'ModA.git'), 'show', `${branch}:gradle.properties`);

test("sets a dependency that the version below updated to this version's own build of it", async () => {
  const compatHead = setupCompat();
  const github = await startGithub({
    'master-1.21-lts': [{ oid: compatHead, runs: [ciRun(13)] }],
  });
  try {
    // Start, set Mod-Compat's build (default), continue without JEI (default), push the upmerge.
    const r = chain(['ModA'], 'y\n\n\n\n', github.env);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(r.out, /origin\/master-1\.20-lts updated Mod-Compat: modcompat_version 1\.20\.1-1\.0\.0-10 -> 1\.20\.1-1\.0\.0-12\./);
    assert.match(r.out, /\n {2}modcompat_version {2}1\.21\.1-neoforge:1\.0\.0-11 -> 1\.21\.1-neoforge:1\.0\.0-13 \([0-9a-f]{7}, updated on origin\/master-1\.20-lts\)\nSet this build\? \[y\]es \/ .*\(default: y\)/);
    assert.match(github.queries(), /^\/repos\/Test\/Mod-Compat\/commits\?sha=master-1\.21-lts&/m);
    // The format of this version stays; other changes are shown, not carried over.
    assert.strictEqual(originProps('master-1.21-lts'), props('1.21.1', '2.0.0') + 'modcompat_version=1.21.1-neoforge:1.0.0-13\njei_version=19.5\n');
    assert.match(r.out, /\n {2}jei_version: 15\.1 -> 15\.2\n/);
    // In the upmerge commit itself, which the review is told about.
    const mc21 = sb.path('mc21-lts', 'ModA');
    assert.strictEqual(sb.git(mc21, 'log', '-1', '--format=%P').trim().split(' ').length, 2);
    assert.match(sb.git(mc21, 'log', '-1', '--format=%s'), /^Merge /);
    assert.match(log(), /The chain set modcompat_version to 1\.21\.1-neoforge:1\.0\.0-13, the builds for this version of the dependencies that origin\/master-1\.20-lts updated\./);
    assert.match(log(), /origin\/master-1\.20-lts also changed jei_version \(15\.1 -> 15\.2\), which were not carried over/);
    assert.match(r.out, /1\.21-lts {2}upmerge pushed \(.*\), set modcompat_version 1\.21\.1-neoforge:1\.0\.0-13, build ok/);
  } finally {
    github.stop();
  }
});

test("warns when the dependency's build doesn't have the upmerge yet, and takes a typed value", async () => {
  const compatHead = setupCompat({ compatUpmerged: false });
  const github = await startGithub({
    'master-1.21-lts': [{ oid: compatHead, runs: [ciRun(11)] }],
  });
  try {
    // Start, recheck, pick one by one, enter a value, continue without JEI, push the upmerge.
    const r = chain(['ModA'], 'y\nr\np\ne\n1.21.1-neoforge:1.0.0-20\n\n\n', github.env);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.strictEqual(r.out.match(/Set this build\? .*\(default: r\)/g).length, 2, r.out);
    assert.match(r.out, /That build doesn't have everything of Mod-Compat on master-1\.20-lts yet: upmerge Mod-Compat first/);
    // The newest build is the one it has: nothing to say yes to.
    assert.match(r.out, /modcompat_version on master-1\.21-lts is 1\.21\.1-neoforge:1\.0\.0-11\. \[e\]nter a value \/ \[r\]echeck .*\(default: r\)/);
    assert.match(originProps('master-1.21-lts'), /^modcompat_version=1\.21\.1-neoforge:1\.0\.0-20$/m);
  } finally {
    github.stop();
  }
});

// ModA (released, with a fix to release on 1.20) depends on Mod-Compat, which has newer builds on
// both versions than ModA's gradle.properties has (unless `compat` is 1.0.0), without any update
// on the version below. With more `deps`, ModA depends on each of them in the same way, and the
// builds are given per mod.
function setupNewerDep({ compat = '1.1.0', deps = ['Mod-Compat'] } = {}) {
  setup();
  fs.appendFileSync(sb.env.GIT_CONFIG_GLOBAL, `[url "${sb.path('origin')}/"]\n\tinsteadOf = https://github.com/Test/\n`);
  const builds = {};
  deps.forEach((name, i) => {
    const c = sb.newMod(name);
    sb.git(c, 'checkout', '-q', '-b', 'master-1.20-lts');
    sb.commit(c, 'Initial', { 'gradle.properties': props('1.20.1', compat) });
    sb.git(c, 'checkout', '-q', '-b', 'master-1.21-lts');
    sb.commit(c, 'Port to 1.21', { 'gradle.properties': props('1.21.1', compat) });
    sb.git(c, 'push', '-q', 'origin', 'master-1.20-lts', 'master-1.21-lts');
    for (const [dir, branch] of [['mc20-lts', 'master-1.20-lts'], ['mc21-lts', 'master-1.21-lts']]) {
      sb.git(sb.dir, 'clone', '-q', '-b', branch, `https://github.com/Test/${name}.git`, sb.path(dir, name));
    }
    builds[name] = {
      'master-1.20-lts': [{ oid: sb.git(c, 'rev-parse', 'origin/master-1.20-lts').trim(), runs: [ciRun(15 + 10 * i)] }],
      'master-1.21-lts': [{ oid: sb.git(c, 'rev-parse', 'origin/master-1.21-lts').trim(), runs: [ciRun(16 + 10 * i)] }],
    };
  });
  const a = sb.path('work', 'ModA');
  sb.git(a, 'checkout', '-q', 'master-1.20-lts');
  sb.commit(a, 'Use Mod-Compat', { 'gradle.properties': props('1.20.1', '1.0.0') + deps.map(d => `${depKey(d)}=1.20.1-1.0.0-10\n`).join('') });
  sb.git(a, 'checkout', '-q', 'master-1.21-lts');
  sb.git(a, 'merge', '-q', '--no-edit', 'master-1.20-lts');
  sb.commit(a, 'Use Mod-Compat on 1.21', { 'gradle.properties': props('1.21.1', '2.0.0') + deps.map(d => `${depKey(d)}=1.21.1-neoforge:1.0.0-11\n`).join('') });
  sb.git(a, 'push', '-q', 'origin', 'master-1.20-lts', 'master-1.21-lts');
  return deps.length === 1 ? builds[deps[0]] : { repos: builds };
}

test('offers newer builds of dependencies on every released version, also the lowest', async () => {
  const github = await startGithub(setupNewerDep());
  try {
    // Start; 1.20: set Mod-Compat (default), bump; 1.21: skip Mod-Compat, bump.
    const r = chain(['ModA'], 'y\n\n\ns\n\n', github.env);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(r.out, /Dependency builds for master-1\.20-lts:\n {2}modcompat_version {2}1\.20\.1-1\.0\.0-10 -> 1\.20\.1-1\.1\.0-15 \([0-9a-f]{7}\)\n/);
    assert.match(originProps('master-1.20-lts'), /^modcompat_version=1\.20\.1-1\.1\.0-15$/m);
    // A commit of its own on the lowest version, built with it.
    const mc20 = sb.path('mc20-lts', 'ModA');
    assert.match(sb.git(mc20, 'log', '--format=%s', '-3'), /^Bump mod version\nBump modcompat_version to 1\.20\.1-1\.1\.0-15\nUse Mod-Compat\n/);
    assert.match(r.out, /1\.20-lts {2}released 1\.20\.1-1\.0\.1 \(patch\), bumped modcompat_version 1\.20\.1-1\.1\.0-15, build ok/);
    // On 1.21, the upmerge carried the update of 1.20 over and asked about it, so it isn't asked again.
    assert.match(r.out, /origin\/master-1\.20-lts updated Mod-Compat: modcompat_version/);
    assert.strictEqual(r.out.match(/Set this build\?/g).length, 2, r.out);
    assert.match(originProps('master-1.21-lts'), /^modcompat_version=1\.21\.1-neoforge:1\.0\.0-11$/m);
    assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.20.1-1.0.1', '1.21.1-2.0.0', '1.21.1-2.0.1']);
  } finally {
    github.stop();
  }
});

test("doesn't offer a dependency build that isn't newer, and puts a bump in the upmerge commit", async () => {
  const builds = setupNewerDep({ compat: '1.0.0' });
  // 1.20's newest build is the one ModA has.
  builds['master-1.20-lts'][0].runs = [ciRun(10)];
  const github = await startGithub(builds);
  try {
    // Start, bump 1.20, set Mod-Compat on 1.21 (default), bump 1.21.
    const r = chain(['ModA'], 'y\n\n\n\n', github.env);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.ok(!r.out.includes('Dependency builds for master-1.20-lts'), r.out);
    assert.match(r.out, /Dependency builds for master-1\.21-lts:\n {2}modcompat_version {2}1\.21\.1-neoforge:1\.0\.0-11 -> 1\.21\.1-neoforge:1\.0\.0-16 \([0-9a-f]{7}\)\n/);
    assert.match(originProps('master-1.20-lts'), /^modcompat_version=1\.20\.1-1\.0\.0-10$/m);
    assert.match(originProps('master-1.21-lts'), /^modcompat_version=1\.21\.1-neoforge:1\.0\.0-16$/m);
    const mc21 = sb.path('mc21-lts', 'ModA');
    assert.match(sb.git(mc21, 'log', '--format=%s', '-2'), /^Bump mod version\nMerge /);
    assert.match(sb.git(mc21, 'show', '--format=', '--first-parent', 'HEAD~1', '--', 'gradle.properties'), /^\+modcompat_version=1\.21\.1-neoforge:1\.0\.0-16$/m);
    assert.match(log(), /The chain also bumped modcompat_version \(1\.21\.1-neoforge:1\.0\.0-11 -> 1\.21\.1-neoforge:1\.0\.0-16\) to the newest builds for this version\./);
    assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.20.1-1.0.1', '1.21.1-2.0.0', '1.21.1-2.0.1']);
  } finally {
    github.stop();
  }
});

test('asks once about the builds of all dependencies of a version, or one by one', async () => {
  const github = await startGithub(setupNewerDep({ deps: ['Mod-Compat', 'Mod-Core'] }));
  try {
    // Start; 1.20: set all (default), bump; 1.21: pick one by one, set Mod-Compat, skip Mod-Core, bump.
    const r = chain(['ModA'], 'y\n\n\np\n\ns\n\n', github.env);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(r.out, new RegExp('Dependency builds for master-1\\.20-lts:\\n'
      + ' {2}modcompat_version {2}1\\.20\\.1-1\\.0\\.0-10 -> 1\\.20\\.1-1\\.1\\.0-15 \\([0-9a-f]{7}\\)\\n'
      + ' {2}modcore_version {4}1\\.20\\.1-1\\.0\\.0-10 -> 1\\.20\\.1-1\\.1\\.0-25 \\([0-9a-f]{7}\\)\\n'
      + 'Set these builds\\? \\[y\\]es, set all / .*\\(default: y\\)'));
    assert.strictEqual(r.out.match(/Set these builds\?/g).length, 2, r.out);
    const mc20 = sb.path('mc20-lts', 'ModA');
    assert.strictEqual(sb.git(mc20, 'log', '-1', '--skip=1', '--format=%B').trim(),
      'Bump dependency versions\n\n* modcompat_version to 1.20.1-1.1.0-15\n* modcore_version to 1.20.1-1.1.0-25');
    assert.match(originProps('master-1.20-lts'), /^modcompat_version=1\.20\.1-1\.1\.0-15\nmodcore_version=1\.20\.1-1\.1\.0-25$/m);
    // On 1.21, both came from the upmerge.
    assert.match(r.out, /\(default: y\) p\n(.*\n)*?modcompat_version on master-1\.21-lts is 1\.21\.1-neoforge:1\.0\.0-11\./);
    assert.match(originProps('master-1.21-lts'), /^modcompat_version=1\.21\.1-neoforge:1\.1\.0-16\nmodcore_version=1\.21\.1-neoforge:1\.0\.0-11$/m);
    assert.match(log(), /origin\/master-1\.20-lts also changed modcore_version \(1\.20\.1-1\.0\.0-10 -> 1\.20\.1-1\.1\.0-25\), which were not carried over/);
  } finally {
    github.stop();
  }
});

test('commits the bumps of an earlier run whose commit was refused', async () => {
  const github = await startGithub(setupNewerDep());
  // A commit-msg hook that refuses commits while CC_TEST_REFUSE_COMMIT is set.
  const hooks = sb.path('hooks');
  sb.write(path.join(hooks, 'commit-msg'), '#!/bin/sh\nif [ -n "$CC_TEST_REFUSE_COMMIT" ]; then echo "Error: refused"; exit 1; fi\n');
  fs.chmodSync(path.join(hooks, 'commit-msg'), 0o755);
  fs.appendFileSync(sb.env.GIT_CONFIG_GLOBAL, `[core]\n\thooksPath = ${hooks}\n`);
  try {
    // Start, set Mod-Compat (default): the commit is refused.
    const r1 = chain(['ModA'], 'y\n\n', { ...github.env, CC_TEST_REFUSE_COMMIT: '1' });
    assert.notStrictEqual(r1.code, 0, r1.out + r1.err);
    assert.match(r1.out + r1.err, /Error: refused/);
    // Start, bump 1.20; 1.21: skip Mod-Compat, bump. Nothing to ask about on 1.20 any more.
    const r2 = chain(['ModA'], 'y\n\ns\n\n', github.env);
    assert.strictEqual(r2.code, 0, r2.out + r2.err);
    assert.ok(!r2.out.includes('Dependency builds for master-1.20-lts'), r2.out);
    const mc20 = sb.path('mc20-lts', 'ModA');
    assert.match(sb.git(mc20, 'log', '--format=%s', '-3'), /^Bump mod version\nBump modcompat_version to 1\.20\.1-1\.1\.0-15\nUse Mod-Compat\n/);
    assert.doesNotMatch(sb.git(mc20, 'show', '--format=', 'HEAD', '--', 'gradle.properties'), /^[+-]modcompat_version/m);
    assert.match(originProps('master-1.20-lts'), /^modcompat_version=1\.20\.1-1\.1\.0-15$/m);
  } finally {
    github.stop();
  }
});

test('keeps the subject of a dependency bump commit within 50 chars and its lines within 72', () => {
  assert.strictEqual(bumpMessage([{ key: 'modcompat_version', to: '1.20.1-1.1.0-15' }]), 'Bump modcompat_version to 1.20.1-1.1.0-15');
  assert.strictEqual(bumpMessage([{ key: 'integratedterminalscompat_version', to: '26.1.2-neoforge:1.1.0-190' }]),
    'Bump integratedterminalscompat_version\n\n* integratedterminalscompat_version to 26.1.2-neoforge:1.1.0-190');
  const message = bumpMessage([
    { key: 'commoncapabilities_version', to: '2.12.2-492' },
    { key: 'cyclopscore_version', to: '1.31.1-1409' },
    { key: 'integrateddynamics_version', to: '1.40.5-2747' },
    { key: 'integratedtunnels_version', to: '1.13.4-951' },
  ]);
  assert.strictEqual(message, 'Bump dependency versions\n\n'
    + '* commoncapabilities_version to 2.12.2-492\n'
    + '* cyclopscore_version to 1.31.1-1409\n'
    + '* integrateddynamics_version to 1.40.5-2747\n'
    + '* integratedtunnels_version to 1.13.4-951');
});

test('compares the versions of dependency builds', () => {
  assert.ok(compareDepVersions('26.1.2-neoforge:1.1.0-190', '26.1.2-neoforge:1.1.0-182') > 0);
  assert.ok(compareDepVersions('1.31.0-1401', '1.30.6-1397') > 0);
  assert.ok(compareDepVersions('1.30.0-1379', '1.31.10-1374') < 0);
  assert.ok(compareDepVersions('1.2-5', '1.2.0-5') === 0);
  assert.strictEqual(compareDepVersions('15.2', '15.1'), null);
});

test('tells which CI run published a build', () => {
  const scheduled = { ...ciRun(14), event: 'schedule', name: 'Crowdin' };
  assert.deepStrictEqual(commitBuild([ciRun(13), scheduled]), { running: false, build: 13 });
  // A CI that skips publishing, as for "Bump mod version" commits.
  assert.deepStrictEqual(commitBuild([ciRun(13, 'skipped')]), { running: false, build: null });
  assert.deepStrictEqual(commitBuild([ciRun(15, null, 'in_progress')]), { running: true, build: null });
  // Without a Maven step: a successful CI run.
  const plain = { ...ciRun(16), jobs: [{ steps: [{ name: 'Build', conclusion: 'success' }] }] };
  assert.deepStrictEqual(commitBuild([plain]), { running: false, build: 16 });
});

test('looks up builds newest first, from pushes to the branch, up to the first published one', async () => {
  sb = createSandbox('cc-release-chain-test-');
  const github = await startGithub({
    'master-26': [
      { oid: 'c4', runs: [] },
      { oid: 'c3', runs: [ciRun(21, 'failure')] },
      { oid: 'c2', runs: [ciRun(20)] },
      { oid: 'c1', runs: [ciRun(18)] },
    ],
  });
  const api = process.env.CC_HELPERS_GITHUB_API;
  process.env.CC_HELPERS_GITHUB_API = github.env.CC_HELPERS_GITHUB_API;
  try {
    assert.deepStrictEqual(await branchBuilds({ owner: 'Test', name: 'Mod', branch: 'master-26' }, 'secret'), [
      { oid: 'c4', running: false, build: null },
      { oid: 'c3', running: false, build: null },
      { oid: 'c2', running: false, build: 20 },
    ]);
    const requests = github.queries().split('\n').filter(Boolean);
    assert.ok(requests.includes('/repos/Test/Mod/actions/runs?branch=master-26&event=push&per_page=50'), requests.join('\n'));
    // The run of c1 isn't looked at.
    assert.strictEqual(requests.filter(r => r.endsWith('/jobs?per_page=100')).length, 2);
    await assert.rejects(branchBuilds({ owner: 'Test', name: 'Mod', branch: 'master-27' }, 'secret'), /^Error: Test\/Mod has no branch master-27$/);
  } finally {
    github.stop();
    if (api === undefined) delete process.env.CC_HELPERS_GITHUB_API;
    else process.env.CC_HELPERS_GITHUB_API = api;
  }
});

test('reads and writes the properties that name dependencies', () => {
  assert.strictEqual(depKey('EvilCraft-Compat'), 'evilcraftcompat_version');
  assert.strictEqual(withVersion('26.1.2-neoforge:1.1.0-182', '1.1.0-190'), '26.1.2-neoforge:1.1.0-190');
  assert.strictEqual(withVersion('1.20.1-1.1.0-180', '1.1.0-190'), '1.20.1-1.1.0-190');
  assert.strictEqual(withVersion('1.1.0-181', '1.1.0-190'), '1.1.0-190');
  assert.strictEqual(setProp('a=1\r\nb_version = 1.0-2\r\n', 'b_version', '1.0-$1'), 'a=1\r\nb_version = 1.0-$1\r\n');
  assert.deepStrictEqual(changedProps({ mod_version: '1', a: 'x', b: 'y' }, { mod_version: '2', a: 'x', b: 'z', c: 'n' }),
    [{ key: 'b', from: 'y', to: 'z' }, { key: 'c', from: null, to: 'n' }]);
});

test('refuses to start when a release tag differs from origin', () => {
  setup();
  // The 1.20 release tag is recreated on origin, at the fix.
  const w = sb.path('work', 'ModA');
  sb.git(w, 'tag', '-f', '1.20.1-1.0.0', 'master-1.20-lts');
  sb.git(w, 'push', '-q', '-f', 'origin', 'refs/tags/1.20.1-1.0.0');
  const r = chain(['ModA'], 'y\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /tag 1\.20\.1-1\.0\.0 differs from origin \(to use the ones from origin: git fetch --tags --force origin\)/);
  assert.match(r.err, /Fix the problems above first \(1\.20-lts\)/);
});

test('skips versions where the only change is marked as no release', () => {
  setup();
  const modA = sb.path('mc20-lts', 'ModA');
  const fix = sb.git(modA, 'log', '-1', '--format=%h', '--grep=Fix crash').trim();
  // Marked for 1.20 only: the chain starts at 1.21, where the fix still counts.
  assert.strictEqual(sb.run('cc-mark', ['no-release', fix], { cwd: modA }).code, 0);
  let r = chain(['ModA'], '');
  assert.match(r.out, /Release chain for ModA:\n {2}1\.21-lts {2}/);
  assert.strictEqual(sb.run('cc-mark', ['no-release', fix, '--all-versions'], { cwd: modA }).code, 0);
  r = chain(['ModA'], '');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /Nothing to release for ModA\./);
});

test('refuses to run twice for the same mod', () => {
  setup();
  fs.mkdirSync(sb.path('state', 'locks', 'ModA'), { recursive: true });
  fs.writeFileSync(sb.path('state', 'locks', 'ModA', 'pid'), String(process.pid));
  const r = chain(['ModA'], 'y\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, new RegExp(`A release chain for ModA is already running \\(pid ${process.pid}\\)`));
  assert.deepStrictEqual(originTags(), ['1.20.1-1.0.0', '1.21.1-2.0.0']);
});

test('takes over the lock of a chain that died', () => {
  setup();
  fs.mkdirSync(sb.path('state', 'locks', 'ModA'), { recursive: true });
  fs.writeFileSync(sb.path('state', 'locks', 'ModA', 'pid'), '999999999');
  const r = chain(['ModA'], 'n\n');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /Release chain for ModA:/);
});

test('stops before starting when a checkout needs attention', () => {
  setup();
  sb.write(sb.path('mc21-lts', 'ModA', 'src', 'main', 'java', 'A.java'), 'local edit\n');
  const r = chain(['ModA'], 'y\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /uncommitted changes/);
  assert.match(r.err, /Fix the problems above first \(1\.21-lts\)/);
});

test('cc-build uses the gradleOpts of the version, and --env prints them', () => {
  setup();
  const cwd = sb.path('mc20-lts', 'ModA');
  const env = { CC_HELPERS_CONFIG: sb.path('cc-helpers.json'), CC_TEST_LOG: sb.path('log.txt'), GRADLE_OPTS: '-Xfoo' };
  let r = sb.run('cc-build', ['--env'], { cwd, env });
  assert.strictEqual(r.out, `export GRADLE_OPTS='-Xfoo "-Dorg.gradle.java.home=/jdk17"'\n`);
  r = sb.run('cc-build', [], { cwd, env });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(log(), 'build mc20-lts GRADLE_OPTS=[-Xfoo "-Dorg.gradle.java.home=/jdk17"]\n');
  r = sb.run('cc-build', [], { cwd: sb.dir, env });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /is not a mod checkout/);
});

// Parses its arguments like the real claude CLI: list options such as --allowedTools take every
// value up to the next option or "--", so a prompt after them would be lost.
const CLAUDE = `#!/usr/bin/env node
const LIST = new Set(['--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--add-dir', '--tools']);
const VALUE = new Set(['--permission-mode', '--model']);
const args = process.argv.slice(2);
const positional = [];
for (let i = 0, list = false; i < args.length; i++) {
  if (args[i] === '--') { positional.push(...args.slice(i + 1)); break; }
  if (args[i].startsWith('-')) { list = LIST.has(args[i]); if (VALUE.has(args[i])) i++; continue; }
  if (!list) positional.push(args[i]);
}
const print = args.includes('-p');
if (print && !positional.length) {
  console.error('Error: Input must be provided either through stdin or as a prompt argument when using --print');
  process.exit(1);
}
const dir = require('path').basename(require('path').dirname(process.cwd()));
require('fs').appendFileSync(process.env.CC_TEST_LOG, (print ? 'claude -p ' : 'claude ') + dir + ': ' + positional[0] + '\\n');
`;

test('passes the prompt to the default Claude commands so that they read it', () => {
  setup();
  const config = JSON.parse(sb.read(sb.path('cc-helpers.json')));
  delete config.claude;
  sb.write(sb.path('cc-helpers.json'), JSON.stringify(config));
  sb.write(sb.path('shims', 'claude'), CLAUDE);
  fs.chmodSync(sb.path('shims', 'claude'), 0o755);
  // Start, bump 1.20; on 1.21 the build fails: ask Claude, then skip the build; bump 1.21.
  const r = chain(['moda'], 'y\n\nc\ns\n\n', { CC_TEST_BUILD_FAIL: 'mc21-lts' });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(log(), /^claude mc21-lts: The build \(.+\) fails on master-1\.21-lts after upmerging origin\/master-1\.20-lts\./m);
  assert.match(log(), /^claude -p mc21-lts: Was the upmerge in last commit correct\?/m);
  assert.doesNotMatch(r.out + r.err, /The Claude review failed/);
});

test("shows Claude's review in its own color", () => {
  setup();
  const config = JSON.parse(sb.read(sb.path('cc-helpers.json')));
  const review = sb.path('tools', 'review-talks');
  // The pause splits the output in two chunks, as a real Claude often does.
  sb.write(review, '#!/bin/sh\necho "Looks right."\nsleep 0.3\necho "Verdict: fine"\necho "a warning" >&2\n');
  fs.chmodSync(review, 0o755);
  config.claude.review = [review];
  sb.write(sb.path('cc-helpers.json'), JSON.stringify(config));
  const r = chain(['moda'], 'y\n\n\n', { FORCE_COLOR: '1', NO_COLOR: '' });
  assert.strictEqual(r.code, 0, r.out + r.err);
  const magenta = text => new RegExp(`\\x1b\\[35m[^\\x1b]*${text}`);
  // Each chunk is colored on its own, so both lines are, however the output arrives.
  assert.match(r.out, magenta('Looks right\\.'));
  assert.match(r.out, magenta('Verdict: fine'));
  assert.match(r.err, magenta('a warning'));
  // The chain's own lines around it keep their colors.
  assert.doesNotMatch(r.out, magenta('Asking Claude'));
  assert.doesNotMatch(r.out, magenta('Claude changed nothing'));
  assert.ok(r.out.indexOf('Asking Claude') < r.out.indexOf('Verdict: fine'));
  assert.ok(r.out.indexOf('Verdict: fine') < r.out.indexOf('Claude changed nothing'));
});
