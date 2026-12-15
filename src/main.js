const path = require('node:path');
const { FileSystemAdapter, Modal, Notice, Plugin, PluginSettingTab, Setting } = require('obsidian');
const { Publisher, commitMessage } = require('./publisher.js');
const { loadSettings, validateSettings } = require('./settings.js');

/** 按选中的内容分类审核、提交并推送博客内容。 */
class PublishModal extends Modal {
  constructor(app, publisher, rules, onClose) {
    super(app);
    this.publisher = publisher;
    this.rules = rules;
    this.release = onClose;
    this.running = false;
  }

  /** 打开时读取文章清单，发现待推送提交时优先提供重试。 */
  async onOpen() {
    this.setTitle('发布博客');
    this.contentEl.createEl('p', { text: '正在检查博客仓库…' });
    try {
      const state = await this.publisher.check();
      if (state.pending) {
        this.showRetry(state.pending);
        return;
      }
      this.showCategories(state.head);
    } catch (error) {
      this.showError(error);
    }
  }

  /** 选择发布分类，再读取该分类里的文件。 */
  showCategories(head) {
    this.contentEl.empty();
    this.showTarget();
    const directories = this.rules.filter((rule) => rule.directory);
    const choices = [...this.rules];
    if (this.publisher.sync && directories.length > 1) {
      choices.push({ name: '合并发布', scope: 'blog', rules: directories });
    }
    for (const rule of choices) {
      const mapping = this.mapping(rule);
      new Setting(this.contentEl).setName(rule.name).setDesc(mapping).addButton((button) => button.setButtonText('查看变更').onClick(async () => {
        if (this.running) return;
        this.running = true;
        this.contentEl.empty();
        this.contentEl.createEl('p', { text: `正在检查${rule.name}…` });
        try {
          const files = await this.publisher.snapshot(rule);
          this.showReview({ head, rule, files });
        } catch (error) {
          this.showError(error);
        } finally {
          this.running = false;
        }
      }));
    }
  }

  /** 合并发布时列出全部来源和目标。 */
  mapping(rule) {
    if (!this.publisher.sync) return rule.path;
    return (rule.rules ?? [rule]).map((item) => item.source + ' → ' + item.path).join('、');
  }

  /** 显示所选分类的变更清单及提交说明。 */
  showReview(plan) {
    this.contentEl.empty();
    this.showTarget();
    const { rule, files } = plan;
    if (this.publisher.sync) this.contentEl.createEl('p', { text: this.mapping(rule) });
    new Setting(this.contentEl).setName(`发布${rule.name}`).addButton((button) =>
      button.setButtonText('换一类').onClick(() => {
        if (!this.running) this.showCategories(plan.head);
      }),
    );
    if (!files.length) {
      this.contentEl.createEl('p', { text: `没有待发布的${rule.name}改动。` });
      return;
    }
    this.contentEl.createEl('p', { text: `本次将提交 ${files.length} 个文件。` });
    const list = this.contentEl.createEl('ul', { cls: 'git-blog-publisher-files' });
    const deletions = files.filter((entry) => entry.deleted);
    const additions = files.filter((entry) => entry.added);
    const paired = new Set();
    for (const entry of deletions) {
      const matches = additions.filter((item) => item.hash === entry.original);
      if (matches.length === 1 && deletions.filter((item) => item.original === entry.original).length === 1) {
        const next = matches[0];
        const kind = path.dirname(entry.file) === path.dirname(next.file) ? '重命名' : '移动';
        list.createEl('li', { text: kind + ' · ' + entry.file + ' → ' + next.file });
        paired.add(next);
      } else {
        list.createEl('li', { text: '删除 · ' + entry.file });
      }
    }
    for (const entry of files) {
      if (!entry.deleted && !paired.has(entry)) list.createEl('li', { text: (entry.added ? '新增' : '修改') + ' · ' + entry.file });
    }
    if (deletions.length) {
      this.contentEl.createEl('p', { text: '将从仓库移除 ' + deletions.length + ' 个旧路径。请确认笔记已同步完整，并核对清单。' });
    }
    let summary = '';
    const input = new Setting(this.contentEl).setName('提交说明');
    const preview = this.contentEl.createEl('p');
    const status = this.contentEl.createEl('p', { attr: { role: 'status' } });
    new Setting(this.contentEl).addButton((button) => {
      button.setButtonText(this.publisher.sync ? '同步、提交并推送' : '提交并推送').setCta().setDisabled(true).onClick(async () => {
        if (this.running || !summary.trim()) return;
        this.running = true;
        button.setDisabled(true);
        status.setText('正在提交…');
        try {
          const commit = await this.publisher.commit(plan, summary);
          await this.tryPush(commit);
        } catch (error) {
          this.showError(error);
        } finally {
          this.running = false;
        }
      });
      input.addText((field) => field.setPlaceholder('例如 更新图床教程').onChange((value) => {
        summary = value;
        preview.setText(commitMessage(rule, files, value || '…'));
        button.setDisabled(this.running || !value.trim());
      }));
    });
    preview.setText(commitMessage(rule, files, '…'));
  }

  /** Show the pinned Git destination anywhere the user can approve a push. */
  showTarget() {
    this.contentEl.createEl('p', { text: `发布目标 ${this.publisher.target}` });
  }

  /** Report push completion or offer to retry the same commit. */
  async tryPush(commit) {
    this.contentEl.empty();
    this.showTarget();
    this.contentEl.createEl('p', { text: '正在推送到 Git 远端…' });
    try {
      await this.publisher.push(commit);
      this.contentEl.empty();
      this.contentEl.createEl('p', {
        text: `已推送 ${commit.slice(0, 7)} 到 ${this.publisher.target}。网站上线请查看托管平台。`,
        attr: { role: 'status' },
      });
    } catch (error) {
      this.showRetry(commit, error);
    }
  }

