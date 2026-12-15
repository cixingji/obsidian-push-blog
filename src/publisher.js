const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { lstat, readFile, realpath } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { validateRule } = require('./settings.js');
const { recordSync, reviewSync, copyReviewed, restoreCopies } = require('./sync.js');

const exec = promisify(execFile);

/** Run Git with separate arguments and the user's existing credential configuration. */
async function git(root, ...args) {
  try {
    const { stdout } = await exec('git', args, {
      cwd: root,
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_LITERAL_PATHSPECS: '1',
        GIT_OPTIONAL_LOCKS: '0',
      },
    });
    return stdout;
  } catch (error) {
    const message = (error.stderr || error.message).trim()
      .replace(/\b(?:https?|ssh|git|file):\/\/[^\s'"]+/gi, '[远端地址]');
    throw Object.assign(new Error(message), { code: error.code });
  }
}

/** Produce a target label without URL credentials or access tokens. */
function displayUrl(endpoint) {
  if (endpoint.includes('://')) {
    const url = new URL(endpoint);
    return `${url.host}${url.pathname}`;
  }
  return endpoint.replace(/^[^@/:\\]+@(?=[^:]+:)/, '');
}

/** Find the repository for a vault-relative path, absolute path, or directory link. */
async function resolveRepository(vaultRoot, configuredPath) {
  const location = await realpath(path.resolve(vaultRoot, configuredPath)).catch(() => {
    throw new Error('博客仓库路径不存在，请检查插件设置和本机的目录链接。');
  });
  return realpath((await git(location, 'rev-parse', '--show-toplevel')).trim());
}

/** Review, commit, and push Markdown to one pinned Git destination. */
class Publisher {
  constructor(root, { remote, branch }) {
    this.root = root;
    this.remote = remote;
    this.branch = branch;
    this.ref = `refs/heads/${branch}`;
  }

  /** Pin the actual push URL so a Git configuration change invalidates an open review. */
  static async open(vaultRoot, settings) {
    const root = await resolveRepository(vaultRoot, settings.repository);
    const publisher = new Publisher(root, settings);
    publisher.sync = settings.mode === 'sync';
    publisher.vaultRoot = await realpath(vaultRoot);
    if (publisher.sync && root !== await realpath(path.resolve(vaultRoot, settings.repository))) {
      throw new Error('同步发布请填写 Git 仓库根目录。');
    }
    const branchRef = await git(root, 'check-ref-format', publisher.ref).then(() => true, () => false);
    if (!branchRef) throw new Error('发布分支名称无效。');
    publisher.endpoint = await publisher.readEndpoint();
    const targetId = createHash('sha256').update(JSON.stringify([publisher.endpoint, publisher.ref])).digest('hex');
    publisher.pendingKey = `git-blog-publisher.${targetId}.pending`;
    publisher.target = `${settings.remote} · ${displayUrl(publisher.endpoint)} · ${settings.branch}`;
    return publisher;
  }

  /** Require one destination because one review authorizes one remote branch. */
  async readEndpoint() {
    const output = await git(this.root, 'remote', 'get-url', '--push', '--all', '--', this.remote);
    const endpoints = output.trim().split(/\r?\n/);
    if (endpoints.length !== 1 || !endpoints[0] || endpoints[0].startsWith('-')) {
      throw new Error('发布远端必须配置一个推送地址。');
    }
    return endpoints[0];
  }

  /** Read Git state and allow retry only for a commit previously made for this target. */
  async check() {
    const run = (...args) => git(this.root, ...args);
    const [branch, endpoint, gitDir, status] = await Promise.all([
      run('symbolic-ref', '--quiet', '--short', 'HEAD'),
      this.readEndpoint(),
      run('rev-parse', '--absolute-git-dir'),
      run('status', '--porcelain=v1', '-z', '--untracked-files=no'),
    ]);
    if (branch.trim() !== this.branch) throw new Error(`请先切换到发布分支 ${this.branch}。`);
    if (endpoint !== this.endpoint) throw new Error('Git 推送地址已改变，请重新打开发布窗口核对目的地。');
    const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer'];
    for (const marker of operations) {
      const active = await lstat(path.join(gitDir.trim(), marker)).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (active) throw new Error('请先完成仓库中正在进行的 Git 操作。');
    }
    if (status.split('\0').some((entry) => /^(DD|AU|UD|UA|AA|UU|DU) /.test(entry))) {
      throw new Error('请先解决仓库里的 Git 冲突。');
    }
    const [head, remote, pending] = await Promise.all([
      run('rev-parse', 'HEAD').then((value) => value.trim()),
      run('ls-remote', '--exit-code', '--refs', '--', this.endpoint, this.ref)
        .then((value) => value.split('\t')[0], (error) => {
          if (error.code === 2 && error.message.startsWith('Command failed')) {
            throw new Error(`远端发布分支 ${this.branch} 尚未初始化，请先用 Git 推送一次。`);
          }
          throw error;
        }),
      run('config', '--local', '--get', this.pendingKey).then((value) => value.trim(), (error) => {
        if (error.code === 1) return '';
        throw error;
      }),
    ]);
    if (head === remote) return { head, pending: '' };
    if (pending === head && (await run('rev-parse', 'HEAD^')).trim() === remote) return { head, pending };
    throw new Error(`本地 ${this.branch} 与发布分支存在其他提交差异，请先在终端同步并处理。`);
  }

  /** 核对单条规则或合并多个目录规则，避免跨分类移动时只提交一端。 */
  async snapshot(rawRule) {
    if (this.sync) {
      if (!rawRule.rules) return reviewSync(this, rawRule, git);
      const files = [];
      for (const rule of rawRule.rules) files.push(...await reviewSync(this, rule, git));
      if (new Set(files.map(({ file }) => file)).size !== files.length) {
        throw new Error('发布规则存在重复目标，请检查目录设置。');
      }
      return files;
    }
    const rule = validateRule(rawRule);
    const [tracked, untracked] = await Promise.all([
      git(this.root, 'diff', 'HEAD', '--name-status', '-z', '--no-renames', '--diff-filter=AMD', '--', rule.path),
      git(this.root, 'ls-files', '--others', '--exclude-standard', '-z', '--', rule.path),
    ]);
    const changes = new Map();
    const fields = tracked.split('\0');
    for (let index = 0; index + 1 < fields.length && fields[index]; index += 2) {
      changes.set(fields[index + 1], { added: fields[index] === 'A', deleted: fields[index] === 'D', untracked: false });
    }
    for (const file of untracked.split('\0').filter(Boolean)) {
      changes.set(file, { added: true, untracked: true });
    }
    const files = [];
    for (const [file, change] of changes) {
      const matches = rule.directory ? file.startsWith(`${rule.path}/`) : file === rule.path;
      if (!matches || !/\.md$/i.test(file)) continue;
      const fullPath = path.join(this.root, file);
      const stat = await lstat(fullPath).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (change.deleted && !stat) {
        files.push({ file, ...change, hash: null });
        continue;
      }
      // A directory link may locate the repository, but cannot pull external files into a rule.
      if (!stat?.isFile() || path.relative(fullPath, await realpath(fullPath)) !== '') continue;
      const hash = createHash('sha256').update(await readFile(fullPath)).digest('hex');
      files.push({ file, ...change, hash });
    }
    return files.sort((left, right) => left.file.localeCompare(right.file));
  }

  /** Commit only the reviewed files and remember the resulting commit for retry. */
  async commit(plan, summary) {
    if (!summary.trim() || /[\r\n]/.test(summary)) throw new Error('请填写一行提交说明。');
    const state = await this.check();
    const current = await this.snapshot(plan.rule);
    if (state.head !== plan.head || state.pending || !current.length || JSON.stringify(current) !== JSON.stringify(plan.files)) {
      throw new Error('文件或提交状态已变化，请重新打开弹窗核对清单。');
    }
    const newFiles = current.filter((entry) => entry.untracked).map(({ file }) => file);
    const backups = [];
    let marked = false;
    try {
      if (this.sync) await copyReviewed(this, current, backups);
      if (newFiles.length) {
        await git(this.root, 'add', '--intent-to-add', '--', ...newFiles);
        marked = true;
      }
      await git(this.root, 'commit', '--only', '-m', commitMessage(plan.rule, current, summary), '--', ...current.map(({ file }) => file));
    } catch (error) {
      if (this.sync && (await git(this.root, 'rev-parse', 'HEAD')).trim() === plan.head) {
        if (marked) await git(this.root, 'restore', '--staged', '--', ...newFiles);
        await restoreCopies(backups);
      }
      throw error;
    }
    const head = (await git(this.root, 'rev-parse', 'HEAD')).trim();
    await git(this.root, 'config', '--local', this.pendingKey, head);
    if (this.sync) {
      for (const rule of plan.rule.rules ?? [plan.rule]) await recordSync(this, rule, current, head, git);
    }
    return head;
  }

  /** Push the recorded commit by fast-forward to the reviewed destination. */
  async push(commit) {
    const state = await this.check();
    if (state.head !== commit) throw new Error('本地提交已经变化，请重新核对。');
    if (state.pending) {
      await git(this.root, 'push', '--no-follow-tags', '--', this.endpoint, `${commit}:${this.ref}`);
      await git(this.root, 'config', '--local', '--unset', this.pendingKey);
    }
  }
}

/** Use write when the review contains a new file and edit for revisions only. */
function commitMessage(rule, files, summary) {
  const type = files.some(({ added }) => added) ? 'write' : 'edit';
  return `${type}(${rule.scope}): ${summary.trim()}`;
}

module.exports = { Publisher, commitMessage, resolveRepository };
