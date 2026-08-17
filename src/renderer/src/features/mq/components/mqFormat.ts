/** 消息体展示格式化：JSON 格式化或原文本（计算与 JSX 分离，避免 try 内构造 JSX） */
export function formatMessageBody(body: string, format?: 'json' | 'text'): string {
  if (format === 'json') {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      // JSON 解析失败回退文本
    }
  }
  return body;
}
