/**
 * 剪贴板写入的统一入口。
 *
 * 为什么要收敛：`navigator.clipboard.writeText` 在 8 个文件里各写了一遍（共 10 处），
 * 且**错误处理五花八门**——有的 try/catch 后静默、有的弹 toast、有的写错误状态，
 * 有的（终端右键菜单）连 promise 都不接。同一个失败场景对用户呈现三种不同结果，
 * 而修一处「复制失败要提示」还得改 10 个地方。
 *
 * 这里只负责「写」和「是否成功」，**不替调用方决定怎么提示**：
 * 弹 toast、置按钮态、写错误区都是调用方的 UI 语义，混进工具函数反而说不清。
 * 需要「成功/失败各弹一条 toast」这种最常见用法的，用下面的 copyTextWithToast。
 */

import { showToast } from './toast';

/** 复制文本到剪贴板；返回是否成功（不抛异常，失败由调用方决定如何呈现） */
export async function copyText(text: string): Promise<boolean> {
  try {
    // 优先走主进程 clipboard：渲染层的权限处理器全拒（window.ts），navigator.clipboard.writeText
    // 在非用户激活/窗口失焦时会被拒绝且静默失败
    if (window.yolen?.writeClipboard) {
      await window.yolen.writeClipboard(text);
      return true;
    }
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 权限被拒 / 非安全上下文 / 剪贴板被占用：统一按「复制失败」处理
    return false;
  }
}

/** 复制并弹提示（成功提示用传入文案，失败统一提示） */
export async function copyTextWithToast(text: string, successMessage: string): Promise<boolean> {
  const ok = await copyText(text);
  if (ok) showToast(successMessage);
  else showToast('复制失败：剪贴板不可用', 'error');
  return ok;
}
