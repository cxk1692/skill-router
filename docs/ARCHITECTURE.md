# Skill Router (`skill-router`) — 产品架构与技术设计蓝图

> **一句话定位**：面向所有 AI Agent 宿主（Claude Code / Antigravity / Cursor / Codex）的**本地技能冷宫仓与中英双语智能路由网关**——把成百上千个 `SKILL.md` 的常驻目录底噪砍掉 **95%+**，解决同类技能打架与中英文匹配断层。

---

## 1. 痛点与设计原点

当重度用户安装了 50~500+ 个社区 `SKILL.md` 时，现有宿主的「渐进式披露（只加载 `name + description`）」依然面临三大瓶颈：

1. **常驻底噪失控**：70 个技能仅目录描述每轮就固定消耗 `5,500 ~ 7,500 tokens`（哪怕只问一句“今天星期几”）；500 个技能更是每轮白烧 `40,000+ tokens`。
2. **中英语义断层**：社区 90% 技能描述为纯英文，中文口语提问（如“把扫描件转可编辑表格”）在简单关键词检索下极易漏配。
3. **同类技能内耗**：同时安装 5 个 PPT 技能或 3 个 PDF 技能时，模型容易挑花眼或连续读取多个重复技能。
4. **“伪路由”陷阱**：如果只加一个路由工具，却不把原技能移出宿主扫描目录，底噪一分没省反而多加一轮调用。

---

## 2. 系统总体架构

```mermaid
flowchart TD
    subgraph Sources["散装技能源 (Multi-Host)"]
        S1["Claude Code (~/.claude/skills)"]
        S2["Antigravity (plugins/*/skills)"]
        S3["Cursor / Codex / 自定义目录"]
    end

    subgraph Vault["Skill Vault 本地保险库"]
        V1["vault/skills/<id>/ (完整保留 SKILL.md + scripts + references)"]
        V2["vault/catalog.json (双语触发短签 + 重复簇主备标记 + Token 基准)"]
        V3["vault/manifest.json (原路径快照 + SHA256，支持一键无损还原)"]
        V4["vault/telemetry.jsonl (每次路由省流账单流水)"]
    end

    subgraph Engine["二级混合路由内核 (Hybrid Router)"]
        E0["Stage 0: 闲聊/短句零意图短路 (0ms, 0 Token)"]
        E1["Stage 1: 中英双语 BM25 + CJK 二元分词 + 簇去重仲裁 (<5ms, 0 API 成本)"]
        E2["Stage 2: 模糊区间小模型 API 精选兜底 (可选 OpenAI 兼容端点)"]
        E0 --> E1 --> E2
    end

    subgraph Adapters["双模宿主接入层"]
        A1["MCP 模式 (skill-router mcp)<br/>仅暴露 skill_route + skill_read_asset<br/>常驻底噪固定 ~160 tokens"]
        A2["Hook 模式 (skill-router hook)<br/>UserPromptSubmit 回车毫秒级拦截<br/>0 额外工具轮次直接注入"]
    end

    Sources -- "scan / import / absorb (支持 restore)" --> Vault
    Vault --> Engine
    Engine --> Adapters
```

---

## 3. 核心模块设计

### 3.1 收编仓管理器（Vault Manager — `src/services/vault.ts`）
- **`scan <dirs...>`**：纯只读体检，统计技能总数、常驻目录 Token 底噪、正文总 Token、重复赛道簇（Clusters），绝不修改原目录。
- **`import <dirs...>`**：安全复制技能进入 Vault 并编译双语索引（适合实测与保留原目录）。
- **`absorb <dirs...>`**：将散装技能迁入 Vault，在 `manifest.json` 记录精确原路径与文件指纹，支持 `--dry-run` 预演。
- **`restore`**：按 `manifest.json` 一键原路退回所有被收编的技能，消除用户试错顾虑。

