import { env } from "cloudflare:workers";

export interface McpServerEntry {
  id: string;
  name: string;
  tagline: string;
  description: string;
  endpoint: string;
  authLabel: string;
  authDetail: string;
  highlights: readonly string[];
  docsHref?: string;
}

export const { MCP_ORIGIN } = env;

export const MCP_SERVERS: readonly McpServerEntry[] = [
  {
    id: "bangumi",
    name: "Bangumi MCP",
    tagline: "让喜欢的作品，接上你的 AI。",
    description:
      "查询每日放送，搜索动画、书籍、游戏与音乐条目，浏览角色与演职员，并用自然语言管理个人收藏、评分、进度与目录。",
    endpoint: `${MCP_ORIGIN}/bangumi`,
    authLabel: "官方 OAuth",
    authDetail: "通过 Zhexin Auth 与 Bangumi 官方 OAuth 授权，无需手动粘贴令牌。",
    highlights: ["每日放送与条目检索", "角色 / 演职员 / 章节详情", "收藏、评分与追番进度管理"],
    docsHref: "/docs/bangumi",
  },
  {
    id: "deepseek",
    name: "DeepSeek Web MCP",
    tagline: "面向 Pi 客户端的 DeepSeek 联网搜索与正文提取服务。",
    description:
      "基于 DeepSeek Tools 接口封装的远程 MCP 服务，提供网页搜索与 Markdown 正文抓取工具，在 Pi 中可直接复用 DeepSeek 凭证。",
    endpoint: `${MCP_ORIGIN}/deepseek`,
    authLabel: "Pi 凭证透传",
    authDetail: "在 Pi 中复用 DeepSeek 凭证，服务端无状态透传、不保存密钥。",
    highlights: ["web-search 网页搜索与摘要", "web-fetch 网页正文 Markdown 提取", "无状态直连透传"],
    docsHref: "/docs/deepseek",
  },
];
