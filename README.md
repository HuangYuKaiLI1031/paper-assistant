# Paper Assistant

**Paper Assistant 是依赖 [Orca](https://github.com/stablyai/orca) 的 LaTeX 论文工作台。** 润色、翻译、全文审阅、写作风格分析和智能改图通过本机 Orca CLI 调用你已配置的 Agent。请先安装 Orca 桌面版，并确保至少一个 Agent 能正常对话。`npm ci` 只安装本项目的依赖，不会安装 Orca 或提供模型额度。

不连接 Orca 时，仍可编辑文件、编译 LaTeX、在 PDF 上选句和定位源稿。

[安装](#install) · [使用](#usage) · [图文手册](docs/user-guide.md) · [常见问题](docs/user-guide.md#troubleshooting)

<a id="install"></a>

## 一、安装

以下以 Windows 10/11 为例。命令在 **PowerShell** 中执行。建议先用一个空文件夹试跑，确认工作台正常后再打开正式论文。

### 1. 安装 Orca，接通模型

1. 打开 [Orca 官方发布页](https://github.com/stablyai/orca/releases/latest)，在 Assets 中下载桌面安装包。普通 Intel 或 AMD 电脑选 `orca-windows-setup.exe`，Windows ARM 电脑选 `orca-windows-setup-arm64.exe`。名称含 `runtime` 的文件是运行时组件。
2. 安装并启动 Orca。选一个你有权限使用的 Agent，例如 Codex，按提示完成该 Agent 的安装和登录。
3. 在文件管理器中新建 `文档\PaperDemo`，或者选择已有的论文目录。在 Orca 中打开这个文件夹，发一条简短消息。收到正常回复后继续。测试消息可能消耗模型额度。
4. 按 `Win+X` 打开终端，选择 PowerShell。粘贴下面的命令，检查 Orca 的命令行工具。

```powershell
$orca = Join-Path $env:LOCALAPPDATA "Programs\orca\resources\bin\orca.exe"
Test-Path -LiteralPath $orca
& $orca --version
& $orca agent installed
```

默认安装时，依次会看到 `True`、版本号和已安装的 Agent 列表。若第一条检查返回 `False`，找到实际安装目录下的 `resources\bin\orca.exe`，按下例替换路径，然后在**同一个 PowerShell 窗口**继续安装和启动。

```powershell
$env:ORCA_CLI_COMMAND = "D:\Apps\Orca\resources\bin\orca.exe"
& $env:ORCA_CLI_COMMAND agent installed
```

如果每次都需要指定路径，可以在 Windows「编辑账户的环境变量」里新建用户变量 `ORCA_CLI_COMMAND`，填入上述可执行文件的完整路径。设置后重新打开终端和工作台。

### 2. 安装 Node.js 和论文工具

| 组件 | 安装方法 | 用途 |
| --- | --- | --- |
| [Node.js](https://nodejs.org/en/download) | 下载 **24 或更高版本**的 Windows 安装程序，保留 npm 和添加到 PATH 的选项 | 构建和启动工作台 |
| [TeX Live](https://tug.org/texlive/acquire-netinstall.html) | 下载 `install-tl-windows.exe`。首次安装建议选完整方案，已有 TeX 环境可先做下方检查 | 编译主稿、换刊和生成修订稿 |
| Poppler | 先检查下方三个 PDF 命令。缺少时可用 [Windows 预编译包](https://github.com/oschwartz10612/poppler-windows/releases/latest)，解压到固定位置，把包含这三个 `.exe` 的目录加入用户 `Path` | PDF 选句、定位和提取文献文本 |

装好后**重新打开 PowerShell**。如果上一步只临时设置了 `ORCA_CLI_COMMAND`，在新窗口重新执行该赋值。逐行检查工具。

```powershell
node --version
npm.cmd --version
latexmk -v
Get-Command xelatex, pdflatex
Get-Command pdfinfo, pdftotext, pdftoppm
```

第一行应为 `v24` 或更高，接下来应显示 npm 和 latexmk 的版本，以及编译引擎和 PDF 工具的路径。若命令找不到，先确认安装位置，再到 Windows「环境变量 → 用户变量 → Path → 新建」添加程序所在的**文件夹**，重新打开终端检查。

按需安装 [Git for Windows](https://git-scm.com/download/win) 用于版本管理，红蓝对比另需 `latexdiff`。修改可编辑图稿需要 Windows PowerShell 和支持 COM 的 Adobe Illustrator。在线文献功能需要网络访问 OpenAlex、arXiv 和相应的全文来源。

### 3. 下载项目，安装依赖

选一种方式即可。工具目录存放本项目，论文目录存放自己的 `.tex` 和插图，请分开管理。

**方式 A，下载 ZIP。** 在 [GitHub 项目页](https://github.com/HuangYuKaiLI1031/paper-assistant) 点「Code → Download ZIP」。解压后打开能同时看到 `package.json`、`scripts` 和 `src` 的那一层文件夹。在文件管理器地址栏输入 `powershell` 并回车。

**方式 B，使用 Git。** 在准备存放工具的目录打开 PowerShell，执行以下命令。私有仓库需要先登录有访问权限的 GitHub 账号。

```powershell
git clone https://github.com/HuangYuKaiLI1031/paper-assistant.git
Set-Location .\paper-assistant
```

两种方式接下来都在工具目录执行下面三行。第一行应返回 `True`。若安装或构建报错，先处理错误再继续。

```powershell
Test-Path .\package.json
npm.cmd ci --include=dev
npm.cmd run build
```

看到浏览器脚本及 HTML 元素检查通过，且没有构建错误，即可启动。`npm.cmd` 可避免 PowerShell 禁止执行 `npm.ps1` 的问题。使用浏览器工作台无需额外安装 MCP 技能。

### 4. 第一次启动并验证

下面的命令会在当前用户的「文档」目录准备示例文件夹。已有论文可把第一行换成 `$paper = "D:\Papers\My Paper"`，请先核对路径。

```powershell
$paper = Join-Path ([Environment]::GetFolderPath("MyDocuments")) "PaperDemo"
New-Item -ItemType Directory -Path $paper -Force | Out-Null
npm.cmd run workbench -- --dir "$paper"
```

浏览器应自动打开 [http://127.0.0.1:4321](http://127.0.0.1:4321)。确认顶栏「论文目录」与 Orca 中打开的目录一致，再到「助手 → 对话」刷新列表。能选中 Agent 并在「新会话」获得回复，说明工作台与 Orca 已连通。

若默认端口已有旧服务，保存编辑后用 `npm.cmd run workbench -- --dir "$paper" --port 4322`，打开 [http://127.0.0.1:4322](http://127.0.0.1:4322)。[停止后台服务和排错方法](docs/user-guide.md#setup)

<a id="usage"></a>

## 二、使用

![示例论文的文件树、LaTeX 源稿、交互式 PDF 和期刊审阅面板](docs/images/workbench.png)

### 1. 打开论文并编译

- **多轮构思新论文**时，切换顶栏「构思」模式（或右侧「助手 → 构思」），通过 5 步苏格拉底式多轮对谈明确研究切入方向、隐含假设翻转 (Bit-Flip)、可证伪贡献、核心图表骨架与逐节写作大纲，确认预演后可一键生成模块化 `main.tex` 与 `sections/*.tex`。
- **新建论文**时，也可点文件树上方的「新建文件」，输入 `main.tex`，选择「完整 LaTeX 论文骨架」，点「创建并打开」。也可以复制[手册里的练习稿](docs/user-guide.md#first-paper)。
- **打开另一篇论文**时，点「论文库 → 清空新建」，填项目名和论文目录的绝对路径，点「保存并切换」。以后从顶栏下拉框切换。
- **编译**前检查入口文件旁的「★主稿」，需要时点「设主稿」。选择模板要求的引擎，点「编译 PDF」。编辑章节时也可按 `Ctrl+Enter` 编译主稿。若文件已落盘但列表尚未更新，保存后等约 10 秒再刷新整个页面。

### 2. 在 PDF 上修改一句话

1. 选择「智能选句」，鼠标悬停预览范围，单击选中一句。双击选词，三击选段，拖动高亮两端的圆点微调。
2. 点「源稿」可定位到 LaTeX。点「润色」获取建议，或点「修改」写具体要求。核对「源稿原句」和候选方案后，点「同意修改并写入」。
3. 想积累多处意见时，按住 `Ctrl` 分别点击句子，再从批注篮「统一生成修改建议」。批量建议默认勾选同意，请先逐条核对再提交。

### 3. 按目标期刊审阅

点「目标期刊 → 绑定期刊，保留模板」。需要学习同类论文写法时，在「学术参考库 → 目标期刊参考库」设置研究大方向、文章类型和最近几年，点「自动采集并分析」。保持「润色与改稿时使用写作指南」开启，之后在「助手 → 审阅」核对刊名并发起审阅。

默认「智能审阅」让 Agent 读取所选 TeX 的临时快照，无法核验分节回执时自动改为源码分块。只想让 Agent 读文件可选「仅读文件」，禁止自动回退。文件读取仍会占用模型上下文。同一审阅会话内追问默认只补发改动。Orca 等待到期后工作台会继续等待原请求，无需重复提交。

只想了解建议原因时用「追问」。**「迭代」会先写入已同意项**，再处理下一轮修改要求。

### 4. 再次启动和查阅手册

以后可双击 [start-workbench.bat](start-workbench.bat) 或在工具目录运行 `npm.cmd run workbench`。如一直使用 4322 端口，运行 `npm.cmd run workbench -- --port 4322`。双击 `docs/user-guide.html` 即可离线阅读完整图文手册。

| 目标 | 工作台入口 |
| --- | --- |
| 动笔前多轮对谈定研究方向、核心图表与逐节大纲，一键生成模块化骨架 | 顶栏「构思」模式 / 右侧「助手 → 构思」 |
| 在 Markdown 大纲或中文草稿中划词辅助扩写/改写、中文润色、翻译学术英文 LaTeX 并三向插入 | Markdown 选中句子点「AI 辅助」（支持浮动窗 ⇄ 右侧边栏） / 写作模式顶条「AI 辅助写作」 |
| 按当前撰写章节随时查阅顶刊写作要诀与科研绘图十诫 | 副栏「写作锦囊」 / 写作模式顶条动态锦囊 |
| 只改摘要中的一句，核对改动范围 | [PDF 选句 → 润色或修改](docs/user-guide.md#polish) |
| 边读边记，最后一起提交 | [批注篮 → 统一生成修改建议](docs/user-guide.md#batch) |
| 按期刊筛选领域论文，学习目标期刊近几年的写法 | [学术参考库](docs/user-guide.md#library) |
| 根据目标期刊审阅，继续追问且减少重复发送 | [审阅](docs/user-guide.md#review) · [模型与用量](docs/user-guide.md#models) |
| 修改手绘组图，先看效果再决定如何保存 | [插图 → 放大与批注](docs/user-guide.md#figures) |
| 核对引用、生成三线表、检查缩写 | [学术工具箱](docs/user-guide.md#tools) |
| 按文件池筛选源稿/插图/表与数据/脚本、池体检、重命名自动同步引用与关联代码库产物同步 | 左侧文件栏「全部/源稿/插图/表/数据/脚本/草稿」·「池体检」·「学术工具箱 → 数据与协作」 |
| 并排缩略图/行级差异预览并恢复历史备份的插图与三线表，或将 XLSX 工作簿导出至 `data/*.csv` 数据池 | 左侧文件栏「备份恢复」·「学术工具箱 → 数据与协作 → 工作簿 / 脚本」 |
| 换刊、准备返修稿、连同历史图表恢复 Git 版本 | [目标期刊与模板](docs/user-guide.md#journal) · [版本与对比](docs/user-guide.md#versions) · [找回备份](docs/user-guide.md#recovery) |

### 数据和写入范围

论文直接在所选目录中编辑。选句、复制、定位、暂存批注都在本机完成。使用模型会把相应内容发送给所选服务，在线检索会发送查询或题录。常规论文文件备份在 `<论文目录>/tmp/backups/`。插图「直接覆盖（不备份）」成功后不保留旧版。请只编译可信项目，并为重要稿件另存独立备份。

### 5. 可选的 MCP 接入与开发测试

直接使用浏览器工作台可以跳过技能安装。需要在客户端调用编译、检索、差异对比或 Illustrator 工具时，请看[安装技能与配置 MCP](docs/user-guide.md#integration)。

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 监听 `src/` 并重建。更新已运行的服务需另行重启 |
| `npm run ui -- --dir "D:\Papers\My Paper" --port 4322` | 构建后在前台运行，按 `Ctrl+C` 停止 |
| `npm start` | 构建后启动 MCP stdio 服务 |
| `npm run typecheck`、`npm run lint`、`npm run format:check` | 检查类型、浏览器脚本和格式 |
| `npm test` | 在隔离目录执行基础测试 |
| `npm run test:full` | 增加 TeX、模板、Chrome 工作台等集成验证 |
| `npm audit`、`npm audit --omit=dev` | 分别检查全部依赖和生产依赖的已知问题 |

<details>
<summary>完整测试环境和单独运行方法</summary>

基础测试覆盖 `node:test` 单元用例和集成用例，使用临时构建、独立用户目录、合成样稿、本机 HTTP 桩以及模拟的 Orca 和 Illustrator。完整测试还调用真实 TeX、Poppler、Git、MCP stdio 和无头 Chrome。Windows 需要 `py -3.13`，其他平台使用 `python3`，对应 Python 中需要安装 `playwright`，本机需要 Chrome 稳定版。浏览器测试使用隔离的临时配置。`--tex` 和 `--ui` 同时启用时，还会从浏览器实际保存章节、编译主稿、渲染 PDF、补充全文和初始化 Git。

可单独运行 `node tests/run.mjs --ui --strict` 或 `node tests/run.mjs --tex --templates --strict`。追加 `--out <新文件路径>` 可保存 JSON 结果。测试会拒绝覆盖已有报告。

CVPR 的参考文献样式 `ieeenat_fullname.bst` 不随项目分发。缺少时，测试会检查标准模式安全中止和明确选择草稿后的预览。需要验证标准样式时，可从 [CVPR 作者工具包](https://github.com/cvpr-org/author-kit/blob/main/ieeenat_fullname.bst) 取得该文件，指定本地路径。该测试只把文件导入临时模板目录。

```powershell
npm run test:full -- --cvpr-style "D:\Templates\ieeenat_fullname.bst" --out "test-result.json"
```

</details>

### 真实联调

`npm test` 和 `npm run test:full` 不会发起真实模型回合。按需显式选择下列范围。

```powershell
npm run test:live -- --literature --browser
npm run test:live -- --journal
npm run test:live -- --orca
npm run test:live -- --review
npm run test:live -- --illustrator --browser
npm run test:live -- --all --out live-result.json
```

- `--literature` 通过真实 MCP 和工作台连接 arXiv、OpenAlex、出版方及开放仓储。测试会下载公开论文，使用 Poppler 检查全文。配合 `--browser` 可用独立 Chrome 配置测试两类文献卡片、全文链接和 BibTeX 核验，需要与完整测试相同的 Python 和 Playwright 环境。
- `--review` 单独调用真实 Orca Codex，用多文件长样稿检查后台文件审阅、未改稿追问和更新后的追问，会消耗模型额度并留下测试会话。
- `--journal` 在隔离目录用合成的生态学主稿、OpenAlex 和真实 Orca 验证自定义年份、写作指南、目标期刊审阅、选段润色、换刊隔离及领域多刊检索。会下载开放获取论文、消耗模型配额并保留测试会话。
- `--orca` 使用已安装的默认 Agent 创建聊天并发送合成内容，会消耗模型配额并保留会话。请先用本机 Orca 打开项目所在工作区。
- `--illustrator` 需要 Windows、已启动的 Illustrator 和 XeLaTeX 工具链。运行中请让测试图稿保持活动状态。程序会创建专用画板、检查另存副本，并核对原活动文档清单。测试仅对临时样稿验证确认流程，不执行任意模型脚本。配合 `--browser` 会在 Chrome 中实测两处圈选、取消重试、未保存原稿保护和紫色虚线另存，并在 Illustrator 中重开副本核验。附加组图测试覆盖嵌套分组、方案取消、预览后直接覆盖、备份后覆盖、同名文件并发保护和重开后可编辑性。
- `--all` 同时启用四组检查。Orca 还会获取 Illustrator 窗口截图，并把从文献库取得的公开编号写入测试图稿的结构化修改方案。程序核对修改内容、生成新图和带引文的论文，再重新打开 AI 文件。需要浏览器检查时可另加 `--browser`。
- `--out` 只写入新报告。临时样稿和工作台配置保存在项目内独立的 `tmp/pa-live-*` 目录。成功后自动清理，失败时保留现场。`--keep` 可保留成功的样稿。保留目录可能含本机路径、窗口截图和论文全文，分享前请核对。
