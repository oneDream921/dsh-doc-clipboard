# dsh-doc-clipboard

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的文档预览加三个剪贴板按钮，并支持 Typora 式的富文本粘贴。

| 按钮 | 行为 |
| --- | --- |
| 复制原文到剪贴板 | 把当前文件在磁盘上的原文（含 Markdown 标记、frontmatter，不做渲染）写入剪贴板 |
| 用剪贴板替换整篇 | 读剪贴板内容整篇覆盖当前文件；写入前弹确认框，可撤销一步 |
| 撤销上一次替换 | 还原到替换前的内容 |

三个按钮横排成一小条，浮动在文章正文右上角；工具栏自带的 `Markdown / 刷新 / 换行` 控件位置不变，右侧文件栏展开或收起时，这一小条会跟着正文一起左右移动。

## 特性

- **Typora 式粘贴**：在 `.md` / `.markdown` 文件上优先读取剪贴板的富文本 HTML，转成 Markdown 再写入，标题、列表、链接、表格、代码块都保留结构；非 Markdown 文件仍写纯文本。
- **不动原生工具栏**：插槽里只放一个 0x0 的锚点（用负外边距抵消 flex gap），按钮组再绝对定位到正文右上角。
- **写前确认**：整篇覆盖是破坏性操作，弹窗里会标出这次用的是富文本还是纯文本，支持 Escape 或点遮罩取消。
- 无第三方运行时依赖，不发外部网络请求，无遥测。

## 安装

在 Harness 的「插件」页点「添加插件」，选择本仓库目录；或者让 agent 执行：

```sh
# 把 <本仓库绝对路径> 换成你 clone 下来的目录
plugin_manager install_bundle <本仓库绝对路径>
```

安装后刷新页面（⌘R）或新开会话生效。

## 限制

- **只读预览**：Harness 的文档面板不是编辑器，没有光标和选区，所以是「整篇替换」而不是「插入到光标处」。
- **撤销只有一步**：记录在 Harness 进程内存里，重启即清空。
- **只碰已注册工作区**：读写都限定在 profile 已注册的工作区目录内；工作区外的文件会被拒绝。
- 单次文本上限 8 MiB，超出直接报错，不截断。
- **富文本 HTML 读取目前仅 macOS**（`osascript` + `NSPasteboard`）；Windows / Linux 只有纯文本兜底。
- 二进制与富文档后缀（图片、PDF、Office、压缩包、音视频、字体）下按钮自动隐藏。

## 安全

- Client 只调用本机 Host 注册的路由 `/dsh-doc-clipboard/v1/*`，校验同源与 `application/json` 请求体，拒绝跨站请求。
- 读写路径必须落在已注册工作区内；写入沿用会话的沙箱模式，会话是只读时照样拒绝。
- 不收集任何数据，不发外部请求。

## 兼容性

这是一个非官方插件，依赖 Harness 公开插槽之外的一些内部细节：

- 插槽：`sidebar.right.tab.document.actions`、`shell.overlay`；
- 预览内部的 `data-textpreview-*` 标记，只用来量正文右边缘做自适应定位。

实测版本：**DeepSeek Harness 0.2.2-rc.5（Desktop profile）**。Harness 升级后如果这些插槽或标记变动，可能出现按钮不显示、或浮动条退回贴右边的情况；遇到问题请开 issue 并附上 Harness 版本号。

## 结构

```
.
├── package.json          # bundle 清单（dsh.bundle.patch + dsh.client）
├── cordis.patch.yml      # 插入 doc-clipboard 这一行
├── index.js              # Host 半边：本机路由、文件读写、剪贴板、HTML 读取
├── client.js             # Client 半边：三个按钮、HTML→Markdown、自适应定位
├── locale/{en,zh}.json   # 插件页标题与描述
├── docs/DETAIL.md        # 插件详情文档
└── icon.svg              # 插件图标（自绘）
```

## 贡献

欢迎 issue 与 PR。提 PR 前请先读 [CONTRIBUTING.md](CONTRIBUTING.md)：里面写了本地安装自测流程、代码约定（无第三方依赖、路由与路径围栏、主题 token）以及不接受哪些改动。

## 许可

[MIT](LICENSE)
