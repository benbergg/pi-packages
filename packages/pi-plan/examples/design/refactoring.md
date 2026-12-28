# 商品分组规则统一与订单导出简化设计

> 仓库：`catalog` · 列表与导出共用商品分组目录

## 1. 背景与目标

运营新增“礼盒”分组，同时停用“散装”。新订单不能再选散装，旧订单在列表、导出中仍须显示原名称。

- **三份名称表**：新建页读目录，列表和导出各有一份常量。上次只改目录后，新订单导出显示编码。
- **重复解析**：`exportOrders` 已经拿到了订单集合，但 `buildRow` 每行重新解析整份目录。

**方案**：统一用目录解析名称，只有新建选项过滤停用项。每次非空导出构造一份只读索引，整份文件共用，不跨请求缓存。

## 2. 分组目录与显示规则

### 2.1 `src/groups/groups.json` 变更

保留 `A1` 原名称，新增 `B2`，其余项不变：

```json
[{"code":"A1","label":"散装","active":false},
 {"code":"B2","label":"礼盒","active":true}]
```

### 2.2 同一编码在不同入口的行为

| 编码 | 新建选项 | 列表与导出 |
|---|---|---|
| `A1` | 不可选 | 散装 |
| `B2` | 可选 | 礼盒 |
| 未登记的 `X9` | 不可选 | X9，沿用历史回显规则 |

### 2.3 名称只在目录维护

`catalog.js` 的 `loadGroups()` 返回 `availableGroups()` 和 `labelOf(code)`。前者只返回启用项；后者从全量索引取名称。订单仍只保存编码。

## 3. 列表与导出简化方案

### 3.1 全链路改造清单

| 模块 / 文件 | 移除或合并 | 简化后的实现 |
|---|---|---|
| `src/groups/catalog.js` | 移除加载时的全局启用过滤 | 过滤下移到 `availableGroups()`；重复编码仍在加载时报错 |
| `src/orders/list.js` | 删除列表名称常量 | 每页加载目录，向 `toListRow` 传 `labelOf` |
| `src/export/row.js` | 删除 `GROUP_LABELS` 及逐行解析 | `buildRow(order, name)` 只负责列格式 |

### 3.2 订单导出执行链路

```mermaid
sequenceDiagram
    autonumber
    participant Client as 运营后台
    participant Export as exportOrders
    participant Repo as OrderRepo
    participant Catalog as catalog.loadGroups
    Client->>Export: GET /api/v1/orders/export?group=A1
    Export->>Repo: findVisibleOrders(query)
    Repo-->>Export: orders
    alt orders 为空
        Export-->>Client: 200 OK（仅返回表头 CSV）
    else orders 非空
        Export->>Catalog: loadGroups()（重复编码在首行前报错）
        Catalog-->>Export: 只读分组索引
        loop 每条订单
            Export->>Export: labelOf(order.groupCode) 并写入 CSV 行
        end
        Export-->>Client: 200 OK（完整 CSV 文件）
    end
```

### 3.3 同一文件不会出现两种名称

目录更新后，已开始写行的导出仍用原索引，下次请求读取新目录。列表和导出在相同目录版本下展示一致，不要求两个请求在更新前后仍取同一版。

导出 500 行时目录解析从 500 次减到 1 次；只导出 1 行时仍为 1 次；空结果仍不加载。订单查询次数不变。

### 3.4 接口契约（RESTful）

- **接口**：`GET /api/v1/orders/export`（沿用既有登录态 Cookie 与导出权限校验）
- **查询参数**：

| 位置 | 字段 | 类型 | 必填 | 默认值 / 约束 | 说明 |
|---|---|---|---|---|---|
| Query | `group` | `string` | 否 | 允许已停用编码；不再按新建选项白名单拦截 | 按商品分组编码筛选历史及新订单 |

- **请求与响应样例**：

```http
GET /api/v1/orders/export?group=A1 HTTP/1.1
Cookie: session=...
```

```http
HTTP/1.1 200 OK
Content-Type: text/csv; charset=utf-8

order_id,group_name
1001,散装
```

- **状态码与错误语义**：

| HTTP 状态码 | 触发场景 | 响应与副作用 |
|---|---|---|
| `200 OK` | 正常导出（含空结果） | 返回 CSV 文件；空结果仅含表头，不加载分组目录 |
| `401 / 403` | 未登录或无导出权限 | 拒绝请求，不查询订单 |
| `500` | 分组目录存在重复编码或解析失败 | 首行写出前直接失败，不产出半份文件 |

## 4. 生效前提

先部署能识别停用项的读取端，再发布新目录。旧版只读取启用项，提前更新目录会使旧订单显示编码。

## 5. 验收标准

1. 以 `A1/B2/X9` 核对三个入口，导出 `A1` 可查到原订单，订单数据不变。
2. 只改一处 `B2` 名称，新请求的列表、导出同步显示新值；在导出中途修改，单个文件仍只含原名称。
3. 对空、单行、多行文件分别观测解析次数为 0、1、1；重复编码不产出半份文件。
