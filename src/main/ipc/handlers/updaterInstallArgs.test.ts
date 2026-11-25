import { describe, expect, it } from 'vitest';
import { buildSilentInstallArgs, SILENT_INSTALL_SPAWN_OPTIONS } from './updaterInstallArgs';

describe('buildSilentInstallArgs', () => {
  it('四个参数齐备且顺序固定：/S、--force-run、--updated、/D= 最后', () => {
    const args = buildSilentInstallArgs('C:\\Program Files\\YoLen');
    expect(args).toHaveLength(4);
    expect(args.slice(0, 3)).toEqual(['/S', '--force-run', '--updated']);
  });

  it('/D= 必须是最后一个参数且路径不加引号（含空格路径）', () => {
    const dir = 'C:\\Program Files\\YoLen';
    const args = buildSilentInstallArgs(dir);
    expect(args[args.length - 1]).toBe(`/D=${dir}`);
    expect(args[args.length - 1]).not.toContain('"');
  });

  it('中文/空格路径原样嵌入，不做转义或引号包裹', () => {
    const dir = 'D:\\我的 工具\\YoLen';
    expect(buildSilentInstallArgs(dir)[3]).toBe(`/D=${dir}`);
  });

  it('目录取自入参（调用方传当前 exe 所在目录），不同目录产生不同 /D=', () => {
    expect(buildSilentInstallArgs('D:\\Apps\\YoLen')[3]).toBe('/D=D:\\Apps\\YoLen');
    expect(buildSilentInstallArgs('C:\\Program Files\\YoLen')[3]).toBe(
      '/D=C:\\Program Files\\YoLen'
    );
  });

  it('spawn 必须关闭参数自动加引号：含空格的 /D= 参数不得被引号包裹', () => {
    // 回归护栏：默认 windowsVerbatimArguments=false 时，Node 会把
    // /D=C:\Program Files\YoLen 变成 "/D=C:\Program Files\YoLen"，
    // NSIS GetDParameter 取 /D= 之后所有字符会得到 C:\Program Files\YoLen"（尾部多引号）。
    // perMachine 默认装 Program Files，路径含空格是常态，漏掉此选项=装到错误目录。
    expect(SILENT_INSTALL_SPAWN_OPTIONS.windowsVerbatimArguments).toBe(true);
  });

  it('spawn 选项保持 detached/隐藏窗口，安装器在应用退出后继续运行', () => {
    expect(SILENT_INSTALL_SPAWN_OPTIONS.detached).toBe(true);
    expect(SILENT_INSTALL_SPAWN_OPTIONS.windowsHide).toBe(true);
    expect(SILENT_INSTALL_SPAWN_OPTIONS.stdio).toBe('ignore');
  });

  it('参数数组与 spawn 选项成对使用：/D= 是最后一个参数', () => {
    const args = buildSilentInstallArgs('C:\\Program Files\\YoLen');
    expect(args[args.length - 1]).toContain('/D=');
    expect(SILENT_INSTALL_SPAWN_OPTIONS.windowsVerbatimArguments).toBe(true);
  });
});
