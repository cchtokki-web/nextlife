'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ConflictDraft } from './useScenarios';

/**
 * 409 충돌로 서버에 저장되지 않은 입력의 탭 메모리 전용 초안 복구 UI.
 *
 * 초안은 훅의 conflictDraft가 현재 계정·세션 에폭과 일치할 때만 렌더링된다.
 * 이 컴포넌트는 그 값을 localStorage/서버/콘솔로 보내지 않고, 사용자가 명시적으로
 * 누른 경우에만 JSON 파일 생성을 시도하거나 폐기 확인을 거친 뒤 콜백을 호출한다.
 * 다운로드 후에도 초안은 폐기하지 않는다.
 */
export function ConflictDraftRecovery({
  conflictDraft,
  hasUnsavedEdits = false,
  hasInFlightSave = false,
  onDiscardConfirmed,
}: {
  conflictDraft: ConflictDraft | null;
  hasUnsavedEdits?: boolean;
  hasInFlightSave?: boolean;
  onDiscardConfirmed: (confirmed: true, confirmedDraft: ConflictDraft) => void;
}) {
  const mountedRef = useRef(false);
  const latestDraftRef = useRef<ConflictDraft | null>(null);
  // 커밋된 초안만 기록한다. 렌더 중에는 ref를 읽거나 쓰지 않는다(react-hooks/refs).
  // useLayoutEffect는 커밋 직후 페인트 전에 동기 실행되므로, confirm() 실행 중
  // 동기적으로 커밋된 교체도 확인 직후 대조에서 보인다. cleanup은 다음 커밋과
  // 언마운트 전에 ref를 무효화해 StrictMode 이중 마운트·낡은 핸들러도 막는다.
  useLayoutEffect(() => {
    mountedRef.current = true;
    latestDraftRef.current = conflictDraft;
    return () => {
      mountedRef.current = false;
      latestDraftRef.current = null;
    };
  }, [conflictDraft]);
  const downloadedParamsRef = useRef<object | null>(null);
  const discardingParamsRef = useRef<object | null>(null);
  // 다운로드 완료는 초안(params 참조)별로만 유효하다. 다른 초안으로 교체되면 다시 활성화한다.
  const [downloadedFor, setDownloadedFor] = useState<object | null>(null);
  const downloaded = conflictDraft !== null && downloadedFor === conflictDraft.params;

  const isCurrentDraft = (draft: ConflictDraft): boolean => {
    const latest = latestDraftRef.current;
    return mountedRef.current && latest !== null
      && latest.params === draft.params && latest.userId === draft.userId
      && latest.sessionEpoch === draft.sessionEpoch;
  };

  const handleDownload = () => {
    const draft = latestDraftRef.current;
    if (!draft || !isCurrentDraft(draft)) return;
    if (downloadedParamsRef.current === draft.params) return;
    let url: string | null = null;
    try {
      const blob = new Blob([JSON.stringify(draft.params, null, 2)], { type: 'application/json' });
      url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'nextlife-conflict-draft.json';
      try {
        document.body.appendChild(anchor);
        anchor.click();
      } finally {
        anchor.remove();
      }
      downloadedParamsRef.current = draft.params;
      setDownloadedFor(draft.params);
    } catch {
      // 생성에 실패하면 초안은 유지하고 다시 시도할 수 있게 한다. 성공을 보장하지 않는다.
    } finally {
      // 성공·실패와 무관하게 Object URL을 회수한다. 실패 시에는 위 catch 덕분에
      // downloaded 표시가 없어 버튼이 활성화된 채 재시도할 수 있다.
      if (url) {
        try { URL.revokeObjectURL(url); } catch { /* 회수 실패는 다운로드 성공을 무효화하지 않는다. */ }
      }
    }
  };

  const handleDiscard = () => {
    if (hasUnsavedEdits || hasInFlightSave) return;
    const draft = latestDraftRef.current;
    if (!draft || !isCurrentDraft(draft)) return;
    if (discardingParamsRef.current === draft.params) return;
    discardingParamsRef.current = draft.params;
    // 취소하면 초안과 로드 모두 하지 않으므로, 다시 시도할 수 있게 잠금을 풀고 끝낸다.
    if (!window.confirm('보관된 초안을 폐기하고 서버에서 다시 불러오시겠습니까? 폐기한 초안은 복원할 수 없습니다.')) {
      discardingParamsRef.current = null;
      return;
    }
    // confirm() 실행 중 예약된 교체 렌더가 아직 커밋되지 않았을 수 있다(외부 act
    // 배치 등). 커밋된 값만 보는 useLayoutEffect 기록이 대조에 반영되도록
    // 예약 렌더를 동기 flush한 뒤에 확인했던 초안과 다시 대조한다.
    flushSync(() => {});
    if (!isCurrentDraft(draft)) return;
    onDiscardConfirmed(true, draft);
  };

  if (!conflictDraft) return null;

  return (
    <section
      role="region"
      aria-labelledby="conflict-draft-heading"
      style={{
        display: 'flex', flexDirection: 'column', gap: '0.75rem',
        padding: '1rem', marginBottom: '1rem',
        border: '1px solid var(--warning, #f59e0b)', borderRadius: '12px',
        background: 'var(--card-bg)', color: 'var(--foreground, #f8fafc)',
      }}
    >
      <h2 id="conflict-draft-heading" style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>
        보관된 초안이 있습니다
      </h2>
      <p style={{ margin: 0, fontSize: '0.9rem', lineHeight: 1.6 }}>
        기본 시나리오가 이미 있어 입력이 서버에 저장되지 않았습니다. 이 초안은 이 탭의 메모리에만
        임시 보관되어 있으며, 새로고침하거나 계정을 바꾸면 사라질 수 있습니다. 초안 파일에는
        민감한 재무정보가 담길 수 있으므로, 필요한 경우에만 직접 다운로드해 주세요.
      </p>
      {hasUnsavedEdits && (
        <p role="alert" style={{ margin: 0, fontSize: '0.9rem', lineHeight: 1.6, color: 'var(--danger, #ef4444)' }}>
          아직 저장되지 않은 편집이 있습니다. 편집이 서버에 저장될 때까지 초안도 폐기하지 않고 다시 불러오지도 않습니다.
          편집을 유지한 채로 두고, 저장이 끝난 뒤에 다시 시도해 주세요.
        </p>
      )}
      {hasInFlightSave && (
        <p role="alert" style={{ margin: 0, fontSize: '0.9rem', lineHeight: 1.6, color: 'var(--danger, #ef4444)' }}>
          시나리오 저장이 아직 진행 중이거나 결과가 확인되지 않았습니다. 늦은 저장이 다시 불러온
          화면을 덮을 수 있으므로, 저장이 끝난 뒤에 다시 시도해 주세요.
        </p>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
        <button
          type="button"
          onClick={handleDownload}
          disabled={downloaded}
          style={{
            padding: '0.6rem 1.25rem', backgroundColor: 'var(--primary, #3b82f6)', color: '#fff',
            border: 'none', borderRadius: '12px', fontSize: '0.9rem', fontWeight: 600,
            cursor: downloaded ? 'not-allowed' : 'pointer', opacity: downloaded ? 0.6 : 1,
          }}
        >
          초안 JSON 파일 다운로드
        </button>
        <button
          type="button"
          onClick={handleDiscard}
          disabled={hasUnsavedEdits || hasInFlightSave}
          style={{
            padding: '0.6rem 1.25rem', backgroundColor: 'transparent',
            color: 'var(--danger, #ef4444)', border: '1px solid var(--danger, #ef4444)',
            borderRadius: '12px', fontSize: '0.9rem', fontWeight: 600,
            cursor: hasUnsavedEdits || hasInFlightSave ? 'not-allowed' : 'pointer', opacity: hasUnsavedEdits || hasInFlightSave ? 0.6 : 1,
          }}
        >
          초안 폐기하고 다시 불러오기
        </button>
      </div>
    </section>
  );
}
