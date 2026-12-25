import React from 'react';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initialParams } from '@/infrastructure/storage/localStore';
import type { ConflictDraft } from '@/web/features/Scenario/useScenarios';
import { ConflictDraftRecovery } from '@/web/features/Scenario/ConflictDraftRecovery';

const draft: ConflictDraft = {
  userId: 'user-a',
  params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 44 } },
  sessionEpoch: 1,
};

function setup(onDiscardConfirmed = vi.fn()) {
  const utils = render(
    <ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />,
  );
  return { ...utils, onDiscardConfirmed };
}

describe('ConflictDraftRecovery', () => {
  beforeEach(() => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:mock-draft'),
      revokeObjectURL: vi.fn(),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('초안이 없으면 아무것도 렌더링하지 않는다', () => {
    render(<ConflictDraftRecovery conflictDraft={null} onDiscardConfirmed={vi.fn()} />);
    expect(screen.queryByRole('region', { name: /보관된 초안/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /초안.*다운로드/ })).not.toBeInTheDocument();
  });

  test('서버 미저장·탭 메모리만·새로고침/계정 변경 시 소실·민감한 재무정보 안내를 정확히 표시한다', () => {
    setup();
    expect(screen.getByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    expect(screen.getByText(/서버에 저장되지 않았/)).toBeInTheDocument();
    expect(screen.getByText(/이 탭의 메모리에만/)).toBeInTheDocument();
    expect(screen.getByText(/새로고침하거나 계정을 바꾸면 사라질 수 있습니다/)).toBeInTheDocument();
    expect(screen.getByText(/민감한 재무정보/)).toBeInTheDocument();
    expect(screen.queryByText(/다운로드.*보장/)).not.toBeInTheDocument();
  });

  test('다운로드 클릭 시에만 params 그대로의 JSON 파일이 생성되고, 초안은 유지되며 부수효과가 없다', async () => {
    const user = userEvent.setup();
    const { onDiscardConfirmed } = setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const createObjectURL = vi.mocked(URL.createObjectURL);
    const anchors: HTMLAnchorElement[] = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchors.push(this);
    });

    expect(createObjectURL).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /초안.*다운로드/ }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0][0] as Blob;
    expect(blob.type).toContain('application/json');
    expect(JSON.parse(await blob.text())).toEqual(draft.params);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toMatch(/\.json$/);
    expect(anchors[0].href).toBe('blob:mock-draft');
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledWith('blob:mock-draft');
    // 초안 유지: 버튼과 안내가 그대로 있고, 폐기 콜백·fetch·localStorage·console 호출 없음
    expect(screen.getByRole('button', { name: /초안.*다운로드/ })).toBeInTheDocument();
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(consoleSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    clickSpy.mockRestore();
  });

  test('다운로드 버튼을 두 번 눌러도 파일은 한 번만 생성된다', async () => {
    const user = userEvent.setup();
    setup();
    const button = screen.getByRole('button', { name: /초안.*다운로드/ });
    await user.click(button);
    await user.click(button);
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(1);
  });

  test('폐기 확인을 취소하면 콜백을 호출하지 않고 초안을 유지한다 (GET 없음)', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { onDiscardConfirmed } = setup();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(vi.mocked(window.confirm)).toHaveBeenCalledTimes(1);
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /초안 폐기/ })).toBeInTheDocument();
  });

  test('폐기 확인을 명시적으로 승인하면 handleRetryLoadWithConfirmation(true) 경로만 한 번 호출한다', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    const { onDiscardConfirmed } = setup();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1);
    expect(onDiscardConfirmed).toHaveBeenCalledWith(true, draft);
  });

  test('초안이 null로 커밋된 뒤에는 다운로드·폐기 버튼이 사라져 낡은 초안에 접근할 수 없다', () => {
    const onDiscardConfirmed = vi.fn();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />);
    utils.rerender(<ConflictDraftRecovery conflictDraft={null} onDiscardConfirmed={onDiscardConfirmed} />);
    expect(screen.queryByRole('button', { name: /초안.*다운로드/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /초안 폐기/ })).not.toBeInTheDocument();
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
  });

  test('다른 초안으로 바뀌면 오래된 초안의 폐기 버튼으로 새 초안을 폐기하지 않는다', () => {
    const otherDraft: ConflictDraft = {
      userId: 'user-b',
      params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 55 } },
      sessionEpoch: 2,
    };
    vi.stubGlobal('confirm', vi.fn(() => true));
    const onDiscardConfirmed = vi.fn();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />);
    // 첫 렌더의 버튼 핸들러는 draft를 캡처한다. 계정 변경으로 새 초안이 렌더된 뒤
    // 같은 DOM 노드를 다시 눌러도 새 초안 기준으로만 동작해야 한다.
    utils.rerender(<ConflictDraftRecovery conflictDraft={otherDraft} onDiscardConfirmed={onDiscardConfirmed} />);
    fireEvent.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1);
    expect(onDiscardConfirmed).toHaveBeenCalledWith(true, otherDraft);
  });

  test('언마운트된 뒤 오래된 클릭 이벤트가 콜백을 호출하지 않는다', () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    const onDiscardConfirmed = vi.fn();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />);
    const button = screen.getByRole('button', { name: /초안 폐기/ });
    utils.unmount();
    act(() => { fireEvent.click(button); });
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
    expect(vi.mocked(window.confirm)).not.toHaveBeenCalled();
  });

  test('버튼은 키보드로 포커스할 수 있고 type=button이다', () => {
    setup();
    const download = screen.getByRole('button', { name: /초안.*다운로드/ });
    const discard = screen.getByRole('button', { name: /초안 폐기/ });
    expect(download).toHaveAttribute('type', 'button');
    expect(discard).toHaveAttribute('type', 'button');
    download.focus();
    expect(download).toHaveFocus();
  });

  test('StrictMode 이중 마운트 후에도 다운로드·폐기 버튼이 동작한다', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    const onDiscardConfirmed = vi.fn();
    const user = userEvent.setup();
    render(
      <React.StrictMode>
        <ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />
      </React.StrictMode>,
    );
    await user.click(screen.getByRole('button', { name: /초안.*다운로드/ }));
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(1);
    expect(document.body.querySelectorAll('a')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1);
    expect(onDiscardConfirmed).toHaveBeenCalledWith(true, draft);
  });

  test('초안 A를 다운로드한 뒤 같은 컴포넌트에서 초안 B로 교체되면 다운로드가 다시 활성화된다', async () => {
    const otherDraft: ConflictDraft = {
      userId: 'user-a',
      params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 55 } },
      sessionEpoch: 1,
    };
    const user = userEvent.setup();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={vi.fn()} />);
    const download = screen.getByRole('button', { name: /초안.*다운로드/ });
    await user.click(download);
    expect(download).toBeDisabled();
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(1);
    utils.rerender(<ConflictDraftRecovery conflictDraft={otherDraft} onDiscardConfirmed={vi.fn()} />);
    const downloadB = screen.getByRole('button', { name: /초안.*다운로드/ });
    expect(downloadB).not.toBeDisabled();
    await user.click(downloadB);
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(2);
    const blobB = vi.mocked(URL.createObjectURL).mock.calls[1][0] as Blob;
    expect(JSON.parse(await blobB.text())).toEqual(otherDraft.params);
    expect(downloadB).toBeDisabled();
  });

  test('승인 시 확인했던 초안 객체 자체를 콜백으로 전달한다', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    const { onDiscardConfirmed } = setup();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1);
    expect(onDiscardConfirmed).toHaveBeenCalledWith(true, draft);
  });

  test('confirm() 동기 실행 중 다른 초안으로 교체되면 콜백을 호출하지 않는다', () => {
    const otherDraft: ConflictDraft = {
      userId: 'user-a',
      params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 55 } },
      sessionEpoch: 1,
    };
    const onDiscardConfirmed = vi.fn();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />);
    vi.stubGlobal('confirm', vi.fn(() => {
      // 확인 대화가 열려 있는 동안(동기 재진입) 새 충돌 초안이 커밋된다.
      utils.rerender(<ConflictDraftRecovery conflictDraft={otherDraft} onDiscardConfirmed={onDiscardConfirmed} />);
      return true;
    }));
    fireEvent.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
  });

  test('confirm() 동기 실행 중 세션 전환으로 초안이 사라지면 콜백을 호출하지 않는다', () => {
    const onDiscardConfirmed = vi.fn();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />);
    vi.stubGlobal('confirm', vi.fn(() => {
      utils.rerender(<ConflictDraftRecovery conflictDraft={null} onDiscardConfirmed={onDiscardConfirmed} />);
      return true;
    }));
    fireEvent.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
  });

  test('confirm() 동기 실행 중 같은 params 참조의 새 래퍼로만 바뀌면 확인했던 초안을 전달한다', () => {
    const wrapped: ConflictDraft = { userId: draft.userId, params: draft.params, sessionEpoch: draft.sessionEpoch };
    const onDiscardConfirmed = vi.fn();
    const utils = render(<ConflictDraftRecovery conflictDraft={draft} onDiscardConfirmed={onDiscardConfirmed} />);
    vi.stubGlobal('confirm', vi.fn(() => {
      utils.rerender(<ConflictDraftRecovery conflictDraft={wrapped} onDiscardConfirmed={onDiscardConfirmed} />);
      return true;
    }));
    fireEvent.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(onDiscardConfirmed).toHaveBeenCalledTimes(1);
    expect(onDiscardConfirmed).toHaveBeenCalledWith(true, draft);
  });

  test('미저장 편집이 있으면 폐기 버튼을 비활성화하고 안내를 보여 콜백을 호출하지 않는다', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    const onDiscardConfirmed = vi.fn();
    render(<ConflictDraftRecovery conflictDraft={draft} hasUnsavedEdits onDiscardConfirmed={onDiscardConfirmed} />);
    expect(screen.getByText(/아직 저장되지 않은 편집이 있습니다/)).toBeInTheDocument();
    expect(screen.getByText(/초안도 폐기하지 않고 다시 불러오지도 않습니다/)).toBeInTheDocument();
    const discard = screen.getByRole('button', { name: /초안 폐기/ });
    expect(discard).toBeDisabled();
    await userEvent.setup().click(discard);
    expect(vi.mocked(window.confirm)).not.toHaveBeenCalled();
    expect(onDiscardConfirmed).not.toHaveBeenCalled();
    // 다운로드 경로는 여전히 쓸 수 있다.
    expect(screen.getByRole('button', { name: /초안.*다운로드/ })).not.toBeDisabled();
  });

  test('anchor.click이 예외를 던져도 anchor가 제거되고 버튼이 활성화된 채 재시도할 수 있다', async () => {
    const user = userEvent.setup();
    setup();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementationOnce(() => { throw new Error('click failed'); })
      .mockImplementation(() => {});
    const download = screen.getByRole('button', { name: /초안.*다운로드/ });
    await user.click(download);
    expect(document.body.querySelectorAll('a')).toHaveLength(0);
    expect(download).not.toBeDisabled();
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledWith('blob:mock-draft');
    await user.click(download);
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(2);
    expect(document.body.querySelectorAll('a')).toHaveLength(0);
    expect(download).toBeDisabled();
    clickSpy.mockRestore();
  });
});
