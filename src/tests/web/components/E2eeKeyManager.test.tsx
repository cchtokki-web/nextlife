import { describe, test, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { E2eeKeyManager } from '@/web/components/E2eeKeyManager';
import type { RestoreKeyResult } from '@/web/features/Scenario/useScenarios';

// handleRestoreKey 목: 반환 타입을 RestoreKeyResult로 고정해 mockResolvedValue로
// 결과를 바꿀 때도 타입이 깨지지 않게 한다.
// 계약 변경: 예전 Promise<boolean>은 '키가 맞지만 pending/상태 불명이라 표시·저장을 막은'
// verified-blocked를 '키가 틀렸다'(invalid)와 구분하지 못했다. 그래서 결과를
// 'restored' | 'verified-blocked' | 'invalid' | 'unverifiable' | 'error'로 나눴고,
// 실패 횟수·잠금은 invalid에서만 증가한다. 그 외 결과는 각자 안내 문구를 띄울 뿐이다.
const restoreMock = (result: RestoreKeyResult) =>
  vi.fn<(key: string) => Promise<RestoreKeyResult>>(async () => result);

// 6자리를 한 번에 붙여 넣으면 컴포넌트가 나머지 칸을 채우고 곧바로 복구를 시도한다.
async function enterKey(key: string) {
  const first = screen.getByLabelText('보안키 1번째 자리');
  await act(async () => {
    fireEvent.change(first, { target: { value: key } });
  });
}

async function failTimes(count: number) {
  for (let i = 0; i < count; i++) {
    await enterKey('WRONG1');
  }
}

const resetButton = () => screen.getByRole('button', { name: '모든 데이터 초기화 및 새 보안키 발급' });

function renderRestore(overrides: Partial<React.ComponentProps<typeof E2eeKeyManager>> = {}) {
  const handleRestoreKey = restoreMock('invalid');
  const onResetScenarios = vi.fn(async () => {});
  const utils = render(
    <E2eeKeyManager
      needsKeyRestore
      handleRestoreKey={handleRestoreKey}
      onResetScenarios={onResetScenarios}
      {...overrides}
    />
  );
  return { ...utils, handleRestoreKey, onResetScenarios };
}

describe('E2eeKeyManager — 복구 실패와 탈출구', () => {
  test('초기화 중단을 알리고 복구는 계속 사용할 수 있다', async () => {
    const handleRestoreKey = restoreMock('restored');
    const { onResetScenarios } = renderRestore({ handleRestoreKey, restoreUnverifiable: true });
    expect(screen.getByText(/시나리오 초기화 및 새 보안키 발급은.*일시적으로 이용할 수 없습니다/)).toBeInTheDocument();
    expect(resetButton()).toBeDisabled();
    fireEvent.click(resetButton());
    expect(onResetScenarios).not.toHaveBeenCalled();
    await enterKey('RIGHT1');
    expect(handleRestoreKey).toHaveBeenCalledWith('RIGHT1');
  });
  // 초기화는 실패 횟수와 관계없이 일시 중단된다.
  test('5회 실패하기 전에는 초기화 버튼이 비활성이다', async () => {
    renderRestore();
    expect(resetButton()).toBeDisabled();

    await failTimes(1);
    expect(resetButton()).toBeDisabled();

    await failTimes(1);
    expect(resetButton()).toBeDisabled();

    await failTimes(2);
    expect(resetButton()).toBeDisabled();

    await failTimes(1);
    expect(resetButton()).toBeDisabled();
  });

  // 예전에는 잠금이 걸릴 때 실패 카운터를 0으로 되돌렸다. 초기화 버튼이 같은 카운터를 읽는
  // 지금 그러면 3·4회에 열렸던 탈출구가 5회에 다시 닫힌다 — 가장 필요한 순간에 사라진다.
  test('잠금이 걸려도 초기화 버튼은 계속 활성이다', async () => {
    renderRestore();
    await failTimes(5);

    // 입력은 잠긴다.
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeDisabled();
    expect(screen.getByText(/초 후 다시 시도해 주세요/)).toBeInTheDocument();
    // 잠금 중에도 초기화는 중단된 상태다.
    expect(resetButton()).toBeDisabled();
  });

  test('올바른 키의 verified-blocked 확인은 실패로 세지 않고 안내를 보여준다', async () => {
    const handleRestoreKey = restoreMock('verified-blocked');
    renderRestore({ handleRestoreKey });
    // 5회를 초과해도 잠기지 않는다: 확인 전용 결과는 틀린 키가 아니다.
    for (let i = 0; i < 6; i++) await enterKey('RIGHT1');
    expect(handleRestoreKey).toHaveBeenCalledTimes(6);
    expect(screen.queryByText(/너무 많이 틀렸습니다/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeEnabled();
    // 성공/실패와 구분되는 status 안내: 키는 맞지만 보류 중이라 표시·저장이 막혔다는 점과
    // 다시 시도할 시점을 사용자에게 알린다.
    expect(screen.getByRole('status')).toHaveTextContent('보안키는 확인됐지만, 보안키 초기화가 보류 중이라 이전 데이터를 표시하거나 키를 저장할 수 없습니다. 데이터 안전성 검증이 끝난 뒤 다시 시도해 주세요.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // 이후 틀린 키는 기존대로 실패 횟수와 경고로 처리한다.
    handleRestoreKey.mockResolvedValue('invalid');
    await enterKey('WRONG1');
    expect(screen.getByRole('alert')).toHaveTextContent('(1/5)');
  });

  // 각 RestoreKeyResult가 실제 렌더링되는 문구를 검증한다. restored는 안내 없이
  // 입력만 비우고(훅이 복구를 마쳐 모달이 닫히는 전제), 실패 횟수를 되돌린다.
  test('restored는 안내 없이 입력만 비우고 실패 횟수를 되돌린다', async () => {
    const handleRestoreKey = restoreMock('invalid');
    renderRestore({ handleRestoreKey });
    await failTimes(4);
    handleRestoreKey.mockResolvedValue('restored');
    await enterKey('RIGHT1');
    expect(screen.getByLabelText('보안키 1번째 자리')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    // 올바른 키를 반복해도 잠기지 않는다.
    for (let i = 0; i < 6; i++) await enterKey('RIGHT1');
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeEnabled();
    expect(screen.queryByText(/너무 많이 틀렸습니다/)).not.toBeInTheDocument();
    // 되돌려진 카운터: 다음 틀린 키는 (1/5)부터 셈.
    handleRestoreKey.mockResolvedValue('invalid');
    await enterKey('WRONG1');
    expect(screen.getByRole('alert')).toHaveTextContent('보안키가 올바르지 않습니다. (1/5)');
  });

  test('invalid는 횟수를 세어 5회째에만 잠근다', async () => {
    renderRestore();
    await enterKey('WRONG1');
    expect(screen.getByRole('alert')).toHaveTextContent('보안키가 올바르지 않습니다. (1/5)');
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeEnabled();
    await failTimes(3);
    expect(screen.getByRole('alert')).toHaveTextContent('(4/5)');
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeEnabled();
    await enterKey('WRONG1');
    expect(screen.getByRole('alert')).toHaveTextContent('보안키를 5회 잘못 입력했습니다. 30초 후 다시 시도할 수 있습니다.');
    expect(screen.getByText(/너무 많이 틀렸습니다\. 30초 후 다시 시도해 주세요/)).toBeInTheDocument();
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeDisabled();
  });

  // 대조할 암호문이 없어 맞고 틀고 판단할 수 없는 결과는 실패로 세지 않는다.
  test('unverifiable는 안내만 하고 실패로 세지 않는다', async () => {
    const handleRestoreKey = restoreMock('unverifiable');
    renderRestore({ handleRestoreKey });
    for (let i = 0; i < 6; i++) await enterKey('RIGHT1');
    expect(handleRestoreKey).toHaveBeenCalledTimes(6);
    expect(screen.getByRole('alert')).toHaveTextContent('서버에서 암호화된 데이터를 찾지 못해 보안키를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.');
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeEnabled();
    expect(screen.queryByText(/너무 많이 틀렸습니다/)).not.toBeInTheDocument();
    handleRestoreKey.mockResolvedValue('invalid');
    await enterKey('WRONG1');
    expect(screen.getByRole('alert')).toHaveTextContent('(1/5)');
  });

  // 조회 자체가 실패한 결과도 실패로 세지 않는다 — 사용자가 키를 틀렸다고 오해하지 않게 한다.
  test('error는 안내만 하고 실패로 세지 않는다', async () => {
    const handleRestoreKey = restoreMock('error');
    renderRestore({ handleRestoreKey });
    for (let i = 0; i < 6; i++) await enterKey('RIGHT1');
    expect(handleRestoreKey).toHaveBeenCalledTimes(6);
    expect(screen.getByRole('alert')).toHaveTextContent('시나리오를 불러오지 못해 보안키를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.');
    expect(screen.getByLabelText('보안키 1번째 자리')).toBeEnabled();
    expect(screen.queryByText(/너무 많이 틀렸습니다/)).not.toBeInTheDocument();
    handleRestoreKey.mockResolvedValue('invalid');
    await enterKey('WRONG1');
    expect(screen.getByRole('alert')).toHaveTextContent('(1/5)');
  });

  test('복구에 성공하면 실패 횟수를 되돌린다', async () => {
    const handleRestoreKey = restoreMock('invalid');
    renderRestore({ handleRestoreKey });

    await failTimes(4);
    expect(resetButton()).toBeDisabled();

    handleRestoreKey.mockResolvedValue('restored');
    await enterKey('RIGHT1');

    expect(resetButton()).toBeDisabled();
  });

  test('훅이 준 복구 실패 사유를 그대로 보여 준다', () => {
    renderRestore({ restoreError: '서버에서 암호화된 데이터를 찾지 못해 보안키를 확인할 수 없습니다.' });
    expect(screen.getByRole('alert')).toHaveTextContent('암호화된 데이터를 찾지 못해');
  });

});

describe('E2eeKeyManager — 보안키 발급 안내', () => {
  const KEY = 'K7M2QP';

  test('readOnly에서는 이메일 재전송과 백업 확인 버튼이 숨겨진다', () => {
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'failed', key: KEY, error: '메일 서버가 응답하지 않습니다.' }}
        onAcknowledgeKey={vi.fn()}
        onRetrySendKey={vi.fn(async () => ({ success: false }))}
        needsKeyRestore={false}
        readOnly
        handleRestoreKey={restoreMock('invalid')}
      />
    );
    expect(screen.queryByRole('button', { name: '다시 보내기' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '기록했습니다' })).not.toBeInTheDocument();
  });

  // readOnly(pending/상태 불명)는 훅이 발급·재전송·백업 확인을 막으므로, sent 안내의
  // '확인' 버튼도 숨긴다. 키 자체는 이메일 안내로만 존재하고 화면에는 없다.
  test('readOnly에서는 전송 성공 안내의 확인 버튼도 숨긴다', () => {
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'sent', key: KEY }}
        onAcknowledgeKey={vi.fn()}
        needsKeyRestore={false}
        readOnly
        handleRestoreKey={restoreMock('restored')}
      />
    );
    expect(screen.queryByRole('button', { name: '확인' })).not.toBeInTheDocument();
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
  });

  // unbacked도 failed와 같은 readOnly 규칙을 따른다: 키 기록은 보여 주되, 재전송·확인으로
  // 진행되는 버튼은 숨긴다.
  test('readOnly에서는 백업 미확인 안내의 재전송과 기록 버튼도 숨긴다', () => {
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'unbacked', key: KEY }}
        onAcknowledgeKey={vi.fn()}
        onRetrySendKey={vi.fn(async () => ({ success: false }))}
        needsKeyRestore={false}
        readOnly
        handleRestoreKey={restoreMock('restored')}
      />
    );
    expect(screen.getByText(KEY)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '다시 보내기' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '기록했습니다' })).not.toBeInTheDocument();
  });

  test('전송에 성공하면 키를 화면에 띄우지 않는다', () => {
    const onAcknowledgeKey = vi.fn();
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'sent', key: KEY }}
        onAcknowledgeKey={onAcknowledgeKey}
        needsKeyRestore={false}
        handleRestoreKey={restoreMock('restored')}
      />
    );

    // 이메일에만 남긴다 — 화면에 띄우면 어깨 너머로 새어 나간다.
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '확인' }));
    expect(onAcknowledgeKey).toHaveBeenCalledTimes(1);
  });

  test('전송에 실패하면 키를 보여 주고 재시도와 확인을 제공한다', async () => {
    const onAcknowledgeKey = vi.fn();
    const onRetrySendKey = vi.fn(async () => ({ success: false, error: '실패' }));
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'failed', key: KEY, error: '메일 서버가 응답하지 않습니다.' }}
        onAcknowledgeKey={onAcknowledgeKey}
        onRetrySendKey={onRetrySendKey}
        needsKeyRestore={false}
        handleRestoreKey={restoreMock('restored')}
      />
    );

    expect(screen.getByText(KEY)).toBeInTheDocument();
    expect(screen.getByText(/메일 서버가 응답하지 않습니다/)).toBeInTheDocument();

    const retry = screen.getByRole('button', { name: '다시 보내기' });
    await act(async () => { fireEvent.click(retry); });
    expect(onRetrySendKey).toHaveBeenCalledTimes(1);
    // 레이트 리밋을 태우지 않도록 쿨다운을 건다.
    expect(screen.getByRole('button', { name: /다시 보내기 \(\d+초\)/ })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '기록했습니다' }));
    expect(onAcknowledgeKey).toHaveBeenCalledTimes(1);
  });

  test('백업이 확인되지 않은 키도 같은 방식으로 안내한다', () => {
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'unbacked', key: KEY }}
        onAcknowledgeKey={vi.fn()}
        needsKeyRestore={false}
        handleRestoreKey={restoreMock('restored')}
      />
    );

    expect(screen.getByText('보안키 백업이 확인되지 않았습니다')).toBeInTheDocument();
    expect(screen.getByText(KEY)).toBeInTheDocument();
  });

  test('이메일 전송 실패 시 같은 키를 다시 보낼 수 있다', () => {
    render(
      <E2eeKeyManager
        keyNotice={{
          status: 'failed',
          key: KEY,
          error: '이메일 전송에 실패했습니다.',
        }}
        onAcknowledgeKey={vi.fn()}
        onRetrySendKey={vi.fn(async () => ({ success: false }))}
        needsKeyRestore={false}
        handleRestoreKey={restoreMock('restored')}
      />
    );

    expect(screen.getByRole('button', { name: '다시 보내기' })).toBeInTheDocument();
  });

  // 발급 안내가 떠 있는 동안에는 복구 입력창이 뜨면 안 된다 — 둘 다 전면 모달이다.
  test('발급 안내가 복구 입력창보다 우선한다', () => {
    render(
      <E2eeKeyManager
        keyNotice={{ status: 'sending', key: KEY }}
        needsKeyRestore
        handleRestoreKey={restoreMock('restored')}
      />
    );

    expect(screen.getByText('보안키 발급 중')).toBeInTheDocument();
    expect(screen.queryByLabelText('보안키 1번째 자리')).not.toBeInTheDocument();
  });

  test('안내할 것이 없으면 아무것도 그리지 않는다', () => {
    const { container } = render(
      <E2eeKeyManager needsKeyRestore={false} handleRestoreKey={restoreMock('restored')} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  // 첫 칸 포커스는 모달이 그려진 뒤라야 하므로 100ms 지연을 둔다. 그 사이에 화면이 닫히면
  // 타이머도 함께 사라져야 한다 — 남으면 이미 없는 화면을 대신해 «다시 그려진» 다른 입력으로
  // 포커스가 튀고, 테스트 환경에서는 jsdom 정리 뒤 document에 닿아 unhandled error가 된다.
  test('포커스 타이머는 언마운트와 함께 정리된다', () => {
    vi.useFakeTimers();
    try {
      const { unmount } = render(
        <E2eeKeyManager needsKeyRestore handleRestoreKey={restoreMock('restored')} />
      );
      // 이 화면에는 잠금 카운트다운이 없으므로 걸려 있는 타이머는 포커스 지연 하나뿐이다.
      expect(vi.getTimerCount()).toBe(1);

      unmount();

      // 콜백이 무엇을 하는지가 아니라 «타이머가 남았는지»를 본다. 언마운트 뒤에는
      // getElementById가 어차피 null을 주므로 focus 호출 여부로는 정리 누락을 잡지 못한다.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 복구 실패 뒤 입력칸을 비우고 첫 칸으로 돌려보내는 타이머도 같은 ref를 쓴다. 예전에는
  // 이쪽이 정리 대상 밖에 있어, 실패 직후 화면이 닫히면 그대로 남았다.
  test('복구 실패가 건 포커스 타이머도 언마운트와 함께 정리된다', async () => {
    // 실패가 «가짜 타이머 위에서» 일어나야 한다. 실제 타이머로 걸린 뒤에 useFakeTimers를
    // 켜면 getTimerCount가 그것을 세지 못해 단언이 공허해진다.
    vi.useFakeTimers();
    try {
      const { unmount } = render(
        <E2eeKeyManager needsKeyRestore handleRestoreKey={restoreMock('invalid')} />
      );
      // 모달이 뜰 때 건 100ms 타이머를 먼저 흘려보낸다.
      await act(async () => { vi.advanceTimersByTime(200); });
      await enterKey('WRONG1');
      unmount();

      // 증상을 그대로 재현한다: 화면이 다시 그려져 같은 id의 «다른» 입력이 생긴 상황.
      // 타이머가 남아 있으면 이 입력을 붙잡는다. 개수(getTimerCount)로는 판정할 수 없다 —
      // React 스케줄러의 내부 타이머가 함께 세어져 우리 것과 구분되지 않는다.
      const stray = document.createElement('input');
      stray.id = 'pin-input-0';
      document.body.appendChild(stray);
      const focus = vi.spyOn(stray, 'focus');

      act(() => { vi.advanceTimersByTime(500); });

      expect(focus).not.toHaveBeenCalled();
      stray.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
