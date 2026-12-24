export const WEB_FETCH_TOOL_NAME = 'WebFetch'

export const WEB_FETCH_TOOL_PROMPT = '读取 HTTP(S) 网页，按关键词查找正文。内置抓取可访问本机和内网服务。SSH 会话中的 localhost 也指向运行 WhyCode 的电脑。默认返回带行号的正文。有更多正文或匹配结果时，会给出 offset。将返回的 webfetch:// 引用作为 url，可在同一份正文中续读或查找，无需再次联网。远程 PDF 返回会话附件引用，可用 ReadFile 按页读取。'
