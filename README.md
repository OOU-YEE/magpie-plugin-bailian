# Bailian Complete for Magpie

`magpie-plugin-bailian-billing` 是 Magpie 的阿里云百炼完整供应商插件，提供三部分能力：

- **对话模型**：用百炼 API Key 从 `/models` 自动获取可用模型，并过滤 embedding、rerank、TTS、ASR、图像和视频生成等非对话模型。
- **模型推理**：把百炼 OpenAI-compatible 端点注册为 Magpie provider，由 Magpie 直接转发对话请求，不需要本地网关。
- **余额卡片**：可选绑定只读 RAM AccessKey，直接调用阿里云 BSS OpenAPI，展示可用额度、现金余额和有效代金券。

插件注册的 provider ID 仍为 `bailian-billing`，显示名为 `Bailian Complete`。这样从 0.1.0 升级时不会丢失原 provider ID；用户已有的自定义 `bailian` provider、API Key 和 Agent 模型引用也不会被修改。

## 登录方式

登录时提供两种方式：

1. **Bailian API Key + RAM AccessKey（推荐）**：同时启用模型、推理和余额卡片。
2. **Bailian API Key only（仅模型）**：只启用模型和推理，不保存 RAM 凭据，也不查询余额。

两类凭据职责不同：

- **Bailian API Key**：调用百炼 `/models` 和 OpenAI-compatible 推理接口，通常以 `sk-` 开头。
- **RAM AccessKey ID / Secret**：只用于查询阿里云账户余额和代金券，不会发给百炼模型接口。

完整登录会在保存前同时校验 `/models`、`QueryAccountBalance` 和 `QueryCashCoupons`。任一接口鉴权或权限失败，都不会保存登录。

从 0.1.0 升级后，旧的余额登录记录仍可用于显示余额，但不会自动变成模型登录。需要启用模型时，请先退出再重新登录：

```powershell
magpie plugin logout bailian-billing
magpie plugin login bailian-billing
```

## 准备凭据

### Bailian API Key

在阿里云百炼控制台创建 API Key，并确认它属于要使用的业务空间。中国站默认端点为：

```text
https://dashscope.aliyuncs.com/compatible-mode/v1
```

如果使用百炼业务空间专属域名，请在插件选项中设置 `baseURL`。

### 只读 RAM AccessKey

