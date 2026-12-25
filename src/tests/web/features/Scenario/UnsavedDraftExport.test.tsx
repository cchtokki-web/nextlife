import React from 'react';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initialParams } from '@/infrastructure/storage/localStore';
import type { AuthLoadingUnsavedDraft, ReadOnlyUnsavedDraft } from '@/web/features/Scenario/useScenarios';
import { UnsavedDraftExport } from '@/web/features/Scenario/UnsavedDraftExport';

function scenario(id: string, age: number) {
  return {
    id, name: `시나리오-${id}`, isDefault: id === 's1',
    data: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: age } },
    analyzedAt: null, analyzedParamsHash: `hash-${id}`,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  };
}
const draftA: ReadOnlyUnsavedDraft = { scenarios: [scenario('s1', 44)], userId: 'user-a', sessionEpoch: 1 };
const draftB: ReadOnlyUnsavedDraft = { scenarios: [scenario('s2', 55), scenario('s3', 60)], userId: 'user-a', sessionEpoch: 1 };

/** 렌더에 실제로 연결된 onClick 콜백을 React props에서 캡처한다. */
function captureOnClick(el: HTMLElement): () => void {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  if (!key) throw new Error('react props key not found');
  const props = (el as unknown as Record<string, { onClick?: unknown }>)[key];
  if (typeof props?.onClick !== 'function') throw new Error('onClick not a function');
  return props.onClick as () => void;
}

