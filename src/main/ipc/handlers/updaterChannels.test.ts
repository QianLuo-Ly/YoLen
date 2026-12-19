import { describe, expect, it } from 'vitest';
import {
  ALLOWED_UPDATE_HOSTS,
  DEFAULT_RELEASE_PAGE,
  UPDATE_MANIFEST_SOURCES,
  assertTrustedUpdateUrl,
  isTrustedUpdateHost,
  resolveDownloadUrls
} from './updaterChannels';

const GITHUB_URL = 'https://github.com/QianLuo-Ly/YoLen/releases/download/v1.10.4/YoLen-1.10.4-setup.exe';
const GITEE_URL = 'https://gitee.com/YoLen_Ly/yolen/releases/download/v1.10.4/YoLen-1.10.4-setup.exe';

describe('更新通道来源', () => {
  it('清单主通道为 GitHub、备用为 Gitee（顺序固定）', () => {
    expect(UPDATE_MANIFEST_SOURCES.map((s) => s.name)).toEqual(['GitHub', 'Gitee']);
    expect(UPDATE_MANIFEST_SOURCES[0].url).toMatch(
      /^https:\/\/raw\.githubusercontent\.com\/QianLuo-Ly\/YoLen\/main\/version\.json$/
    );
    expect(UPDATE_MANIFEST_SOURCES[1].url).toMatch(
      /^https:\/\/gitee\.com\/YoLen_Ly\/yolen\/raw\/master\/version\.json$/
    );
  });

  it('默认发布页指向 GitHub 主仓 Releases', () => {
    expect(DEFAULT_RELEASE_PAGE).toBe('https://github.com/QianLuo-Ly/YoLen/releases');
  });
});

describe('受信下载域名', () => {
  it('允许 GitHub 主域、资源子域与 Gitee 备用域', () => {
    for (const host of [
      'github.com',
      'raw.githubusercontent.com',
      'release-assets.githubusercontent.com',
      'objects.githubusercontent.com',
      'gitee.com'
    ]) {
      expect(isTrustedUpdateHost(host), host).toBe(true);
    }
  });

  it('拒绝近似域 / 冒牌后缀（必须完整匹配或点号分隔的子域）', () => {
    for (const host of [
      'evilgithub.com',
      'github.com.evil.com',
      'evil.githubusercontent.com.cn',
      'gitee.com.evil.com',
      'notgitee.com'
    ]) {
      expect(isTrustedUpdateHost(host), host).toBe(false);
    }
  });

  it('assertTrustedUpdateUrl：只接受 HTTPS + 受信主机', () => {
    expect(assertTrustedUpdateUrl(GITHUB_URL)).toBe(GITHUB_URL);
    expect(assertTrustedUpdateUrl(GITEE_URL)).toBe(GITEE_URL);
    expect(() => assertTrustedUpdateUrl(GITHUB_URL.replace('https:', 'http:'))).toThrow(/HTTPS/);
    expect(() => assertTrustedUpdateUrl('https://evil.example.com/a.exe')).toThrow(/受信域名/);
    expect(() => assertTrustedUpdateUrl('not a url')).toThrow(/不合法/);
  });

  it('白名单与文档保持一致（github.com / githubusercontent.com / gitee.com）', () => {
    expect(ALLOWED_UPDATE_HOSTS).toEqual(['github.com', 'githubusercontent.com', 'gitee.com']);
  });
});

describe('resolveDownloadUrls（主 GitHub → 备用 Gitee）', () => {
  it('同时存在时 GitHub 在前、Gitee 在后', () => {
    expect(resolveDownloadUrls({ githubUrl: GITHUB_URL, url: GITEE_URL })).toEqual([
      GITHUB_URL,
      GITEE_URL
    ]);
  });

  it('只有旧字段 url（1.10.3 之前清单）时退回单地址', () => {
    expect(resolveDownloadUrls({ url: GITEE_URL })).toEqual([GITEE_URL]);
  });

  it('githubUrl 为空 / 非字符串 / 与 url 重复时跳过', () => {
    expect(resolveDownloadUrls({ githubUrl: '  ', url: GITEE_URL })).toEqual([GITEE_URL]);
    expect(resolveDownloadUrls({ githubUrl: 123, url: GITEE_URL })).toEqual([GITEE_URL]);
    expect(resolveDownloadUrls({ githubUrl: GITEE_URL, url: GITEE_URL })).toEqual([GITEE_URL]);
  });

  it('主通道地址不受信时跳过，仍可回退备用通道', () => {
    expect(
      resolveDownloadUrls({ githubUrl: 'https://evil.example.com/a.exe', url: GITEE_URL })
    ).toEqual([GITEE_URL]);
  });

  it('全部地址非法 / 缺失时抛错（优先给出拒绝原因）', () => {
    expect(() => resolveDownloadUrls({})).toThrow(/缺少下载地址/);
    expect(() =>
      resolveDownloadUrls({ githubUrl: 'http://github.com/a.exe', url: 'https://evil.com/a.exe' })
    ).toThrow(/HTTPS/);
  });
});
