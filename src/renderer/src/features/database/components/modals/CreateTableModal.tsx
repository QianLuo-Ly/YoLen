import { useMemo, useState } from 'react';
import type { DbKind } from '@shared/types';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { PlusIcon, TrashIcon } from '@/components/icons/index';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { quoteIdent, tableRef } from '../sql/sql';
import { DdlCodeView } from '../sql/DdlCodeView';
import { ensureConnected, loadConnection } from '../../store';
import { dbNodeId } from '../../dbTree';
import { messageOf } from '@shared/utils';

interface Props {
  connId: string;
  /** 所属数据库名（SQLite 为 main，可为空） */
  database?: string;
  /** 所属 schema（PostgreSQL / SQL Server；右键 schema 节点打开时传入） */
  schema?: string;
  onClose: () => void;
}

/** 字段定义行 */
interface ColumnDef {
  name: string;
  type: string;
  isPrimary: boolean;
  isAutoInc: boolean;
  notNull: boolean;
  defaultVal: string;
}

/** 各类型常用数据类型（首项为默认选中） */
const TYPE_SETS: Record<string, string[]> = {
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'DATE', 'DATETIME', 'BOOLEAN'],
  mysql: [
    'INT',
    'VARCHAR(255)',
    'TEXT',
    'DATETIME',
    'TIMESTAMP',
    'DECIMAL(10,2)',
    'BOOLEAN',
    'BIGINT',
    'JSON'
  ],
  oracle: [
    'NUMBER',
    'VARCHAR2(255)',
    'NVARCHAR2(255)',
    'CHAR(1)',
    'DATE',
    'TIMESTAMP',
    'CLOB',
    'BLOB',
    'RAW(16)'
  ],
  mariadb: [
    'INT',
    'VARCHAR(255)',
    'TEXT',
    'DATETIME',
    'TIMESTAMP',
    'DECIMAL(10,2)',
    'BOOLEAN',
    'BIGINT',
    'JSON'
  ],
  doris: [
    'BOOLEAN',
    'TINYINT',
    'SMALLINT',
    'INT',
    'BIGINT',
    'LARGEINT',
    'DOUBLE',
    'DECIMAL(10,2)',
    'DATE',
    'DATETIME',
    'VARCHAR(255)',
    'STRING',
    'JSONB',
    'ARRAY<INT>'
  ],
  postgres: [
    'INTEGER',
    'BIGINT',
    'VARCHAR(255)',
    'TEXT',
    'TIMESTAMP',
    'DATE',
    'NUMERIC(10,2)',
    'BOOLEAN',
    'JSONB',
    'UUID'
  ],
  mssql: [
    'INT',
    'BIGINT',
    'NVARCHAR(255)',
    'TEXT',
    'DATETIME2',
    'DECIMAL(10,2)',
    'BIT',
    'UNIQUEIDENTIFIER'
  ],
  clickhouse: [
    'UInt32',
    'String',
    'DateTime',
    'Float64',
    'Int64',
    'Nullable(String)',
    'Array(String)'
  ]
};

/** 各类型自增子句（SQLite 仅 INTEGER 主键可自增；ClickHouse/Oracle 无自增列语法，需用序列+触发器；
 * Doris 自增列仅 Unique Key 模型支持（且须为 BIGINT），本弹窗生成的 CREATE TABLE 不带 key model
 * （默认 DUPLICATE Key），勾选自增必然失败，故不提供——需要自增请用 SQL 控制台手写建表语句 */
const AUTO_INC_CLAUSE: Partial<Record<DbKind, string>> = {
  sqlite: 'AUTOINCREMENT',
  mysql: 'AUTO_INCREMENT',
  mariadb: 'AUTO_INCREMENT',
  postgres: 'GENERATED ALWAYS AS IDENTITY',
  mssql: 'IDENTITY(1,1)',
  // 达梦的 IDENTITY 是列属性（IDENTITY(种子,增量)），写法与 SQL Server 同形
  dm: 'IDENTITY(1,1)'
};

