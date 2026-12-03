# DSH 侧栏余额与用量

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）左侧栏 **Settings 上方** 增加一张卡片：DeepSeek 账户余额、今日 token 用量、今日消费。

数据优先取 DeepSeek 平台的官方用量接口；接口不可用时回退到本地会话日志的精确 token 数 + 官方价目表估算，并在卡片里注明来源，不会把估算当账单。

```
余额   ¥29.24
今日   92.61M tokens · ¥4.34  ▾
```

点击卡片展开今日明细：未缓存输入 / 缓存命中 / 输出 / 合计、分模型 token 与消费、更新时间、数据来源。侧栏折叠成 56px 窄栏时退化为一个小仪表盘图标，悬停显示同样摘要。

## 功能

- **余额**：走 DSH 已登录的 DeepSeek 账号，显示充值余额，有赠金时多显示一行「赠送」。
- **今日用量与消费**：官方接口优先，四档 token 分桶（未缓存输入 / 缓存命中 / 输出 / 请求次数）与平台账单币种。
- **来源可追溯**：明细最后一行写明 `官方用量与消费`、`官方用量与消费（月度接口 · UTC 日）` 或 `按官方定价估算 · … 官方接口不可用（原因）`。
- **卡片内填写平台 token**：官方接口拒绝 DSH 账号凭据时，展开卡片点「填入平台 token」粘贴即可，校验通过立即切换官方数据，无需重启。
- **失败可见**：接口失败会写明两个接口各自的失败原因，不会静默显示旧数字。
- 中英双语，跟随 DSH 界面语言；全部样式使用 DSH 主题 token，明暗主题自适应。

## 安装

### 方式一：从 GitHub 安装（推荐）

DSH 桌面端：左侧栏 **Plugins**（插件页）→ **Add plugin** → 填入：

```
github:gitleej/dsh-sidebar-usage
```

或者在能执行 `dsh` 命令的环境里：

```bash
dsh plugin --profile desktop add github:gitleej/dsh-sidebar-usage
```

安装完成后重启 DSH（Host 端代码需要重新加载）。

### 方式二：本地目录安装

```bash
git clone https://github.com/gitleej/dsh-sidebar-usage.git
dsh plugin --profile desktop add link:<克隆后的绝对路径>
```

或在插件页选择本地目录。本地链接安装改代码后需要重启 DSH 才生效。

## 配置

插件只有一个 bundle 条目 `sidebar-usage`，在 profile 的 `cordis.patch.yml` 里覆盖它的 `config`（覆盖会替换整行 config，未写的字段用默认值）：

```yaml
- id: sidebar-usage
  config:
    official: auto          # auto 先问官方接口；off 只用本地估算
    officialCacheMs: 60000  # 官方数据缓存
    officialRetryMs: 60000  # 官方失败后的重试间隔
    userToken: ''           # 可选：平台网页 token（卡片内填写会存到下方状态文件，优先级低于此字段）
    timezone: Asia/Shanghai # 自然日与峰谷时段使用的时区
    refreshIntervalMs: 20000
    balanceCacheMs: 25000
    peakMultiplier: 2
    peakHours: [[9, 12], [14, 18]]
    pricing:
      deepseek-flash: { cacheHit: 0.02, cacheMiss: 1, output: 4 }
      deepseek-v4-pro: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 }
    fallbackPricing: { cacheHit: 0.02, cacheMiss: 1, output: 4 }
```

价格单位是 **元 / 百万 tokens**，只影响估算口径。

## 官方 token 怎么来

官方用量接口是 DeepSeek 平台网页的私有接口，需要**网页登录态 token**，不是 API Key；DSH 的账号凭据与它是两套东西。获取方式：

1. 浏览器登录 <https://platform.deepseek.com>；
2. F12 控制台执行 `localStorage.getItem("userToken")`；
3. 复制结果（可能是 `{"value":"…","__version":"0"}` 这样的 JSON）；
4. 回到侧栏卡片 → 展开 → 「填入平台 token」→ 粘贴 → 保存。

插件会自动取出 `value` 字段；裸 token、带引号字符串、整段 JSON 都能识别。校验通过后 token 写入 `$DSH_HOME/sidebar-usage.json`（文件权限 0600），气泡立即切到官方数据。

token 会过期：平台重新登录后需要重新填写，卡片会显示 `官方接口不可用（HTTP 401）` 提示你更新。

## 数据来源与口径

