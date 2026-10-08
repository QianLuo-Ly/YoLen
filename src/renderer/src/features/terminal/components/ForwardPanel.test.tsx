// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import type { SshEvent, SshForwardRule, SshForwardStatus } from '@shared/types';
import { ForwardPanel } from './ForwardPanel';

const CONN_ID = 'conn-1';
const STORAGE_KEY = `yolen.ssh.forwards.${CONN_ID}`;

/** 测试用的 window.yolen 桩（只覆盖 ForwardPanel 用到的方法） */
interface YolenMock {
  startSshForward: ReturnType<typeof vi.fn>;
  stopSshForward: ReturnType<typeof vi.fn>;
  listSshForwards: ReturnType<typeof vi.fn>;
  /** persistLocal 双写目标：证明 `ssh.forwards.` 前缀已激活主进程文件镜像 */
  saveStore: ReturnType<typeof vi.fn>;
  /** SSH 事件订阅（返回取消订阅函数） */
  onSshEvent: ReturnType<typeof vi.fn>;
}

function makeRule(partial: Partial<SshForwardRule> = {}): SshForwardRule {
  return {
    id: 'rule-1',
    name: '内网 MySQL',
    type: 'local',
    bindHost: '127.0.0.1',
    bindPort: 3307,
    targetHost: '10.0.0.5',
    targetPort: 3306,
    ...partial
  };
}

function makeStatus(
  rule: SshForwardRule,
  overrides: Partial<SshForwardStatus> = {}
): SshForwardStatus {
  return { rule, state: 'active', boundPort: rule.bindPort, connections: 0, ...overrides };
}

let yolen: YolenMock;

beforeEach(() => {
  localStorage.clear();
  yolen = {
    startSshForward: vi.fn(),
    stopSshForward: vi.fn(),
    listSshForwards: vi.fn().mockResolvedValue([]),
    // saveStore 必须返回 Promise：persistLocal 会对返回值调用 .catch
    saveStore: vi.fn().mockResolvedValue(undefined),
    // 订阅默认返回取消函数（组件 effect 清理必须可调用）
    onSshEvent: vi.fn(() => vi.fn())
  };
  (window as unknown as { yolen: YolenMock }).yolen = yolen;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  delete (window as unknown as { yolen?: YolenMock }).yolen;
});