const DEFAULT_TYPE: Record<string, string> = {
  sqlite: 'TEXT',
  mysql: 'VARCHAR(255)',
  mariadb: 'VARCHAR(255)',
  doris: 'VARCHAR(255)',
  postgres: 'TEXT',
  oracle: 'VARCHAR2(255)',
  dm: 'VARCHAR(255)',
  mssql: 'NVARCHAR(255)',
  clickhouse: 'String'
};

/**
 * 新建表弹窗：可视化编辑字段（名称 / 类型 / 主键 / 自增 / 非空 / 默认值），
 * 实时生成 CREATE TABLE SQL，预览确认后执行。所有关系型（含 SQLite）通用。
 */
export function CreateTableModal({ connId, database = '', schema = '', onClose }: Props) {
  const connection = loadConnection(connId);
  const kind = connection?.kind ?? 'sqlite';
  const [tableName, setTableName] = useState('');
  const [columns, setColumns] = useState<ColumnDef[]>([
    {
      name: 'id',
      type: kind === 'sqlite' ? 'INTEGER' : DEFAULT_TYPE[kind],
      isPrimary: true,
      isAutoInc: kind === 'sqlite',
      notNull: false,
      defaultVal: ''
    }
  ]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const types = TYPE_SETS[kind] ?? TYPE_SETS['sqlite'];
  const autoIncClause = AUTO_INC_CLAUSE[kind];

  const updateColumn = (index: number, patch: Partial<ColumnDef>) => {
    setColumns((prev) => prev.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  };

  const addColumn = () => {
    setColumns((prev) => [
      ...prev,
      {
        name: '',
        type: DEFAULT_TYPE[kind] ?? 'TEXT',
        isPrimary: false,
        isAutoInc: false,
        notNull: false,
        defaultVal: ''
      }
    ]);
  };

  const removeColumn = (index: number) => {
    setColumns((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== index) : prev));
  };

  /** 生成 CREATE TABLE SQL（预览 + 执行共用） */
  const createSql = useMemo(() => {
    const name = tableName.trim();
    if (!name) return '';
    const pkCols = columns
      .filter((c) => c.isPrimary)
      .map((c) => c.name.trim())
      .filter(Boolean);

    const lines = columns
      .map((c) => {
        const colName = c.name.trim();
        if (!colName) return '';
        const parts = [quoteIdent(kind, colName), c.type.trim() || (DEFAULT_TYPE[kind] ?? 'TEXT')];
        // 主键列：单列主键行内标注（SQLite 自增主键必须行内 INTEGER PRIMARY KEY AUTOINCREMENT）
        if (c.isPrimary && pkCols.length === 1) {
          parts.push('PRIMARY KEY');
          if (c.isAutoInc && autoIncClause) parts.push(autoIncClause);
        }
        if (c.notNull) parts.push('NOT NULL');
        if (c.defaultVal.trim()) parts.push(`DEFAULT ${c.defaultVal.trim()}`);
        return parts.join(' ');
      })
      .filter(Boolean);

    // 联合主键：多列主键单独成行
    if (pkCols.length > 1) {
      lines.push(`PRIMARY KEY (${pkCols.map((c) => quoteIdent(kind, c)).join(', ')})`);
    }

    // 表引用走统一 tableRef（按 kind 区分：mysql 反引号库.表 / PG schema.表 / SQLite 仅表名 / mssql 三段式）
    // database 为空时（未绑定库的右键入口）回退为仅表名，避免生成 `` `.表` `` 坏引用
    const ref = database ? tableRef(kind, database, name, schema) : quoteIdent(kind, name);
    return `CREATE TABLE ${ref} (\n  ${lines.join(',\n  ')}\n);`;
  }, [tableName, columns, kind, database, schema, autoIncClause]);

  const handleCreate = async () => {
    if (!tableName.trim()) {
      setError('请输入表名');
      return;
    }
    if (columns.some((c) => !c.name.trim())) {
      setError('存在未命名的字段行，请填写列名或删除该行');
      return;
    }
    if (!createSql) {
      setError('无法生成建表语句');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      // 未连接时自动连接（ensureConnected 统一处理已连/未连与 markConnected）
      const connRes = await ensureConnected(connId);
      if (!connRes.ok) {
        setError(`自动连接失败：${connRes.error ?? '未知错误'}`);
        return;
      }
      // 目标库随查询下传（PostgreSQL 多选库场景由主进程路由到该库的辅助连接；其余类型忽略）
      const res = await window.yolen.queryDb(
        connId,
        createSql,
        undefined,
        database ? { database } : undefined
      );
      if (!res.ok) {
        setError(res.error ?? '建表失败');
        return;
      }
      // 刷新建表所在的库节点（重新拉取表列表）；刷连接节点只重载库列表，表缓存不会失效
      window.dispatchEvent(
        new CustomEvent(SIDEBAR_RELOAD_EVENT, {
          detail: database ? dbNodeId(connId, database) : connId
        })
      );
      onClose();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <FormModal
      title={`新建表 · ${connection?.name ?? ''}`}
      width={760}
      onClose={onClose}
      onSubmit={() => void handleCreate()}
      submitLabel="创建表"
      busy={creating}
      busyLabel="创建中…"
      submitDisabled={!tableName.trim() || creating}
      error={error}
    >
      <FormField label="表名">
        <input
          className="text-input"
          value={tableName}
          placeholder="如 users / orders"
          spellCheck={false}
          autoFocus
          onChange={(e) => setTableName(e.target.value)}
        />
      </FormField>

      {/* 字段编辑表格 */}
      <div className="create-table-fields">
        <div className="create-table-head">
          <span className="ct-col-name">列名</span>
          <span className="ct-col-type">类型</span>
          <span className="ct-col-pk">主键</span>
          {autoIncClause && <span className="ct-col-auto">自增</span>}
          <span className="ct-col-nn">非空</span>
          <span className="ct-col-def">默认值</span>
          <span className="ct-col-del" />
        </div>
        {columns.map((col, i) => (
          <div className="create-table-row" key={i}>
            <input
              className="text-input ct-col-name"
              value={col.name}
              placeholder={`列${i + 1}`}
              spellCheck={false}
              onChange={(e) => updateColumn(i, { name: e.target.value })}
            />
            <input
              className="text-input ct-col-type"
              list={`ct-types-${connId}`}
              value={col.type}
              spellCheck={false}
              onChange={(e) => updateColumn(i, { type: e.target.value })}
            />
            <datalist id={`ct-types-${connId}`}>
              {types.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
            <input
              type="checkbox"
              className="ct-col-pk"
              checked={col.isPrimary}
              title="主键列"
              onChange={(e) => updateColumn(i, { isPrimary: e.target.checked })}
            />
            {autoIncClause && (
              <input
                type="checkbox"
                className="ct-col-auto"
                checked={col.isAutoInc}
                disabled={!col.isPrimary}
                title="自增（需主键列）"
                onChange={(e) => updateColumn(i, { isAutoInc: e.target.checked })}
              />
            )}
            <input
              type="checkbox"
              className="ct-col-nn"
              checked={col.notNull}
              title="非空"
              onChange={(e) => updateColumn(i, { notNull: e.target.checked })}
            />
            <input
              className="text-input ct-col-def"
              value={col.defaultVal}
              placeholder="如 0 / now()"
              spellCheck={false}
              onChange={(e) => updateColumn(i, { defaultVal: e.target.value })}
            />
            <button
              className="ct-col-del"
              type="button"
              title="删除该列"
              disabled={columns.length <= 1}
              onClick={() => removeColumn(i)}
            >
              <TrashIcon size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="create-table-actions">
        <button className="btn-save" type="button" onClick={addColumn}>
          <PlusIcon size={14} /> 添加列
        </button>
      </div>

      {/* SQL 预览 */}
      {createSql && (
        <>
          <p className="modal-confirm-text">生成的建表语句（执行前请确认）：</p>
          <DdlCodeView sql={createSql} />
        </>
      )}
    </FormModal>
  );
}
