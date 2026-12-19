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
      aria-hidden="true"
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

/** 消息队列（信封 = 消息，底部横线 = 入队队列） */
export function MqIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="3.2" width="11" height="7.5" rx="1" />
      <path d="M3.2 4.2l4.8 3.1 4.8-3.1" />
      <line x1="2.5" y1="13.2" x2="13.5" y2="13.2" />
    </Svg>
  );
}

/** 队列（三条消息线 + 右上入队箭头；区别于交换机） */
export function QueueIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M1.5 4.5h8" />
      <path d="M1.5 8h13" />
      <path d="M1.5 11.5h5.5" />
      <path d="M12 1.5v4" />
      <path d="M10 3.5l2 2 2-2" />
    </Svg>
  );
}

/** 交换机（双向路由箭头：消息进/出分发；区别于队列） */
export function ExchangeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M1.5 5h9" />
      <path d="M7.5 2.5L10 5l-2.5 2.5" />
      <path d="M14.5 11h-9" />
      <path d="M8.5 8.5L6 11l2.5 2.5" />
    </Svg>
  );
}

/** API 调试（请求 → 响应 双向箭头） */
export function ApiIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 5.5h7" />
      <path d="M7.5 3l2.5 2.5-2.5 2.5" />
      <path d="M13 10.5H6" />
      <path d="M8.5 8L6 10.5 8.5 13" />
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

/** 向上箭头（SFTP 上一级目录） */
export function ArrowUpIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
    </Svg>
  );
}

/** 发送（纸飞机） */
export function SendIcon(props: IconProps) {
  return (
    <Svg {...props} strokeWidth="1.5">
      <path d="M2.5 8.5l11-5.5-3.5 11-2.5-3.5z" />
      <path d="M10 8H7.5" />
    </Svg>
  );
}

/** 停止（中断正在执行的查询） */
export function StopIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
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

/** 调色板（设置-外观：画板圆盘 + 三色点） */
export function PaletteIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="5.6" cy="5.8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="9.8" cy="5.2" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="7" cy="9.6" r="0.9" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 地球（设置-代理：赤道横线 + 经线椭圆） */
export function GlobeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11" />
      <path d="M8 2.5c1.7 1.8 2.6 3.4 2.6 5.5S9.7 11.7 8 13.5C6.3 11.7 5.4 10.1 5.4 8S6.3 4.3 8 2.5z" />
    </Svg>
  );
}

/** 字体（设置-字体与显示：字母 A） */
export function TextIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 13L8 3l4 10" />
      <path d="M5.6 9.4h4.8" />
    </Svg>
  );
}

/** 信息（设置-关于：圆圈 + i） */
export function InfoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.5V11" />
      <circle cx="8" cy="5.2" r="0.8" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 消费组（两个成员节点 + 肩线，Kafka 消费组视图） */
export function GroupIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="5.2" cy="5" r="2.2" />
      <circle cx="10.8" cy="5" r="2.2" />
      <path d="M2 13c0-1.9 1.4-3.1 3.2-3.1S8.4 11.1 8.4 13" />
      <path d="M7.6 13c0-1.9 1.4-3.1 3.2-3.1S14 11.1 14 13" />
    </Svg>
  );
}

/** Cookie（曲奇圆饼 + 碎点，API 客户端 Cookie jar） */
export function CookieIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13.6 8.4A5.6 5.6 0 1 1 7.6 2.4a2 2 0 0 0 2.4 2.6 2 2 0 0 0 3.6 3.4z" />
      <circle cx="6" cy="7" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="8.6" cy="10.4" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="5.4" cy="10.8" r="0.55" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** OpenAPI 导入（文档 + 尖括号） */
export function OpenApiIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 1.8h5l3 3v9.4H4z" />
      <path d="M9 1.8v3.2h3" />
      <path d="M6.6 9.2L5.4 10.6l1.2 1.4" />
      <path d="M9.4 9.2l1.2 1.4-1.2 1.4" />
    </Svg>
  );
}
