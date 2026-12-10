import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSep } from '@/components/ui/Toolbar';
import {
  CheckIcon,
  CloseIcon,
  CodeIcon,
  CopyIcon,
  DownloadIcon,
  LinkIcon,
  PlusIcon,
  RefreshIcon,
  StopIcon,
  TrashIcon,
  UploadIcon
} from '@/components/icons/index';

interface Props {
  refreshing: boolean;
  /** 任一查询进行中（首屏加载 / 刷新 / 加载更多）：据此展示中断入口 */
  running: boolean;
  /** 该连接类型是否支持中断查询（Redis 无单命令撤销时不展示；SQLite 可中断但连接会失效） */
  canCancel: boolean;
  ready: boolean;
  committing: boolean;
  pendingCount: number;
  hasSelection: boolean;
  ddlLoading: boolean;
  hasResult: boolean;
  /** 是否支持生成 API 请求（SQLite 文件型数据库无 host/port，禁用） */
  canApi: boolean;
  onRefresh: () => void;
  onCancel: () => void;
  onInsert: () => void;
  onToggleDelete: () => void;
  onCommit: () => void;
  onRollback: () => void;
  onOpenDdl: () => void;
  onExport: () => void;
  onImport: () => void;
  onCopySql: () => void;
  onToApi: () => void;
}

/** 表数据视图工具栏：刷新 / 中断 / 新增 / 删除 / 提交 / 回滚 / DDL / 导出 / 复制 SQL / 生成 API */
export function TableDataViewToolbar({
  refreshing,
  running,
  canCancel,
  ready,
  committing,
  pendingCount,
  hasSelection,
  ddlLoading,
  hasResult,
  canApi,
  onRefresh,
  onCancel,
  onInsert,
  onToggleDelete,
  onCommit,
  onRollback,
  onOpenDdl,
  onExport,
  onImport,
  onCopySql,
  onToApi
}: Props) {
  return (
    <Toolbar>
      <ToolbarGroup>
        <ToolbarButton
          icon={RefreshIcon}
          title="刷新数据"
          disabled={refreshing || !ready}
          onClick={onRefresh}
        />
        {running && canCancel && (
          <ToolbarButton icon={StopIcon} variant="danger" title="中断查询" onClick={onCancel} />
        )}
        <ToolbarButton
          icon={PlusIcon}
          title="新增数据（提交后生效）"
          disabled={!ready}
          onClick={onInsert}
        />
        <ToolbarButton
          icon={TrashIcon}
          variant="danger"
          title="标记删除选中行（提交后生效）"
          disabled={!ready || committing || !hasSelection}
          onClick={onToggleDelete}
        />
      </ToolbarGroup>
      <ToolbarSep />
      <ToolbarGroup>
        <ToolbarButton
          icon={CheckIcon}
          variant="accent"
          title="提交所有更改（写入数据库）"
          disabled={pendingCount === 0 || committing}
          badge={pendingCount > 0 ? pendingCount : undefined}
          onClick={onCommit}
        />
        <ToolbarButton
          icon={CloseIcon}
          title="回滚所有待提交更改"
          disabled={pendingCount === 0}
          onClick={onRollback}
        />
      </ToolbarGroup>
      <ToolbarSep />
      <ToolbarGroup>
        <ToolbarButton
          icon={CodeIcon}
          title="查看建表语句 (DDL)"
          disabled={!ready || ddlLoading}
          onClick={onOpenDdl}
        />
        <ToolbarButton
          icon={DownloadIcon}
          title="导出数据"
          disabled={!ready || !hasResult}
          onClick={onExport}
        />
        <ToolbarButton
          icon={UploadIcon}
          title="导入数据（CSV / Excel）"
          disabled={!ready}
          onClick={onImport}
        />
        <ToolbarButton
          icon={CopyIcon}
          title="复制当前查询 SQL（含筛选/排序）"
          disabled={!ready}
          onClick={onCopySql}
        />
      </ToolbarGroup>
      <ToolbarSep />
      <ToolbarGroup>
        <ToolbarButton
          icon={LinkIcon}
          variant="accent"
          title={canApi ? '生成 API 请求（跨模块联动）' : 'SQLite 文件型数据库不支持生成 API 请求'}
          disabled={!ready || !hasResult || !canApi}
          onClick={onToApi}
        />
      </ToolbarGroup>
    </Toolbar>
  );
}
