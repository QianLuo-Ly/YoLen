import type { DbImportColumnMapping } from '@shared/types';

/**
 * 表格导入解析纯函数（渲染层）：CSV（papaparse）/ Excel（read-excel-file）解析后的
 * 归一到统一结构，并提供列映射建议与上限校验。
 *
 * **解析库一律动态 import()**：papaparse / read-excel-file 体量不小，静态引入会进首屏 bundle。
 * 动态导入由 Vite 自动切分为独立 chunk，仅在用户真正发起导入时才加载（对齐 PROJECT 的「轻量 + 秒开」）。
 */

/** 单次导入行数上限（与主进程 validate.ts 的 IMPORT_ROWS_MAX 对齐，前端提前拦截并给出提示） */
export const TABLE_IMPORT_MAX_ROWS = 50_000;
/** 文件大小上限（超过则不读入内存，直接提示） */
export const TABLE_IMPORT_MAX_FILE_BYTES = 32 * 1024 * 1024;
/** 预览行数（映射页展示前 N 行） */
export const TABLE_IMPORT_PREVIEW_ROWS = 8;

/** 归一后的表格数据 */
export interface ParsedTable {
  /** 表头列名（空表头用「列N」占位，保证列映射可用） */
  headers: string[];
  /** 数据行：已按表头宽度对齐（缺列补空串、多列截断） */
  rows: string[][];
  /** 是否因超过行数上限被截断（截断时调用方应拒绝导入并提示用户拆分文件） */
  truncated: boolean;
}

/** 去掉 UTF-8 BOM（Excel 导出的 CSV 常带 BOM，否则首个表头名会带不可见前缀） */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * 解码本地表格文件字节：UTF-8（含 BOM）→ UTF-16（BOM 判字节序）→ GB18030（GBK 超集）。
 * Excel 在中文 Windows 上「CSV（逗号分隔）」默认存 ANSI/GBK，「Unicode 文本」存 UTF-16LE；
 * 直接 `file.text()` 只按 UTF-8 解，这两种文件都会整列乱码。
 * 限制：非 UTF-8 一律按 GB18030 解，Latin-1 等其它单字节编码文件仍会乱码。
 * @param bytes 文件原始字节，未经过任何字符串转换
 * @returns 解码文本；环境缺少 GB18030 解码器时抛可操作的另存为提示
 */
export function decodeTableText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  // fatal：合法 UTF-8 直接返回（TextDecoder 自动剥离 BOM）；非法字节序列抛 TypeError
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      throw new Error(
        '文件不是 UTF-8 编码，且当前环境无法按 GB18030 解码；请用 Excel「另存为 → CSV UTF-8」后重试'
      );
    }
  }
}

/** 单元格归一为字符串（null/undefined → 空串；Date → ISO；对象 → JSON） */
export function normalizeCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * 二维矩阵 → ParsedTable：
 * - 首行作为表头（空表头用「列N」占位）；
 * - 后续行按表头宽度对齐（列数不齐：缺列补空串、多列截断）；
 * - 超过 maxRows 则截断并置 truncated（调用方据此拒绝导入）。
 */
export function tableFromMatrix(matrix: unknown[][], maxRows = TABLE_IMPORT_MAX_ROWS): ParsedTable {
  if (matrix.length === 0) return { headers: [], rows: [], truncated: false };
  const headers = (matrix[0] ?? []).map((h, i) => {
    const text = normalizeCell(h);
    return text === '' ? `列${i + 1}` : text;
  });
  const width = headers.length;
  const body = matrix.slice(1);
  const truncated = body.length > maxRows;
  const rows = body.slice(0, maxRows).map((raw) => {
    const out = new Array<string>(width);
    for (let i = 0; i < width; i++) out[i] = i < raw.length ? normalizeCell(raw[i]) : '';
    return out;
  });
  return { headers, rows, truncated };
}

/**
 * 打开本地文件对话框并解析为表格（渲染层经 <input type=file> 读取，再按扩展名选择解析器）。
 * 文件读取用浏览器 File API：用户主动选择的文件在 sandbox 渲染层可直接读取（无需文件系统权限）。
 */
export async function parseTableFile(file: File): Promise<ParsedTable> {
  const sizeError = checkImportFileSize(file.size);
  if (sizeError) throw new Error(sizeError);
  const name = file.name.toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.tsv') || name.endsWith('.txt')) {
    return parseCsvText(decodeTableText(new Uint8Array(await file.arrayBuffer())));
  }
  if (name.endsWith('.xlsx')) {
    // read-excel-file 仅支持 .xlsx（不支持旧版 .xls 二进制格式）
    return parseExcelFile(file);
  }
  throw new Error('不支持的文件类型：请选择 .csv / .tsv / .xlsx 文件');
}

/** 文件大小校验（返回错误信息；合法返回 null） */
export function checkImportFileSize(size: number): string | null {
  if (!Number.isFinite(size) || size <= 0) return '文件为空或无法读取';
  if (size > TABLE_IMPORT_MAX_FILE_BYTES) {
    return `文件过大（上限 ${Math.round(TABLE_IMPORT_MAX_FILE_BYTES / 1024 / 1024)}MB），请拆分后分批导入`;
  }
  return null;
}

/** CSV 文本 → ParsedTable（动态加载 papaparse；CRLF/引号转义/内嵌换行由 papaparse 处理） */
export async function parseCsvText(
  text: string,
  maxRows = TABLE_IMPORT_MAX_ROWS
): Promise<ParsedTable> {
  const Papa = (await import('papaparse')).default;
  const result = Papa.parse<string[]>(stripBom(text), {
    // greedy：丢弃纯空白行（避免文件末尾空行被当成一行空数据）
    skipEmptyLines: 'greedy'
  });
  return tableFromMatrix(result.data as unknown[][], maxRows);
}

/** Excel 文件 → ParsedTable（动态加载 read-excel-file；默认读取第一个工作表，首行作表头） */
export async function parseExcelFile(
  file: File | ArrayBuffer,
  maxRows = TABLE_IMPORT_MAX_ROWS
): Promise<ParsedTable> {
  const { readSheet } = await import('read-excel-file/browser');
  const matrix = (await readSheet(file)) as unknown[][];
  return tableFromMatrix(matrix, maxRows);
}

/**
 * 列映射建议：表头与目标列同名（先精确、后忽略大小写）则自动匹配；否则留空待用户手动映射。
 * 同一目标列不会被匹配两次（避免生成重复列 INSERT）。
 */
export function suggestMapping(
  headers: string[],
  targetColumns: string[]
): DbImportColumnMapping[] {
  const used = new Set<string>();
  const lower = new Map<string, string>();
  for (const col of targetColumns) {
    const key = col.toLowerCase();
    if (!lower.has(key)) lower.set(key, col);
  }
  return headers.map((source) => {
    let target = '';
    if (targetColumns.includes(source) && !used.has(source)) {
      target = source;
    } else {
      const ci = lower.get(source.toLowerCase());
      if (ci && !used.has(ci)) target = ci;
    }
    if (target) used.add(target);
    return { source, target };
  });
}
