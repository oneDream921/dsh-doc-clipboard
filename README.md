# dsh-doc-clipboard

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的文档预览工具栏加三个按钮：

1. **复制原文到剪贴板** —— 把当前文件磁盘上的原文（含 Markdown 标记）写入剪贴板；
2. **用剪贴板替换整篇** —— 读系统剪贴板全文，整篇覆盖当前文件（写入前弹确认框），预览自动刷新；
3. **撤销上一次替换** —— 还原到替换前的内容，只保留一步。

按钮以一小条浮动在文章正文的右上角，紧贴工具栏下方；工具栏自带的控件保持原样。

## 安装

```sh
# 让 Harness 里的 agent 执行，或直接在「插件」页用「添加插件」选择本目录
plugin_manager install_bundle <本目录绝对路径>
```

安装后新开一个会话生效。本插件没有第三方依赖，不需要构建步骤。

## 使用

在右侧「文件」标签页点开一个文本文件（`.md`、`.txt`、代码文件等），正文右上角即出现三个按钮（左起：复制原文 / 用剪贴板替换整篇 / 撤销）。按钮消失的两种情况：文件是二进制/富文档后缀，或预览拿不到文件绝对路径。

## 限制

- 预览是只读的：没有光标，第一个按钮是**整篇替换**，不是插入到光标处。
- 撤销只保留一步，记录在进程内存中，Harness 重启即清空。
- 只允许写入已注册工作区内的文件；工作区外一律拒绝。
- 单次文本上限 8 MiB；超出报错，不截断。
- 剪贴板：页面 API 优先；桌面端权限被拒时回退到系统命令（macOS `pbpaste`/`pbcopy`、Windows PowerShell、Linux `wl-clipboard`/`xclip`/`xsel`）。

粘贴时优先读取剪贴板的富文本 HTML 并转成 Markdown（类似 Typora 的粘贴），在 `.md` 文件上保留标题、列表、链接与表格结构；非 Markdown 文件仍写纯文本。

细节和实现说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 结构

```
.
├── package.json          # bundle 清单（dsh.bundle.patch + dsh.client）
├── cordis.patch.yml      # 插入 doc-clipboard 这一行
├── index.js              # Host 半边：/dsh-doc-clipboard/v1/* 路由 + 文件读写 + 剪贴板
├── client.js             # Client 半边：三个按钮与插槽注册
├── locale/{en,zh}.json   # 插件页显示用的标题与描述
├── docs/DETAIL.md        # 插件详情文档
└── icon.svg              # 插件图标
```

## 许可

尚未选择许可证。发布到 GitHub 前请自行补一个 `LICENSE`（MIT 或与你其他项目一致的条款）。
