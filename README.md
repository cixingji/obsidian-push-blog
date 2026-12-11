# Git Blog Publisher

在桌面版 Obsidian 里核对 Markdown 修改、填写提交说明，再提交并推送到博客的 Git 仓库。每个笔记库可以配置一个博客仓库和多条发布规则。适用于 Next.js、Hugo、Jekyll 等从 Git 读取 Markdown 的静态站。

Review, commit, and push selected Markdown changes from desktop Obsidian. Configure one local Git repository per vault, then define publishing rules by Markdown file or directory.

## 安装

1. 安装桌面版 Obsidian 和 Git，确认桌面端能在 `PATH` 中找到 `git`。在终端用自己的 Git 凭据确认可以读取和推送博客分支。插件沿用 Git 的提交身份和登录状态。
2. 下载 [Git Blog Publisher 1.0.0 安装包](https://github.com/cixingji/obsidian-push-blog/raw/refs/tags/1.0.0/install/git-blog-publisher-1.0.0.zip)。解压后将 `git-blog-publisher` 文件夹放入笔记库的 `.obsidian/plugins/`。目录内应直接有 `manifest.json`、`main.js`、`styles.css`。
3. 在 Obsidian 的第三方插件中启用 **Git Blog Publisher**。打开它的设置页，填写下方信息并点「保存配置」。

## 配置

| 设置 | 填写方式 |
| --- | --- |
| 本地博客仓库 | 绝对路径（如 `D:\Sites\my-blog`）、笔记库内的相对路径，或指向仓库内目录的链接。博客仓库就是当前笔记库时，填 `.`。沿用 Windows 的 `博客内容` 目录联接时，填 `博客内容`。 |
| Git 远端名 | `git remote -v` 中的名称，默认 `origin`。远端需有唯一的推送地址。 |
| 发布分支 | 默认 `main`。本地当前分支和远端已存在的发布分支需同名。新仓库请先在终端完成首次推送。 |
| 发布规则 | 填显示名称、仓库内相对路径和提交范围。选择匹配单个 `.md` 文件，或匹配目录及子目录中的 Markdown。 |

示例规则可以直接编辑、增加或移除。

| 显示名称 | 路径 | 匹配方式 | 提交范围 |
| --- | --- | --- | --- |
| 文章 | `content/posts` | 目录 | `articles` |
| 随笔 | `content/kotoba` | 目录 | `notes` |
| 照片 | `content/pages/photos.md` | 单文件 | `photos` |

旧版「春酲博客发布」的目录联接可以沿用。安装通用版后手动填写设置，确认可以打开发布清单后，可关闭旧版插件，避免界面出现两个发布按钮。

## 发布

1. 写好并保存要发布的 Markdown。在左侧点「发布博客」，或者从命令面板运行同名命令。
2. 选一条规则，核对实际远端、分支以及本次新增和修改的文件。输入提交说明，再点「提交并推送」。
3. 有新增文件时提交形如 `write(articles): 发布新文章`，只修改已有文件时形如 `edit(photos): 添加十二月照片`。规则之外的已暂存文件仍留在暂存区。删除或重命名请在终端核对并提交。
4. 推送失败时可重试原提交。如果 GitHub、GitLab 等远端收到提交后会触发托管构建，请去托管平台查看部署状态。

若插件提示分支有其他提交差异，请在终端先运行 `git status` 并按实际情况同步分支。HTTPS 凭据或 SSH 密钥首次需要授权时，先在终端走完交互登录。配置按笔记库保存。更换电脑时，检查本机路径和 Git 登录再发布。

## 开发

使用 Node.js 22 或更高版本。

```sh
npm ci
npm test
npm run build
```

测试使用临时本地 Git 仓库验证发布范围、远端变化、重试和路径配置。构建产物在 `dist/main.js`。手动安装时，将它以 `main.js` 文件名与仓库根目录的 `manifest.json`、`styles.css` 一起放入插件目录。

- [术语](GLOSSARY.md)
- [一次审核对应一个发布目标](docs/adr/0001-bind-review-to-one-git-destination.md)
- [MIT 许可证](LICENSE)
