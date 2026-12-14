const path = require('node:path');

const defaults = {
  mode: 'direct',
  repository: '',
  remote: 'origin',
  branch: 'main',
  rules: [
    { name: '文章', directory: true, path: 'content/posts', scope: 'articles' },
    { name: '随笔', directory: true, path: 'content/kotoba', scope: 'notes' },
    { name: '照片', directory: false, path: 'content/pages/photos.md', scope: 'photos' },
  ],
};

/** Load one vault's settings while keeping the example rules editable. */
function loadSettings(data) {
  const settings = { ...defaults, ...data };
  settings.rules = structuredClone(Array.isArray(settings.rules) ? settings.rules : defaults.rules);
  return settings;
}

/** Match only Markdown paths inside the configured repository. */
function validateRule(rule) {
  const name = rule.name.trim();
  const scope = rule.scope.trim();
  const relative = rule.path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(scope)) {
    throw new Error('请为每条发布规则填写名称和提交范围。范围可用字母、数字、连字符和下划线。');
  }
  if (
    !relative || path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative) ||
    /[:\x00-\x1f]/u.test(relative) ||
    relative.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
  ) {
    throw new Error(`「${name}」的路径必须是仓库内的相对路径。`);
  }
  if (!rule.directory && !/\.md$/i.test(relative)) {
    throw new Error(`「${name}」的单文件路径必须以 .md 结尾。`);
  }
  return { name, scope, path: relative, directory: Boolean(rule.directory) };
}

/** Normalize settings before saving or starting a publishing session. */
function validateSettings(input) {
  const repository = input.repository.trim();
  const remote = input.remote.trim();
  const branch = input.branch.trim();
  if (!repository) throw new Error('请在 Git Blog Publisher 设置中填写博客仓库位置。');
  if (!remote || !branch || /^-|\s/u.test(remote) || /^-|\s/u.test(branch)) {
    throw new Error('请填写有效的 Git 远端名和发布分支。');
  }
  if (!input.rules.length) throw new Error('请至少添加一条发布规则。');
  const mode = input.mode ?? 'direct';
  if (!['direct', 'sync'].includes(mode)) throw new Error('请选择发布模式。');
  const rules = input.rules.map((rule) => {
    const normalized = validateRule(rule);
    if (mode === 'sync' || rule.source?.trim()) {
      normalized.source = validateRule({ ...rule, path: rule.source || '', name: `${rule.name}的笔记来源` }).path;
    }
    return normalized;
  });
  return { mode, repository, remote, branch, rules };
}

module.exports = { loadSettings, validateRule, validateSettings };
