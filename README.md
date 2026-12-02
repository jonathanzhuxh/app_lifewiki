# Private History

个人与家族私家历史数字档案馆，包含 **编年史**、**专题志**、**人物传** 三个互链板块。

## 架构与安全

- **前端与密文**：本仓库仅存放静态前端与 AES-256-GCM 加密后的 `data.enc.js`，不含任何明文。
- **源文件**：原始 Markdown 与元数据保存在私有仓库 `App_Obsidian_Backup/3-Project/3.3 Private History/`。
- **访问方式**：复用个人主页 `jonathanzhuxh.github.io/private/` 的 Vault 登录会话（支持密码与 Passkey），独立站点发布后，从 [Private History](https://jonathanzhuxh.github.io/app_private_history/) 进入即可在浏览器本地解密。

## 更新发布

在 Obsidian 编辑并同步文稿后，本地运行：

```bash
python3 build.py --sync-obsidian --encrypt
git add data.enc.js && git commit -m "chore: sync encrypted archive" && git push
```
