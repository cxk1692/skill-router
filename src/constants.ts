import os from "node:os";
import path from "node:path";

/**
 * Measured footprint of this server's two tool schemas as the host actually serialises them
 * (MCP `tools/list` JSON-RPC payload). Verified at 1,609 chars ≈ 380 tokens with the
 * estimator in `utils/tokenizer.ts`; the earlier 160 figure only counted the prose
 * descriptions and understated the real per-turn cost by more than half.
 */
export const MCP_FIXED_SCHEMA_TOKENS = 380;
export const HOOK_FIXED_SCHEMA_TOKENS = 0;

export interface ClusterRule {
  id: string;
  label: string;
  skillPattern: RegExp;
  zhAliases: string[];
  enAliases: string[];
}

/**
 * Built-in Bilingual Intent Bridge & Deduplication Clusters.
 * Automatically bridges pure-English SKILL.md descriptions to colloquial Chinese/English queries
 * and groups duplicate skills (e.g. multiple PPT or PDF skills) for primary election.
 */
export const DOMAIN_CLUSTERS: ClusterRule[] = [
  {
    id: "office-slides",
    label: "演示文稿与PPT制作",
    skillPattern: /\b(pptx?|slides?|slide-deck|presentation|pitch\s*deck)\b|幻灯片|演示文稿/i,
    zhAliases: ["ppt", "做ppt", "幻灯片", "演示文稿", "课件", "汇报材料", "路演", "改ppt", "生成ppt"],
    enAliases: ["pptx", "powerpoint", "slides", "slide deck", "presentation", "pitch deck"]
  },
  {
    id: "office-word",
    label: "Word文档与公文排版",
    skillPattern: /\b(docx?|word\s+doc|word\s+document|letterhead|redlining)\b|Word\s*文档/i,
    zhAliases: ["word", "docx", "word文档", "公文", "排版", "页眉页脚", "目录", "修订模式", "写文档", "合同文档"],
    enAliases: ["docx", "word document", "ms word", "tracked changes", "memo", "report doc"]
  },
  {
    id: "office-excel",
    label: "Excel表格与数据处理",
    skillPattern: /\b(xlsx?|excel|spreadsheet|pivot\s+table|csv|tabular)\b|电子表格/i,
    zhAliases: ["excel", "xlsx", "表格", "电子表格", "透视表", "公式", "清洗表格", "csv", "做表", "数据表"],
    enAliases: ["xlsx", "excel", "spreadsheet", "pivot table", "csv", "tsv", "formulas"]
  },
  {
    id: "ocr-scan",
    label: "OCR文字识别与扫描件转换",
    skillPattern: /\b(ocr|yescan|scanned)\b|扫描王|文字识别|扫描件|发票识别|证件识别/i,
    zhAliases: ["ocr", "扫描件", "图片转文字", "截图提字", "识别文字", "发票", "身份证", "手写识别", "图片转word", "图片转excel", "扫描转pdf"],
    enAliases: ["ocr", "extract text from image", "scanned document", "receipt ocr", "image to office"]
  },
  {
    id: "office-pdf",
    label: "PDF读写合并与提取",
    skillPattern: /\b(pdf|pdf-extractor|pypdf|pdfplumber)\b/i,
    zhAliases: ["pdf", "合并pdf", "拆分pdf", "pdf水印", "pdf提取表格", "pdf转文字", "加密pdf", "pdf表单"],
    enAliases: ["pdf", "merge pdf", "split pdf", "extract pdf", "watermark pdf", "pdf form"]
  },
  {
    id: "legal-court",
    label: "法律咨询、起诉状与证据整理",
    skillPattern: /\b(law|legal|court|lawsuit|evidence)\b|法律|起诉状|法条|诉讼|证据目录/i,
    zhAliases: ["法律", "起诉状", "打官司", "法条", "诉讼", "证据目录", "法院", "民事起诉", "借贷纠纷", "劳动仲裁", "证据页码"],
    enAliases: ["legal", "lawsuit", "court evidence", "complaint", "statutes", "litigation"]
  },
  {
    id: "video-motion",
    label: "编程动效与视频合成",
    skillPattern: /\b(remotion|hyperframes|motion\s+graphics|seedance|video-generat|omni-flash)\b|视频生成|分镜生视频/i,
    zhAliases: ["做视频", "动效视频", "片头动画", "remotion", "字幕动画", "文生视频", "图生视频", "宣传片", "短视频制作"],
    enAliases: ["remotion", "motion graphics", "video generation", "text to video", "captions", "scene transition"]
  },
  {
    id: "video-analysis",
    label: "视频拆解、剪辑分析与无水印下载",
    skillPattern: /\b(video-download|video-edit-analysis|hook-analyzer|report-generator-skill)\b|去水印|前三秒钩子|分镜拆解/i,
    zhAliases: ["下载视频", "去水印", "抖音下载", "小红书下载", "b站下载", "拉片", "拆解视频", "黄金前三秒", "钩子分析", "剪辑节奏"],
    enAliases: ["download video", "watermark removal", "video edit analysis", "pacing", "hook analysis"]
  },
  {
    id: "audio-voice",
    label: "语音克隆与配音合成",
    skillPattern: /\b(tts|voice-clone|mimo-voice|whisper|transcribe)\b|克隆声音|配音|念台词/i,
    zhAliases: ["配音", "语音合成", "tts", "克隆声音", "用我的声音", "念台词", "语音转文字", "录音转写"],
    enAliases: ["tts", "text to speech", "voice clone", "voiceover", "transcription"]
  },
  {
    id: "image-design",
    label: "视觉设计、海报配图与画质增强",
    skillPattern: /\b(canvas-design|article-illustrator|infographic|image-enhancer|\bimage\b)\b|为文章配图|信息图|海报/i,
    zhAliases: ["配图", "生图", "海报", "封面图", "信息图", "手绘风", "高清修复", "图片变清晰", "画质增强", "社交配图"],
    enAliases: ["generate image", "poster design", "article illustration", "infographic", "upscale image", "hero image"]
  },
  {
    id: "diagram-blueprint",
    label: "架构图与工程蓝图绘制",
    skillPattern: /\b(drafter-diagram|blueprint|architecture\s+diagram|generative_ui)\b/i,
    zhAliases: ["架构图", "流程图", "蓝图", "系统拓扑图", "交互图表", "可视化组件"],
    enAliases: ["architecture diagram", "flowchart", "engineering blueprint", "interactive widget"]
  },
  {
    id: "frontend-ui",
    label: "前端界面与设计系统开发",
    skillPattern: /\b(frontend-design|ui-designer|theme-factory|interact-creation)\b/i,
    zhAliases: ["前端页面", "网页设计", "落地页", "dashboard", "后台界面", "提取设计规范", "组件样式", "h5互动"],
    enAliases: ["frontend design", "landing page", "react ui", "design system", "ui mockup", "theme"]
  },
  {
    id: "web-browser",
    label: "浏览器自动化与网页交互",
    skillPattern: /\b(agent-browser|playwright|puppeteer|browser\s+automation|scrape)\b/i,
    zhAliases: ["打开网页", "浏览器自动化", "自动填表", "点击按钮", "网页截图", "抓网页数据", "登录网站"],
    enAliases: ["browser automation", "open website", "scrape page", "fill form", "click button", "screenshot"]
  },
  {
    id: "data-analytics",
    label: "数据分析与商业研究报告",
    skillPattern: /\b(data-analysis|analytics-data|consulting-analysis|market-research|deep-research)\b/i,
    zhAliases: ["数据分析", "行业研报", "市场调研", "竞品分析", "麦肯锡报告", "深度调研", "统计图表"],
    enAliases: ["data analysis", "market research", "consulting report", "deep research", "competitive intelligence"]
  },
  {
    id: "social-copywriting",
    label: "短视频文案、热榜与营销写作",
    skillPattern: /\b(copywriting|dagong-vlog|douyin-hot|content-research-writer|weekly-report|internal-comms|resume)\b|抖音热点|求职Vlog|周报/i,
    zhAliases: ["写文案", "口播脚本", "vlog脚本", "抖音热点", "热榜", "营销文案", "标题党", "改简历", "写周报", "商务邮件"],
    enAliases: ["copywriting", "landing page copy", "vlog script", "trending topics", "tailored resume", "weekly report"]
  },
  {
    id: "git-github",
    label: "Git提交规范与GitHub操作",
    skillPattern: /\b(git-commit|gh-cli|github\s+cli)\b/i,
    zhAliases: ["git提交", "commit", "提交代码", "发pr", "查issue", "github操作", "gh命令"],
    enAliases: ["git commit", "conventional commits", "gh cli", "pull request", "github actions"]
  },
  {
    id: "cloud-deploy",
    label: "云端部署与地图服务",
    skillPattern: /\b(cloudflare-deploy|workers|gaode-map|gdrive)\b|高德地图/i,
    zhAliases: ["部署cloudflare", "workers上线", "高德地图", "路线规划", "搜周边", "谷歌云盘", "google drive"],
    enAliases: ["cloudflare deploy", "workers", "pages", "amap", "poi search", "google drive"]
  },
  {
    id: "reverse-security",
    label: "逆向工程与二进制分析",
    skillPattern: /\b(reverse-engineer|decompile|firmware|electron)\b/i,
    zhAliases: ["逆向", "反编译", "拆包", "分析exe", "分析apk", "解包electron", "固件分析"],
    enAliases: ["reverse engineer", "decompile", "binary analysis", "unpack electron", "firmware"]
  },
  {
    id: "agent-meta",
    label: "Agent技能、插件与MCP开发治理",
    skillPattern: /\b(create-skill|skill-creator|find-skills|mcp-builder|mcp-app|plugin|handoff|workflow|automation)\b|项目交接/i,
    zhAliases: ["写skill", "创建技能", "开发mcp", "打包插件", "项目交接", "保存进度", "定时任务", "找技能"],
    enAliases: ["create skill", "mcp server", "build plugin", "project handoff", "scheduled automation", "workflow"]
  }
];

export const CHITCHAT_EXACT_REGEX =
  /^(你好|您好|嗨|在吗|早上好|晚上好|谢谢|多谢|感谢|好的|好滴|收到|明白|ok|okay|yes|no|hi|hello|hey|thanks|thank you|1\+1|今天星期几|现在几点|你是谁|你叫什么)[!！。.,，？?\s]*$/i;

export function getDefaultVaultDir(): string {
  if (process.env.SKILL_ROUTER_HOME) {
    return path.resolve(process.env.SKILL_ROUTER_HOME);
  }
  return path.join(os.homedir(), ".skill-router");
}

export function getKnownHostSkillDirs(): Array<{ host: string; dir: string }> {
  const home = os.homedir();
  return [
    { host: "claude-code", dir: path.join(home, ".claude", "skills") },
    { host: "antigravity-migrated", dir: path.join(home, ".gemini", "config", "plugins", "migrated-settings", "skills") },
    { host: "antigravity-builtin", dir: path.join(home, ".gemini", "antigravity", "builtin", "skills") },
    { host: "codex", dir: path.join(home, ".codex", "skills") },
    { host: "cursor", dir: path.join(home, ".cursor", "skills") }
  ];
}
