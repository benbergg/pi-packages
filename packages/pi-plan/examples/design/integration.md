以下是两个独立的虚构示例。融合已有链路看库存通知；向新渠道开放已有能力看末尾的门店补货。

# 门店与仓库库存通知统一设计

## 1. 发送端统一投递，接收端按渠道分发

仓库已有库存通知，门店目前需手工转发。复用 `stock-worker` 现有投递入口，新增门店收件人解析。接收服务沿用 2.1 协议，无代码变更。通知状态只表示接收端已受理，不表示人已读。

## 2. 现状核验

| 检查面 | 影响设计的事实 |
|---|---|
| 渠道 | `config/default.json` 显式限定仓库，只改代码默认值无法启用门店 |
| 投递 | `send` 在被拒绝时也能正常返回，但 `receipt.id` 为空。`deliver` 目前只判断有无异常，会误标成功 |

## 3. 门店与仓库通知投递数据流

```mermaid
flowchart LR
    A["门店库存 I8"] --> B["deliver(I8)"]
    B --> C["send(store, S2, I8)"]
    C --> D{"receipt.id 非空?"}
    D -->|"是（返回 R9）"| E["markSent(I8)"] --> F["发送列表显示已通知"]
    D -->|"否（空回执）"| G["沿用投递失败出口（保留待处理）"]
```

## 4. 配置与数据

`notify.channels` 从 `["warehouse"]` 扩为 `["warehouse","store"]`，代码默认值同步更新。复用库存记录的 `storeId` 和已有通知状态，不增加第二份送达状态。

## 5. 接收服务契约（RESTful）

- **接口**：`POST /api/v1/notifications`（复用既有内部服务鉴权头 `X-Internal-Token`）
- **请求体参数**：

| 位置 | 字段 | 类型 | 必填 | 约束 | 说明 |
|---|---|---|---|---|---|
| Body | `channel` | `string` | 是 | `warehouse` / `store` | 投递渠道 |
| Body | `recipient` | `string` | 是 | 非空 | 仓库或门店接收方 ID |
| Body | `itemId` | `string` | 是 | 非空 | 库存记录 ID |

```http
POST /api/v1/notifications HTTP/1.1
Content-Type: application/json
X-Internal-Token: <token>

{"channel":"store","recipient":"S2","itemId":"I8"}
```

```http
HTTP/1.1 202 Accepted
Content-Type: application/json

{"id":"R9"}
```

- **状态码与语义**：

| HTTP 状态码 / 回执 | 触发场景 | 本地状态与后续动作 |
|---|---|---|
| `202 Accepted`（`id` 非空） | 接收方已受理 | 标记 `I8` 已通知；排查投递时按 `R9` 在接收方核对 |
| `202 Accepted`（`id` 为空） | 接收方返回空回执 | 走投递失败出口，保留待处理，不标记已发送 |
| `4xx / 5xx` 或调用异常 | 鉴权失败、参数错误或服务不可用 | 走投递失败出口，保留待处理，不标记已发送 |

## 6. 核心链路

### 6.1 收件人选择（`src/notify.js#deliver`）

| 条件 | 收件人 | 结果 |
|---|---|---|
| 已启用的 `warehouse` | `warehouseId` | 沿用仓库地址 |
| 已启用的 `store` | `storeId` | 只投递该门店，不回退到仓库 |
| 渠道未启用 | 无 | 不发送、不修改状态 |

### 6.2 回执决定是否更新

`deliver` 把 `markSent(item.id)` 移入 `receipt.id` 非空分支。空回执沿用已有投递失败出口，保留待处理；不另外创建补偿任务。

## 7. 验证

`test/notify.test.js` 分别捕获两种请求的渠道和收件人。联调用 `I8` 验证 `R9` 可追到 `S2`；接收端返回空 ID 时，本地仍待处理。

## 8. 发布与回退

先确认接收端支持 `store`，再启用发送端并核对最终配置。关闭门店渠道仅停止新投递，不撤回已受理通知。

---

# 门店补货｜工作台接入库存与采购接口

## 业务与改造范围

店员在工作台查看缺货商品，选中商品并确认数量后提交采购申请。提交成功只表示申请已创建，不表示到货。

| 操作 | 原入口 → 复用服务 | 工作台改动 |
|---|---|---|
| 按货号查库存 | `StockController#get → StockService#get` | 新增 `DeskController#stock`，展示可用量 |
| 提交采购申请 | `PurchaseController#create → PurchaseService#create` | 新增 `DeskController#apply`，展示申请号 |

原网页从会话取得门店，新入口从已有工作台令牌取得门店，沿用相同的门店访问校验。两个接口共用 `Authorization: Bearer <token>`，请求体和响应均为 JSON。以下报文省略公共头。服务和网页契约不变。

## 库存查询

### 查询单品库存 · `GET /desk/stocks/{sku}`

复用 `StockController#get` 的货号查询和 `StockView`，库存为零仍返回商品。

| 位置 | 参数 | 类型 | 必填 | 默认与约束 |
|---|---|---|---|---|
| Path | sku | string | 是 | 无默认值，非空货号 |

| 返回字段 | 类型 | 含义 |
|---|---|---|
| sku | string | 采购时原样传入 |
| name | string | 商品名 |
| available | integer | 当前门店可用件数 |

```http
GET /desk/stocks/S8 HTTP/1.1

HTTP/1.1 200 OK

{"sku":"S8","name":"蓝笔","available":0}
```

```http
GET /desk/stocks/X9 HTTP/1.1

HTTP/1.1 404 Not Found

{"code":"UNKNOWN_SKU"}
```

货号不存在时提示重新选择，不能把查不到当成零库存。

## 采购申请

### 创建申请 · `POST /desk/purchase-requests`

复用 `PurchaseController#create` 的 `PurchaseRequest`。工作台只选一件商品时也传单元素数组，保留原批量校验；成功仍返回 `requestNo`（string），供店员在采购页查询进度。

| 位置 | 参数 | 类型 | 必填 | 默认与约束 |
|---|---|---|---|---|
| Body | items | object[] | 是 | 无默认值，至少一项 |
| Body | items[].sku | string | 是 | 无默认值，库存查询返回的货号 |
| Body | items[].quantity | integer | 是 | 无默认值，店员确认的件数，至少 1 |

```http
POST /desk/purchase-requests HTTP/1.1

{"items":[{"sku":"S8","quantity":12}]}

HTTP/1.1 201 Created

{"requestNo":"P17"}
```

```http
POST /desk/purchase-requests HTTP/1.1

{"items":[{"sku":"S8","quantity":0}]}

HTTP/1.1 400 Bad Request

{"code":"INVALID_QUANTITY"}
```

数量不合法时整单不创建，工作台保留选品并提示修改数量。

## 联调与发布

先部署两个入口，再开放工作台操作。用同一门店的网页和工作台查询 `S8`，核对库存一致；工作台提交 12 件后，在网页按 `P17` 核对门店、货号和数量。改为 0 件时应收到 `INVALID_QUANTITY`，采购列表无新增申请。
