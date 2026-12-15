const { createHash } = require('node:crypto');
const { lstat, mkdir, readFile, readdir, unlink, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { validateRule } = require('./settings.js');

/** Compare editor content independently of the checkout's line ending policy. */
function digest(bytes) {
  return createHash('sha256').update(bytes.toString('utf8').replaceAll('\r\n', '\n')).digest('hex');
}

/** Reject linked ancestors as well as linked files, including dangling links. */
async function inspect(root, relative) {
  let current = root;
  let stat;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    try {
      stat = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`同步发布需要真实文件或目录，请检查 ${relative}`);
  }
  return stat;
}

/** Collect Markdown only from the configured vault path, skipping hidden directories. */
async function sources(root, relative, directory) {
  const stat = await inspect(root, relative);
  if (!stat || !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error(`请检查笔记库中的来源路径 ${relative}`);
  }
  if (!directory) return [relative];
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await sources(root, child, true));
    if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(child);
  }
  return files;
}

/** Bind the last known identical revision to this vault, destination and mapping. */
function baselineKey(publisher, rule) {
  const key = JSON.stringify([publisher.pendingKey, publisher.vaultRoot, rule.source, rule.path]);
  return `git-blog-publisher.${digest(key)}.baseline`;
}

/** 旧版基准只记录提交，不能据此推断仓库独有的文件也曾在笔记库中。 */
async function managedPaths(publisher, rule, git) {
  const key = baselineKey(publisher, rule).replace(/baseline$/, 'managed');
  const raw = await git(publisher.root, 'config', '--local', '--get', key).catch((error) => {
    if (error.code === 1) return '[]';
    throw error;
  });
  const paths = new Set(JSON.parse(raw));
  return {
    paths,
    async save() {
      const value = JSON.stringify([...paths].sort());
      if (value !== raw.trim()) await git(publisher.root, 'config', '--local', key, value);
    },
  };
}

/** 仅在提交成功后登记新增路径并移除已删除的路径。 */
async function recordSync(publisher, rule, files, head, git) {
  if (rule.directory) {
    const managed = await managedPaths(publisher, rule, git);
    for (const entry of files) {
      if (!entry.file.startsWith(rule.path + '/')) continue;
      if (entry.deleted) managed.paths.delete(entry.file);
      else managed.paths.add(entry.file);
    }
    await managed.save();
  }
  await git(publisher.root, 'config', '--local', baselineKey(publisher, rule), head);
}

