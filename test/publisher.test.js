const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Publisher } = require('../src/publisher.js');
const { loadSettings, validateRule, validateSettings } = require('../src/settings.js');

/** Create a local working copy and bare remote with a non-default name and branch. */
async function fixture(context) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'git-blog-publisher-'));
  context.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'working copy');
  const remote = path.join(base, 'remote.git');
  const command = (cwd, ...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const git = (...args) => command(repo, ...args);
  const write = (file, text) => {
    const full = path.join(repo, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  command(base, 'init', '--bare', '-b', 'site-release', remote);
  command(base, 'init', '-b', 'site-release', repo);
  git('config', 'user.name', 'Publisher Test');
  git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'source', remote);
  git('config', 'remote.source.pushurl', remote);
  write('pages/photos.md', '# Photos\n');
  write('posts/existing.md', '# Existing\n');
  write('keep.txt', 'Original\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  git('push', 'source', 'site-release');
  const settings = { repository: 'working copy', remote: 'source', branch: 'site-release' };
  const publisher = await Publisher.open(base, settings);
  return { publisher, base, settings, git, write, remote, repo, command };
}

const posts = { scope: 'posts', name: 'Posts', path: 'posts', directory: true };
const photos = { scope: 'photos', name: 'Photos', path: 'pages/photos.md', directory: false };

test('sync reviews vault files before copying and rejects edits from another publisher', async (context) => {
  const { base, repo, git, write, settings } = await fixture(context);
  const rule = { ...posts, source: '博客内容/posts' };
  const sync = await Publisher.open(base, { ...settings, mode: 'sync' });
  const source = path.join(base, rule.source);
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'existing.md'), '# Existing\r\n');
  assert.deepEqual(await sync.snapshot(rule), []);
  fs.writeFileSync(path.join(source, 'existing.md'), '# Edited\n');
  fs.writeFileSync(path.join(source, '新文章.md'), 'New\n');
  const files = await sync.snapshot(rule);
  assert.equal(files.length, 2);
  assert.equal(fs.existsSync(path.join(repo, 'posts/新文章.md')), false);
  const { head } = await sync.check();
  const commit = await sync.commit({ head, rule, files }, 'Sync');
  await sync.push(commit);
  assert.equal(git('show', 'HEAD:posts/新文章.md'), 'New');
  assert.deepEqual(await sync.snapshot(rule), []);
  write('posts/existing.md', 'External edit\n');
  await assert.rejects(sync.snapshot(rule), /未提交/);
  git('commit', '-am', 'External edit');
  git('push', 'source', 'site-release');
  await assert.rejects(sync.snapshot(rule), /未对齐/);
});