只查询余额时，不要使用主账号 AccessKey，也不要授予 `AdministratorAccess`。建议新建只读 RAM 用户并授予以下最小自定义策略：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "bss:DescribeAcccount",
        "bss:DescribeCoupons"
      ],
      "Resource": "*"
    }
  ]
}
```

`bss:DescribeAcccount` 中的 `Acccount` 是阿里云官方文档的原始拼写，不要自行改成 `Account`。这两个 Action 分别对应 `QueryAccountBalance` 和 `QueryCashCoupons`。

只为该 RAM 用户创建 AccessKey，并妥善保存 AccessKey ID 与 AccessKey Secret。只启用模型时不需要创建 RAM AccessKey。

## 安装

Magpie 的 `plugin add` 不能直接加载 `.tgz`。离线安装时，请先解压源码 zip 或 tarball，再安装解压目录：

```powershell
magpie plugin add .\magpie-plugin-bailian-billing
```

发布到 npm 后可直接安装：

```powershell
magpie plugin add npm:magpie-plugin-bailian-billing
```

也可以直接从 GitHub 安装：

```powershell
magpie plugin add github:OOU-YEE/bailian-api-magpie
```

安装后登录：

```powershell
magpie plugin login bailian-billing
```

登录记录由 Magpie 保存在本机的 `plugin-auth.json` 中（Windows 下通常是 `%USERPROFILE%\.config\magpie\plugin-auth.json`）。不要把该文件提交到 Git 或发给别人。

首次安装后，如果 `magpie providers` 里还没有出现 `bailian-billing`，先打开 Magpie 或启动 `magpie serve`，让插件宿主完成首次发现，再执行 `magpie sync`。

## 模型与推理

插件请求：

```text
<baseURL>/models?limit=100&after=<last_id>
```

并按 `has_more` 和 `last_id` 翻页，最多读取 20 页。模型列表会去重，并过滤已知的非对话模型。模型定义通过 `@ai-sdk/openai-compatible` 接入，`api.url` 指向配置的 `baseURL`，推理请求由 Magpie 直接发送到百炼。

百炼 `/models` 只返回模型 ID、创建时间和归属等基础信息，不提供完整的上下文和输出上限。插件会根据模型 ID 推断视觉、推理、工具调用、上下文和输出限制；默认值只是保守估计，模型能力或限额调整时请以阿里云百炼官方文档为准。

模型列表刷新行为：

- `/models` 返回 401 或 403 时，插件会让 Magpie 将该登录标记为失效。
- 网络错误、429、5xx 或响应异常时，回退到上一次同步到的模型列表，避免已有模型突然消失。
- 没有模型登录记录，或仍是旧 0.1.0 余额登录时，不会请求 `/models`。

## 余额卡片

完整登录的用量卡片固定展示三类信息：

- **可用额度**：来自 `QueryAccountBalance.AvailableAmount`。
- **现金余额**：来自 `QueryAccountBalance.AvailableCashAmount`。
- **有效代金券**：汇总 `QueryCashCoupons` 中状态为 `Available`、已生效且尚未过期的剩余余额，同时展示最近到期的一批代金券金额和到期时间。

注意：

- 现金余额和代金券不会相加，避免把两种口径混成一个数。
- `QueryCashCoupons` 返回的是整条阿里云账号的代金券，可能包含不适用于百炼的券。
- “可用额度”是阿里云返回的官方字段，插件不会自行用现金余额和代金券重新计算它。
- 仅模型登录不会显示余额；用量卡片会提示补绑只读 RAM AccessKey。

## 可选配置

默认模型端点为：

```text
https://dashscope.aliyuncs.com/compatible-mode/v1
```

默认 BSS 余额端点为：

```text
https://business.aliyuncs.com/
```

可通过插件选项覆盖。示例：中国北京业务空间专属模型域名。

```powershell
magpie plugin options .\magpie-plugin-bailian-billing '{"baseURL":"https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1"}'
```

国际站模型和 BSS 端点示例：

```json
{
  "baseURL": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  "endpoint": "https://business.ap-southeast-1.aliyuncs.com/"
}
```

其中插件标识替换为实际安装时使用的 spec；也可以在 Magpie 桌面端的插件选项界面填写。`baseURL` 和 `endpoint` 都必须是 HTTPS 地址，不能包含用户名、密码、query 或 fragment。修改 `baseURL` 后，重新登录一次可让保存的登录元数据也更新到新地址。

## 验证

```powershell
magpie sync
magpie providers
magpie models
magpie quota bailian-billing
```

- `magpie providers` 中应出现 `bailian-billing` / `Bailian Complete`。
- `magpie models` 中应出现动态同步的百炼对话模型，例如 `bailian-billing/qwen-plus`。
- `magpie quota bailian-billing` 应显示“可用额度”“现金余额”“有效代金券”三个 `aside` 窗口（仅模型登录除外）。
- 可以在 Agent 中选用 `bailian-billing/<model-id>`，或运行 `magpie provider test bailian-billing <model-id>` 检查推理链路。

## 刷新、缓存与错误处理

- 余额读取成功后会在内存中缓存 60 秒，凭据不同不会共用缓存；不写磁盘缓存。
- 余额查询遇到网络错误、HTTP 429 或 5xx 时自动重试一次，重试时生成新的签名 nonce。
- RAM AccessKey 或 Secret 被拒绝时，余额卡片会标记登录失效，并提示重新登录。
- RAM 权限不足时会明确提示缺少 `bss:DescribeAcccount` 或 `bss:DescribeCoupons`。
- 余额查询失败时卡片显示错误；仅有代金券查询失败时，仍会显示前两项余额，并在第三项标出读取失败。
- 错误信息会移除 API Key、AccessKey、Secret、签名等敏感字段并限制长度。

## 安全说明

- 模型请求只发往配置的百炼 HTTPS `baseURL`；余额请求只发往配置的阿里云 BSS HTTPS 端点。
- 插件不启动本地监听端口，不发送遥测，也不接管或覆盖自定义 `bailian` provider。
- API Key 和 RAM AccessKey Secret 由 Magpie 保存；插件只在内存中读取并使用它们。
- 建议 RAM 用户只授予上述两个 BSS 只读 Action，并定期轮换 AccessKey；怀疑泄露时立即在 RAM 控制台禁用并删除。
- 卸载插件后，如需彻底清除本地登录记录，可在 Magpie 中删除对应登录，或手工清理 `plugin-auth.json` 中的 `bailian-billing` 条目。

## 本地开发

需要 Node.js 20.10 或更高版本。插件本身零第三方运行时依赖。

```powershell
npm run check
npm test
npm pack --dry-run
```

## License

[MIT](LICENSE)
