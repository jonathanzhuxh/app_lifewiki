# Private History

个人与家族私家历史数字档案馆，包含 **编年史**、**专题志**、**人物传** 三个互链板块。从私人领域入口 [Private History](https://jonathanzhuxh.github.io/app_private_history/) 登录访问。

## 架构与加密

- **前端与密文**：本仓库仅存放静态前端、公钥配置 `private-history-key.json` 与密文 `data.enc.json`，不含任何明文或密码。
- **统一信封加密**：与 Career Studio、Newspaper 共用 `/private/envelope.js`。发布端（`backup_obsidian` 的 GitHub Actions）仅持有 RSA 公钥，无法解密；任意设备登录私人领域后自动在浏览器本地解密。
- **源文件**：保存在私有仓库 `backup_obsidian/3-Project/3.3 Private History/`（含 `chronicle/`、`topics/`、`people/` 与 `archive_meta.json`）。

## 日常更新

在 Obsidian 中编辑 `3-Project/3.3 Private History/` 并同步到 `backup_obsidian` 后，GitHub Actions 会自动调用 `build.py` 打包并用 `encrypt-envelope.mjs` 加密发布 `data.enc.json`。

## 首次配置

1. 在私人领域 `/private/settings/` 的「应用加密密钥」生成 `private-history-key.json`，上传到本仓库根目录。
2. 在 `backup_obsidian` 设置 Actions secret `PRIVATE_HISTORY_TOKEN`（本仓库 Contents 读写权限）。
3. 手动触发一次 `Sync Private History encrypted archive` 工作流；之后变更会自动发布。
