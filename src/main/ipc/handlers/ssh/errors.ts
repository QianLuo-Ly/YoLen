import { messageOf } from '@shared/utils';

/** ssh2 握手超时（readyTimeout 到期时的 error 消息，英文） */
const HANDSHAKE_TIMEOUT_RE = /timed out while waiting for handshake/i;
/** 认证失败（密码/公钥均被拒；ssh2 消息形态多样，取关键词） */
const AUTH_FAILED_RE = /all configured authentication methods failed|permission denied/i;
/** 私钥解析/口令问题 */
const KEY_ERROR_RE =
  /private[ _-]?key|passphrase|unable to parse|unsupported key format|encrypted private key/i;
/** 原始错误透传时的长度上限（服务端堆栈清洗首行 + 截断 ≤120 字符） */
const MAX_ERROR_LEN = 120;

/**
 * 错误自身标识（name / code / level 里能取到的部分）。
 *
 * 用途：驱动层报错**可能没有可读文案**——`new Error('')`、服务端 DISCONNECT 带空白描述、
 * 或干脆 emit 一个非 Error 对象。此时 `messageOf` 得到空串，界面就只剩一个没有任何文字的红框
 * （SSH 连接弹窗出现过：红框高度恰好等于空内容的 18px，用户完全无从下手）。
 * 有标识就写标识、没标识也要说清「底层没给信息」，绝不让空串成为最终文案。
 */
function errorIdentity(error: unknown): string {
  if (error === null || error === undefined) return '';
  if (typeof error !== 'object') return typeof error;
  const { name, code, level } = error as { name?: unknown; code?: unknown; level?: unknown };
  const parts: string[] = [];
  // 'Error' 是默认名，等于没信息；普通对象没有 name，退回构造器名（Object 除外）
  const ctor = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const label = typeof name === 'string' && name.trim() ? name.trim() : '';
  if (label && label !== 'Error') parts.push(label);
  else if (typeof ctor === 'string' && ctor && ctor !== 'Object') parts.push(ctor);
  if (typeof code === 'string' && code.trim()) parts.push(code.trim());
  else if (typeof code === 'number') parts.push(`code ${code}`);
  if (typeof level === 'string' && level.trim()) parts.push(level.trim());
  return parts.join(' / ');
}

/**
 * SSH/SFTP 错误友好化：把 ssh2 / Node 网络层的英文原始错误翻译为可操作的中文提示；
 * 未匹配的错误截断后透传原消息。连接/命令/SFTP 类错误一律走本函数，
 * 禁止裸 messageOf 透传驱动错误（错误脱敏）。
 *
 * 空文案一律兜底：空白消息按「无错误信息」处理（否则界面会出现空红框，见 errorIdentity）。
 */
export function friendlySshError(error: unknown): string {
  // trim 判定：纯空白消息在块级元素里不产生行盒，视觉上同样是空红框
  const message = messageOf(error).trim();
  // 无可用文案：空串 / 纯空白 / 非 Error 对象被 String 化后的 "[object Object]"
  // （ssh2 有若干 emit 非 Error 对象的分支，都属这一类）。提前返回，别让空串混进下面的映射
  if (!message || /^\[object \w+\]$/.test(message)) {
    const identity = errorIdentity(error);
    return (
      `SSH 连接失败：底层未返回可读的错误信息${identity ? `（${identity}）` : ''}，` +
      '请确认目标主机在线、sshd 已启动、端口（含虚拟机端口转发）指向正确的转发目标'
    );
  }
  if (HANDSHAKE_TIMEOUT_RE.test(message)) {
    return 'SSH 握手超时：15 秒内未完成连接握手，请检查主机地址、端口与网络连通性';
  }
  if (KEY_ERROR_RE.test(message)) {
    return '私钥解析失败：请检查私钥内容与口令（passphrase）是否正确';
  }
  if (AUTH_FAILED_RE.test(message)) {
    return '认证失败：请检查用户名、密码或私钥是否正确（Permission denied）';
  }
  if (/ECONNREFUSED/.test(message)) {
    return '连接被拒绝：请确认服务器已启动且端口开放（ECONNREFUSED）';
  }
  if (/ENETUNREACH|EHOSTUNREACH/.test(message)) {
    return '网络不可达：请检查主机地址与网络连通性';
  }
  if (/ETIMEDOUT/.test(message)) {
    return '连接超时：请检查主机地址、端口与防火墙规则（ETIMEDOUT）';
  }
  if (/ENOTFOUND/.test(message)) {
    return '域名解析失败：请检查主机地址是否正确（ENOTFOUND）';
  }
  if (/ECONNRESET/.test(message)) {
    return '连接被重置：服务器异常断开，请稍后重试（ECONNRESET）';
  }
  return message.length > MAX_ERROR_LEN ? `${message.slice(0, MAX_ERROR_LEN)}…` : message;
}

/**
 * SFTP 操作场景的错误友好化：先映射 SFTP 状态码类错误（文件不存在 / 权限不足 / Failure 等），
 * 未匹配再回落 friendlySshError 的网络类共用映射。
 * 注意：SFTP 的 Permission denied（SSH_FX_PERMISSION_DENIED，如删只读文件）与连接认证的
 * Permission denied (publickey,...) 文本相似但语境不同，必须在回落前单独处理，
 * 否则会被 friendlySshError 误标为「认证失败」。
 */
export function friendlySftpError(error: unknown): string {
  const message = messageOf(error);
  if (/no such file or directory/i.test(message)) {
    return '远程文件或目录不存在，请刷新目录后重试';
  }
  if (/permission denied/i.test(message)) {
    return '远程权限不足（Permission denied）：请检查文件或目录的读写权限';
  }
  if (/^failure$/i.test(message.trim())) {
    return '操作失败：远端返回 SFTP 失败状态';
  }
  if (/not a directory/i.test(message)) {
    return '路径不是目录，请检查路径';
  }
  if (/already exists|is a directory/i.test(message)) {
    return '目标已存在或为目录，请更换目标名';
  }
  return friendlySshError(error);
}
