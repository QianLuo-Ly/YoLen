import { useEffect, useMemo, useRef, useState } from 'react';
import { messageOf } from '@shared/utils';
import {
  dbKindCapabilities,
  type DbImportColumnMapping,
  type DbImportRequest,
  type DbKind,
  type DbQueryResult
} from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { ResultTable } from '../table/ResultTable';
import {
  parseTableFile,
  suggestMapping,
  TABLE_IMPORT_MAX_ROWS,
  TABLE_IMPORT_PREVIEW_ROWS,
  type ParsedTable
} from '../../utils/tableImport';

interface Props {
  connectionId: string;
  /** 目标库（表数据视图当前库） */
  database: string;
  /** 目标 schema（PostgreSQL / SQL Server） */
  schema?: string;
  /** 目标表（表数据视图当前表） */
  table: string;
  kind: DbKind;
  /** 导入成功回调（父组件据此刷新表数据） */
  onImported: () => void;
  onClose: () => void;
}

/** 大批量导入提示阈值（超过则提醒用户事务会较大） */
const LARGE_IMPORT_ROWS = 5_000;

/** 表头去重为唯一字段名（预览复用 ResultTable 时列名需唯一，重复列追加序号后缀） */
function dedupeFields(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const count = seen.get(n) ?? 0;
    seen.set(n, count + 1);
    return count === 0 ? n : `${n} (${count + 1})`;
  });
}

/** 用解析结果构造预览用的查询结果（前 N 行），复用 ResultTable 渲染 */
function buildPreview(parsed: ParsedTable): DbQueryResult {
  const fields = dedupeFields(parsed.headers);
  const rows = parsed.rows.slice(0, TABLE_IMPORT_PREVIEW_ROWS).map((r) => {
    const obj: Record<string, unknown> = {};
    fields.forEach((f, i) => {
      obj[f] = r[i];
    });
    return obj;
  });
  return { ok: true, fields, rows, rowCount: rows.length, durationMs: 0 };
}

/**
 * 数据导入向导：选择文件 → 解析 → 列映射（自动匹配，可改/忽略）→ 预览前 N 行 → 执行。
 * 行数据在渲染层解析，主进程分批参数化写入；truncate 模式经二次确认。
 */
