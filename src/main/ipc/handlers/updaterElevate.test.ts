import { describe, expect, it } from 'vitest';
import {
  buildElevatedLaunchScript,
  isElevationRequiredError,
  parseElevatedLaunchOutput
} from './updaterElevate';
import { buildSilentInstallArgs } from './updaterInstallArgs';

/**
 * 提权启动链路的回归护栏。
 *
 * 背景：perMachine 安装包的清单是 requireAdministrator，`spawn`（CreateProcess）不弹 UAC，
 * 只返回 EACCES —— 1.9.4~1.9.6 的自动更新就是因为这条一直失败，用户只能手动双击安装包。
 * 这里锁住三件事：错误识别、参数不被引号包裹、UAC 取消与成功可区分。
 */

describe('isElevationRequiredError', () => {
  it('构造的 EACCES 错误被识别（Node spawn 对 740 的归一结果）', () => {
    const error = Object.assign(new Error('spawn C:\\x\\setup.exe EACCES'), { code: 'EACCES' });
    expect(isElevationRequiredError(error)).toBe(true);
  });

  it('只有消息里的 EACCES 也算（部分路径不挂 code）', () => {
    expect(isElevationRequiredError(new Error('spawn x.exe EACCES'))).toBe(true);
    expect(isElevationRequiredError('EPERM: operation not permitted')).toBe(true);
  });

  it('ENOENT / EBUSY 不当作权限问题（提权重试没有意义）', () => {
    expect(
      isElevationRequiredError(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
    ).toBe(false);
    expect(
      isElevationRequiredError(Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY' }))
    ).toBe(false);
  });

  it('空值/普通错误安全返回 false', () => {
    expect(isElevationRequiredError(undefined)).toBe(false);
    expect(isElevationRequiredError(null)).toBe(false);
    expect(isElevationRequiredError(new Error('unknown'))).toBe(false);
  });
});

describe('buildElevatedLaunchScript', () => {
  const exe = 'C:\\Users\\YoLen-Ly\\AppData\\Roaming\\yolen\\updates\\YoLen-1.9.6-setup.exe';
  const args = buildSilentInstallArgs('D:\\YoLen');
  /** 与 -EncodedCommand 的契约一致：base64 → UTF-16LE 脚本文本 */
  const decode = (encoded: string): string => Buffer.from(encoded, 'base64').toString('utf16le');

  it('返回 base64(UTF-16LE) 而不是明文脚本（-EncodedCommand 只认 base64）', () => {
    const encoded = buildElevatedLaunchScript(exe, args);
    // 明文直传会让 PowerShell 解码失败，提权链路一次都走不通
    expect(encoded).not.toContain('Start-Process');
    expect(encoded).not.toContain('\n');
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(decode(encoded)).toContain('Start-Process -FilePath');
  });

  it('走 ShellExecute 的 runas 谓词（这是唯一能弹 UAC 的启动方式）', () => {
    const script = decode(buildElevatedLaunchScript(exe, args));
    expect(script).toContain('-Verb RunAs');
    expect(script).toContain('Start-Process');
    // 不能退化成 -Wait：安装器 --force-run 拉起新版后自身不退出，-Wait 会把应用卡死
    expect(script).not.toContain('-Wait');
  });

  it('安装器路径按单引号字面量包裹，路径含空格也安全', () => {
    const script = decode(buildElevatedLaunchScript(exe, args));
    expect(script).toContain(`-FilePath '${exe}'`);
    const spaced = decode(buildElevatedLaunchScript('C:\\Program Files\\YoLen\\a b.exe', args));
    expect(spaced).toContain("-FilePath 'C:\\Program Files\\YoLen\\a b.exe'");
  });

  it('/D= 在脚本里不得被引号包裹（NSIS GetDParameter 会把尾部引号吃进目录）', () => {
    const script = decode(buildElevatedLaunchScript(exe, args));
    // 参数整体作为一个字符串透传：不经过 PS 数组元素级的自动加引号
    expect(script).toContain("-ArgumentList '/S --force-run --updated /D=D:\\YoLen'");
    expect(script).not.toContain('-ArgumentList @(');
    expect(script).not.toContain('"/D=');
    expect(script).not.toContain('"/D=D:\\YoLen"');
  });

  it('含空格的安装目录同样不加引号（否则装到 Program Files\\YoLen"）', () => {
    const out = decode(
      buildElevatedLaunchScript(exe, buildSilentInstallArgs('C:\\Program Files\\YoLen'))
    );
    expect(out).toContain("-ArgumentList '/S --force-run --updated /D=C:\\Program Files\\YoLen'");
    expect(out).not.toContain('"');
  });

  it('四个静默安装参数全部传到位，顺序不变', () => {
    const script = decode(buildElevatedLaunchScript(exe, args));
    expect(script).toContain("'/S --force-run --updated /D=D:\\YoLen'");
  });

  it('路径里的单引号按 PowerShell 规则转义（不破坏字面量）', () => {
    const tricky = decode(buildElevatedLaunchScript("C:\\it's\\setup.exe", args));
    expect(tricky).toContain("-FilePath 'C:\\it''s\\setup.exe'");
  });

  it('成功与 UAC 取消都以单行标记回传，退出码同为可解析信号', () => {
    const script = decode(buildElevatedLaunchScript(exe, args));
    expect(script).toContain('-PassThru');
    expect(script).toContain("'OK|' + [string]$proc.Id");
    expect(script).toContain('[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(');
    expect(script).toContain("'ERR|' + [string]$_.Exception.HResult");
    expect(script).toContain('exit 1');
  });
});

describe('parseElevatedLaunchOutput', () => {
  /** 与脚本一致的协议：消息走 base64(UTF-8)，避开控制台代码页 */
  const errLine = (hresult: string, message: string): string =>
    `ERR|${hresult}|${Buffer.from(message, 'utf8').toString('base64')}`;

  it('OK 表示安装器已以管理员身份启动', () => {
    expect(parseElevatedLaunchOutput('OK')).toEqual({ ok: true });
    expect(parseElevatedLaunchOutput('  OK\r\n')).toEqual({ ok: true });
  });

  it('OK|<pid> 回传安装器进程号（覆盖窗口据此轮询安装结束）；非法 pid 仍算成功', () => {
    expect(parseElevatedLaunchOutput('OK|4321\r\n')).toEqual({ ok: true, pid: 4321 });
    expect(parseElevatedLaunchOutput('noise\nOK|77\n')).toEqual({ ok: true, pid: 77 });
    expect(parseElevatedLaunchOutput('OK|abc')).toEqual({ ok: true });
    expect(parseElevatedLaunchOutput('OK|0')).toEqual({ ok: true });
  });

  it('HResult 为 ERROR_CANCELLED(1223) 时标记为「用户取消授权」而不是环境失败', () => {
    const out = parseElevatedLaunchOutput(errLine('-2147023673', '操作已被用户取消。'));
    expect(out.ok).toBe(false);
    expect(out.cancelled).toBe(true);
    expect(out.error).toContain('取消管理员授权');
  });

  it('其它 HResult 保留 PowerShell 给出的原因，不误判成取消', () => {
    const out = parseElevatedLaunchOutput(errLine('-2146233079', '系统找不到指定的文件。'));
    expect(out.ok).toBe(false);
    expect(out.cancelled).toBeFalsy();
    expect(out.error).toBe('系统找不到指定的文件。');
  });

  it('中文消息经 base64 往返不乱码（控制台代码页是 GBK，直传会变乱码）', () => {
    const out = parseElevatedLaunchOutput(errLine('-1', '请求的操作需要提升'));
    expect(out.error).toBe('请求的操作需要提升');
    expect(out.error).not.toContain('\uFFFD');
  });

  it('非 base64 的裸消息（历史格式/非预期输出）原样保留，不吞掉信息', () => {
    const out = parseElevatedLaunchOutput('ERR|-1|Access is denied');
    expect(out.ok).toBe(false);
    expect(out.error).toBe('Access is denied');
  });

  it('空输出不能当成功（否则应用会先退出、安装器却没起来）', () => {
    const out = parseElevatedLaunchOutput('');
    expect(out.ok).toBe(false);
    expect(out.error).toContain('未返回结果');
  });

  it('混入无关输出时仍能定位标记行', () => {
    expect(parseElevatedLaunchOutput('warning: xxx\nOK\n')).toEqual({ ok: true });
    const out = parseElevatedLaunchOutput(`noise\n${errLine('-1', '拒绝访问')}\n`);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('拒绝访问');
  });
});
