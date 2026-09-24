import { useState } from 'react';
import type { ApiRequestItem } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { ModalActions } from '@/components/ui/ModalActions';
import { CopyIcon } from '@/components/icons';
import { showToast } from '@/utils/toast';
import { genFetch, genPython } from '../../utils/genCode';

interface Props {
  request: ApiRequestItem;
  onClose: () => void;
}

type Lang = 'js' | 'python';

const TABS: { key: Lang; label: string }[] = [
  { key: 'js', label: 'JavaScript' },
  { key: 'python', label: 'Python' }
];

/** 生成代码弹窗：fetch / Python 片段，一键复制（curl 用工具行的「复制为 curl」） */
export function CodeGenModal({ request, onClose }: Props) {
  const [lang, setLang] = useState<Lang>('js');

  const code = lang === 'js' ? genFetch(request) : genPython(request);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      showToast('代码已复制');
    } catch {
      showToast('复制失败', 'error');
    }
  };

  return (
    <Modal open title="生成代码" width={560} onClose={onClose}>
      <div className="request-tabs codegen-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`request-tab${lang === t.key ? ' active' : ''}`}
            onClick={() => setLang(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <pre className="codegen-code">{code}</pre>
      <ModalActions
        onCancel={onClose}
        cancelLabel="关闭"
        onConfirm={copy}
        confirmLabel={
          <>
            <CopyIcon size={13} /> 复制
          </>
        }
      />
    </Modal>
  );
}
