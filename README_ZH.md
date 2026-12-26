# Autobahn 中文使用指南

> **把看板直接装进你的 Markdown 文件里。** 零第三方依赖、纯本地运行、`BACKLOG.md` 即唯一数据源——可以用浏览器拖拽，也可以用 VS Code / Obsidian / AI 助手直接编辑同一个文件。

## 为什么好用

- **零锁定、零数据库**：所有任务就是普通的 `BACKLOG.md` 二级标题块（`## TASK-001 · 标题`），直接纳入 Git 或放进本地笔记目录。
- **Windows / 中日韩全文友好**：原生支持 UTF-8（含 BOM）与 Windows `CRLF (\r\n)` 无损保留；支持中文标题、中文标签、中文字段别名（`**状态：**` / `**优先级：**` / `**标签：**` / `**截止：**` / `**大小：**`）。
- **实时双向同步**：在外部编辑器修改 `BACKLOG.md` 后，浏览器界面通过 SSE 自动刷新，无需手动 F5。
- **安全可撤回**：内置写入串行队列 + 原子替换 + 30 步 **Undo 撤回栈**（`u` 或 `Ctrl+Z`），误拖、误删一键还原。

---

## 快速上手（Windows / PowerShell）

要求 **Node.js 18+**（无需 `npm install`）：

```powershell
# 1. 用自带示例看板体验
node server.mjs example --open

# 2. 指向你自己的笔记 / 项目目录（若无 BACKLOG.md 会自动初始化模板）
node server.mjs D:\Notes\MyProject --init --open

# 3. 自定义端口与看板文件
node server.mjs D:\Notes --backlog TODO.md --port 4800 --open

# 4. 直接导出命令行摘要 / Excel 兼容 CSV（带 UTF-8 BOM）
node server.mjs D:\Notes --export md
node server.mjs D:\Notes --export csv --bom > board.csv
```

---

## 看板语法速查

```markdown
## Now

## 本周焦点
同一时间只推进最重要的 2 件事。

## TASK-001 · 制作双语歌词字幕
- **Status:** open        # 也可用 **状态：**，以 done/shipped/已完成 开头会自动归入 Shipped；以 blocked/阻塞 开头会标为阻塞
- **Priority:** P1          # 也可用 **优先级：**（P0 / P1 / P2 / P3 / 高 / 中 / 低）
- **Size:** M               # 也可用 **大小：** / **工时：**
- **Due:** 2026-12-31       # 也可用 **截止：**（到期未完成自动高亮 Overdue）
- **Tags:** video, lrc      # 也可用 **标签：**，支持多标签筛选
- **Done means:**
  - [x] 导入 LRC 时间轴
  - [ ] 导出双语 SRT

## Next

## Later
```

---

## 界面功能与快捷键

| 快捷键 | 功能 |
| --- | --- |
| `/` | 聚焦搜索框（按 ID / 标题 / 标签 / 状态 / 正文实时过滤） |
| `n` | 打开新建卡片弹窗（支持指定泳道、优先级、工时、截止日期、标签） |
| `u` / `Ctrl+Z` | 撤回上一次看板操作（移动、改状态、编辑、删除、新建） |
| `t` | 切换深色 / 浅色（Dark / Light）主题 |
| `c` | 切换紧凑 / 舒适（Compact / Normal）卡片密度 |
| `Ctrl+S` | 在编辑卡片或 Markdown 文档时立即保存 |
| `Esc` | 关闭当前弹窗或取消焦点 |
| `?` | 打开快捷键帮助 |

### 实用交互一览

- **拖拽到 `Shipped` 列**：直接将任意卡片拖入最右侧 `Shipped` 列即可标记为完成（自动写入 `done (YYYY-MM-DD)`）；从 `Shipped` 拖回普通列自动重新打开。
- **卡片详情页交互**：点击任意卡片可直接勾选 `- [ ]` 复选框、一键 **Mark Done / Block / Move Lane / Edit / Duplicate / Delete**。
- **多看板与文档编辑**：若目录内有多个包含泳道的 `.md` 文件，顶部会自动出现看板切换下拉框；其余 `.md` 文件以标签页展示并可就地高亮编辑（支持点击 `+ New doc` 新建文档）。
- **导出**：右上角 `Export` 支持导出为 `Markdown` 周报、`JSON` 或带 UTF-8 BOM 的 Excel `CSV`。

---

## 运行自动化测试

```powershell
npm test
# 或
node --test tests/*.test.mjs
```
