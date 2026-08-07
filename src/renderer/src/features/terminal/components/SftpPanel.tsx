import { useCallback, useEffect, useState } from 'react';
import type { SftpItem } from '@shared/types';
import { FolderIcon, PlusIcon, RefreshIcon, TrashIcon, UploadIcon } from '@/components/icons';

interface Props {
  connId: string;
}

/** 文件大小格式化 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

/** 修改时间格式化 */
function formatTime(ms: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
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
  const [notice, setNotice] = useState<string | null>(null);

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

  /** 执行传输/管理操作，完成后刷新当前目录 */
  const run = async (action: () => Promise<void>, successMsg: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(successMsg);
      loadDir(path);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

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
    const kindLabel = item.isDirectory ? '目录' : '文件';
    const confirmText = `确定删除远程${kindLabel}「${item.name}」吗？${item.isDirectory ? '\n（仅允许删除空目录）' : ''}`;
    if (!window.confirm(confirmText)) return;
    void run(async () => {
      const res = await window.yolen.sftpDelete(connId, item);
      if (!res.ok) throw new Error(res.error ?? '删除失败');
    }, `已删除 ${item.name}`);
  };

  const handleMkdir = () => {
    const name = window.prompt('新建目录名称', 'new-folder');
    const trimmed = name?.trim();
    if (!trimmed) return;
    void run(async () => {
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
      <div className="table-toolbar">
        <button
          className="toolbar-btn"
          title="上一级目录"
          disabled={path === '/' || busy}
          onClick={() => loadDir(parentOf(path))}
        >
          <span className="sftp-up">↑</span>
        </button>
        <button
          className="toolbar-btn"
          title="刷新目录"
          disabled={loading || busy}
          onClick={() => loadDir(path)}
        >
          <RefreshIcon size={15} />
        </button>
        <span className="toolbar-sep" />
        <button className="toolbar-btn" title="上传文件" disabled={busy} onClick={handleUpload}>
          <UploadIcon size={15} />
        </button>
        <button className="toolbar-btn" title="新建目录" disabled={busy} onClick={handleMkdir}>
          <PlusIcon size={15} />
        </button>
        <span className="toolbar-sep" />
        <span className="sftp-path" title={path}>
          {path}
        </span>
      </div>

      {error && <div className="db-error">{error}</div>}
      {notice && <div className="db-error ok">{notice}</div>}

      <div className="sftp-list">
        {!loading && items.length === 0 && !error && <div className="sftp-empty">目录为空</div>}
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
            <span className="sftp-row-time">{formatTime(item.mtime)}</span>
            <span className="sftp-row-actions">
              {!item.isDirectory && (
                <button
                  className="toolbar-btn"
                  title="下载"
                  disabled={busy}
                  onClick={() => void handleDownload(item)}
                >
                  <span className="sftp-dl">↓</span>
                </button>
              )}
              <button
                className="toolbar-btn danger"
                title="删除"
                disabled={busy}
                onClick={() => void handleDelete(item)}
              >
                <TrashIcon size={14} />
              </button>
            </span>
          </div>
        ))}
        {loading && <div className="sftp-loading">加载中…</div>}
      </div>
    </div>
  );
}
