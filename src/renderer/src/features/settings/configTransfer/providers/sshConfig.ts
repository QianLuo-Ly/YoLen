/**
 * OpenSSH `ssh_config` provider（把 Host 段翻译成本应用的 SSH 连接）。
 *
 * 语义取舍：`IdentityFile` 是**路径**，本应用保存的是私钥**内容**，因此私钥留空并提示用户补选，
 * 不假装导入成功；通配 Host 段（含 `*`）属于默认规则集合而非具体连接，跳过并告知。
 */

import { failed, type ConfigImportProvider } from './common';

/** ssh_config 中会被识别的指令（用于格式识别与解析） */
const SSH_KEYWORDS = ['hostname', 'user', 'port', 'identityfile', 'proxyjump'] as const;

/** 去除行内注释（# 之后；ssh_config 不支持转义 #） */
function stripSshComment(line: string): string {
  const hash = line.indexOf('#');
  return hash >= 0 ? line.slice(0, hash) : line;
}

/** 拆分一行指令为 [keyword, value]（支持 `Key Value` 与 `Key=Value`） */
function splitSshLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const eq = trimmed.indexOf('=');
  const sep = eq >= 0 ? eq : trimmed.search(/\s/);
  if (sep < 0) return [trimmed.toLowerCase(), ''];
  return [trimmed.slice(0, sep).trim().toLowerCase(), trimmed.slice(sep + 1).trim()];
}

function parsePort(value: string | undefined, fallback: number): number {
  const port = Number(value);
  return Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.round(port) : fallback;
}

/** `[user@]host[:port]` → 跳板机各字段 */
function parseProxyJump(value: string): { host: string; port: number; user: string } {
  let rest = value.trim();
  let user = '';
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    user = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  let port = 22;
  const colon = rest.lastIndexOf(':');
  if (colon >= 0) {
    port = parsePort(rest.slice(colon + 1), 22);
    rest = rest.slice(0, colon);
  }
  return { host: rest, port, user };
}

interface SshBlock {
  patterns: string[];
  values: Map<string, string>;
}

/** 解析 ssh_config 为 Host 段列表（文档顺序） */
function parseSshBlocks(text: string): SshBlock[] {
  const blocks: SshBlock[] = [];
  let current: SshBlock | null = null;
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = stripSshComment(rawLine);
    if (!line.trim()) continue;
    const pair = splitSshLine(line);
    if (!pair) continue;
    const [keyword, value] = pair;
    if (keyword === 'host') {
      current = { patterns: value.split(/\s+/).filter(Boolean), values: new Map() };
      blocks.push(current);
      continue;
    }
    // 首个 Host 段之前的全局指令（默认值）忽略；段内取「首次出现的值」（与 OpenSSH 语义一致）
    if (!current) continue;
    if ((SSH_KEYWORDS as readonly string[]).includes(keyword) && !current.values.has(keyword)) {
      current.values.set(keyword, value);
    }
  }
  return blocks;
}

/** OpenSSH ssh_config provider：Host 段 → SSH 连接；私钥/密码留空并提示补填 */
export const sshConfigProvider: ConfigImportProvider = {
  format: 'ssh-config',
  label: 'SSH 配置（ssh_config）',
  matches(text) {
    const trimmed = text.trim();
    // JSON 是 yolen/Postman 的地盘，明确排除，避免误判
    if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return false;
    const blocks = parseSshBlocks(text);
    if (blocks.length === 0) return false;
    // 至少含一个识别到的指令，降低「任意含 Host 一词的文本」被误判的概率
    return blocks.some((block) => block.values.size > 0);
  },
  parse(text) {
    const warnings: string[] = [];
    const blocks = parseSshBlocks(text);
    if (blocks.length === 0) {
      return failed('ssh-config', this.label, '未找到任何 Host 配置段');
    }

    const connections: Array<Record<string, unknown>> = [];
    const keyNeeded: string[] = [];
    const credentialNeeded: string[] = [];
    const jumpNeeded: string[] = [];

    for (const block of blocks) {
      // 通配 Host 段是默认规则集合，不是具体连接，跳过并提示
      if (block.patterns.some((pattern) => pattern.includes('*'))) {
        warnings.push(
          `已跳过通配 Host 段「${block.patterns.join(' ')}」（属于默认规则，非具体连接）`
        );
        continue;
      }
      const alias = block.patterns[0];
      if (!alias) continue;
      const hostName = block.values.get('hostname');
      const credential = block.values.get('identityfile');

      const config: Record<string, unknown> = {
        id: '',
        name: alias,
        host: hostName || alias,
        port: parsePort(block.values.get('port'), 22),
        // User 缺省回退应用默认（root），与新建连接表单一致；用户可导入后修改
        user: block.values.get('user') || 'root',
        authType: credential ? 'privateKey' : 'password',
        // 本应用保存的是私钥**内容**，ssh_config 里的 IdentityFile 是**路径**，不能假装就是内容
        privateKey: '',
        password: '',
        hostKeyPolicy: 'accept-new'
      };

      const proxyJump = block.values.get('proxyjump');
      if (proxyJump) {
        const jump = parseProxyJump(proxyJump);
        config.jump = {
          host: jump.host,
          port: jump.port,
          user: jump.user || 'root',
          authType: 'password',
          password: '',
          privateKey: ''
        };
        jumpNeeded.push(alias);
      }

      if (credential) {
        keyNeeded.push(alias);
      } else {
        credentialNeeded.push(alias);
      }
      connections.push(config);
    }

    if (connections.length === 0) {
      return failed('ssh-config', this.label, '未解析出可导入的 SSH 连接（通配 Host 段会被跳过）');
    }

    if (keyNeeded.length > 0) {
      warnings.push(
        `以下连接使用 IdentityFile 私钥文件，本应用保存的是私钥内容，请导入后手动选择私钥文件：${keyNeeded.join('、')}`
      );
    }
    if (credentialNeeded.length > 0) {
      warnings.push(`以下连接未包含密码，请导入后补填：${credentialNeeded.join('、')}`);
    }
    if (jumpNeeded.length > 0) {
      warnings.push(
        `以下连接使用 ProxyJump 跳板机，跳板机凭据需导入后补填：${jumpNeeded.join('、')}`
      );
    }

    return {
      format: 'ssh-config',
      label: this.label,
      data: { 'ssh.connections': connections },
      warnings
    };
  }
};