### 3.2 入库双语编译与同类仲裁器（Compiler — `src/services/compiler.ts`）
- **Frontmatter 与资源解析**：兼容 LF/CRLF 解析 `SKILL.md` 的 `name`、`description`，自动盘点同目录下的 `scripts/`、`references/`、`examples/` 附属文件并转换路径指引。
- **双语桥接词典 + 可选 LLM 增强**：内置 25+ 高频赛道的双语意图映射簇（如 `slides/pptx <-> PPT/幻灯片/课件/汇报`、`ocr/scan <-> 扫描件/图片提字/发票识别` 等），入库瞬间为纯英文技能补齐中文口语标签 `zhTriggers`。
- **同类技能分簇与主备选举（Cluster Dedupe）**：同一功能簇存在多个技能时，按完备度评分（含可执行脚本、参考文档、描述清晰度）自动选出 `isPrimary = true` 主力技能；支持 `skill-router pin <skill-id>` 手动指定主力。

### 3.3 混合二级检索引擎（Hybrid Router — `src/services/router.ts`）
- **分词器**：英文词干归一化 + 驼峰/连字符拆分 + 中文字符 Unigram & Bigram 混合切分，天然适配“帮我用 remotion 做个片头视频”这类中英夹杂输入。
- **加权 BM25 打分**：`name` / `id` 精确命中权重 ×3.0，`zhTriggers` 意图短语命中 ×2.5，`description` ×1.2，正文标题关键词 ×0.6。
- **簇折叠（Cluster Folding）**：默认同一簇只保留最高分（或已 Pin 主力）技能进入返回列表，杜绝 5 个 PPT 技能同时塞爆上下文。
- **二级 LLM Rerank（可选）**：当本地最高分落在模糊区间且配置了 `SKILL_ROUTER_LLM_API_KEY`（兼容 DeepSeek / Gemini / OpenAI），仅发送 Top-5 候选的一行摘要（<250 tokens）完成最终精选。

### 3.4 双模接入与省流战报（MCP / Hook / Telemetry）
- **MCP Server (`src/mcp/server.ts`)**：
  - `skill_route`：输入 `intent`、`top_k`（默认 1），一步返回命中技能的 `SKILL.md` 正文、基准目录路径（供执行内部脚本）及附属文件列表。
  - `skill_read_asset`：按 `skill_id` 和相对路径安全读取 `references/` 或 `examples/` 文档（严格防路径穿越 `..`）。
- **Hook 处理器 (`src/cli/hook.ts`)**：
  - 兼容 Claude Code `UserPromptSubmit` 标准 stdin JSON 输入，输出 JSON `hookSpecificOutput.additionalContext` 或纯文本注入块，5ms 内完成。
- **省流账单 (`src/services/telemetry.ts`)**：
  - 自动核算每轮 `baselineTokens`（全量目录底噪）vs `actualTokens`（MCP 固定 Schema 开销 + 按需注入量），支持 `skill-router stats` 输出可视化战报与可分享 Markdown 卡片。

---

## 4. 目录结构 (`I:\projects\skill-router`)

```text
skill-router/
├── package.json
├── tsconfig.json
├── README.md
├── docs/
│   └── ARCHITECTURE.md
├── src/
│   ├── index.ts              # CLI 统一入口 (scan/import/absorb/restore/route/mcp/hook/stats/list/pin)
│   ├── types.ts              # 全局数据结构与配置定义
│   ├── constants.ts          # 内置双语领域词典、宿主默认路径、Token 估算常量
│   ├── utils/
│   │   ├── tokenizer.ts      # 中英混合分词器 (Porter-lite + CJK Bigram) 与 Token 估算器
│   │   └── markdown.ts       # SKILL.md YAML Frontmatter 解析与安全路径工具
│   ├── services/
│   │   ├── compiler.ts       # 技能入库编译、双语标签生成与同类簇主备选举
│   │   ├── vault.ts          # 扫描、导入、收编迁移与无损还原管理
│   │   ├── router.ts         # Stage 0/1 本地 BM25 路由 + Stage 2 可选小模型兜底
│   │   └── telemetry.ts      # Token 节省流水记录与可视化战报生成
│   └── mcp/
│       └── server.ts         # 标准 MCP Stdio Server (skill_route / skill_read_asset)
└── test/
    └── router.test.ts        # 自动化单元测试与真实技能集基准测试
```