describe('ForwardPanel（SSH 端口转发面板）', () => {
  it('渲染 listSshForwards 返回的全部规则', async () => {
    const r1 = makeRule({ id: 'rule-1', name: '内网 MySQL' });
    const r2 = makeRule({
      id: 'rule-2',
      name: '本机 Web',
      type: 'remote',
      bindPort: 8080,
      targetHost: 'localhost',
      targetPort: 3000
    });
    yolen.listSshForwards.mockResolvedValue([makeStatus(r1), makeStatus(r2)]);

    render(<ForwardPanel connId={CONN_ID} />);

    expect(await screen.findByText('内网 MySQL')).toBeInTheDocument();
    expect(await screen.findByText('本机 Web')).toBeInTheDocument();
    expect(document.querySelectorAll('.forward-row')).toHaveLength(2);
    expect(yolen.listSshForwards).toHaveBeenCalledWith(CONN_ID);
  });

  it('新增规则后把列表镜像到主进程 store（文件键 ssh.forwards.<connId>）', async () => {
    render(<ForwardPanel connId={CONN_ID} />);

    await userEvent.type(screen.getByLabelText('规则名'), '内网 MySQL');
    fireEvent.change(screen.getByLabelText('监听端口'), { target: { value: '3307' } });
    fireEvent.change(screen.getByLabelText('目标地址'), { target: { value: '10.0.0.5' } });
    fireEvent.change(screen.getByLabelText('目标端口'), { target: { value: '3306' } });
    await userEvent.click(screen.getByRole('button', { name: /新增/ }));

    // 防抖 500ms 后触达 persistLocal 的双写路径；waitFor 默认 1s 超时足以覆盖
    await waitFor(() =>
      expect(yolen.saveStore).toHaveBeenCalledWith(`ssh.forwards.${CONN_ID}`, expect.any(Array))
    );
    const [fileKey, payload] = yolen.saveStore.mock.calls[0] as [string, SshForwardRule[]];
    expect(fileKey).toBe(`ssh.forwards.${CONN_ID}`);
    expect(payload).toHaveLength(1);
    expect(payload[0].name).toBe('内网 MySQL');
  });

  it('启动失败时把 {ok:false,error} 展示在该行内', async () => {
    const rule = makeRule({
      id: 'rule-1',
      name: '内网 Redis',
      bindPort: 6380,
      targetHost: '10.0.0.9',
      targetPort: 6379
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify([rule]));
    yolen.listSshForwards.mockResolvedValue([]);
    yolen.startSshForward.mockResolvedValue({ ok: false, error: '监听端口 6380 已被占用' });

    render(<ForwardPanel connId={CONN_ID} />);

    await userEvent.click(await screen.findByRole('button', { name: '启动' }));

    expect(await screen.findByText('监听端口 6380 已被占用')).toBeInTheDocument();
    expect(yolen.startSshForward).toHaveBeenCalledTimes(1);
  });

  it('bindPort=0 时展示主进程返回的真实监听端口，而非 0', async () => {
    const rule = makeRule({
      id: 'rule-1',
      name: '自动端口',
      type: 'dynamic',
      bindPort: 0,
      targetHost: '',
      targetPort: 0
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify([rule]));
    yolen.listSshForwards.mockResolvedValue([
      makeStatus(rule, { boundPort: 53211, connections: 3 })
    ]);

    render(<ForwardPanel connId={CONN_ID} />);

    expect(await screen.findByText('SOCKS5 127.0.0.1:53211')).toBeInTheDocument();
    expect(screen.queryByText(/127\.0\.0\.1:0/)).toBeNull();
  });

  it('表单中 remote + bindPort=0 被拒绝，且不发起任何 IPC', async () => {
    render(<ForwardPanel connId={CONN_ID} />);

    await userEvent.type(screen.getByLabelText('规则名'), '反向端口');
    await userEvent.selectOptions(screen.getByLabelText('转发类型'), 'remote');
    fireEvent.change(screen.getByLabelText('监听端口'), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('目标地址'), { target: { value: 'localhost' } });
    fireEvent.change(screen.getByLabelText('目标端口'), { target: { value: '8080' } });

    await userEvent.click(screen.getByRole('button', { name: /新增/ }));

    expect(await screen.findByText('远程转发必须指定监听端口')).toBeInTheDocument();
    expect(yolen.startSshForward).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.forward-row')).toHaveLength(0);
  });

  it('删除运行中的规则：先 stopSshForward，再从持久化列表移除', async () => {
    const rule = makeRule({ id: 'rule-1', name: '内网 MySQL' });
    localStorage.setItem(STORAGE_KEY, JSON.stringify([rule]));
    // 首次挂载返回运行态；删除触发 refresh 时该转发已停止 → 返回空
    yolen.listSshForwards.mockResolvedValueOnce([makeStatus(rule)]).mockResolvedValue([]);
    yolen.stopSshForward.mockResolvedValue({ ok: true });

    render(<ForwardPanel connId={CONN_ID} />);
    expect(await screen.findByText('运行中')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(await screen.findByRole('button', { name: '确认删除' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确认删除' }));

    await waitFor(() => expect(yolen.stopSshForward).toHaveBeenCalledWith(CONN_ID, 'rule-1'));
    // 规则从列表移除
    await waitFor(() => expect(screen.queryByText('内网 MySQL')).toBeNull());
    // 持久化列表已写空（防抖 500ms 后落盘）
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')).toEqual([])
    );
  });

  it('删除未运行的规则不调用 stopSshForward', async () => {
    const rule = makeRule({ id: 'rule-1', name: '内网 MySQL' });
    localStorage.setItem(STORAGE_KEY, JSON.stringify([rule]));
    yolen.listSshForwards.mockResolvedValue([]);

    render(<ForwardPanel connId={CONN_ID} />);
    await screen.findByText('内网 MySQL');

    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    await userEvent.click(await screen.findByRole('button', { name: '确认删除' }));

    await waitFor(() => expect(screen.queryByText('内网 MySQL')).toBeNull());
    expect(yolen.stopSshForward).not.toHaveBeenCalled();
  });

  it('删除运行中规则时停止失败则保留规则并展示错误', async () => {
    const rule = makeRule({ id: 'rule-1', name: '内网 MySQL' });
    localStorage.setItem(STORAGE_KEY, JSON.stringify([rule]));
    yolen.listSshForwards.mockResolvedValue([makeStatus(rule)]);
    yolen.stopSshForward.mockResolvedValue({ ok: false, error: '停止失败' });

    render(<ForwardPanel connId={CONN_ID} />);
    expect(await screen.findByText('运行中')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    await userEvent.click(await screen.findByRole('button', { name: '确认删除' }));

    // 停止失败：该行展示错误，规则未被移除
    expect(await screen.findByText('停止失败')).toBeInTheDocument();
    expect(screen.getByText('内网 MySQL')).toBeInTheDocument();
  });

  it('重连事件同步转发状态：reconnecting 清空运行态，reconnected 重新拉取', async () => {
    const rule = makeRule({ id: 'rule-1', name: '内网 MySQL' });
    localStorage.setItem(STORAGE_KEY, JSON.stringify([rule]));
    yolen.listSshForwards.mockResolvedValueOnce([makeStatus(rule)]).mockResolvedValue([]);
    let listener: ((e: SshEvent) => void) | null = null;
    const unsub = vi.fn();
    yolen.onSshEvent.mockImplementation((l: (e: SshEvent) => void) => {
      listener = l;
      return unsub;
    });
    const emit = (e: SshEvent) => listener?.(e);

    const { unmount } = render(<ForwardPanel connId={CONN_ID} />);
    expect(await screen.findByText('运行中')).toBeInTheDocument();

    // 连接掉线（监听已被主进程回收）：规则保留但不再显示「运行中」
    emit({ connId: CONN_ID, type: 'reconnecting', time: Date.now() });
    await waitFor(() => expect(screen.queryByText('运行中')).toBeNull());
    expect(await screen.findByText('未启动')).toBeInTheDocument();

    // 重连成功：重新拉取主进程状态（转发不自动重启 → 结果为空）
    emit({ connId: CONN_ID, type: 'reconnected', time: Date.now() });
    await waitFor(() => expect(yolen.listSshForwards).toHaveBeenCalledTimes(2));

    // 无关连接的事件不应触发重新拉取
    emit({ connId: 'other-conn', type: 'reconnected', time: Date.now() });
    expect(yolen.listSshForwards).toHaveBeenCalledTimes(2);

    // 卸载时必须调用订阅返回的取消函数
    unmount();
    expect(unsub).toHaveBeenCalledTimes(1);
  });
});