beforeEach(() => {
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:mock-draft'), revokeObjectURL: vi.fn() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('UnsavedDraftExport', () => {
  test('JSON 래퍼가 자동 복원이나 기존 importer 직접 재가져오기를 보장하지 않는다고 안내한다', () => {
    render(<UnsavedDraftExport drafts={[draftA]} />);
    expect(screen.getByText(/자동으로 복원되지 않/)).toBeInTheDocument();
    expect(screen.getByText(/기존.*가져오기.*직접.*보장하지 않|직접 다시 가져올 수 있다고 보장하지 않/)).toBeInTheDocument();
  });

  test('conflict 격리본은 params·generation·kind 원 형식을 그대로 내보낸다', async () => {
    const conflict: AuthLoadingUnsavedDraft = { kind: 'conflict', params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 77 } }, userId: 'user-a', sessionEpoch: 1, generation: 7 };
    render(<UnsavedDraftExport drafts={[conflict]} />);
    expect(screen.queryByText('77')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([conflict]);
  });

  test('여러 kind의 격리본은 각 원 형식을 잃지 않고 한 파일에 보존된다', async () => {
    const drafts: AuthLoadingUnsavedDraft[] = [
      { kind: 'dirty', scenarios: [scenario('s1', 44)], userId: 'user-a', sessionEpoch: 1 },
      { kind: 'emptyServer', scenarios: [scenario('s2', 55)], userId: 'user-a', sessionEpoch: 1 },
      { kind: 'readOnly', scenarios: [scenario('s3', 60)], userId: 'user-a', sessionEpoch: 1 },
      { kind: 'conflict', params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 77 } }, userId: 'user-a', sessionEpoch: 1, generation: 3 },
    ];
    render(<UnsavedDraftExport drafts={drafts} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual(drafts);
  });

  test('직렬화 실패 시 다운로드 없이 원본 ref를 그대로 두고 재시도할 수 있다', async () => {
    const bad: AuthLoadingUnsavedDraft = { kind: 'conflict', params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 79 } }, userId: 'user-a', sessionEpoch: 1, generation: 5 };
    const paramsRef = bad.params as unknown as Record<string, unknown>;
    paramsRef.self = paramsRef; // JSON.stringify 순환 참조 실패
    const utils = render(<UnsavedDraftExport drafts={[bad]} />);
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    await userEvent.setup().click(btn);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(btn).not.toBeDisabled();
    // 원본 객체·참조·순환 구조가 변경되지 않았다.
    expect(bad.params).toBe(paramsRef);
    expect(paramsRef.self).toBe(paramsRef);
    expect(bad.kind).toBe('conflict'); expect(bad.generation).toBe(5);
    const clean: AuthLoadingUnsavedDraft = { kind: 'conflict', params: { ...initialParams, userProfile: { ...initialParams.userProfile, currentAge: 79 } }, userId: 'user-a', sessionEpoch: 1, generation: 5 };
    utils.rerender(<UnsavedDraftExport drafts={[clean]} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([clean]);
  });

  test('빈 초안은 아무것도 렌더링하지 않는다', () => {
    render(<UnsavedDraftExport drafts={[]} />);
    expect(screen.queryByRole('region', { name: /저장되지 않은 초안/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /초안 JSON/ })).not.toBeInTheDocument();
  });

  test('초안 개수만 표시하고 이름·값·id를 화면에 과다 노출하지 않으며 위험 안내를 보인다', () => {
    render(<UnsavedDraftExport drafts={[draftA, draftB]} />);
    expect(screen.getByText(/초안 2건/)).toBeInTheDocument();
    expect(screen.queryByText(/시나리오-s1/)).not.toBeInTheDocument();
    expect(screen.queryByText(/hash-s1/)).not.toBeInTheDocument();
    expect(screen.getByText(/평문/)).toBeInTheDocument();
    expect(screen.getByText(/민감한 금융정보/)).toBeInTheDocument();
    expect(screen.getByText(/다운로드.*보장하지 않/)).toBeInTheDocument();
    expect(screen.getByText(/초안을 폐기하지 않/)).toBeInTheDocument();
    expect(screen.getByText(/다시 시도/)).toBeInTheDocument();
    expect(screen.getByText(/서버에 복원하거나 덮어쓰지 않/)).toBeInTheDocument();
  });

  test('명시 클릭 시에만 전체 초안의 정확한 값/id/버전을 고정 파일명으로 JSON 다운로드하고 초안을 유지한다', async () => {
    const user = userEvent.setup();
    render(<UnsavedDraftExport drafts={[draftA, draftB]} />);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const anchors: HTMLAnchorElement[] = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { anchors.push(this); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(blob.type).toContain('application/json');
    expect(JSON.parse(await blob.text())).toEqual([draftA, draftB]);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toBe('nextlife-unsaved-drafts.json');
    expect(anchors[0].href).toBe('blob:mock-draft');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-draft');
    expect(document.body.querySelectorAll('a')).toHaveLength(0);
    expect(screen.getByRole('button', { name: /초안 JSON.*다운로드/ })).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(consoleSpy).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    clickSpy.mockRestore();
  });

  test('anchor.click이 예외 없이 반환해도 성공을 단정하지 않고 나중 명시 클릭으로 다시 시도할 수 있다', async () => {
    const user = userEvent.setup();
    render(<UnsavedDraftExport drafts={[draftA]} />);
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    await user.click(btn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(btn).not.toBeDisabled();
    await user.click(btn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    expect(btn).not.toBeDisabled();
  });

  test('동시 재진입은 잠깐만 막고 완료 후에는 다시 시도할 수 있다', async () => {
    render(<UnsavedDraftExport drafts={[draftA]} />);
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    const handler = captureOnClick(btn);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      // anchor.click 중 재진입: 이 시점에는 이번 시도만 차단돼야 한다.
      handler();
    });
    act(() => { handler(); });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
    await userEvent.setup().click(btn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  });

  test('anchor.click 실패 시 anchor 제거·URL 회수 후 활성화된 채 재시도할 수 있다', async () => {
    const user = userEvent.setup();
    render(<UnsavedDraftExport drafts={[draftA]} />);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementationOnce(() => { throw new Error('click failed'); })
      .mockImplementation(() => {});
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    await user.click(btn);
    expect(document.body.querySelectorAll('a')).toHaveLength(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-draft');
    expect(btn).not.toBeDisabled();
    await user.click(btn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    clickSpy.mockRestore();
  });

  test('createObjectURL 실패(차단 모사) 후에도 활성화된 채 재시도할 수 있다', async () => {
    const user = userEvent.setup();
    render(<UnsavedDraftExport drafts={[draftA]} />);
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    (URL.createObjectURL as ReturnType<typeof vi.fn>).mockImplementationOnce(() => { throw new Error('blocked'); });
    await user.click(btn);
    expect(btn).not.toBeDisabled();
    await user.click(btn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  });

  test('여러 초안 배열 조합이 달라져도 전체 버전이 모두 JSON에 포함되고 중복 시도 후 다시 클릭 가능', async () => {
    const user = userEvent.setup();
    const utils = render(<UnsavedDraftExport drafts={[draftA, draftB]} />);
    const click = async () => { await user.click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ })); };
    await click();
    let blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([draftA, draftB]);
    await click(); // 중복 시도도 새 시도
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    utils.rerender(<UnsavedDraftExport drafts={[draftB, draftA]} />);
    await click();
    blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[2][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([draftB, draftA]);
    utils.rerender(<UnsavedDraftExport drafts={[draftB]} />);
    await click();
    blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[3][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([draftB]);
  });

  test('A 렌더의 보관한 실제 핸들러를 B 커밋 후 호출하면 B를 다운로드하지 않는다', () => {
    const utils = render(<UnsavedDraftExport drafts={[draftA]} />);
    const staleHandler = captureOnClick(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    utils.rerender(<UnsavedDraftExport drafts={[draftB]} />);
    act(() => { staleHandler(); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    // 현재(최신) 버튼은 B를 정상 다운로드한다.
    fireEvent.click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  test('A→B→A 다른 epoch 커밋 후 보관한 A 핸들러는 다운로드하지 않는다', () => {
    const draftA2: ReadOnlyUnsavedDraft = { ...draftA, sessionEpoch: 2 };
    const utils = render(<UnsavedDraftExport drafts={[draftA]} />);
    const staleHandler = captureOnClick(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    utils.rerender(<UnsavedDraftExport drafts={[draftB]} />);
    utils.rerender(<UnsavedDraftExport drafts={[draftA2]} />);
    act(() => { staleHandler(); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0][0] as Blob;
    return blob.text().then((t) => expect(JSON.parse(t)).toEqual([draftA2]));
  });

  test('A→B→A(같은 배열 반환) 후 보관한 핸들러는 새 커밋이 아니므로 다운로드하지 않는다', () => {
    const arrA: readonly ReadOnlyUnsavedDraft[] = [draftA];
    const utils = render(<UnsavedDraftExport drafts={arrA} />);
    const staleHandler = captureOnClick(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    utils.rerender(<UnsavedDraftExport drafts={[draftB]} />);
    utils.rerender(<UnsavedDraftExport drafts={arrA} />);
    act(() => { staleHandler(); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('같은 배치의 연속 커밋 후 보관한 핸들러는 다운로드하지 않고 현재 버튼은 동작한다', () => {
    const utils = render(<UnsavedDraftExport drafts={[draftA]} />);
    const staleHandler = captureOnClick(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    act(() => {
      utils.rerender(<UnsavedDraftExport drafts={[draftB]} />);
      utils.rerender(<UnsavedDraftExport drafts={[draftA, draftB]} />);
    });
    act(() => { staleHandler(); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  test('언마운트 후 보관한 실제 핸들러로 다운로드하지 않는다', () => {
    const utils = render(<UnsavedDraftExport drafts={[draftA]} />);
    const handler = captureOnClick(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    utils.unmount();
    act(() => { handler(); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('언마운트 후 오래된 버튼 이벤트로 다운로드하지 않는다', () => {
    const utils = render(<UnsavedDraftExport drafts={[draftA]} />);
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    utils.unmount();
    act(() => { fireEvent.click(btn); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('StrictMode 이중 마운트 후에도 동작하고 키보드로 포커스 가능하다', async () => {
    render(<React.StrictMode><UnsavedDraftExport drafts={[draftA]} /></React.StrictMode>);
    const btn = screen.getByRole('button', { name: /초안 JSON.*다운로드/ });
    expect(btn).toHaveAttribute('type', 'button');
    btn.focus(); expect(btn).toHaveFocus();
    await userEvent.setup().click(btn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  test('StrictMode 마운트 후 unmount하면 보관한 핸들러로 다운로드하지 않는다', () => {
    const utils = render(<React.StrictMode><UnsavedDraftExport drafts={[draftA]} /></React.StrictMode>);
    const handler = captureOnClick(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    utils.unmount();
    act(() => { handler(); });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('서로 다른 계정·에폭이 섞인 입력은 다운로드하지 않는다', async () => {
    const foreign = { ...draftB, userId: 'user-b', sessionEpoch: 9 };
    render(<UnsavedDraftExport drafts={[draftA, foreign]} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /초안 JSON.*다운로드/ }));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('두 인스턴스를 함께 렌더해도 heading id가 중복되지 않는다', () => {
    render(<>
      <UnsavedDraftExport drafts={[draftA]} />
      <UnsavedDraftExport drafts={[draftB]} />
    </>);
    const regions = screen.getAllByRole('region', { name: /저장되지 않은 초안/ });
    expect(regions).toHaveLength(2);
    const ids = regions.map((r) => r.getAttribute('aria-labelledby'));
    expect(new Set(ids).size).toBe(2);
    expect(ids.every(Boolean)).toBe(true);
    expect(document.querySelectorAll(`#${ids[0]}`)).toHaveLength(1);
  });
});
