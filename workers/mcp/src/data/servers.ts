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
    tagline: "让喜欢的作品，接上你的AI。",
    description:
      "查询每日放送，搜索动画、书籍、游戏与音乐条目，浏览角色与演职员，并用自然语言管理个人收藏、评分、进度与目录。",
    endpoint: `${MCP_ORIGIN}/bangumi`,
    authLabel: "官方OAuth",
    authDetail: "通过Zhexin Auth与Bangumi官方OAuth授权，无需手动粘贴令牌。",
    highlights: ["每日放送与条目检索", "角色 / 演职员 / 章节详情", "收藏、评分与追番进度管理"],
    docsHref: "/docs/bangumi",
  },
  {
    id: "deepseek",
    name: "DeepSeek Web MCP",
    tagline: "面向Pi客户端的DeepSeek联网搜索与正文提取服务。",
    description:
      "基于DeepSeek Tools接口封装的远程MCP服务，提供网页搜索与Markdown正文抓取工具，在Pi中可直接复用DeepSeek凭证。",
    endpoint: `${MCP_ORIGIN}/deepseek`,
    authLabel: "Pi凭证透传",
    authDetail: "在Pi中复用DeepSeek凭证，服务端无状态透传、不保存密钥。",
    highlights: ["web-search网页搜索与摘要", "web-fetch网页正文Markdown提取", "无状态直连透传"],
    docsHref: "/docs/deepseek",
  },
];
