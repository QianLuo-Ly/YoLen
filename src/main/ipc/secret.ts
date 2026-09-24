import { safeStorage } from 'electron';
import { ENC_PREFIX } from '@shared/utils';

/**
 * 凭据密文解密（主进程内）。
 *
 * 此前 db / mq / ssh 各写一份，且三份已经漂移：只有 mq 版做了密文长度上限，
 * db / ssh 版对超大输入会整体解密进内存。收敛到此处后三处行为一致。
 * 渲染层永远只传 `enc:` 密文，明文只在主进程内出现（不复用 db/index.ts 的
 * DECRYPT_SECRET 通道：那条通道服务于「渲染层自己加密的数据」，带 key 白名单，
 * 与这里的「连接配置里的凭据」语义不同）。
 */

/** 密文长度上限（与 db/index.ts DECRYPT_SECRET 的 1.4MB 对齐，对应 ~1MB 明文 base64） */
export const SECRET_MAX_CHARS = 1_400_000;

/** 解析凭据：`enc:` 前缀的值交给 safeStorage 还原，非密文原样返回 */
export function resolveSecret(value: string): string {
  if (!value.startsWith(ENC_PREFIX)) return value;
  const cipher = value.slice(ENC_PREFIX.length);
  // 超限直接拒绝，防异常/恶意超大输入被整体解密进内存
  if (cipher.length > SECRET_MAX_CHARS) {
    throw new Error('凭据密文过长，已拒绝解密（数据异常，请重新保存连接密码）');
  }
  try {
    return safeStorage.decryptString(Buffer.from(cipher, 'base64'));
  } catch {
    // 解密失败（换机器 / 系统密钥变更）：抛明确错误，绝不把密文原文当凭据发给驱动或服务端
    throw new Error('凭据解密失败（系统密钥已变更？），请重新保存连接密码');
  }
}
