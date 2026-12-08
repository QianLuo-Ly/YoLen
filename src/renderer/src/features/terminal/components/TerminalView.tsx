import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { stripAnsi } from '@shared/utils';
import {
  QUERY_DB_FROM_LOG_EVENT,
  REPRODUCE_API_EVENT,
  type QueryDbFromLogPayload,
  type ReproduceApiPayload
} from '@/features/types';
import { extractLogValues, extractTraceId, parseLogRequest } from '../parseLog';
import { loadSshConnection } from '../store';
import { copyText } from '@/utils/clipboard';
import { subscribeSshEvent } from '@/utils/sshEventBus';

interface Props {
  connId: string;
}

/** 右键菜单状态：位置 + 鼠标所在行的文本 */
interface CtxMenuState {
  x: number;
  y: number;
  text: string;
}

/**
 * xterm.js 终端组件：渲染 SSH shell 输出 + 键盘输入转发 + 日志行右键菜单。
 * 右键日志行可：复制该行 / 复制 traceID / 复现为 API 请求 / 用该值查库（跨模块联动）。
 * 会话生命周期由主进程管理；组件卸载只清理本地终端实例。
 * 注意：父组件切换视图时用 CSS 隐藏（display:none）而非卸载，
 * 保持 xterm 实例常驻，切回时 ResizeObserver 自动恢复尺寸。
 */
