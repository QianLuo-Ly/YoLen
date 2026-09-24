import { app } from 'electron';
import { readdir, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';

/**
 * 内容区背景图片管理：
 * 图片以 dataURL 形式从渲染层传入，落盘 userData/background.<ext>；
 * 渲染层通过自定义协议 yolen-bg:// 加载（见 main/index.ts），
 * 避免 file:// 被 CSP img-src 拦截，也无需把图片塞进 localStorage。
 */

/** 背景图片大小上限（10MB） */
const MAX_BG_BYTES = 10 * 1024 * 1024;

/** 渲染层加载背景图的协议 URL（协议注册见 main/index.ts） */
export const BACKGROUND_URL = 'yolen-bg://bg';

/** 支持的图片格式（dataURL mime → 文件扩展名；含常见变体，如 image/x-png） */
const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/x-png': 'png',
  'image/jpeg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

/** 背景文件存放目录（userData 下，随用户数据持久化） */
function bgDir(): string {
  return app.getPath('userData');
}

/** 查找已保存的背景图片文件（仅限白名单扩展名，防 `background.*` 前缀匹配伺服任意文件） */
export async function findBackgroundFile(): Promise<string | null> {
  const dir = bgDir();
  const names = await readdir(dir).catch(() => [] as string[]);
  const allowedExts = new Set(Object.values(MIME_EXT));
  const found = names.find((n) => {
    if (!n.startsWith('background.')) return false;
    return allowedExts.has(n.slice('background.'.length).toLowerCase());
  });
  return found ? join(dir, found) : null;
}

/** 删除背景图片文件（background.*），keep 指定保留的文件名（刚写入的目标文件） */
async function removeBackgroundFiles(keep?: string): Promise<void> {
  const dir = bgDir();
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => n.startsWith('background.') && n !== keep)
      .map((n) => unlink(join(dir, n)).catch(() => undefined))
  );
}

/** 保存背景图片（dataURL → userData/background.<ext>），返回协议 URL；先落临时文件再原子替换 */
export async function saveBackground(dataUrl: string): Promise<string> {
  // 类型校验（§5.2 #1）：非字符串入参此前靠正则隐式转字符串后才失败，这里显式拒绝
  if (typeof dataUrl !== 'string') throw new Error('无效的图片数据');
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) throw new Error('无效的图片数据');
  const [, mime, base64] = match;
  const ext = MIME_EXT[mime];
  if (!ext) throw new Error('不支持的图片格式（支持 PNG / JPG / WebP / GIF）');
  // 先按 base64 长度估算再解码：Buffer.from(base64) 会把整个字符串解码进内存，
  // 此前是解码完成后才判 10MB，超限输入要先完整解码一遍才被拒（峰值内存与输入同量级）。
  // 估算含 padding 属上界，留 4 字节余量避免边界值的图片被误拒
  const estimatedBytes = Math.floor((base64.length * 3) / 4);
  if (estimatedBytes > MAX_BG_BYTES + 4) throw new Error('图片不能超过 10MB');
  const buf = Buffer.from(base64, 'base64');
  if (buf.length === 0) throw new Error('图片内容为空');
  if (buf.length > MAX_BG_BYTES) throw new Error('图片不能超过 10MB');

  const dir = bgDir();
  // 临时文件名避开 background. 前缀（removeBackgroundFiles 按该前缀清理），
  // 并加随机后缀：连续两次上传并发时不共享同一临时文件
  const tmp = join(dir, `.background.tmp.${Math.random().toString(36).slice(2)}`);
  const final = join(dir, `background.${ext}`);
  try {
    await writeFile(tmp, buf);
    // 先 rename 覆盖同扩展名旧文件（Windows MoveFileExW 支持替换已存在目标）：
    // 若失败，旧背景仍在，不会出现「旧已删、新未落盘」的丢失窗口
    await rename(tmp, final);
    // 再清理其它扩展名的 background.*（如从 jpg 换成 png 时的旧 jpg）
    await removeBackgroundFiles(`background.${ext}`);
  } catch (err) {
    // 失败时清理临时文件，避免残留
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  return BACKGROUND_URL;
}

/** 移除背景图片 */
export async function removeBackground(): Promise<void> {
  await removeBackgroundFiles();
}

/** 读取当前背景图片 URL（无则 null） */
export async function getBackground(): Promise<string | null> {
  const file = await findBackgroundFile();
  return file ? BACKGROUND_URL : null;
}
