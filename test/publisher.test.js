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
