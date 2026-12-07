# 个人维基 · LifeWiki (`app_personal_wiki`)

以原子化**人生卡片（Life Cards）**为核心架构的私人个人维基 PWA 应用，挂载于 `/private/` 端到端加密体系。

## 四栏视图与多维投影

- **关于我（`#me`）**：以「我」为中心，按 6 个横向自我切面（自我与原则、观念与思想、兴趣与热爱、家族与根脉、职场与迁移、情感与陪伴）并联聚合观点、热爱与关键事件卡片，内置全局全文检索。
- **时间轴（`#timeline`）**：保留 15 个时代段「大历史 × 个人史」双轨骨架，右侧由带时间坐标的事件卡自动串联，并可一键叠加同时期形成的观点、热爱与长篇故事。
- **人物（`#people`）**：重要人物卡片，支持关系筛选与全库卡片/故事自动反链。
- **故事（`#stories`）**：完整保留的 4 篇长篇纪实与专题故事。

## 数据源与安全构建

- 源文件库位于私有仓库 `meta_obsidian/app/personal_wiki/`（五目录：`events/`、`thoughts/`、`interests/`、`people/`、`stories/` + `archive_meta.json`）。
- 支持三重关联：Obsidian 原生 `[[双链]]` + YAML frontmatter（`era`/`year`/`facets`/`related`）+ 全库自动人物与别名匹配。
- 构建与加密流水线由 `meta_obsidian/.github/workflows/sync-personal-wiki.yml` 自动执行：
  1. `python3 build.py --source-dir <source> --out /tmp/archive.json` 生成 Schema v2 明文 JSON；
  2. `encrypt-envelope.mjs` 使用 `personal-wiki-key.json` 公钥信封加密生成 `personal-wiki-data.enc.json` 并推送回本仓库；
  3. 浏览器登录私人领域后，仅在本地内存解密展示，Service Worker 严禁缓存任何 `/private/`、密文或密钥配置。

## 本地干跑与校验

```bash
python3 build.py --source-dir ../meta_obsidian/app/personal_wiki --strict
node --check site/app.js
node --check sw.js
```
