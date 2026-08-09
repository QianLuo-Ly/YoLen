import { useCallback, useEffect, useState } from 'react';
import type { SftpItem, SftpProgress } from '@shared/types';
import {
  ArrowUpIcon,
  DownloadIcon,
  FolderIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
  UploadIcon
} from '@/components/icons';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { EmptyState } from '@/components/ui/EmptyState';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { Toolbar, ToolbarButton, ToolbarSep } from '@/components/ui/Toolbar';
import { formatSize, formatDateTime } from '@/utils/format';
import { showToast } from '@/utils/toast';

interface Props {
  connId: string;
}

import { joinRemotePath } from '@shared/utils';

/** 上级目录 */
function parentOf(path: string): string {
  if (path === '/' || !path) return '/';
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

/**
 * SFTP 文件面板：远程目录浏览 + 上传 / 下载 / 删除 / 新建目录。
 * 上传下载走主进程原生对话框选择本地路径（sandbox 渲染层无文件系统访问）。
 */
export function SftpPanel({ connId }: Props) {
  const [path, setPath] = useState('/');
  const [items, setItems] = useState<SftpItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // SFTP 传输进度（上传/下载中由主进程按块推送）
  const [progress, setProgress] = useState<SftpProgress | null>(null);
  // 删除确认目标（sandbox 渲染层无 window.confirm）
  const [deleteTarget, setDeleteTarget] = useState<SftpItem | null>(null);
  // 新建目录弹窗（sandbox 渲染层无 window.prompt）
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState('new-folder');

  /** 纯列目录请求（供 effect 与按钮共用，不 setState） */
  const fetchList = useCallback(
    async (dir: string): Promise<SftpItem[]> => {
      const res = await window.yolen.sftpList(connId, dir);
      if (!res.ok) throw new Error(res.error ?? '列目录失败');
      return res.data ?? [];
    },
    [connId]
  );

  /** 应用列表结果 */
  const applyList = useCallback((dir: string, list: SftpItem[]) => {
    setPath(dir);
    setItems(list);
  }, []);

  /** 按钮触发的加载（含 loading 状态） */
  const loadDir = useCallback(
    (dir: string) => {
      setLoading(true);
      setError(null);
      void fetchList(dir)
        .then((list) => applyList(dir, list))
        .catch((e) => setError(String(e)))
        .finally(() => setLoading(false));
    },
    [fetchList, applyList]
  );

  // 初始加载：当前目录
  useEffect(() => {
    let cancelled = false;
    void fetchList('/')
      .then((list) => {
        if (!cancelled) applyList('/', list);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [fetchList, applyList]);

  /** 执行传输/管理操作，完成后刷新当前目录；成功提示走全局 toast（与其他功能一致，自动消失） */
  const run = async (action: () => Promise<void>, successMsg: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      await action();
      showToast(successMsg);
      loadDir(path);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  // SFTP 传输进度订阅：主进程按块推送（fastPut/fastGet 的 step 回调）
  useEffect(() => {
    const unsubscribe = window.yolen.onSshEvent((event) => {
      if (event.connId !== connId || event.type !== 'sftp-progress' || !event.data) return;
      try {
        setProgress(JSON.parse(event.data) as SftpProgress);
      } catch {
        // 忽略畸形进度帧
      }
    });
    return unsubscribe;
  }, [connId]);

  const handleUpload = () =>
    run(async () => {
      const res = await window.yolen.sftpUpload(connId, path);
      if (!res.ok) throw new Error(res.error ?? '上传失败');
    }, '上传完成');

  const handleDownload = (item: SftpItem) =>
    run(async () => {
      const res = await window.yolen.sftpDownload(connId, item.path);
      if (!res.ok) throw new Error(res.error ?? '下载失败');
    }, `已下载 ${item.name}`);

  const handleDelete = (item: SftpItem) => {
    // 先弹确认框（sandbox 渲染层无 window.confirm），确认后执行删除
    setDeleteTarget(item);
  };

  /** 确认删除后真正执行 */
  const doDelete = async () => {
    if (!deleteTarget) return;
    const item = deleteTarget;
    setDeleteTarget(null);
    await run(async () => {
      const res = await window.yolen.sftpDelete(connId, item);
      if (!res.ok) throw new Error(res.error ?? '删除失败');
    }, `已删除 ${item.name}`);
  };

  const openMkdir = () => {
    setMkdirName('new-folder');
    setMkdirOpen(true);
  };

  /** 确认新建目录后真正执行 */
  const doMkdir = async () => {
    const trimmed = mkdirName.trim();
    if (!trimmed) return;
    setMkdirOpen(false);
    await run(async () => {
      const res = await window.yolen.sftpMkdir(connId, joinRemotePath(path, trimmed));
      if (!res.ok) throw new Error(res.error ?? '新建目录失败');
    }, `已创建 ${trimmed}`);
  };

  const enterDir = (item: SftpItem) => {
    if (!item.isDirectory) return;
    loadDir(item.path);
  };

  return (
    <div className="sftp-panel">
      <Toolbar>
        <ToolbarButton
          icon={ArrowUpIcon}
          title="上一级目录"
          disabled={path === '/' || busy}
          onClick={() => loadDir(parentOf(path))}
        />
        <ToolbarButton
          icon={RefreshIcon}
          title="刷新目录"
          disabled={loading || busy}
          onClick={() => loadDir(path)}
        />
        <ToolbarSep />
        <ToolbarButton icon={UploadIcon} title="上传文件" disabled={busy} onClick={handleUpload} />
        <ToolbarButton icon={PlusIcon} title="新建目录" disabled={busy} onClick={openMkdir} />
        <ToolbarSep />
        <span className="sftp-path" title={path}>
          {path}
        </span>
      </Toolbar>

      {error && <div className="db-error">{error}</div>}

      {/* 传输进度条：busy 期间主进程按块推送进度事件 */}
      {progress && (
        <div className="sftp-progress">
          <div className="sftp-progress-label">
            {progress.kind === 'upload' ? '上传' : '下载'} {progress.fileName}
            {progress.total > 0
              ? ` ${Math.min(100, Math.round((progress.transferred / progress.total) * 100))}%`
              : ' …'}
          </div>
          <div className="sftp-progress-track">
            <div
              className="sftp-progress-bar"
              style={{
                width: `${
                  progress.total > 0
                    ? Math.min(100, Math.round((progress.transferred / progress.total) * 100))
                    : 8
                }%`
              }}
            />
          </div>
        </div>
      )}

      <div className="sftp-list">
        {!loading && items.length === 0 && !error && <EmptyState variant="hint" title="目录为空" />}
        {items.map((item) => (
          <div
            key={item.path}
            className={`sftp-row${item.isDirectory ? ' dir' : ''}`}
            onDoubleClick={() => enterDir(item)}
            title={item.mode ?? item.path}
          >
            <span className="sftp-row-icon">
              {item.isDirectory ? <FolderIcon size={15} /> : <span className="sftp-file-dot" />}
            </span>
            <button
              className="sftp-row-name"
              onClick={() => enterDir(item)}
              disabled={!item.isDirectory}
            >
              {item.name}
            </button>
            <span className="sftp-row-size">{item.isDirectory ? '—' : formatSize(item.size)}</span>
            <span className="sftp-row-time">{formatDateTime(item.mtime)}</span>
            <span className="sftp-row-actions">
              {!item.isDirectory && (
                <ToolbarButton
                  icon={DownloadIcon}
                  title="下载"
                  iconSize={14}
                  disabled={busy}
                  onClick={() => void handleDownload(item)}
                />
              )}
              <ToolbarButton
                icon={TrashIcon}
                variant="danger"
                title="删除"
                iconSize={14}
                disabled={busy}
                onClick={() => void handleDelete(item)}
              />
            </span>
          </div>
        ))}
        {loading && <div className="sftp-loading">加载中…</div>}
      </div>

      {/* 删除确认弹窗（sandbox 渲染层无 window.confirm） */}
      {deleteTarget && (
        <ConfirmActionModal
          title="删除远程文件"
          message={`确定删除远程${deleteTarget.isDirectory ? '目录' : '文件'}「${deleteTarget.name}」吗？${deleteTarget.isDirectory ? '（仅允许删除空目录）' : ''}`}
          confirmLabel="确认删除"
          onConfirm={doDelete}
          onClose={() => setDeleteTarget(null)}
        />
      )}

      {/* 新建目录弹窗（sandbox 渲染层无 window.prompt） */}
      {mkdirOpen && (
        <FormModal
          title="新建目录"
          width={420}
          onClose={() => setMkdirOpen(false)}
          onSubmit={() => void doMkdir()}
          submitLabel="创建"
          confirmVariant="save"
          submitDisabled={!mkdirName.trim()}
          compact
        >
          <FormField label="目录名称">
            <input
              className="text-input"
              value={mkdirName}
              autoFocus
              spellCheck={false}
              onChange={(e) => setMkdirName(e.target.value)}
            />
          </FormField>
        </FormModal>
      )}
    </div>
  );
}
