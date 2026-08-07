import type { ReactNode } from 'react';

interface IconProps {
  size?: number;
  strokeWidth?: number | string;
  className?: string;
}

function Svg({
  size = 16,
  strokeWidth = '1.2',
  className,
  children
}: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {children}
    </svg>
  );
}

/** 终端 */
export function TerminalIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M1.5 2.5l4 5.5-4 5.5" />
      <path d="M8 13.5h6.5" />
    </Svg>
  );
}

/** 打勾（成功提示） */
export function CheckIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 8.5l3.5 3.5 7.5-8" />
    </Svg>
  );
}

/** 叉（失败提示） */
export function CloseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
    </Svg>
  );
}

/** 数据库 */
export function DatabaseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <ellipse cx="8" cy="3.2" rx="6" ry="2" />
      <path d="M2 3.2v9.6c0 1.1 2.7 2 6 2s6-.9 6-2V3.2" />
      <path d="M2 8c0 1.1 2.7 2 6 2s6-.9 6-2" />
    </Svg>
  );
}

/** API 调试 */
export function ApiIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 10.5L10.5 3" />
      <path d="M8.5 3H10.5V5" />
      <path d="M6 13h8" />
      <path d="M10.5 10.5L13 13" />
    </Svg>
  );
}

/** 设置（滑块 sliders，现代风格） */
export function SettingsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 5h4M10 5h4" />
      <circle cx="8" cy="5" r="1.7" />
      <path d="M2 11h3.5M9.5 11h4" />
      <circle cx="7" cy="11" r="1.7" />
    </Svg>
  );
}

/** 加号（新建） */
export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props} strokeWidth="1.5">
      <path d="M8 3v10M3 8h10" />
    </Svg>
  );
}

/** HTTP 请求（闪电） */
export function HttpIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.5 1.5L3.5 9h3.5l-1.5 5.5L12 7H8l1.5-5.5z" />
    </Svg>
  );
}

/** WebSocket（握手弧线 + 节点） */
export function WebSocketIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5 11a6 6 0 0 1 6-6" />
      <path d="M5 5a6 6 0 0 0 6 6" />
      <circle cx="5" cy="11" r="1.7" />
      <circle cx="11" cy="5" r="1.7" />
    </Svg>
  );
}

/** curl 导入（命令行提示符） */
export function CurlIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 3l3.5 5L2 13" />
      <path d="M8 13h6" />
    </Svg>
  );
}

/** SSE（服务端事件流：发射波纹 + 接收点） */
export function SseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 4.5a9 9 0 0 1 12 0" />
      <path d="M4 7.5a5.5 5.5 0 0 1 8 0" />
      <path d="M6 10.5a2.5 2.5 0 0 1 4 0" />
      <circle cx="8" cy="13" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** GraphQL（菱形徽标） */
export function GraphqlIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 1.2l6 3.5v6.6L8 14.8l-6-3.5V4.7z" />
      <path d="M8 3.8v8.4" />
      <path d="M4.4 6l7.2 4" />
      <path d="M11.6 6l-7.2 4" />
    </Svg>
  );
}

/** Socket.IO（闪电环） */
export function SocketIoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M9 2.5L4.5 8.5h3L7 13.5l4.5-6h-3z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 列表下拉选择（三条横线 + 下拉箭头，用于选择数据库等） */
export function ListSelectIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 4h12" />
      <path d="M2 8h12" />
      <path d="M2 12h7" />
      <path d="M10.5 12.5l2 2 2-2" />
    </Svg>
  );
}

/** 收藏（星标） */
export function StarIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2l1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.6 4.3 13.3l.8-4.1L2 6.3l4.2-.5z" />
    </Svg>
  );
}

/** 历史（时钟） */
export function ClockIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </Svg>
  );
}

/** 压测（仪表盘：弧 + 指针） */
export function GaugeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 11.5a5.5 5.5 0 1 1 11 0" />
      <path d="M8 11.5l2.4-3.2" />
      <circle cx="8" cy="11.5" r="0.9" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 环境变量（花括号） */
export function EnvIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 3.5L2 8l2 4.5" />
      <path d="M12 3.5L14 8l-2 4.5" />
      <path d="M9.5 2.5l-3 11" />
    </Svg>
  );
}

/** 复制（两个重叠方块） */
export function CopyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
      <path d="M10.5 3.5h-6a1 1 0 0 0-1 1v6" />
    </Svg>
  );
}

/** 搜索 / 筛选（放大镜） */
export function SearchIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </Svg>
  );
}

/** 系统（内置）数据库标识：齿轮 */
export function SystemIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.1 4.1l1.4 1.4M10.5 10.5l1.4 1.4M11.9 4.1l-1.4 1.4M5.5 10.5l-1.4 1.4" />
    </Svg>
  );
}

/** 数据表（表格：表头 + 行列） */
export function TableIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="3" width="11" height="10" rx="1" />
      <path d="M2.5 6h11" />
      <path d="M6.5 3v10" />
      <path d="M2.5 9h11" />
    </Svg>
  );
}

/** 刷新（旋转箭头） */
export function RefreshIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
      <path d="M13.5 1.5v3h-3" />
    </Svg>
  );
}

/** 删除（垃圾桶） */
export function TrashIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 4h11" />
      <path d="M6 4V2.8A.8.8 0 0 1 6.8 2h2.4a.8.8 0 0 1 .8.8V4" />
      <path d="M4 4l.7 9a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9L12 4" />
      <path d="M6.5 7v4.5M9.5 7v4.5" />
    </Svg>
  );
}

/** DDL 建表（代码标签） */
export function CodeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5.5 4.5L2 8l3.5 3.5" />
      <path d="M10.5 4.5L14 8l-3.5 3.5" />
    </Svg>
  );
}

/** 主键（钥匙） */
export function KeyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="5.5" cy="8.5" r="2.8" />
      <path d="M7.5 10.5l4.5-4.5" />
      <path d="M10.5 7.5l1.5 1.5" />
      <path d="M12 5l1.5 1.5" />
    </Svg>
  );
}

/** 导出（向下箭头到托盘） */
export function DownloadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2v8" />
      <path d="M4.5 6.5L8 10l3.5-3.5" />
      <path d="M2.5 13.5h11" />
    </Svg>
  );
}

/** 上传（托盘向上箭头，SFTP 上传） */
export function UploadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 10V2" />
      <path d="M4.5 5.5L8 2l3.5 3.5" />
      <path d="M2.5 13.5h11" />
    </Svg>
  );
}

/** 文件夹（SFTP 目录条目） */
export function FolderIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 4.5h4l1.5 2h5.5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-8z" />
    </Svg>
  );
}

/** 编辑（铅笔，MongoDB 文档编辑） */
export function PencilIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M11.5 2.5l2 2L5.5 12.5 2.5 13.5l1-3z" />
      <path d="M9.5 4.5l2 2" />
    </Svg>
  );
}

/** 跨模块联动（链环：表数据 → API 请求） */
export function LinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.5 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-1 1" />
      <path d="M9.5 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l1-1" />
    </Svg>
  );
}
