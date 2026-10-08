import { useEffect, useState } from 'react';
import type { ApiCookie } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { EmptyState } from '@/components/ui/EmptyState';
import { TrashIcon } from '@/components/icons';
import { showToast } from '@/utils/toast';

interface Props {
  open: boolean;
  onClose: () => void;
}

/** 过期时间展示：无 = 会话 cookie */
function formatExpires(expires?: number): string {
  return expires ? new Date(expires).toLocaleString() : '会话';
}

/**
 * Cookie jar 管理弹窗（主进程按域维护，发送请求时自动回填）。
 * 值由主进程脱敏后返回（只留前 4 位 + ***），此处不回显明文。
 * cookies 为 null 表示加载中（避免在 effect 内同步 setState）。
 */
export function CookieJarModal({ open, onClose }: Props) {
  const [cookies, setCookies] = useState<ApiCookie[] | null>(null);

  // 打开时拉取列表（异步回调内 setState，符合 set-state-in-effect 规则；alive 守卫防卸载后回写）
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      try {
        const res = await window.yolen.listApiCookies();
        if (!alive) return;
        if (res.ok) {
          setCookies(res.cookies);
        } else {
          setCookies([]);
          showToast(res.error ?? '读取 Cookie 失败', 'error');
        }
      } catch (err) {
        if (!alive) return;
        setCookies([]);
        showToast(`读取 Cookie 失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    })();
    return () => {
      alive = false;
    };
  }, [open]);

  const clearAll = async () => {
    try {
      const res = await window.yolen.clearApiCookies();
      if (res.ok) {
        setCookies([]);
        showToast('已清空全部 Cookie');
      } else showToast(res.error ?? '清空失败', 'error');
    } catch (err) {
      showToast(`清空失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const clearDomain = async (domain: string) => {
    try {
      const res = await window.yolen.clearApiCookies(domain);
      if (res.ok) {
        setCookies((prev) => (prev ? prev.filter((c) => c.domain !== domain) : prev));
        showToast(`已清空 ${domain} 的 Cookie`);
      } else showToast(res.error ?? '清空失败', 'error');
    } catch (err) {
      showToast(`清空失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const list = cookies ?? [];

  return (
    <Modal open={open} title="Cookie jar" width={720} onClose={onClose}>
      <div className="cookie-jar">
        <div className="cookie-jar-toolbar">
          <span className="cookie-jar-count">
            {cookies === null ? '读取中…' : `共 ${list.length} 条`}
          </span>
          <button
            className="btn-tool"
            disabled={list.length === 0}
            onClick={() => void clearAll()}
          >
            清空全部
          </button>
        </div>

        {cookies !== null && list.length === 0 && (
          <EmptyState
            variant="hint"
            title="暂无 Cookie。请求收到 Set-Cookie 后会自动记录，并在后续同域请求中回填。"
          />
        )}

        {list.length > 0 && (
          <div className="cookie-list">
            <div className="cookie-row cookie-row-head">
              <span>域名</span>
              <span>路径</span>
              <span>名称</span>
              <span>值</span>
              <span>过期</span>
              <span />
            </div>
            {list.map((c) => (
              <div className="cookie-row" key={`${c.domain}${c.path}${c.name}`}>
                <span className="cookie-domain" title={c.domain}>
                  {c.domain}
                  {c.secure && <span className="cookie-tag">Secure</span>}
                  {c.httpOnly && <span className="cookie-tag">HttpOnly</span>}
                </span>
                <span className="cookie-path" title={c.path}>
                  {c.path}
                </span>
                <span className="cookie-name">{c.name}</span>
                <span className="cookie-value" title="值已脱敏">
                  {c.value}
                </span>
                <span className="cookie-expires">{formatExpires(c.expires)}</span>
                <button
                  className="btn-icon danger"
                  title={`清空 ${c.domain} 的 Cookie`}
                  onClick={() => void clearDomain(c.domain)}
                >
                  <TrashIcon size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
