<div align="center">
  <img src="res/favicon.svg" width="64" height="64" alt="DownGit">
  <h1>DownGit</h1>
  <p><strong>把 GitHub 的任意角落，打包带走。</strong></p>
  <p>粘贴仓库、目录或单个文件的链接，在浏览器内直接打包为 ZIP，也可以生成打开即下载的分享链接。</p>
  <p><a href="https://downgit.gw124.com/">在线体验</a> · <a href="#下载选项">下载选项</a> · <a href="#本地开发">本地开发</a></p>
</div>

<p align="center">
  <img src="docs/preview-light.png" alt="DownGit 浅色主题：黑白双色界面、链接输入框与下载按钮" width="880">
</p>

<details>
<summary>查看深色主题与移动端预览</summary>
<p align="center">
  <img src="docs/preview-dark.png" alt="DownGit 深色主题" width="880"><br><br>
  <img src="docs/preview-mobile.png" alt="DownGit 移动端" width="300">
</p>
</details>

## 能做什么

- **仓库、目录、单文件**：支持 `github.com/owner/repo`、`/tree/<ref>/<path>` 与 `/blob/<ref>/<path>`，也兼容 GitHub 的 `/raw/` 地址。
- **直接下载 ZIP**：目录保留原有层级，单文件单独装进 ZIP；整个仓库或分支根目录交给 GitHub 生成原生归档。
- **生成分享链接**：复制一个链接，别人打开即可自动开始下载；链接会携带自定义文件名与顶层文件夹设置。
- **自定义下载**：可设置 ZIP 名称、是否保留顶层文件夹，以及顶层文件夹的名称。
- **完整的状态反馈**：解析、读取目录、下载文件、压缩、完成都有分阶段提示；支持取消、失败重试与关闭提示。
- **黑白双主题**：简洁的黑白双色视觉，默认跟随系统，也可手动切换并记住选择；适配桌面与手机。
- **在线字体**：接入 [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) 作为全局主字体，[Orbitron](https://fonts.google.com/specimen/Orbitron) 用于品牌字标、数字与技术标签。
- **零后端、零构建**：纯静态站点，没有账号、没有服务端存储、没有上传文件；只保留必要的本地 JSZip 依赖。

## 这次优化了什么

| 方向 | 改动 |
| --- | --- |
| UI | 重做为克制的黑白编辑感界面：粗体中文标题、黑色强调块、细线卡片与点阵背景；补齐深色主题、移动端布局、键盘焦点、读屏文本与减弱动效支持。 |
| 旧依赖 | 移除 AngularJS 1.5、jQuery、Bootstrap、ngRoute、angular-toastr、FileSaver 及已下线的 rawgit CDN；改用原生 ES Modules，并内置 JSZip 3.10.1。 |
| 下载逻辑 | 由「每个目录 / 文件各调一次 Contents API」改为：解析 ref → 定位提交 → 只读取目标子树的 Git Trees API → 用不可变提交 SHA 下载原始文件。目录再大也不会被仓库其它部分拖累。 |
| 正确性 | 修复非默认分支、带 `/` 的分支名、`422` 无效 ref、目录子路径拼接、文件 / 目录 / 归档分支遗漏、失败后静默生成残缺 ZIP、任务状态卡死等问题。 |
| 可靠性 | 每个任务独立状态；限制并发；对不稳定请求退避重试；任一文件失败则终止整个任务，不保存半成品；取消会中止在途请求；压缩结果做路径穿越防护。 |
| 功能 | 新增自定义 ZIP 名、顶层文件夹开关与重命名、一键粘贴 / 清空 / 复制、分享链接自动下载、原版 `fileName` / `rootDirectory` 参数兼容、旧版未编码链接兼容、分阶段进度与百分比。 |
| 工程 | URL 解析、下载引擎、界面控制拆分为独立模块；新增 20 项无需联网的自动化测试；README 重写并加入实机截图。 |

## 使用方法

1. 在 GitHub 打开公开的仓库、目录或文件页面，复制浏览器地址栏的链接。
2. 粘贴到 DownGit 输入框。下方会即时显示识别结果。
3. 点击 **下载 ZIP**，等待状态面板提示保存完成。
4. 如需分享，点击 **生成分享链接** 并复制；对方打开后会自动开始下载。

输入框还支持：

- 省略 `https://`，例如 `github.com/GWen124/DownGit/tree/main/app`；
- 带 `?plain=1`、`#L10` 等查询或行号片段的文件链接；
- 直接粘贴 DownGit 自己生成的分享链接（会还原 GitHub 地址与下载选项）。

### 下载选项

展开输入卡片底部的「下载选项」即可设置：

| 选项 | 说明 |
| --- | --- |
| ZIP 文件名 | 可省略。填写 `My Project` 或 `My Project.zip` 都会得到 `My Project.zip`。非法路径字符会替换为 `-`，过长的名称会截断。 |
| 保留顶层文件夹 | 仅用于目录。开启后 ZIP 内先包一层目录；关闭后目录内容直接位于 ZIP 根目录。 |
| 顶层文件夹名称 | 开启「保留顶层文件夹」时可选。留空使用 GitHub 上的原目录名；支持安全的嵌套名称，如 `release/v2`。 |

> 整个仓库、`/tree/<ref>` 分支根目录直接由 GitHub 生成归档，因此 GitHub 会决定归档内部结构，不套用上述重命名。单文件始终以自身文件名放在 ZIP 根目录，`rootDirectory` 对它不生效。

## 分享链接格式

```text
https://downgit.gw124.com/#/home?url=<编码后的 GitHub 地址>&fileName=<可选>&rootDirectory=<可选>
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `url` | 是 | GitHub 仓库、目录或文件地址。生成时会去掉跟踪参数并规范化。 |
| `fileName` | 否 | ZIP 的基础名称，不含或含 `.zip` 均可；最终总会得到 `.zip`。 |
| `rootDirectory` | 否 | 目录归档的顶层文件夹设置：省略或 `true` 保留默认目录名；`false` 不保留；其他文本作为自定义文件夹名。 |

示例：

```text
# 下载 app 目录，ZIP 名为 Front End Assets.zip，顶层文件夹改名为 client
https://downgit.gw124.com/#/home?url=https%3A%2F%2Fgithub.com%2FGWen124%2FDownGit%2Ftree%2Fmain%2Fapp&fileName=Front+End+Assets.zip&rootDirectory=client

# 只下载 README.md，命名为 Legacy.Readme.zip
https://downgit.gw124.com/#/home?url=https%3A%2F%2Fgithub.com%2FGWen124%2FDownGit%2Fblob%2Fmain%2FREADME.md&fileName=Legacy.Readme&rootDirectory=false
```

所有值都会安全编码；旧版生成的未编码 `#/home?url=...` 链接仍可直接打开。

## 边界与限制

- 仅支持 **公开仓库**，不支持私有仓库、GitHub Enterprise 或需要登录的内容。
- GitHub 对匿名 REST API 限制为每小时 60 次（按 IP）。一次常规目录下载通常消耗 3 次 API 请求（仓库信息、提交、目录树），原始文件与 GitHub 原生归档不占这个额度。额度用完时界面会提示预计恢复时间。
- 单次递归目录树最多约 10 万个条目 / 7 MB；超出时不会悄悄漏文件，而是提示改下更小的子目录。
- Git 子模块不会被递归下载，完成提示会标明已跳过的数量；Git LFS 文件下载的是仓库中保存的指针内容。
- 单次下载的文件会同时存在于内存与 JSZip 中；特别大的目录建议拆成子目录分别下载。
- 字体从 Google Fonts 在线加载；无法访问时会自动回退到本机中文无衬线字体，功能不受影响。

## 本地开发

无需安装依赖、无需打包：

```bash
# 任选其一启动静态服务器
npm start
# 或
python3 -m http.server 4174

# 打开 http://localhost:4174
```

运行测试（Node.js 18+，完全离线，使用模拟 GitHub 响应与真实 JSZip）：

```bash
npm test
```

### 目录结构

```text
index.html                 页面语义结构、在线字体与静态图标
app/
  main.js                  主题、输入、选项、分享链接、进度与任务控制
  github-url.js             纯函数：GitHub 地址解析、分享链接编解码
  downloader.js             下载引擎：ref 解析、Git Trees、并发下载、ZIP、安全与错误映射
  style.css                 黑白双主题设计令牌与响应式样式
lib/
  jszip.min.js              本地内置的 JSZip 3.10.1（MIT / GPLv3）
  jszip.LICENSE.markdown    JSZip 完整许可文本
res/favicon.svg             新黑白图标
tests/                      node:test 单元测试与回归用例
docs/                       README 使用的实机预览图
```

## License 与致谢

- 本项目基于 [GWen124/DownGit](https://github.com/GWen124/DownGit) 优化，原始项目来自 [Minhas Kamal 的 DownGit](https://github.com/MinhasKamal/DownGit)，遵循 [MIT License](LICENSE)。
- ZIP 能力由 [JSZip](https://stuk.github.io/jszip/) 提供。
- 字体版权归各自作者所有，分别遵循 SIL Open Font License。