test('sync rolls back copies if a commit hook rejects the single-file update', async (context) => {
  const { base, git, settings } = await fixture(context);
  const rule = { ...photos, source: 'album.md' };
  const sync = await Publisher.open(base, { ...settings, mode: 'sync' });
  fs.writeFileSync(path.join(base, rule.source), '# Photos\n');
  assert.deepEqual(await sync.snapshot(rule), []);
  fs.writeFileSync(path.join(base, rule.source), '# Edited\n');
  const hooks = path.join(base, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  const { head } = await sync.check();
  const files = await sync.snapshot(rule);
  await assert.rejects(sync.commit({ head, rule, files }, 'Sync'));
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(await sync.snapshot(rule), files);
});

test('publishes added and revised Markdown while preserving unrelated staged files', async (context) => {
  const { publisher, git, write, remote, command } = await fixture(context);
  write('posts/folder/新 [笔记].md', '# New\n');
  write('posts/existing.md', '# Revised\n');
  write('posts/draft.txt', 'Keep this local');
  write('pages/photos.md', '# Changed photos\n');
  write('keep.txt', 'Staged separately\n');
  git('add', 'keep.txt');
  const { head } = await publisher.check();
  const files = await publisher.snapshot(posts);
  assert.deepEqual(files.map(({ file }) => file), ['posts/existing.md', 'posts/folder/新 [笔记].md']);
  const commit = await publisher.commit({ head, rule: posts, files }, '发布内容');
  assert.equal(git('log', '-1', '--format=%s'), 'write(posts): 发布内容');
  assert.equal(git('diff', '--cached', '--name-only'), 'keep.txt');
  await publisher.push(commit);
  assert.equal(command(remote, 'rev-parse', 'site-release'), commit);
  const edited = await publisher.snapshot(photos);
  const edit = await publisher.commit({ head: commit, rule: photos, files: edited }, '改照片');
  assert.equal(git('log', '-1', '--format=%s'), 'edit(photos): 改照片');
  assert.notEqual(edit, commit);
});

test('rejects both a changed file and a changed push destination after review', async (context) => {
  const { publisher, git, write, remote } = await fixture(context);
  write('posts/existing.md', '# First revision\n');
  const { head } = await publisher.check();
  const files = await publisher.snapshot(posts);
  write('posts/existing.md', '# Later revision\n');
  await assert.rejects(publisher.commit({ head, rule: posts, files }, 'Update'), /状态已变化/);
  git('remote', 'set-url', '--push', 'source', `${remote}-other`);
  await assert.rejects(publisher.check(), /推送地址已改变/);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('retries the same commit after reopening the plugin and a failed push', async (context) => {
  const { publisher, git, write, remote, command, base, settings } = await fixture(context);
  const hooks = path.join(base, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  write('pages/photos.md', '# Photos\n\nNew photos\n');
  const { head } = await publisher.check();
  const files = await publisher.snapshot(photos);
  const commit = await publisher.commit({ head, rule: photos, files }, 'Update');
  await assert.rejects(publisher.push(commit));
  assert.equal(command(remote, 'rev-parse', 'site-release'), head);
  const reopened = await Publisher.open(base, settings);
  assert.equal((await reopened.check()).pending, commit);
  git('config', '--unset', 'core.hooksPath');
  await reopened.push(commit);
  assert.deepEqual(await reopened.check(), { head: commit, pending: '' });
});

test('halts when another writer advances the remote branch', async (context) => {
  const { publisher, git, remote, command } = await fixture(context);
  const tree = git('rev-parse', 'HEAD^{tree}');
  const replacement = git('commit-tree', tree, '-p', 'HEAD', '-m', 'External writer');
  git('push', 'source', `${replacement}:refs/heads/site-release`);
  assert.equal(command(remote, 'rev-parse', 'site-release'), replacement);
  await assert.rejects(publisher.check(), /其他提交差异/);
});

test('resolves a linked content directory and rejects non-Markdown and traversal rules', async (context) => {
  const { base, repo, settings } = await fixture(context);
  fs.symlinkSync(path.join(repo, 'posts'), path.join(base, '博客内容'), process.platform === 'win32' ? 'junction' : 'dir');
  const publisher = await Publisher.open(base, { ...settings, repository: '博客内容' });
  assert.equal(publisher.root, fs.realpathSync(repo));
  for (const invalid of ['../secrets.md', 'C:\\notes\\hello.md', '.git/config', 'posts/../../outside.md']) {
    assert.throws(() => validateRule({ ...posts, path: invalid }), /相对路径/);
  }
  assert.throws(() => validateRule({ ...photos, path: 'pages/picture.png' }), /\.md/);
  const draft = loadSettings(null);
  draft.rules.pop();
  assert.equal(loadSettings(null).rules.length, 3);
  assert.throws(() => validateSettings(draft), /仓库位置/);
});

/** 在独立笔记目录建立已对齐的文章基准。 */
async function syncedFixture(context) {
  const data = await fixture(context);
  const rule = { ...posts, source: '博客内容/posts' };
  const sync = await Publisher.open(data.base, { ...data.settings, mode: 'sync' });
  const source = path.join(data.base, rule.source);
  fs.mkdirSync(source, { recursive: true });
  const original = path.join(source, 'existing.md');
  fs.writeFileSync(original, '# Existing\n');
  assert.deepEqual(await sync.snapshot(rule), []);
  return { ...data, sync, source, original, rule };
}

test('sync renames, moves across directories and categories, then removes the last article', async (context) => {
  const { sync, source, original, base, rule, remote, command, git } = await syncedFixture(context);
  const notes = { ...rule, path: 'notes', source: '博客内容/notes' };
  const combined = { rules: [rule, notes], scope: 'blog' };
  fs.mkdirSync(path.join(base, notes.source));
  let previous = original;
  for (const [target, expected, selection] of [
    [path.join(source, '改名.md'), 'posts/改名.md', rule],
    [path.join(source, '子目录/改名.md'), 'posts/子目录/改名.md', rule],
    [path.join(base, notes.source, '随笔.md'), 'notes/随笔.md', combined],
    [null, '', notes],
  ]) {
    if (target) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(previous, target);
    } else fs.unlinkSync(previous);
    const { head } = await sync.check();
    const files = await sync.snapshot(selection);
    assert.equal(files.filter((entry) => entry.deleted).length, 1);
    assert.equal(files.length, target ? 2 : 1);
    assert.equal(git('status', '--porcelain'), '');
    await sync.push(await sync.commit({ head, rule: selection, files }, '同步文章'));
    assert.equal(command(remote, '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'site-release', '--', 'posts', 'notes'), expected);
    assert.deepEqual(await sync.snapshot(selection), []);
    previous = target;
  }
});

test('sync ignores repository-only files and rejects restored notes or dirty deletion targets', async (context) => {
  const { sync, original, rule, write, git } = await syncedFixture(context);
  const other = { ...rule, source: '博客内容/other' };
  fs.mkdirSync(path.resolve(original, '../../other'));
  assert.deepEqual(await sync.snapshot(other), []);
  const { head } = await sync.check();
  fs.unlinkSync(original);
  const files = await sync.snapshot(rule);
  fs.writeFileSync(original, '# Existing\n');
  await assert.rejects(sync.commit({ head, rule, files }, '删除'), /状态已变化/);
  fs.unlinkSync(original);
  write('posts/existing.md', 'External edit\n');
  await assert.rejects(sync.snapshot(rule), /仓库文件有变化/);
  git('commit', '-am', 'external');
  await assert.rejects(sync.snapshot(rule), /仓库文件有变化/);
});

test('failed rename commit restores deleted target and cleans up new path', async (context) => {
  const { sync, original, rule, source, base, git } = await syncedFixture(context);
  fs.renameSync(original, path.join(source, 'new.md'));
  const hooks = path.join(base, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  const { head } = await sync.check();
  const files = await sync.snapshot(rule);
  await assert.rejects(sync.commit({ head, rule, files }, '重命名'));
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(await sync.snapshot(rule), files);
});

test('direct mode commits removed paths alongside new paths', async (context) => {
  const { publisher, repo, git } = await fixture(context);
  fs.renameSync(path.join(repo, 'posts/existing.md'), path.join(repo, 'posts/new.md'));
  const { head } = await publisher.check();
  const files = await publisher.snapshot(posts);
  assert.equal(files.length, 2);
  await publisher.commit({ head, rule: posts, files }, '重命名');
  assert.equal(git('ls-files', 'posts'), 'posts/new.md');
});