/** Review without copying. Existing divergent files require a known common revision. */
async function reviewSync(publisher, rawRule, git) {
  const rule = validateRule(rawRule);
  const source = validateRule({ ...rule, path: rawRule.source }).path;
  const vault = publisher.vaultRoot;
  const root = publisher.root;
  const sourcePath = path.join(vault, source);
  const targetPath = path.join(root, rule.path);
  for (const relative of [path.relative(sourcePath, targetPath), path.relative(targetPath, sourcePath)]) {
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
      throw new Error('同步发布的来源与目标必须分开。');
    }
  }
  const key = baselineKey(publisher, rawRule);
  const baseline = await git(root, 'config', '--local', '--get', key).then((value) => value.trim(), (error) => {
    if (error.code === 1) return '';
    throw error;
  });
  const head = (await git(root, 'rev-parse', 'HEAD')).trim();
  const changed = baseline && baseline !== head
    ? await git(root, 'diff', '--name-only', '--no-renames', '-z', baseline, head, '--', rule.path)
    : '';
  const external = new Set(changed.split('\0').filter(Boolean));
  const dirty = await git(root, 'status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all', '--', rule.path);
  const local = new Set(dirty.split('\0').filter(Boolean).map((entry) => entry.slice(3)));
  const files = [];
  const managed = rule.directory ? await managedPaths(publisher, rawRule, git) : null;
  const missing = new Set(managed?.paths);
  for (const note of await sources(vault, source, rule.directory)) {
    const file = rule.directory ? `${rule.path}/${note.slice(source.length + 1)}` : rule.path;
    missing.delete(file);
    const target = await inspect(root, file);
    if (local.has(file) || (target && !target.isFile())) {
      throw new Error(`仓库有未提交的改动或路径冲突，请先核对 ${file}`);
    }
    const hash = digest(await readFile(path.join(vault, note)));
    const original = target ? digest(await readFile(path.join(root, file))) : null;
    if (hash === original) {
      managed?.paths.add(file);
      external.delete(file);
      continue;
    }
    if (external.has(file) || (!baseline && target)) {
      throw new Error(`仓库版本与笔记未对齐，请先合并 ${file} 到笔记并核对两边内容。`);
    }
    if (!target) {
      const ignored = await git(root, '--no-literal-pathspecs', 'check-ignore', '--quiet', '--', file).then(() => true, (error) => {
        if (error.code === 1) return false;
        throw error;
      });
      if (ignored) throw new Error(`仓库已忽略 ${file}，请检查 .gitignore。`);
    }
    files.push({ file, note, hash, original, added: !target, untracked: !target });
  }
  // 只处理 Git 跟踪且曾与当前来源对齐的文章，拒绝链接和未提交修改。
  if (missing.size) {
    const tracked = await git(root, 'ls-files', '-z', '--', rule.path);
    for (const file of tracked.split('\0')) {
      if (!missing.has(file) || !file.startsWith(rule.path + '/') || !/\.md$/i.test(file)) continue;
      const note = source + file.slice(rule.path.length);
      if (await inspect(vault, note)) throw new Error('请核对来源路径或文件名大小写 ' + note);
      if (!baseline || local.has(file) || external.has(file) || !(await inspect(root, file))?.isFile()) {
        throw new Error('仓库文件有变化，请先核对 ' + file);
      }
      const original = digest(await readFile(path.join(root, file)));
      files.push({ file, note, original, deleted: true, hash: null });
    }
  }
  if (external.size) throw new Error(`仓库更新了 ${external.values().next().value}，请先核对笔记。`);
  await managed?.save();
  if (!files.length && baseline !== head) await git(root, 'config', '--local', key, head);
  return files.sort((left, right) => left.file.localeCompare(right.file));
}

/** Copy reviewed bytes only, retaining originals until Git accepts the commit. */
async function copyReviewed(publisher, files, backups) {
  for (const entry of files) {
    const source = await inspect(publisher.vaultRoot, entry.note);
    const target = path.join(publisher.root, entry.file);
    const exists = await inspect(publisher.root, entry.file);
    const original = exists ? await readFile(target) : null;
    if ((original ? digest(original) : null) !== entry.original) {
      throw new Error(`内容已变化，请重新核对 ${entry.file}`);
    }
    if (entry.deleted) {
      if (source) throw new Error('笔记已恢复，请重新核对 ' + entry.note);
      await unlink(target);
      backups.push({ target, original, hash: null });
      continue;
    }
    const bytes = await readFile(path.join(publisher.vaultRoot, entry.note));
    if (digest(bytes) !== entry.hash) {
      throw new Error(`内容已变化，请重新核对 ${entry.file}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: original ? 'w' : 'wx' });
    backups.push({ target, original, hash: entry.hash });
  }
}

/** Roll back our copies only while they still match the reviewed content. */
async function restoreCopies(backups) {
  for (const { target, original, hash } of backups.reverse()) {
    if (hash === null) {
      // 提交失败后只恢复仍然缺失的文件，保留并发写入的内容。
      await writeFile(target, original, { flag: 'wx' }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      continue;
    }
    if (digest(await readFile(target)) !== hash) continue;
    if (original) await writeFile(target, original);
    else await unlink(target);
  }
}

module.exports = { baselineKey, recordSync, reviewSync, copyReviewed, restoreCopies };
