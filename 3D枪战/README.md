# 铁壁行动 · Operation Ironhold

一款基于 three.js 的第一人称 3D 射击游戏。前端采用**单文件分发**：`game.js`、`gun-skins.js`、`three.min.js` 全部内联进 `index.html`，部署时只需一个 HTML 文件；后端是 Node.js 房间制 WebSocket 服务，提供多人同步、账号、好友私聊、皮肤与排行榜等功能。

## 功能

- 单文件前端：静态机只放 `index.html` 即可运行，无跨域依赖、无外部 CDN 请求
- 房间制联机：WebSocket 按房间码隔离，同房间玩家互相可见、状态实时同步、共享倒计时与榜单
- 账号体系：座号 + 出生月日登录，可选设置账号密码（scrypt 加盐摘要，不存明文）
- 好友与私聊：双向好友关系，消息正文与图片在传输和落盘时均为 AES-256-GCM 密文
- 皮肤系统：人物皮肤与枪皮目录、密码解锁、限免配置、皮肤市场
- 运营能力：后台入口、开发者面板、全站公告、模式管控、战绩与封禁管理
- 多端适配：桌面键鼠与移动端触控布局，支持自定义布局与按键位置

## 快速开始

需要 Node.js 10 或更高版本。

```bash
npm install
npm start
```

然后打开 <http://localhost:1008>。端口可用环境变量覆盖：

```bash
PORT=8080 npm start
```

## 目录结构

| 文件 | 作用 |
| --- | --- |
| `index.html` | 生成物：内联了全部前端资源的单文件页面，也是启动入口 |
| `game.js` | 客户端源码（真源），修改后需重新打包 |
| `gun-skins.js` | 枪皮目录，服务端与客户端共用 |
| `three.min.js` | three.js r128 本地库 |
| `server.js` | 联机服务端，同时提供静态文件与 `/ws` |
| `roster.json` | 首次启动时初始化名单用的演示数据 |
| `tools/inline_game.js` | 打包脚本：把源码重新内联进 `index.html` |
| `tools/minify_html.js` | 可选的 HTML 瘦身脚本，只剥注释、不改代码 |
| `tools/acc_tool.js` | 服务端账号与备份的运维工具 |

## 修改源码

`index.html` 是生成物，**不要直接编辑**。标准流程：

```bash
# 1. 修改 game.js 或 gun-skins.js
# 2. 重新内联生成 index.html
npm run build

# 3. 语法校验
node --check game.js
node --check server.js
```

服务端会在内存中对 `index.html` 做剥注释瘦身并计算 ETag，因此无需手工压缩页面。

## 数据目录

所有运行时数据默认写在**项目上一层**的 `data/` 目录，备份写在同层的 `battle_backup/`，避免与代码混在一起：

```
data/accounts.json    账号与会话
data/access.json      后台入口 / 开发者面板密码
data/roster.json      名单（首次启动从仓库内 roster.json 复制）
data/social.json      好友、申请与加密消息
data/notices.json     全站公告
data/modes.json       模式与房间管控
```

可用 `BATTLE_DATA_DIR`、`BATTLE_BACKUP_DIR` 覆盖路径。首次启动若没有 `data/roster.json`，会自动从仓库内的 `roster.json` 初始化。

## 演示凭据

以下都是**演示用默认值**，正式部署前请务必修改。首次启动后会写入 `data/access.json`，之后一律以文件为准。

| 用途 | 默认值 |
| --- | --- |
| 后台入口密码 | `DEMO_ADMIN` |
| 开发者面板密码 | `DEMO_DEV` |
| 人物皮肤默认解锁密码 | `demo666` |
| 老牛皮肤解锁密码 | `demo888` |

仓库内的 `roster.json` 全部为虚构演示数据（姓名、证件号、生日均非真实信息），用于保证项目克隆后可以直接登录运行。正式使用时请通过后台「名单管理」替换，且不要将真实身份证信息提交到公开仓库。

## 部署提示

- 静态页面：只上传 `index.html` 即可；其余源码用于二次开发。
- 服务端：`node server.js`，建议用进程守护工具托管。
- WebSocket 反代示例：nginx 将 `/ws` 代理到 `http://127.0.0.1:1008`，并保留 `Upgrade` / `Connection` 头。
- 生产环境请设置 `SOCIAL_MASTER_KEY`（64 位十六进制）以固定私聊主密钥，否则服务端会随机生成并写入 `data/social.key`。
