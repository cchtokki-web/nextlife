'use client';

import { useId, useLayoutEffect, useMemo, useRef } from 'react';
import type { AuthLoadingUnsavedDraft, ReadOnlyUnsavedDraft } from './useScenarios';

/** emptyServerUnsavedDraft와 readOnlyUnsavedDraft는 구조가 동일하다.
 *  인증 격리본(kind union)은 scenarios 목록이거나 conflict의 단일 params+
 *  generation이며, JSON.stringify로 각 원 형식을 그대로 보존한다. */
export type UnsavedDraft = ReadOnlyUnsavedDraft | AuthLoadingUnsavedDraft;

export const UNSAVED_DRAFT_FILENAME = 'nextlife-unsaved-drafts.json';

/**
 * 빈 서버/읽기전용 메모리 초안의 사용자 명시 JSON 내보내기.
 * 훅이 계정·세션 에폭으로 게이트한 초안만 page에서 전달된다. 이 컴포넌트는
 * 클릭 시에만 Blob 다운로드를 시도하고, 초안을 폐기·서버 복원·덮어쓰지 않으며
 * localStorage/서버/console로 보내지 않는다. anchor.click이 예외 없이 반환해도
 * 브라우저 저장 성공을 확인할 수 없으므로 성공을 기록하지 않고, 같은 초안에
 * 대해 사용자가 나중에 명시 클릭하면 언제나 다시 시도할 수 있다. 동시 재진입만
 * 시도 중 플래그로 잠깐 막는다.
 */
export function UnsavedDraftExport({ drafts }: { drafts: readonly UnsavedDraft[] }) {
  const headingId = useId();
  // 이 렌더(커밋)의 소유자 토큰. drafts 정체성이 바뀌는 커밋마다 새 객체가 되므로
  // A→B→A로 돌아와도 이전 렌더의 핸들러는 최신 토큰과 달라져 무효가 된다.
  const renderOwner = useMemo(() => ({ drafts }), [drafts]);
  const latestOwnerRef = useRef<{ drafts: readonly UnsavedDraft[] } | null>(null);
  const inFlightRef = useRef(false);

  useLayoutEffect(() => {
    latestOwnerRef.current = renderOwner;
    return () => {
      if (latestOwnerRef.current === renderOwner) latestOwnerRef.current = null;
    };
  }, [renderOwner]);

  const handleDownload = () => {
    // 최신 커밋이 아닌 렌더의 핸들러(이전 props·다른 에폭·언마운트 후)면 무조건 무시한다.
    // 최신 ref를 따라가 최신 초안을 다운로드하지 않는다.
    if (latestOwnerRef.current !== renderOwner) return;
    // 동시 재진입만 잠깐 방지한다. 시도 이력은 남기지 않으므로 완료/실패 후 재시도가 가능하다.
    if (inFlightRef.current) return;
    const current = renderOwner.drafts;
    if (current.length === 0) return;
    const owner = current[0];
    if (current.some((d) => d.userId !== owner.userId || d.sessionEpoch !== owner.sessionEpoch)) return;
    inFlightRef.current = true;
    let url: string | null = null;
    try {
      const blob = new Blob([JSON.stringify(current, null, 2)], { type: 'application/json' });
      url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = UNSAVED_DRAFT_FILENAME;
      try {
        document.body.appendChild(anchor);
        anchor.click();
      } finally {
        anchor.remove();
      }
    } catch {
      // 실패·차단해도 초안은 유지하고 다시 시도할 수 있게 한다.
    } finally {
      inFlightRef.current = false;
      if (url) {
        try { URL.revokeObjectURL(url); } catch { /* 회수 실패는 재시도를 막지 않는다. */ }
      }
    }
  };

  if (drafts.length === 0) return null;
  return (
    <section
      role="region"
      aria-labelledby={headingId}
      style={{
        display: 'flex', flexDirection: 'column', gap: '0.75rem', maxWidth: '640px',
        padding: '1rem', border: '1px solid var(--warning, #f59e0b)', borderRadius: '12px',
        background: 'var(--card-bg)', color: 'var(--foreground, #f8fafc)', textAlign: 'left',
      }}
    >
      <h2 id={headingId} style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>
        저장되지 않은 초안 내보내기
      </h2>
      <p style={{ margin: 0, fontSize: '0.9rem', lineHeight: 1.6 }}>
        초안 {drafts.length}건이 이 탭의 메모리에만 보존되어 있습니다. 이 초안은 서버에 저장되지
        않았으며, 새로고침하거나 계정을 바꾸면 사라질 수 있습니다.
      </p>
      <p role="alert" style={{ margin: 0, fontSize: '0.9rem', lineHeight: 1.6, color: 'var(--danger, #ef4444)' }}>
        다운로드되는 파일은 암호화되지 않은 평문 JSON이며 민감한 금융정보를 포함할 수 있습니다.
        다운로드 성공을 보장하지 않으며, 실패하면 초안은 유지되므로 다시 시도할 수 있습니다.
        다운로드해도 초안을 폐기하지 않으며, 서버에 복원하거나 덮어쓰지 않습니다. 필요한 경우에만
        직접 다운로드해 주세요. 이 파일은 초안을 감싼 JSON 래퍼이며, 다운로드한 파일이 자동으로
        복원되지 않으며, 기존 가져오기로 직접 다시 가져올 수 있다고 보장하지 않습니다.
      </p>
      <button
        type="button"
        onClick={handleDownload}
        style={{
          padding: '0.6rem 1.25rem', backgroundColor: 'var(--primary, #3b82f6)', color: '#fff',
          border: 'none', borderRadius: '12px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer',
        }}
      >
        초안 JSON 파일 다운로드
      </button>
    </section>
  );
}