1. **按 Key 窗口接口**：`GET /api/v0/usage/by_api_key/amount|cost?start=&end=&tz=`。实测该接口对当前账号返回 `biz_code: 1 INVALID_PARAM`，因此只作为第一优先尝试，失败即跳过。
2. **月度接口**：`GET /api/v0/usage/amount|cost?month=&year=`，即平台用量页使用的接口。**它只有 UTC 日粒度**：`tz` 参数不生效，日桶固定按 UTC 切分，且月接口对未来的日期也会返回空桶。
3. **本地估算**：token 来自本机会话日志里 Provider 上报的 `assistant.message.usage`（fork 继承段跳过，避免重复计费），金额按 `pricing` 表 × 峰谷系数计算。

### 「今日」= 本地自然日 0 点起

因为平台日桶从 UTC 0 点开始，北京时间就是 **08:00**，所以插件按本地自然日拼装：

| 时刻（北京时间） | 卡片口径 |
|---|---|
| 00:00–08:00 | 平台「今天」的桶还不存在（它在 UTC 0 点才开），卡片改用**本地统计**，明细标注 `本地统计（平台日自 08:00 起算）` |
| 08:00 之后 | 官方桶（08:00 至今）+ **本地补凌晨**（00:00–08:00 这一段平台桶看不到），明细标注 `官方用量与消费 + 本地补 00:00–08:00`；凌晨没有用量时就只显示 `官方用量与消费` |

这样无论几点打开，卡片显示的都是**本地当天 0 点至今**，不会像早期版本那样在上午 8 点前显示 0、或漏掉凌晨用量。凌晨那一段的金额用本地价目表估算（因为官方只有整日桶，无法拆分）。

请求会带浏览器身份（Chrome UA、`Accept: */*`、`x-app-version`），平台网页接口会拒绝裸 Node 客户端。

## 刷新机制

| 层 | 间隔 |
|---|---|
| 浏览器轮询 | 20 秒（另有：切回标签页立即刷新、点击卡片立即刷新） |
| 官方用量缓存 | 60 秒（成功）/ 60 秒（失败重试） |
| 余额缓存 | 25 秒（实际约每 40 秒请求一次平台余额接口） |
| 历史日志回填 | 20 秒最小间隔，只重读发生变化的会话 |

所以官方口径下数字最多滞后约 60 秒，估算口径约 20 秒，余额约 40 秒。

## 隐私与安全

- **不打包任何凭据**：仓库里没有 token、没有本地路径、没有用户名。
- token 只存在本机 `$DSH_HOME/sidebar-usage.json`（或你自己配置的 `userToken` 字段），不会出现在日志、会话记录或仓库中。
- 所有请求只发往 `platform.deepseek.com`（用量）与你 DSH 已配置的账号服务（余额），全部为只读查询。
- 卡片的 HTTP 路由注册在 DSH 自己的 `/api` 通道上，仅本机 owner 会话可访问。
- 卸载插件后 `$DSH_HOME/sidebar-usage.json` 不会自动删除，可手动删掉。

## 已知限制

- 官方用量接口是**平台网页私有接口**，未公开、可能随时变更；失效时自动回退估算。
- **官方口径只有 UTC 日粒度**（`tz` 无效、按 Key 窗口接口对本账号返回 `INVALID_PARAM`），所以 00:00–08:00 这段只能由本地统计补充；如果同一账号还有别的客户端在这段时间使用，那部分不会出现在卡片里。
- 估算口径不含中国法定节假日、促销折扣、Search/Fetch 按次计费。
- 余额依赖已登录的 DeepSeek 账号；未登录时显示「未登录」。
- 包名沿用 DSH 本地 bundle 约定 `@local/dsh-sidebar-usage`；若你还装了别的同为 `@local/*` 的插件，依赖名可能冲突。

## 目录结构

```
package.json        bundle 清单（dsh.bundle.patch + dsh.client）
cordis.patch.yml    插件行与默认配置
index.js            Host 端：会话日志聚合、官方接口、token 路由、/api 快照
client.js           浏览器端：侧栏卡片、轮询、token 输入
locale/{en,zh}.json 插件页显示文案
icon.svg            插件图标
```

## License

[MIT](LICENSE) © 2026 gitleej

---

## English summary

A DeepSeek Harness sidebar card showing the DeepSeek account balance, today's token usage and today's spend. Official usage endpoints come first (per-key window, then the monthly dashboard payloads the Platform usage page loads); when neither is usable the card falls back to provider-reported tokens priced with a configurable table, and always labels its source. Install with `github:gitleej/dsh-sidebar-usage` from the DSH Plugins page. The private Platform usage endpoints need a web session token (`localStorage.getItem("userToken")`); paste it into the card once. No credentials, paths or personal data are packaged in this repository.
