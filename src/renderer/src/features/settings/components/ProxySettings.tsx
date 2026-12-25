import { useEffect, useRef, useState } from 'react';
import { SettingKeys, type ProxyTestResult } from '@shared/types';
import { useSettings } from '@/providers/SettingsProvider';
import { useDebouncedPersist } from '@/hooks/useDebouncedPersist';
import { Switch } from '@/components/ui/Switch';
import { FormField } from '@/components/ui/FormField';
import { Card } from '@/components/ui/Card';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import { SettingsHeader } from './SettingsHeader';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

/** 常用本地代理端口：一键填入，省得记 Clash / V2Ray 的默认端口 */
const QUICK_PROXIES: Array<{ label: string; host: string; port: number }> = [
  { label: 'Clash', host: '127.0.0.1', port: 7890 },
  { label: 'V2Ray', host: '127.0.0.1', port: 10808 },
  { label: 'Shadowsocks', host: '127.0.0.1', port: 1080 }
];

/** 代理设置面板：HTTP 代理（统一配置，主进程全部出网请求经此代理） */
export function ProxySettings() {
  const { get, set, setMany } = useSettings();

  const enabled = get<boolean>(SettingKeys.PROXY_ENABLED, false);
  const storedPassword = get<string>(SettingKeys.PROXY_PASSWORD, '');

  // 文本字段本地即时编辑 + 停止输入后统一落盘：
  // set() 每次都会「整个 settings JSON 序列化 + localStorage + 主进程 store 全量重写」，
  // 此前逐键调用等同于每敲一个字符写一次盘（要求编辑持久化防抖）。
  const [host, setHost] = useState(() => get<string>(SettingKeys.PROXY_HOST, ''));
  const [port, setPort] = useState(() => get<number>(SettingKeys.PROXY_PORT, 1080));
  const [username, setUsername] = useState(() => get<string>(SettingKeys.PROXY_USERNAME, ''));
  const persistFields = useDebouncedPersist<{ host: string; port: number; username: string }>(
    ({ host: h, port: p, username: u }) => {
      // 一次写入三个键：settings 是单键聚合存储，逐键 set() 会把整份配置写三遍
      setMany([
        [SettingKeys.PROXY_HOST, h],
        [SettingKeys.PROXY_PORT, p],
        [SettingKeys.PROXY_USERNAME, u]
      ]);
    }
  );

  // 密码编辑态：存储为 enc: 密文，此处解密后显示明文供修改。
  // 惰性初始：旧版明文直接显示；密文先置空，解密完成后回填
  const [password, setPassword] = useState(storedPassword.startsWith('enc:') ? '' : storedPassword);
  /** 用户是否已手动编辑密码：编辑后不再用解密结果回填，防异步回填覆盖正在输入的内容 */
  const passwordTouchedRef = useRef(false);

  // 密文解密回填（异步；旧版明文无需解密）
  useEffect(() => {
    if (!storedPassword.startsWith('enc:')) return;
    if (passwordTouchedRef.current) return;
    let cancelled = false;
    window.yolen
      .decryptSecret(SettingKeys.PROXY_PASSWORD, storedPassword)
      .then((plain) => {
        // 解密失败时主进程原样返回密文：仅回填成功解密的明文，避免密文再次被加密；
        // 同时校验用户未在解密返回前开始输入（否则会覆盖刚敲进去的内容）
        if (!cancelled && !passwordTouchedRef.current && plain !== storedPassword)
          setPassword(plain);
      })
      .catch(() => {
        // 解密失败保留空值
      });
    return () => {
      cancelled = true;
    };
  }, [storedPassword]);

  /** 密码落盘代际：两段防抖窗口的加密可能同时在途，只接受最后一次输入对应的密文 */
  const persistSeqRef = useRef(0);

  /**
   * 密码防抖落盘：停止输入 500ms 后加密一次并写入。
   * 防抖只收敛单次输入，两次窗口的异步加密仍可能乱序返回，故每次加密带自增代际号，
   * 迟到密文（以及它的告警）一律丢弃，避免落盘 A 而界面显示 B。
   */
  const persistPassword = useDebouncedPersist<string>((plain) => {
    const seq = ++persistSeqRef.current;
    if (!plain) {
      set(SettingKeys.PROXY_PASSWORD, '');
      return;
    }
    void window.yolen
      .encryptSecret(plain)
      .then((cipher) => {
        if (seq !== persistSeqRef.current) return;
        // safeStorage 不可用：主进程原样返回明文。不阻断保存（否则无 keyring 的环境完全不可用），
        // 但必须显式告知 —— 否则用户会以为密码是加密存的（与 secureStore 的告警语义一致）
        if (cipher === plain) {
          showToast('系统安全存储不可用：代理密码将以明文写入本机配置', 'error');
        }
        set(SettingKeys.PROXY_PASSWORD, cipher);
      })
      .catch((e) => {
        if (seq !== persistSeqRef.current) return;
        // 加密通道失败时**绝不回退明文落盘**：宁可保留旧值并报错，
        // 也不能因为一次 IPC 失败就把密码明文写进 userData。
        showToast(`代理密码保存失败（已保留原值）：${messageOf(e)}`, 'error');
      });
  });

  /** 密码变更：本地即时显示，停止输入后再加密落盘 */
  const handlePasswordChange = (value: string) => {
    passwordTouchedRef.current = true;
    setPassword(value);
    persistPassword.schedule(value);
  };

  /** 一键填入常用代理地址（仍走同一套防抖落盘） */
  const applyQuickProxy = (item: { host: string; port: number }) => {
    setHost(item.host);
    setPort(item.port);
    persistFields.schedule({ host: item.host, port: item.port, username });
  };

  /** 连通性测试结果（null = 尚未测试） */
  const [testResult, setTestResult] = useState<ProxyTestResult | null>(null);
  const [testing, setTesting] = useState(false);

  /**
   * 连通性测试。
   * 直接测表单**当前值**（密码加密后随请求传给主进程），而不是「先落盘、再让主进程读存储」：
   * 后者会让一次测试产生持久化副作用，且文本字段走 500ms 防抖，
   * 用户改完立刻点测试时存储里还是旧配置，会测出与界面显示不符的结果。
   */
  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      // 与其它凭据一致：过 IPC 只传 enc: 密文（safeStorage 不可用时主进程原样返回明文）。
      // 加密通道本身失败时不回退明文：测试只是连通性探测，没必要为此把明文送出去。
      let cipher = '';
      if (password) {
        try {
          cipher = await window.yolen.encryptSecret(password);
        } catch (e) {
          setTestResult({
            ok: false,
            proxyEnabled: enabled,
            proxyUrl: '',
            target: '',
            durationMs: 0,
            error: `密码加密失败：${messageOf(e)}`
          });
          return;
        }
      }
      setTestResult(
        await window.yolen.testProxy({ enabled, host, port, username, password: cipher })
      );
    } catch (error) {
      setTestResult({
        ok: false,
        proxyEnabled: enabled,
        proxyUrl: '',
        target: '',
        durationMs: 0,
        error: messageOf(error)
      });
    } finally {
      setTesting(false);
    }
  };

  /** 当前生效的出网地址（仅用于展示；未启用时显式标注直连） */
  const endpoint = enabled
    ? `http://${host || '127.0.0.1'}:${port}${username ? ' · 需认证' : ''}`
    : '直连（未启用代理）';

  /** 测试结果一句话摘要 */
  const testLine = testResult
    ? testResult.ok
      ? `连通正常 · HTTP ${testResult.status} · ${testResult.durationMs} ms`
      : `失败：${testResult.error ?? '未知错误'}`
    : null;

  return (
    <div className="settings-section proxy-section">
      <SettingsHeader
        title="代理"
        description="HTTP 代理：API 请求 / 驱动下载 / 更新检查统一经此出网"
      />

      {/* 两张卡左右铺满、纵向居中；字段 2×2 排布让卡片不那么扁 */}
      <div className="proxy-stack">
        <Card title="HTTP 代理" className="proxy-card">
          <div className="setting-row">
            <div className="setting-row-text">
              <span className="setting-row-title">启用代理</span>
              <span className="setting-row-desc">
                开启后，API 请求、驱动下载与更新检查将经由该代理出网
              </span>
            </div>
            <Switch
              checked={enabled}
              onChange={(v) => set(SettingKeys.PROXY_ENABLED, v)}
              ariaLabel="启用代理"
            />
          </div>

          <div className={`proxy-fields${enabled ? '' : ' disabled'}`}>
            <FormField label="服务器地址">
              <input
                type="text"
                className="text-input"
                placeholder="127.0.0.1"
                value={host}
                disabled={!enabled}
                onChange={(e) => {
                  const value = e.target.value;
                  setHost(value);
                  persistFields.schedule({ host: value, port, username });
                }}
              />
            </FormField>
            <FormField label="端口">
              <input
                type="number"
                className="text-input"
                placeholder="1080"
                value={port}
                min={1}
                max={65535}
                disabled={!enabled}
                onChange={(e) => {
                  const value = Number(e.target.value) || 0;
                  setPort(value);
                  persistFields.schedule({ host, port: value, username });
                }}
              />
            </FormField>
            <FormField label="用户名（可选）">
              <input
                type="text"
                className="text-input"
                placeholder="username"
                value={username}
                disabled={!enabled}
                onChange={(e) => {
                  const value = e.target.value;
                  setUsername(value);
                  persistFields.schedule({ host, port, username: value });
                }}
              />
            </FormField>
            <FormField label="密码（可选）">
              <input
                type="password"
                className="text-input"
                placeholder="••••••••"
                value={password}
                disabled={!enabled}
                onChange={(e) => handlePasswordChange(e.target.value)}
              />
            </FormField>
            {/* 系统安全存储不可用时提示明文落盘（safeStorage 不可用场景） */}
            <EncryptionWarning />
          </div>

          {/* 常用代理：本地代理端口各不相同，一键填入比记端口实用 */}
          <div className="proxy-quick">
            <span className="proxy-quick-label">常用</span>
            {QUICK_PROXIES.map((item) => (
              <button
                key={item.label}
                type="button"
                className="proxy-quick-btn"
                disabled={!enabled}
                onClick={() => applyQuickProxy(item)}
              >
                {item.label}
                <code>{item.port}</code>
              </button>
            ))}
          </div>

          {/* 底部一条：左侧当前生效地址，右侧测试按钮 + 结果。
            结果不再占一整块虚线面板，避免空出一大片 */}
          <div className="proxy-bottom">
            <div className="proxy-endpoint">
              <span className="proxy-endpoint-label">出网地址</span>
              <code className="proxy-endpoint-value">{endpoint}</code>
            </div>
            <div className="proxy-test">
              {testLine && (
                <span className={`proxy-test-inline${testResult?.ok ? ' is-ok' : ' is-fail'}`}>
                  <span className={`proxy-test-dot${testResult?.ok ? ' is-ok' : ' is-fail'}`} />
                  <span className="proxy-test-text">{testLine}</span>
                </span>
              )}
              <button
                type="button"
                className="proxy-test-btn"
                disabled={testing}
                onClick={() => void handleTest()}
              >
                {testing ? '测试中…' : '测试连接'}
              </button>
            </div>
          </div>
        </Card>

        {/* 生效范围：把原来塞在脚注里的说明变成可扫读的清单，
            顺便让页面下半部分不再是一整片空白 */}
        <Card title="生效范围" className="proxy-scope-card">
          <div className="proxy-scope">
            <div className="proxy-scope-col">
              <span className="proxy-scope-head is-on">经此代理</span>
              <ul className="proxy-scope-list">
                <li>API 请求与集合</li>
                <li>SSE / WebSocket 长连接</li>
                <li>驱动下载与更新检查</li>
              </ul>
            </div>
            <div className="proxy-scope-col">
              <span className="proxy-scope-head">不走代理</span>
              <ul className="proxy-scope-list">
                <li>SSH 终端与 SFTP</li>
                <li>数据库连接</li>
                <li>消息队列连接</li>
              </ul>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
