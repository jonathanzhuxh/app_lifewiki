# LifeWiki (`app_personal_wiki`)

Jonathan Zhu 的**旗舰个人知识中枢**与第一人称多元个人维基 PWA 应用，挂载于 `/private/` 端到端加密体系，向下关联 [`app_career_studio`](https://github.com/jonathanzhuxh/app_career_studio)（职业档案与求职产出）、[`meta_ai_context`](https://github.com/jonathanzhuxh/meta_ai_context)（跨模型个人上下文）与 [`meta_obsidian`](https://github.com/jonathanzhuxh/meta_obsidian)（Github Vault 源文件库）。

> 为保持线上密钥、密文与访问路由平滑兼容，仓库路径（`/app_personal_wiki/`）、`appId`（`personal-wiki`）及密钥/密文文件名（`personal-wiki-key.json` / `personal-wiki-data.enc.json`）沿用既定标识（参见 `meta_ai_context/state/decisions.md` `D-006`、`D-012`）。

## 三栏结构与词云架构

- **关于我（`#me`）**：首页即多元词条云（词条直接上云，人物不上云）。涵盖六大自我维度：`性格与特质`、`观点与哲学`、`兴趣爱好`、`人际关系`、`生活空间`、`人生事件`，支持维度高亮聚焦、词云/目录双模切换与全局检索（`/` 快捷键），底部附「关联体系」直达三项下游体系。
- **整页 Wiki 漫游（`#entry/<id>`）**：点击词云、文内 `[[双链]]`、时间轴事件或人物反链，直接整页切换进入维基词条页（左侧正文 + 右侧 Infobox 属性框 + 文末双向引用图谱），支持浏览器原生前进/后退。
- **时间轴（`#timeline`）**：专为 `人生事件` 服务的 15 个时代段「大历史 × 个人史」双轨时间线（4 篇完整长篇纪实融于对应时代节点）。
- **人物（`#people`）**：独立人物名录与关系筛选，接入全库词条双向反链。

## 数据源与 AI 执笔流

- 源文件库位于私有仓库 `meta_obsidian/app/personal_wiki/`（六大词条目录 `traits/`、`philosophy/`、`interests/`、`relationships/`、`spaces/`、`events/` + 人物目录 `people/` + `archive_meta.json`）。
- 协作规范见 `meta_obsidian/app/personal_wiki/AUTHORING_PROTOCOL.md`：用户输入故事/观点或同步职业事实 → AI 按第一人称去 AI 腔起草/修订词条 → 用户审核确认后由 GitHub Actions 公钥加密发布 `personal-wiki-data.enc.json`。支持后续按需渐进式拆分细化词条。

## 本地干跑与校验

```bash
python3 build.py --source-dir ../meta_obsidian/app/personal_wiki --strict
node --check site/app.js
node --check sw.js
```
