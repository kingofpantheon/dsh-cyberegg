# egg-router-model-routing — dsh-egg-router v0.8.0 参考实现

这是本机自研 DSH 路由插件 **dsh-egg-router v0.8.0** 的源码，放在 fork 里是给 `dsh-cyberegg` 作者参考
「按模型聚合目录 + 分层降级（积分 → 订阅 → 官方 Key）」的实现方式。它不是对 `dsh-cyberegg` 的补丁，
也不依赖 `dsh-cyberegg`；可以当作独立 DSH 插件使用（`package.json` + `cordis.patch.yml`）。

## 它做什么

- 在 DSH 的模型选择器里注册一个合成供应商 `egg-router`（显示名 **自动路由赛博鸡蛋**）。
- `RouterAdapter.listModels` 实时调用所有参与 provider 的 `ctx.llm.listModels(pid)`，把这些模型归并成
  一张**模型总表**：每个模型一项，id 为 `route:<归一化 key>`，`description` 写明
  「积分：… → 订阅：… → 官方 Key：…」。
- `RouterAdapter.stream` 收到 `route:<key>` 后，按该模型的成员顺序产生候选计划
  `[{ provider, model }]`（每个 provider 用**自己的模型 id**），交给
  `runChain(ctx, options, next, plan)` 依次尝试；冷却 / 安全余量 / 会话 pin / 中途失败重试沿用原逻辑。
- 选其他供应商（不用 `egg-router`）的模型不经过本插件。

## 分层（默认，可在 cordis config 覆盖）

| 层 | 默认 providers |
|---|---|
| 积分（赛博鸡蛋，`credit`） | `workbuddy`, `codearts`, `trae`, `trae-global`, `@loomy/dsh-loomy/loomy`, `minimaxcode` |
| 订阅（`subscription`） | `dsh-opencode-go` |
| 官方 Key（`official`） | `deepseek-official` |

- 不在以上配置列表里的 provider 不会进入聚合。
- **中转站层（relay）未启用**：中转站同名不同型太多，这版先不做。
- config 示例：

```yaml
- id: egg-router
  name: dsh-egg-router
  config:
    credit: [workbuddy, codearts, trae, trae-global, '@loomy/dsh-loomy/loomy', minimaxcode]
    subscription: [dsh-opencode-go]
    official: [deepseek-official]
```

## 聚合算法（`index.js`）

1. `normModelKey(value)`：小写 → 去括号内容 → 只保留字母/数字（含中文）→ 去掉空格、连字符、点号等。
   例 `DeepSeek-V4.1-Flash-1017` → `deepseekv41flash1017`。
2. `stripSnapshot(key)`：去掉尾部 4 位 snapshot 号（`1214`、`1017` 等）。
   `deepseekv41flash1214` → `deepseekv41flash`。
3. `modelAliases(model)`：对 `name` 和 `id` 各算一个归一化 key，再各算一个去 snapshot 的 key，得到 1–4 个别名。
4. `RouterAdapter.buildCatalog()`：
   - 对参与 provider 调 `ctx.llm.listModels(pid)`；
   - 每条模型按别名建**并查集**：共享任一别名的条目合并成一组（同一模型的多家提供者进同一组）；
   - 组内按 provider 排名排序（credit 配置顺序 → subscription → official）；
   - 组名取组内排名最靠前的 provider 的模型显示名；组 id = `route:` + 第一个别名；
   - 原始清单落到 `$DSH_HOME/egg-router/models-dump.json` 方便核对；
   - 每次构建/路由写 `router-catalog-built` / `router-model-dispatch` 到 `$DSH_HOME/egg-router/route.log`。
5. 聚合后 `DeepSeek V4.1 Flash` 的例子（一组）：

```
积分：WorkBuddy  deepseek-v4.1-flash
       CodeArts   deepseek-v4.1-flash-1017
       Trae       deepseek-v4.1-flash（及 deepseek-v4.1-flash-1214）
       Loomy      deepseek-v4.1-flash-1214
       MiniMax Code DeepSeek-Flash-1214
订阅：OpenCode Go deepseek-v4.1-flash
官方：deepseek-official deepseek-flash
```

## 已知限制

- 同名不同型（不同规格 / 计费）靠字符串归一化**未必总是对**；建议把聚合结果做成可查看、可编辑的映射。
- 传给上层的模型元数据（`context`、推理等级）没有合并——`resolveModel` 只返回 group 名、描述与
  `inputModalities`（各成员并集）。若要显示推理等级需另作处理。
- 同一 provider 可能给同一模型多条 id（如 Trae 的 `deepseek-v4.1-flash` 与 `-1214`），组里都保留、按顺序尝试。
- `runChain` 里原有的安全余量默认值（workbuddy 300 / codearts 150 / trae 150 / Loomy 5000 等）来自本机原配置，
  移植时请按自己的数值改。

## 怎么用（DSH）

把 `egg-router-model-routing` 当作 `dsh-egg-router` 插件装进 DSH profile（依赖里 `link:` 本目录，
`cordis.patch.yml` 里 insert `- id: egg-router` / `name: dsh-egg-router`），重启 DSH 后模型选择器里会出现
「自动路由赛博鸡蛋」分组，选任意模型即按上面的层级走。