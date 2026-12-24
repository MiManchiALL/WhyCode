import { WEB_FETCH_MAX_LINES, WEB_FETCH_MAX_OUTPUT_BYTES } from './shared.ts'

export const WEB_FETCH_TOOL_NAME = 'WebFetch'

export const WEB_FETCH_TOOL_PROMPT = `读取 HTTP(S) 网页，按关键词查找正文。内置抓取可访问本机和内网服务。SSH 会话中的 localhost 也指向运行 WhyCode 的电脑。默认返回带行号的正文，单次最多 ${WEB_FETCH_MAX_LINES} 行或 ${WEB_FETCH_MAX_OUTPUT_BYTES / 1024} KiB。正文超出上限时，会提供 webfetch:// 引用，可作为 url 离线续读或查找。有更多正文或匹配结果时，会给出 offset。远程 PDF 返回会话附件引用，可用 ReadFile 按页读取。`