export function TerminalView({ connId }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const [menu, setMenu] = useState<CtxMenuState | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'Cascadia Code', 'Consolas', 'Menlo', monospace",
      scrollback: 5000,
      // 粗体字符走亮色（默认开启，显式声明保证粗体命令输出仍鲜艳）
      drawBoldTextInBrightColors: true,
      // 终端固定深色（输出颜色在浅色下不可读）；背景 rgba(30,30,30,0.6) 半透明，
      // 透出内容区背景图（约 6%）。注意：xterm.css 的 .xterm-viewport 默认 background:#000
      // 会盖住半透明背景，需在 global.css 覆盖为 transparent（见 .ssh-terminal .xterm-viewport）
      theme: {
        background: 'rgba(30, 30, 30, 0.6)',
        foreground: '#cccccc',
        cursor: '#38bdf8',
        selectionBackground: 'rgba(56, 189, 248, 0.25)',
        // 显式 ANSI 16 色（VS Code 内置终端配色）：深底上对比度高，ls/git 等彩色输出清晰
        black: '#000000',
        red: '#cd3131',
        green: '#0dbc79',
        yellow: '#e5e510',
        blue: '#2472c8',
        magenta: '#bc3fbc',
        cyan: '#11a8cd',
        white: '#e5e5e5',
        brightBlack: '#666666',
        brightRed: '#f14c4c',
        brightGreen: '#23d18b',
        brightYellow: '#f5f543',
        brightBlue: '#3b8eea',
        brightMagenta: '#d670d6',
        brightCyan: '#29b8db',
        brightWhite: '#e5e5e5'
      }
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    try {
      fit.fit();
    } catch {
      // 容器尺寸不可用时忽略，ResizeObserver 稍后触发
    }

    // SSH 事件推送（经总线按 connId 分发，不再各自直连 IPC）：
    // 输出写入终端，状态/错误以灰/红提示行展示（提示行剥离控制字符防注入）
    const unsubscribe = subscribeSshEvent(connId, (event) => {
      if (event.type === 'data' && event.data) {
        term.write(event.data);
      } else if (event.type === 'error') {
        term.writeln(`\r\n\x1b[91m[${stripAnsi(event.data ?? '')}]\x1b[0m`);
      } else if (event.type === 'exit') {
        term.writeln(`\r\n\x1b[90m[${stripAnsi(event.data ?? '')}]\x1b[0m`);
      }
    });

    // 键盘输入 → 主进程 shell stdin（rAF 聚合：逐键合并到下一帧一次性发送，减少 IPC 洪泛）
    // 大粘贴按 64KB 分块循环发送：主进程对单条输入有 1MB 上限且超限静默丢弃，
    // 整段一次性发出会让大段粘贴无声消失
    const SHELL_INPUT_CHUNK = 64 * 1024;
    let pendingInput = '';
    let rafId: number | null = null;
    const flushInput = () => {
      rafId = null;
      if (!pendingInput) return;
      const data = pendingInput;
      pendingInput = '';
      for (let i = 0; i < data.length; i += SHELL_INPUT_CHUNK) {
        void window.yolen.sshShellInput(connId, data.slice(i, i + SHELL_INPUT_CHUNK)).catch(() => {
          // 会话可能已断开，忽略
        });
      }
    };
    const disposeData = term.onData((data) => {
      pendingInput += data;
      if (rafId == null) rafId = requestAnimationFrame(flushInput);
    });

    // 尺寸变化 → fit + 通知主进程调整 shell 行列（节流 100ms：窗口拖拽期间避免大量无效 IPC）
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        try {
          fit.fit();
          void window.yolen.sshShellResize(connId, term.rows, term.cols).catch(() => {
            // 会话可能已断开，忽略
          });
        } catch {
          // 容器不可见（display:none）时忽略
        }
      }, 100);
    };
    const resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(container);

    // 初始尺寸同步（首次 fit 后通知主进程）
    try {
      void window.yolen.sshShellResize(connId, term.rows, term.cols).catch(() => {
        // 会话可能已断开，忽略
      });
    } catch {
      // 忽略
    }

    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      // 卸载前补发缓冲中的输入（连接可能仍存活，避免丢键；同样分块）
      if (pendingInput) {
        for (let i = 0; i < pendingInput.length; i += SHELL_INPUT_CHUNK) {
          void window.yolen
            .sshShellInput(connId, pendingInput.slice(i, i + SHELL_INPUT_CHUNK))
            .catch(() => {
              // 会话可能已断开，忽略
            });
        }
        pendingInput = '';
      }
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeObserver.disconnect();
      disposeData.dispose();
      unsubscribe();
      termRef.current = null;
      term.dispose();
    };
  }, [connId]);

  // 右键菜单关闭：点击任意处 / Esc
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    const onAnyClick = () => setMenu(null);
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onAnyClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onAnyClick);
    };
  }, [menu]);

  /** 取鼠标所在 buffer 行的文本（DOM 坐标 → 视口行 → buffer 行，剥离残余颜色转义） */
  const getLineText = (e: React.MouseEvent): string => {
    const term = termRef.current;
    if (!term) return '';
    const rect = term.element?.getBoundingClientRect();
    if (!rect || rect.height === 0) return '';
    const cellHeight = rect.height / term.rows;
    const viewportRow = Math.floor((e.clientY - rect.top) / cellHeight) + 1;
    const buffer = term.buffer.active;
    const lineIndex = buffer.viewportY + viewportRow - 1;
    const line = buffer.getLine(lineIndex);
    if (!line) return '';
    // 剥离残余颜色转义序列（ESLint no-control-regex 禁止字面控制字符，用 fromCharCode 构造）
    const esc = String.fromCharCode(27);
    return line.translateToString(true).replace(new RegExp(`${esc}\\[[0-9;]*m`, 'g'), '');
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const text = getLineText(e);
    if (!text.trim()) return;
    setMenu({ x: e.clientX, y: e.clientY, text });
  };

  const copy = (text: string) => {
    void copyText(text);
    setMenu(null);
  };

  const reproduceApi = (method: string, url: string) => {
    const payload: ReproduceApiPayload = { method, url, name: `${method} ${url}` };
    window.dispatchEvent(new CustomEvent(REPRODUCE_API_EVENT, { detail: payload }));
    setMenu(null);
  };

  /** 「用该值查库」：派发联动事件（数据库模块消费），带上所在 SSH 主机便于选中同机连接 */
  const queryDbFromLog = (value: string) => {
    const conn = loadSshConnection(connId);
    const payload: QueryDbFromLogPayload = { value, source: menu?.text, sshHost: conn?.host };
    window.dispatchEvent(
      new CustomEvent<QueryDbFromLogPayload>(QUERY_DB_FROM_LOG_EVENT, { detail: payload })
    );
    setMenu(null);
  };

  // 菜单打开时解析一次（行内容固定）
  const traceId = menu ? extractTraceId(menu.text) : null;
  const logRequest = menu ? parseLogRequest(menu.text) : null;
  const logValues = menu ? extractLogValues(menu.text) : [];
  // 多个候选时截断显示，保证菜单可读（完整值仍会随事件派发）
  const shortValue = (v: string) => (v.length > 24 ? `${v.slice(0, 24)}…` : v);

  return (
    <>
      <div ref={containerRef} className="ssh-terminal" onContextMenu={handleContextMenu} />
      {menu && (
        <div className="ctx-menu terminal-ctx-menu" style={{ left: menu.x, top: menu.y }}>
          <button className="ctx-menu-item" onClick={() => copy(menu.text.trim())}>
            复制该行
          </button>
          {traceId && (
            <button className="ctx-menu-item" onClick={() => copy(traceId)}>
              复制 traceID
            </button>
          )}
          {logRequest && (
            <button
              className="ctx-menu-item"
              onClick={() => reproduceApi(logRequest.method, logRequest.url)}
            >
              复现为 API 请求
            </button>
          )}
          {logValues.map((value) => (
            <button key={value} className="ctx-menu-item" onClick={() => queryDbFromLog(value)}>
              用该值查库：{shortValue(value)}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
