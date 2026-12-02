# 私家历史 · 个人与家族数字档案馆

这是一个**零外部依赖、Markdown 驱动、支持 AES-256 端到端静态加密**的私家历史网页项目。

## 加密与安全机制

- 采用 **PBKDF2-HMAC-SHA256 (310,000 次迭代) + AES-256-CBC + HMAC-SHA256 (Encrypt-then-MAC)**。
- **用户名与密码共同参与密钥派生**，产物 `data.enc.js` 中不含任何正文、人名或密码哈希，可直接安全托管在 GitHub Pages 或嵌入现有私人主页的子目录中。
- 解密全程在浏览器本地内存完成，不向任何服务器发送密码；支持一键「锁定」立即清空内存。
- `.gitignore` 已自动忽略 `content/` 和明文 `data.js`，防止源文件被误提交到公开仓库。

## 使用方式

### 1. 生成加密发布版（推荐，用于部署到 GitHub Pages）
```bash
python3 build.py --encrypt
```
按提示交互式输入你的**用户名**与**密码**（不会留在终端历史记录中），脚本会生成加密文件 `data.enc.js` 并自动清理本地明文 `data.js`。

本地预览加密版（Web Crypto API 需要 `localhost` 或 `https` 环境）：
```bash
python3 -m http.server 8000
# 浏览器打开 http://localhost:8000
```

### 2. 生成离线明文冷备份（仅用于本地硬盘 / Google Drive）
```bash
python3 build.py --plain
```
生成明文 `data.js`，可断网双击 `index.html` 直接查看（**切勿提交到公开仓库**）。

### 3. 对接现有私人主页的登录机制
`app.js` 暴露了全局接口：
```js
window.ArchiveAuth.unlock(username, password) // 用现有登录态自动解锁
window.ArchiveAuth.lock()                     // 退出登录时清空并锁定
```
如果你现有私人主页已经有一套用户名/密码登录逻辑，只要两边使用同一套凭据，登录成功后调用 `window.ArchiveAuth.unlock(...)` 即可无缝进入。
