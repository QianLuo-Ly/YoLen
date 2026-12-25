/**
 * 职责：拖拽上传的目录判定（纯函数，供 SftpPanel 与单测共用）。
 * 约束：目录只由 DataTransferItem.webkitGetAsEntry().isDirectory 明确判定；
 *       拿不到 entry 时按文件处理——0 字节且无 MIME 类型也可能是合法空文件。
 */

/** 判断拖拽项是否为目录；无 entry 信息时不猜测 */
function isDirectoryItem(item: DataTransferItem | undefined): boolean {
  return item?.webkitGetAsEntry?.()?.isDirectory === true;
}

/**
 * 筛出可直接 fastPut 上传的文件并统计被跳过的目录数。
 * @param files dataTransfer.files（顺序与 items 一致）
 * @param items dataTransfer.items（提供目录元信息，缺失时按文件处理）
 * @returns 可上传文件列表与明确跳过的目录数
 */
export function selectDraggedFiles(
  files: File[],
  items: DataTransferItem[]
): { fileEntries: File[]; skippedDirs: number } {
  const fileEntries = files.filter((_, index) => !isDirectoryItem(items[index]));
  return { fileEntries, skippedDirs: files.length - fileEntries.length };
}
