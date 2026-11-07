import { messageOf, messageOfCause } from '@shared/utils';

/**
 * 驱动检查/安装失败的归类与文案（纯函数，无 electron 依赖，可直接单测）。
 *
 * 为什么需要归类：全部驱动同一原因失败时（最常见的就是连不上源），逐行重复
 * 「fetch failed（无法连接官方 npm 源…）」既看不懂也看不出该做什么。
 * 归类后渲染层可以聚合成一条带操作按钮的横幅，行内只保留短状态。
 */
export interface DriverErrorInfo {
  /** network=连不上源（换镜像/配代理可解）；other=包不存在、元数据异常等 */
  kind: 'network' | 'other';
  /** 短文案（行内展示） */
  message: string;
  /** 原始错误（悬浮提示 / 展开查看） */
  detail: string;
}

/**
 * 网络类特征：Node fetch 的原生错误多为裸 'fetch failed'，真实原因在 cause.code。
 * 代理链路问题（ProxyAgent 报错）同样归网络类——用户的解法一致。
 */
const NETWORK_RE =
  /fetch failed|network|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNRESET|socket hang up|aborted|timeout|timed out|certificate|SELF_SIGNED|proxy|could not resolve/i;

/** 详情上限：错误栈可能很长，界面只展示足够定位的部分 */
const DETAIL_MAX = 300;

/** 富错误信息 → 归类结果 */
export function classifyDriverError(error: unknown): DriverErrorInfo {
  const raw = messageOf(error);
  const cause = messageOfCause(error);
  const combined = cause && cause !== raw ? `${raw}（${cause}）` : raw;
  const detail = combined.slice(0, DETAIL_MAX);

  if (NETWORK_RE.test(detail)) {
    return { kind: 'network', message: '无法连接 npm 源', detail };
  }
  if (/未找到满足版本范围|404/i.test(detail)) {
    return { kind: 'other', message: '源中无匹配版本', detail };
  }
  return { kind: 'other', message: '检查失败', detail };
}
