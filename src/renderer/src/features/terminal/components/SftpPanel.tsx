import { useCallback, useEffect, useRef, useState } from 'react';
import type { SftpItem, SftpProgress } from '@shared/types';
import {
  ArrowUpIcon,
  DownloadIcon,
  FolderIcon,
  PencilIcon,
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
import { subscribeSshEvent } from '@/utils/sshEventBus';
import { showToast } from '@/utils/toast';
import { selectDraggedFiles } from './sftpDrop';

interface Props {
  connId: string;
}

import { joinRemotePath } from '@shared/utils';
import { messageOf } from '@shared/utils';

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
  // 目录的实时镜像：传输是异步的，完成时不能再读 run() 闭包里的旧 path，
  // 否则「传输中用户进了子目录」会被强制跳回原目录（列表与位置一起丢）
  const pathRef = useRef(path);
  useEffect(() => {
    pathRef.current = path;
  }, [path]);
  const [items, setItems] = useState<SftpItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // SFTP 传输进度（上传/下载中由主进程按块推送）
  const [progress, setProgress] = useState<SftpProgress | null>(null);
  // 用户是否已请求取消当前传输（run() 收尾时据此给中性提示，而不是「上传完成」）
  const cancelRequestedRef = useRef(false);
  // 删除确认目标（sandbox 渲染层无 window.confirm）
  const [deleteTarget, setDeleteTarget] = useState<SftpItem | null>(null);
  // 新建目录弹窗（sandbox 渲染层无 window.prompt）
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState('new-folder');
  // 重命名弹窗
  const [renameTarget, setRenameTarget] = useState<SftpItem | null>(null);
  const [renameName, setRenameName] = useState('');
  // 文本编辑器弹窗
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorPath, setEditorPath] = useState('');
  const [editorContent, setEditorContent] = useState('');
  const [editorLoading, setEditorLoading] = useState(false);
  /** 文本读取代际：A 大文件晚于 B 返回时，不能用 A 的内容配上 B 的标题与保存目标 */
  const readSeqRef = useRef(0);
  // 拖拽上传高亮
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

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

  /** 按钮触发的加载（含 loading 状态）；seq 守卫：慢请求后到不得覆盖新目录 */
  const loadSeqRef = useRef(0);
  const loadDir = useCallback(
    (dir: string) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      void fetchList(dir)
        .then((list) => {
          if (seq === loadSeqRef.current) applyList(dir, list);
        })
        .catch((e) => {
          if (seq === loadSeqRef.current) setError(messageOf(e));
        })
        .finally(() => {
          if (seq === loadSeqRef.current) setLoading(false);
        });
    },
    [fetchList, applyList]
  );

  // 初始加载：当前目录。与 loadDir 共用 seq 代际守卫——初始 / 请求较慢而用户已进入
  // 子目录时，晚到的根目录响应不得覆盖新目录（仅 cancelled 守卫防不住这种乱序）
  useEffect(() => {
    const seq = ++loadSeqRef.current;
    let cancelled = false;
    void fetchList('/')
      .then((list) => {
        if (!cancelled && seq === loadSeqRef.current) applyList('/', list);
      })
      .catch((e) => {
        if (!cancelled && seq === loadSeqRef.current) setError(messageOf(e));
      });
    return () => {
      cancelled = true;
    };
  }, [fetchList, applyList]);

  /** 执行传输/管理操作，完成后刷新当前目录；成功提示走全局 toast（与其他功能一致，自动消失） */
  /**
   * 统一包装：action 返回 false 表示「用户取消/未发生实际操作」，此时不提示成功。
   * 返回值表示本次操作是否真正完成（false = 取消或失败），供「失败后不要关弹窗」这类调用方使用。
   */
  const run = async (
    action: () => Promise<boolean | void>,
    successMsg: string
  ): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      const achieved = await action();
      if (achieved !== false) showToast(successMsg);
      // 刷新「当前」目录而非点击时的目录：传输期间用户可以继续浏览
      loadDir(pathRef.current);
      return achieved !== false;
    } catch (e) {
      setError(messageOf(e));
      return false;
    } finally {
      // 取消提示只在这里给一次：上传/下载成功分支都返回 false，不会叠加「完成」提示
      if (cancelRequestedRef.current) {
        cancelRequestedRef.current = false;
        showToast('已取消传输');
      }
      setBusy(false);
      setProgress(null);
    }
  };

  // SFTP 传输进度订阅：主进程按块推送（fastPut/fastGet 的 step 回调），经总线按 connId 分发
  useEffect(() => {
    const unsubscribe = subscribeSshEvent(connId, (event) => {
      if (event.type !== 'sftp-progress' || !event.data) return;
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
      const {
        uploaded = 0,
        failed = [],
        cancelled
      } = res.data ?? {
        uploaded: 0,
        failed: [],
        cancelled: false
      };
      // 用户取消：已完成的文件保留，剩余不再尝试（提示由 run() 统一给）
      if (cancelled) return false;
      // 逐文件容错：部分失败时给出清单（整批 toast 由 run 统一展示，这里覆盖为更精确的信息）
      if (failed.length > 0) {
        showToast(
          `上传完成 ${uploaded} 个，失败 ${failed.length} 个：${failed
            .slice(0, 3)
            .map((f) => f.name)
            .join('、')}${failed.length > 3 ? ' 等' : ''}`,
          'error'
        );
        return false;
      }
      // uploaded=0：用户取消了文件选择，或在同名覆盖确认里选了「取消」——不提示成功
      return uploaded > 0;
    }, '上传完成');

  /** 取消进行中的传输：ssh2 无中止接口，主进程通过关闭 SFTP 通道实现（半截文件会清理） */
  const handleCancelTransfer = async () => {
    // 连点防重入：主进程注销取消器是即时的，第二次请求必然返回 false，
    // 若照常处理会把 ref 复位并弹「没有进行中的传输」，把第一次真实取消的提示吃掉
    if (cancelRequestedRef.current) return;
    cancelRequestedRef.current = true;
    try {
      const cancelled = await window.yolen.sftpCancel(connId);
      if (!cancelled) {
        cancelRequestedRef.current = false;
        showToast('没有进行中的传输');
      }
    } catch (e) {
      cancelRequestedRef.current = false;
      showToast(messageOf(e), 'error');
    }
  };

  const handleDownload = (item: SftpItem) =>
    run(async () => {
      const res = await window.yolen.sftpDownload(connId, item.path);
      if (!res.ok) throw new Error(res.error ?? '下载失败');
      // 下载返回 null 表示用户在保存对话框取消
      return res.data !== null;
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

  /** 确认重命名后真正执行 */
  const doRename = async () => {
    if (!renameTarget) return;
    const trimmed = renameName.trim();
    if (!trimmed || trimmed === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setRenameTarget(null);
    const newPath = joinRemotePath(parentOf(renameTarget.path), trimmed);
    await run(async () => {
      const res = await window.yolen.sftpRename(connId, renameTarget.path, newPath);
      if (!res.ok) throw new Error(res.error ?? '重命名失败');
    }, `已重命名为 ${trimmed}`);
  };

  /** 关闭编辑器并作废旧读取，迟到响应不得回填到已关闭或已切换的编辑器 */
  const closeEditor = () => {
    readSeqRef.current += 1;
    setEditorOpen(false);
    setEditorLoading(false);
  };

  /** 打开文本编辑器（只接受最后一次读取的结果） */
  const openEditor = async (item: SftpItem) => {
    const seq = ++readSeqRef.current;
    setEditorLoading(true);
    setEditorPath(item.path);
    setEditorContent('');
    setEditorOpen(true);
    try {
      const res = await window.yolen.sftpReadText(connId, item.path);
      if (seq !== readSeqRef.current) return;
      if (!res.ok) throw new Error(res.error ?? '读取失败');
      setEditorContent(res.data ?? '');
    } catch (e) {
      if (seq !== readSeqRef.current) return;
      showToast(messageOf(e), 'error');
      closeEditor();
    } finally {
      if (seq === readSeqRef.current) setEditorLoading(false);
    }
  };

  /** 保存编辑内容（读取期间不接受保存，避免把空内容写回远端） */
  const saveEditor = async () => {
    if (!editorPath || editorLoading) return;
    const saved = await run(async () => {
      const res = await window.yolen.sftpWriteText(connId, editorPath, editorContent);
      if (!res.ok) throw new Error(res.error ?? '保存失败');
    }, '文件已保存');
    // 保存失败时保留弹窗：关掉之后已编辑的内容无从恢复（重开编辑器会重新读远端文件）
    if (saved) closeEditor();
  };

  const enterDir = (item: SftpItem) => {
    if (item.isDirectory) loadDir(item.path);
    else void openEditor(item);
  };

  /**
   * 拖拽上传：渲染层拿不到本地绝对路径，经 preload 的 webUtils.getPathForFile 解析后
   * 直传主进程（不弹选择框），目标为当前浏览目录。
   */
  const handleDragEnter = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    }
  };
  const handleDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (busy) return;
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    // 目录条目无法经 SFTP fastPut 直传；只跳过 webkitGetAsEntry() 明确标为目录的项，
    // 不能用 size/type 启发式（0 字节无类型的合法空文件会被误丢）
    const { fileEntries, skippedDirs } = selectDraggedFiles(
      files,
      Array.from(e.dataTransfer.items ?? [])
    );
    const paths = fileEntries
      .map((f) => window.yolen.getPathForFile(f))
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
    if (paths.length === 0) {
      showToast('拖入的内容无法解析（目录暂不支持拖拽上传）', 'error');
      return;
    }
    void run(
      async () => {
        const res = await window.yolen.sftpUploadPaths(connId, path, paths);
        if (!res.ok) throw new Error(res.error ?? '上传失败');
        const failed = res.data?.failed ?? [];
        const uploaded = res.data?.uploaded ?? 0;
        if (failed.length > 0) {
          showToast(
            `上传完成 ${uploaded} 个，失败 ${failed.length} 个：${failed
              .slice(0, 3)
              .map((f) => f.name)
              .join('、')}${failed.length > 3 ? ' 等' : ''}`,
            'error'
          );
          return false;
        }
        return uploaded > 0;
      },
      `已上传 ${paths.length} 个文件${skippedDirs > 0 ? `（跳过 ${skippedDirs} 个目录）` : ''}`
    );
  };

  return (
    <div
      className="sftp-panel"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {/* 拖拽上传高亮浮层（pointer-events:none，仅视觉提示） */}
      {dragging && (
        <div className="sftp-drop-overlay">
          <UploadIcon size={40} />
          <span>松开以上传到 {path === '/' ? '根目录' : path}</span>
        </div>
      )}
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

      {/* 传输进度条：busy 期间主进程按块推送进度事件；右侧可取消 */}
      {progress && (
        <div className="sftp-progress">
          <div className="sftp-progress-head">
            <div className="sftp-progress-label">
              {progress.kind === 'upload' ? '上传' : '下载'} {progress.fileName}
              {progress.total > 0
                ? ` ${Math.min(100, Math.round((progress.transferred / progress.total) * 100))}%`
                : ' …'}
            </div>
            <button
              className="sftp-transfer-cancel"
              title="取消传输（未完成的文件会被丢弃，已完成的保留）"
              onClick={() => void handleCancelTransfer()}
            >
              取消
            </button>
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
                icon={PencilIcon}
                title="重命名"
                iconSize={14}
                disabled={busy}
                onClick={() => {
                  setRenameTarget(item);
                  setRenameName(item.name);
                }}
              />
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

      {/* 重命名弹窗 */}
      {renameTarget && (
        <FormModal
          title="重命名"
          width={420}
          onClose={() => setRenameTarget(null)}
          onSubmit={() => void doRename()}
          submitLabel="确认"
          confirmVariant="save"
          submitDisabled={!renameName.trim() || renameName.trim() === renameTarget.name}
          compact
        >
          <FormField label="新名称">
            <input
              className="text-input"
              value={renameName}
              autoFocus
              spellCheck={false}
              onChange={(e) => setRenameName(e.target.value)}
            />
          </FormField>
        </FormModal>
      )}

      {/* 文本编辑器弹窗 */}
      {editorOpen && (
        <FormModal
          title={`编辑 - ${editorPath.split('/').pop()}`}
          width={800}
          onClose={closeEditor}
          onSubmit={() => void saveEditor()}
          submitLabel="保存"
          confirmVariant="save"
          submitDisabled={editorLoading}
        >
          {editorLoading ? (
            <div style={{ padding: 20, textAlign: 'center' }}>加载中...</div>
          ) : (
            <textarea
              className="text-input"
              style={{
                width: '100%',
                height: 400,
                fontFamily: 'monospace',
                fontSize: 13,
                resize: 'vertical'
              }}
              value={editorContent}
              spellCheck={false}
              onChange={(e) => setEditorContent(e.target.value)}
            />
          )}
        </FormModal>
      )}
    </div>
  );
}