  /** 仅重试推送当前待发布提交。 */
  showRetry(commit, error) {
    this.contentEl.empty();
    this.showTarget();
    this.contentEl.createEl('p', { text: `本地提交 ${commit.slice(0, 7)} 已保留，可以重试推送。` });
    if (error) this.contentEl.createEl('p', { text: error.message });
    new Setting(this.contentEl).addButton((button) =>
      button.setButtonText('重试推送').setCta().onClick(async () => {
        if (this.running) return;
        this.running = true;
        button.setDisabled(true);
        try {
          await this.tryPush(commit);
        } finally {
          this.running = false;
        }
      }),
    );
  }

  /** 展示 Git 或文章状态错误。 */
  showError(error) {
    this.contentEl.empty();
    this.contentEl.createEl('p', { text: error.message, attr: { role: 'alert' } });
  }

  /** 释放按钮占用状态，已启动的任务结束后才接受下一次发布。 */
  onClose() {
    this.release(this);
  }
}

/** Edit the repository, destination and Markdown rules for this vault. */
class PublisherSettingsTab extends PluginSettingTab {
  /** Keep unsaved input separate from the settings used by an open publish dialog. */
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /** Render a fresh draft whenever the user opens settings. */
  display() {
    this.draft = structuredClone(this.plugin.settings);
    this.render();
  }

  /** Render fields and repeatable rule groups while preserving the current draft. */
  render() {
    const { containerEl, draft } = this;
    containerEl.empty();
    new Setting(containerEl).setName('Git Blog Publisher').setHeading();
    new Setting(containerEl).setName('发布模式').setDesc('确认发布后同步新增、修改、删除和路径变更。').addDropdown((control) =>
      control.addOption('direct', '直接发布').addOption('sync', '同步发布')
        .setValue(draft.mode).onChange((value) => {
          draft.mode = value;
          this.render();
        }),
    );
    for (const [key, title, description] of [
      ['repository', '本地博客仓库', '绝对路径、相对当前笔记库的路径，或指向仓库内目录的链接。笔记库本身在 Git 仓库内时可填 .'],
      ['remote', 'Git 远端名', '使用 git remote -v 里已有的名称。'],
      ['branch', '发布分支', '本地当前分支和远端发布分支使用同一名称。'],
    ]) {
      new Setting(containerEl).setName(title).setDesc(description).addText((control) =>
        control.setValue(draft[key]).onChange((value) => { draft[key] = value; }),
      );
    }
    new Setting(containerEl).setName('发布规则').setHeading().addButton((button) =>
      button.setButtonText('添加规则').onClick(() => {
        draft.rules.push({ name: '', scope: '', path: '', directory: true });
        this.render();
      }),
    );
    for (const [index, rule] of draft.rules.entries()) {
      const group = containerEl.createDiv({ cls: 'git-blog-publisher-rule' });
      new Setting(group).setName(`规则 ${index + 1}`).setHeading().addButton((button) =>
        button.setButtonText('移除').onClick(() => {
          draft.rules.splice(index, 1);
          this.render();
        }),
      );
      const fields = [['name', '显示名称'], ['path', '仓库内路径'], ['scope', '提交范围']];
      if (draft.mode === 'sync') fields.splice(1, 0, ['source', '笔记库内来源路径']);
      for (const [key, title] of fields) {
        new Setting(group).setName(title).addText((control) =>
          control.setValue(rule[key] ?? '').onChange((value) => { rule[key] = value; }),
        );
      }
      new Setting(group).setName('匹配方式').addDropdown((control) =>
        control.addOption('directory', '目录及子目录中的 Markdown').addOption('file', '单个 Markdown 文件')
          .setValue(rule.directory ? 'directory' : 'file')
          .onChange((value) => { rule.directory = value === 'directory'; }),
      );
    }
    new Setting(containerEl).addButton((button) => button.setButtonText('保存配置').setCta().onClick(async () => {
      button.setDisabled(true);
      try {
        const settings = validateSettings(draft);
        await this.plugin.saveData(settings);
        this.plugin.settings = settings;
        new Notice('已保存发布配置。');
      } catch (error) {
        new Notice(error.message);
      } finally {
        button.setDisabled(false);
      }
    }));
  }
}

/** Connect the configured vault to a local Git repository for publishing. */
module.exports = class BlogPublisherPlugin extends Plugin {
  /** Register desktop publishing entry points and the vault settings page. */
  async onload() {
    this.settings = loadSettings(await this.loadData());
    this.addSettingTab(new PublisherSettingsTab(this.app, this));
    this.addRibbonIcon('upload-cloud', '发布博客', () => void this.openPublisher());
    this.addCommand({
      id: 'publish-blog',
      name: '发布博客',
      callback: () => void this.openPublisher(),
    });
  }

  /** Resolve this vault's configured destination before opening the review. */
  async openPublisher() {
    if (this.opening || (this.modal && (!this.modal.closed || this.modal.running))) return;
    this.opening = true;
    try {
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter)) throw new Error('发布插件需要桌面版 Obsidian。');
      const settings = validateSettings(this.settings);
      const publisher = await Publisher.open(adapter.getBasePath(), settings);
      this.modal = new PublishModal(this.app, publisher, settings.rules, (modal) => { modal.closed = true; });
      this.modal.open();
    } catch (error) {
      new Notice(error.message);
    } finally {
      this.opening = false;
    }
  }
};