export function ImportTableModal({
  connectionId,
  database,
  schema = '',
  table,
  kind,
  onImported,
  onClose
}: Props) {
  const caps = dbKindCapabilities(kind);
  const [parsed, setParsed] = useState<ParsedTable | null>(null);
  const [fileName, setFileName] = useState('');
  const [targetColumns, setTargetColumns] = useState<string[]>([]);
  const [mappings, setMappings] = useState<DbImportColumnMapping[]>([]);
  const [targetSchema, setTargetSchema] = useState(schema);
  const [schemaOptions, setSchemaOptions] = useState<string[]>([]);
  const [mode, setMode] = useState<'append' | 'truncate'>('append');
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [confirmTruncate, setConfirmTruncate] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  // targetColumns 的最新值供异步解析回调使用（避免闭包读到旧值）
  const targetColumnsRef = useRef<string[]>([]);
  useEffect(() => {
    targetColumnsRef.current = targetColumns;
  }, [targetColumns]);

  // 目标表字段（列映射下拉候选）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await window.yolen.listDbFields(
          connectionId,
          database,
          table,
          targetSchema || schema
        );
        if (!cancelled && res.ok) setTargetColumns(res.fields.map((f) => f.name));
      } catch {
        // 字段获取失败不阻断（用户仍可手动映射，下拉为空时提示）
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectionId, database, table, targetSchema, schema]);

  // schema 候选（仅 PostgreSQL / SQL Server）
  useEffect(() => {
    if (!caps.hasSchemas) return;
    let cancelled = false;
    window.yolen
      .listDbSchemas(connectionId, database)
      .then((res) => {
        if (!cancelled && res.ok) setSchemaOptions(res.items);
      })
      .catch(() => {
        // 忽略：无 schema 列表时保持当前值
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, database, caps.hasSchemas]);

  const handleFile = async (file: File) => {
    setError(null);
    setSuccess(null);
    setParsing(true);
    try {
      const table2 = await parseTableFile(file);
      if (table2.headers.length === 0) throw new Error('未能从文件解析出表头');
      if (table2.rows.length === 0) throw new Error('文件中没有数据行');
      if (table2.truncated) {
        throw new Error(
          `文件超过 ${TABLE_IMPORT_MAX_ROWS.toLocaleString()} 行上限，请拆分后分批导入`
        );
      }
      setParsed(table2);
      setFileName(file.name);
      setMappings(suggestMapping(table2.headers, targetColumnsRef.current));
    } catch (e) {
      setParsed(null);
      setFileName('');
      setError(messageOf(e));
    } finally {
      setParsing(false);
    }
  };

  const preview = useMemo(() => (parsed ? buildPreview(parsed) : null), [parsed]);
  const effectiveCount = mappings.filter((m) => m.target.trim() !== '').length;
  const targetLabel = [database, targetSchema || (caps.hasSchemas ? '' : ''), table]
    .filter(Boolean)
    .join('.');

  const runImport = async () => {
    if (!parsed) return;
    if (effectiveCount === 0) {
      setError('至少需要映射一列');
      return;
    }
    setImporting(true);
    setError(null);
    setSuccess(null);
    try {
      const request: DbImportRequest = {
        connectionId,
        database,
        schema: targetSchema,
        table,
        mappings,
        rows: parsed.rows,
        mode
      };
      const res = await window.yolen.importDbRows(request);
      if (!res.ok) {
        setError(
          res.done
            ? `${res.error ?? '导入失败'}（已写入 ${res.done} 行后回滚）`
            : (res.error ?? '导入失败')
        );
        return;
      }
      setSuccess(`导入成功：写入 ${res.inserted} 行`);
      onImported();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setImporting(false);
    }
  };

  const handleImportClick = () => {
    if (mode === 'truncate') setConfirmTruncate(true);
    else void runImport();
  };

  return (
    <>
      <Modal open title={`导入数据 · ${table}`} width={760} onClose={onClose}>
        <input
          ref={fileRef}
          type="file"
          accept=".csv,.tsv,.txt,.xlsx"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            // 允许重复选择同一文件
            e.target.value = '';
          }}
        />

        {!parsed && (
          <div className="modal-form">
            <p className="modal-confirm-text">
              选择 CSV / TSV / Excel(.xlsx) 文件，解析后先做列映射与预览，再写入表{' '}
              <strong>{targetLabel}</strong>。
            </p>
            <div className="import-pick-row">
              <button
                className="btn-save"
                disabled={parsing}
                onClick={() => fileRef.current?.click()}
              >
                {parsing ? '解析中…' : '选择文件…'}
              </button>
              <span className="settings-hint">
                单次上限 {TABLE_IMPORT_MAX_ROWS.toLocaleString()} 行；CSV 需首行为表头
              </span>
            </div>
            {error && <div className="modal-error">{error}</div>}
          </div>
        )}

        {parsed && (
          <div className="modal-form">
            <div className="import-target-row">
              <span className="import-file-name" title={fileName}>
                {fileName}（{parsed.rows.length} 行 × {parsed.headers.length} 列）
              </span>
              <button
                className="btn-cancel"
                disabled={importing}
                onClick={() => {
                  setParsed(null);
                  setFileName('');
                  setError(null);
                  setSuccess(null);
                  setMode('append');
                }}
              >
                重新选择
              </button>
            </div>

            <div className="import-options">
              {caps.hasSchemas && (
                <label className="setting-field import-schema">
                  <span className="setting-field-label">目标 schema</span>
                  <Select
                    value={targetSchema}
                    ariaLabel="目标 schema"
                    onChange={setTargetSchema}
                    // 兜底：当前 schema 不在候选里也保证有选项
                    options={(schemaOptions.includes(targetSchema)
                      ? schemaOptions
                      : [targetSchema, ...schemaOptions].filter(Boolean)
                    ).map((s) => ({ value: s, label: s }))}
                  />
                </label>
              )}
              <label className="setting-field">
                <span className="setting-field-label">写入方式</span>
                <Select
                  value={mode}
                  ariaLabel="写入方式"
                  onChange={(v) => setMode(v as 'append' | 'truncate')}
                  options={[
                    { value: 'append', label: '追加写入' },
                    { value: 'truncate', label: '先清空目标表再写入（危险）' }
                  ]}
                />
              </label>
            </div>

            <div className="import-section-title">
              列映射（{effectiveCount}/{parsed.headers.length} 列将写入）
            </div>
            {targetColumns.length === 0 && (
              <div className="modal-error">未能获取目标表字段，请关闭后重试或检查连接</div>
            )}
            <div className="import-map-wrap">
              <table className="import-map-table">
                <thead>
                  <tr>
                    <th>源列</th>
                    <th>目标列</th>
                    <th>示例值</th>
                  </tr>
                </thead>
                <tbody>
                  {mappings.map((m, i) => (
                    <tr key={`${m.source}-${i}`}>
                      <td className="import-source-cell">{m.source}</td>
                      <td>
                        <Select
                          value={m.target}
                          ariaLabel={`源列 ${m.source} 的目标列`}
                          onChange={(v) =>
                            setMappings((prev) =>
                              prev.map((mm, idx) => (idx === i ? { ...mm, target: v } : mm))
                            )
                          }
                          options={[
                            { value: '', label: '（忽略此列）' },
                            ...targetColumns.map((c) => ({ value: c, label: c }))
                          ]}
                        />
                      </td>
                      <td
                        className="import-sample-cell"
                        title={parsed.rows.find((r) => r[i])?.[i] ?? ''}
                      >
                        {parsed.rows.find((r) => r[i])?.[i] ?? ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="import-section-title">预览（前 {TABLE_IMPORT_PREVIEW_ROWS} 行）</div>
            <div className="import-preview">{preview && <ResultTable result={preview} />}</div>

            {parsed.rows.length > LARGE_IMPORT_ROWS && (
              <div className="db-error info">
                数据量较大（{parsed.rows.length.toLocaleString()} 行），写入期间请勿关闭窗口。
              </div>
            )}
            {error && <div className="modal-error">{error}</div>}
            {success && <div className="modal-error ok">{success}</div>}
          </div>
        )}

        <div className="modal-actions">
          <button className="btn-cancel" disabled={importing} onClick={onClose}>
            {success ? '关闭' : '取消'}
          </button>
          <button
            className="btn-send"
            disabled={!parsed || importing || effectiveCount === 0}
            onClick={handleImportClick}
          >
            {importing ? '导入中…' : `导入 ${parsed?.rows.length ?? 0} 行`}
          </button>
        </div>
      </Modal>

      {confirmTruncate && (
        <ConfirmActionModal
          title="确认清空目标表"
          confirmLabel="清空并导入"
          message={
            <>
              将先清空表 <strong>{targetLabel}</strong> 的全部数据，再写入{' '}
              {parsed?.rows.length ?? 0} 行。此操作不可撤销。
            </>
          }
          onConfirm={async () => {
            setConfirmTruncate(false);
            await runImport();
          }}
          onClose={() => setConfirmTruncate(false)}
        />
      )}
    </>
  );
}
