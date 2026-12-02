# Private History

个人与家族私家历史数字档案馆：**编年史**、**专题志**、**人物传**。

## 架构与安全

- 本仓库只含静态前端与密文 `data.enc.json`，不含任何明文，也**不保存任何密码**。
- 源文件在私有仓库 `backup_obsidian/3-Project/3.3 Private History/`。
- 加密：与 Career Studio、Newspaper 共用同一套**公钥信封加密**（见 `jonathanzhuxh.github.io/private/envelope.js`）。
  - `private-history-key.json`：RSA 公钥 + 被 Vault 派生密钥加密的私钥。
  - GitHub Actions（backup_obsidian）只用公钥加密，无法解密。
  - 在任何设备登录私人领域（密码或 Passkey）后，浏览器本地自动解密，无需额外令牌。

## 初始配置（只需一次）

1. 登录 `https://jonathanzhuxh.github.io/private/` → **档案管理** → **应用加密密钥** → 下载 `private-history-key.json`，上传到本仓库根目录。
2. 在 `backup_obsidian` 仓库 Actions secrets 中保留 `PRIVATE_HISTORY_TOKEN`（对本仓库 Contents 读写的细粒度令牌），**删除** 旧的 `PRIVATE_HISTORY_VAULT_USER` / `PRIVATE_HISTORY_VAULT_PASS`。
3. 运行 `Sync Private History encrypted archive` 工作流。之后 Obsidian 中相关文件变动会自动发布。
