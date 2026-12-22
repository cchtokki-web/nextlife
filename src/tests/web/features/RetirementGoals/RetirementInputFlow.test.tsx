import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { initialParams } from '@/infrastructure/storage/localStore';
import { RetirementInputFlow } from '@/web/features/RetirementGoals/RetirementInputFlow';

describe('RetirementInputFlow', () => {
  test('주거비 표에 목돈은 지출 나이에만 더하며 미입력 상태는 합계를 숨긴다', () => {
    const params = {
      ...initialParams,
      displayCurrency: 'USD' as const,
      userProfile: { ...initialParams.userProfile, currentAge: 65, expectancy: 67 },
      retirementGoals: [{ type: 'HOUSING_STABILITY' as const, priority: 1, constraintType: 'SOFT' as const }],
    };
    render(<RetirementInputFlow params={params} onChangeParams={vi.fn()} onStartAnalysis={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));
    fireEvent.change(screen.getByLabelText('예상 월 주거비 (달러)'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('일회성 주거 지출 (달러)'), { target: { value: '500' } });
    expect(screen.getByText(/지출 나이를 입력해 주세요/)).toBeVisible();
    expect(screen.queryByRole('table', { name: '나이별 연간 주거비' })).not.toBeInTheDocument();

    const age = screen.getByLabelText('지출 나이 (세)');
    fireEvent.change(age, { target: { value: '66' } });
    const rows = within(screen.getByRole('table', { name: '나이별 연간 주거비' })).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('65세0달러1,200달러');
    expect(rows[2]).toHaveTextContent('66세500달러1,700달러');
    expect(rows[3]).toHaveTextContent('67세0달러1,200달러');
    fireEvent.change(age, { target: { value: '68' } });
    expect(screen.getByText(/65~67세 사이/)).toBeVisible();
    expect(screen.queryByText('1,700달러')).not.toBeInTheDocument();
  });

  test('주거비 입력은 단계를 떠나면 초기화되고 계획에 반영되지 않는다', () => {
    const onChangeParams = vi.fn();
    const params = { ...initialParams, retirementGoals: [{ type: 'HOUSING_STABILITY' as const, priority: 1, constraintType: 'SOFT' as const }] };
    render(<RetirementInputFlow params={params} onChangeParams={onChangeParams} onStartAnalysis={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));
    fireEvent.change(screen.getByLabelText('예상 월 주거비 (원)'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('일회성 주거 지출 (원)'), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText('지출 나이 (세)'), { target: { value: String(params.userProfile.currentAge) } });
    expect(onChangeParams).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '1. 개인정보' }));
    fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));
    expect(screen.getByLabelText('예상 월 주거비 (원)')).toHaveValue('');
    expect(screen.getByLabelText('일회성 주거 지출 (원)')).toHaveValue('');
    expect(screen.getByLabelText('지출 나이 (세)')).toHaveValue('');
    expect(onChangeParams).not.toHaveBeenCalled();
  });

  test('주거비 상한 비교는 빈 금액과 0원을 구분하며 계획 입력을 수정하지 않는다', () => {
    const onChangeParams = vi.fn();
    const params = {
      ...initialParams,
      displayCurrency: 'KRW' as const,
      retirementGoals: [{ type: 'HOUSING_STABILITY' as const, priority: 1, constraintType: 'SOFT' as const }],
    };
    render(<RetirementInputFlow params={params} onChangeParams={onChangeParams} onStartAnalysis={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));

    const cost = screen.getByLabelText('예상 월 주거비 (원)');
    const limit = screen.getByLabelText('월 주거비 상한 (원)');
    expect(cost).toHaveValue('');
    expect(limit).toHaveValue('');
    expect(screen.getByText('월 상한 미평가: 예상 월 주거비와 상한을 모두 입력해 주세요.')).toBeVisible();
    expect(screen.getByText(/모든 금액은 현재 가치 기준/)).toBeVisible();
    fireEvent.change(cost, { target: { value: '0' } });
    fireEvent.change(limit, { target: { value: '0' } });
    expect(screen.getByText('월 상한과 같음: 차이 0원')).toBeVisible();
    fireEvent.change(cost, { target: { value: '5' } });
    expect(screen.getByText('월 상한 5원 초과')).toBeVisible();
    fireEvent.change(cost, { target: { value: '' } });
    expect(screen.getByText(/월 상한 미평가/)).toBeVisible();
    expect(onChangeParams).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
  });

  test('기본 정보는 좁은 화면에서 세로로, 넓은 화면에서 두 열로 배치한다', () => {
    render(<RetirementInputFlow params={initialParams} onChangeParams={vi.fn()} onStartAnalysis={vi.fn()} />);
    const fields = screen.getByLabelText('출생연도').closest('.grid');
    expect(fields).toHaveClass('grid-cols-1', 'sm:grid-cols-2');
    expect(fields).toContainElement(screen.getByLabelText('기대수명'));
  });
  test('출생연도로 내부 나이를 계산하고 현재 나이 입력은 표시하지 않는다', () => {
    function Harness() {
      const [params, setParams] = useState(initialParams);
      return <><RetirementInputFlow params={params} onChangeParams={setParams} onStartAnalysis={vi.fn()} /><output>{params.userProfile.currentAge}</output></>;
    }
    render(<Harness />);
    const currentYear = new Date().getFullYear();
    fireEvent.change(screen.getByLabelText('출생연도'), { target: { value: String(currentYear - 46) } });
    expect(screen.getByText('46')).toBeInTheDocument();
    expect(screen.queryByLabelText('현재 나이')).toBeNull();
    expect(screen.queryByRole('button', { name: '출생연도 사용 해제' })).toBeNull();
  });
  test('출생연도가 없는 기존 계획은 임의로 출생연도를 만들거나 나이를 바꾸지 않는다', () => {
    const onChangeParams = vi.fn();
    render(<RetirementInputFlow params={initialParams} onChangeParams={onChangeParams} onStartAnalysis={vi.fn()} />);
    expect(screen.getByLabelText('출생연도')).toHaveValue(null);
    expect(screen.queryByLabelText('현재 나이')).toBeNull();
    expect(onChangeParams).not.toHaveBeenCalled();
  });
  test('개인정보 → 자산정보 → 은퇴 목표의 기본 입력 순서를 제공한다', () => {
    render(
      <RetirementInputFlow
        params={initialParams}
        onChangeParams={vi.fn()}
        onStartAnalysis={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: '1. 개인정보' })).toHaveAttribute('aria-current', 'step');
    fireEvent.click(screen.getByRole('button', { name: '2. 자산정보' }));
    expect(screen.getByRole('button', { name: '2. 자산정보' })).toHaveAttribute('aria-current', 'step');
    fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));
    expect(screen.getByRole('button', { name: '3. 은퇴 목표' })).toHaveAttribute('aria-current', 'step');
  });

  // 「분석 시작」이 마지막 단계 맨 아래에 있던 시절에는 목표 카드를 모두 지나쳐 스크롤해야 눌렀다.
  // 이제는 단계 탭 바로 아래에 상주하므로 첫 단계에서도 바로 눌려야 한다.
  test('목표가 유효하면 첫 단계에서도 바로 분석 시작을 호출한다', () => {
    const onStartAnalysis = vi.fn();
    const params = {
      ...initialParams,
      retirementGoals: [
        { type: 'ASSET_SURVIVAL' as const, priority: 1, constraintType: 'HARD' as const },
      ],
    };
    render(
      <RetirementInputFlow
        params={params}
        onChangeParams={vi.fn()}
        onStartAnalysis={onStartAnalysis}
      />
    );

    expect(screen.getByRole('button', { name: '1. 개인정보' })).toHaveAttribute('aria-current', 'step');
    fireEvent.click(screen.getByRole('button', { name: '분석 시작' }));

    expect(onStartAnalysis).toHaveBeenCalledOnce();
  });

  // 분석이 끝나면 같은 설정으로 다시 눌러 봐야 같은 결과가 나온다. 그때도 버튼이 살아 있으면
  // 사용자는 "아직 반영되지 않은 변경이 남아 있다"는 뜻으로 읽는다.
  test('마지막 분석 이후 바뀐 설정이 없으면 분석을 시작할 수 없다', () => {
    const analyzed = {
      ...initialParams,
      retirementGoals: [
        { type: 'ASSET_SURVIVAL' as const, priority: 1, constraintType: 'HARD' as const },
      ],
    };
    const { rerender } = render(
      <RetirementInputFlow
        params={analyzed}
        onChangeParams={vi.fn()}
        onStartAnalysis={vi.fn()}
        analysisIsCurrent
      />
    );

    const startButton = screen.getByRole('button', { name: '분석 시작' });
    expect(startButton).toBeDisabled();
    // 사유는 «보여야» 한다. title만으로는 터치 기기·스크린리더에 도달하지 않는다.
    expect(screen.getByText(/바뀐 설정이 없습니다/)).toBeInTheDocument();

    // 설정을 바꾸면 결과가 더 이상 현재 것이 아니므로 호출자가 false를 내려 준다.
    rerender(
      <RetirementInputFlow
        params={{ ...analyzed, userProfile: { ...analyzed.userProfile, currentAge: 52 } }}
        onChangeParams={vi.fn()}
        onStartAnalysis={vi.fn()}
        analysisIsCurrent={false}
      />
    );

    expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
  });

  test('선택한 목표가 없으면 분석을 시작할 수 없다', () => {
    render(
      <RetirementInputFlow
        params={{ ...initialParams, retirementGoals: [] }}
        onChangeParams={vi.fn()}
        onStartAnalysis={vi.fn()}
      />
    );

    const startButton = screen.getByRole('button', { name: '분석 시작' });
    expect(startButton).toBeDisabled();
    expect(screen.getByText(/목표를 1개 이상/)).toBeInTheDocument();
    // 사유 문단과 버튼이 실제로 연결되어야 보조기술이 함께 읽는다.
    expect(startButton).toHaveAttribute('aria-describedby', 'analysis-blocked-reason');
  });

  // 목표는 골랐지만 목표값이 비어 있는 상태는 "고르기만 하면 된다"와 사유가 다르다.
  test('목표는 골랐지만 목표값이 비어 있으면 분석을 시작할 수 없다', () => {
    render(
      <RetirementInputFlow
        params={{
          ...initialParams,
          retirementGoals: [
            { type: 'EARLY_RETIREMENT' as const, priority: 1, constraintType: 'SOFT' as const },
          ],
        }}
        onChangeParams={vi.fn()}
        onStartAnalysis={vi.fn()}
      />
    );

    const startButton = screen.getByRole('button', { name: '분석 시작' });
    expect(startButton).toBeDisabled();
    expect(screen.getByText(/목표값을 입력/)).toBeInTheDocument();
  });

  // HARD는 강도와 «기준»을 모두 확정해야 성립한다(known-issues 14번).
  //
  // 예전의 관문은 `targetValue > 0`만 봤다. 씨앗은 언제나 그것을 만족하므로, 사용자는
  // 금액을 한 번도 보지 않고 강도만 「반드시 지키기」로 바꾼 뒤 «강제되지 않는» 계획을
  // 「준비 완료」로 확인받을 수 있었다. 말없이 구속하지 않는 HARD는 시끄럽게 탈락시키는
  // 것보다 나쁜 실패 방식이다.
  describe('「반드시 지키기」로 고른 목표의 금액 확정', () => {
    const withGoals = (goals: unknown[]) =>
      ({ ...initialParams, retirementGoals: goals }) as typeof initialParams;

    // 저장된 시나리오가 그대로 도착하는 모양이다 — 금액은 있고 출처 표시는 없다.
    // 마이그레이션으로 확정 승격을 «하지 않는» 것이 원칙이므로, 이 계획은 그대로 열리되
    // 다음 단계로 넘어갈 때 확인을 요구받는다.
    const storedHardSeed = [{
      type: 'LIVING_EXPENSE_STABILITY' as const, priority: 1,
      constraintType: 'HARD' as const, targetValue: 3_500_000,
    }];

    function ConfirmationHarness({ initial }: { initial: unknown[] }) {
      const [params, setParams] = useState(withGoals(initial));
      return (
        <RetirementInputFlow
          params={params}
          onChangeParams={(next) => setParams(
            (typeof next === 'function' ? next(params) : next) as typeof initialParams,
          )}
          onStartAnalysis={vi.fn()}
        />
      );
    }

    test('금액이 씨앗 그대로면 분석을 시작할 수 없다', () => {
      render(<ConfirmationHarness initial={storedHardSeed} />);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent(
        '「반드시 지키기」로 고른 「생활비 안정」의 금액이 아직 제안 상태입니다. '
        + '목표 금액을 직접 입력해 주세요.',
      );
    });

    // 막는 것만으로는 부족하다. 사유는 버튼 옆에 뜨고 목표 카드는 «다른 단계»에 있어,
    // 사용자가 둘을 함께 볼 보장이 없다 — 고칠 곳을 가리켜야 한다.
    test('사유가 그 목표의 금액 입력창으로 데려간다', () => {
      render(<ConfirmationHarness initial={storedHardSeed} />);
      expect(screen.getByRole('button', { name: '1. 개인정보' })).toHaveAttribute('aria-current', 'step');

      fireEvent.click(screen.getByRole('button', { name: '생활비 안정 금액 입력하러 가기' }));

      expect(screen.getByRole('button', { name: '3. 은퇴 목표' })).toHaveAttribute('aria-current', 'step');
      expect(document.activeElement).toBe(screen.getByLabelText('목표 월 생활비'));
    });

    test('제안 금액을 직접 입력하면 분석을 시작할 수 있다', () => {
      render(<ConfirmationHarness initial={storedHardSeed} />);
      fireEvent.click(screen.getByRole('button', { name: '생활비 안정 금액 입력하러 가기' }));

      const input = screen.getByLabelText('목표 월 생활비');
      fireEvent.change(input, { target: { value: '4,000,000' } });
      fireEvent.change(input, { target: { value: '3,500,000' } });
      fireEvent.blur(input);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
    });

    test('금액을 고쳐 입력을 마치면 분석을 시작할 수 있다', () => {
      render(<ConfirmationHarness initial={storedHardSeed} />);
      fireEvent.click(screen.getByRole('button', { name: '생활비 안정 금액 입력하러 가기' }));

      const input = screen.getByLabelText('목표 월 생활비');
      fireEvent.change(input, { target: { value: '4,000,000' } });
      fireEvent.blur(input);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
    });

    // 여기가 요점이다. 타이핑은 「변경」이지 「확인」이 아니다.
    test('금액을 고치기만 하고 확정하지 않으면 여전히 막힌다', () => {
      render(<ConfirmationHarness initial={storedHardSeed} />);
      fireEvent.click(screen.getByRole('button', { name: '생활비 안정 금액 입력하러 가기' }));

      fireEvent.change(screen.getByLabelText('목표 월 생활비'), { target: { value: '4,000,000' } });

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent('목표 금액을 직접 입력해 주세요.');
    });

    // 여러 목표가 동시에 확인을 기다리면, 사유는 둘을 다 부르고 «버튼마다» 자기 목표로
    // 데려가야 한다. 카드 id가 유형별이라 구조적으로는 맞지만, 한 목표만 기다리는 경우로
    // 고정해 두면 둘째 버튼이 첫째 카드로 데려가도 초록으로 남는다.
    test('여러 목표가 기다리면 각 버튼이 «자기» 목표로 데려간다', () => {
      render(<ConfirmationHarness initial={[
        storedHardSeed[0],
        {
          type: 'INHERITANCE' as const, priority: 2,
          constraintType: 'HARD' as const, targetValue: 84_000_000,
        },
      ]} />);

      expect(screen.getByRole('status')).toHaveTextContent(
        '「생활비 안정」·「상속 자산 확보」의 금액이 아직 제안 상태입니다.',
      );

      fireEvent.click(screen.getByRole('button', { name: '상속 자산 확보 금액 입력하러 가기' }));

      expect(document.activeElement).toBe(screen.getByLabelText('남기고 싶은 최소 자산'));
    });

    // 사유와 그 버튼은 «모든» 단계에 떠 있으므로, 이미 목표 단계에 있는 사용자가 같은
    // 버튼을 다시 누를 수 있다. 요청이 목표 «유형»만 담거나 같은 유형이면 이전 요청을
    // 재사용하면, 그때 상태가 바뀌지 않아 effect가 돌지 않는다 — 버튼이 죽은 것처럼 보인다.
    // 단계를 «떠나지 않고» 두 번 누르는 것이 이 회귀를 잡는 유일한 모양이다.
    test('같은 단계에 머문 채 같은 버튼을 다시 눌러도 다시 데려간다', () => {
      render(<ConfirmationHarness initial={storedHardSeed} />);
      const pointer = () => screen.getByRole('button', { name: '생활비 안정 금액 입력하러 가기' });

      fireEvent.click(pointer());
      expect(screen.getByRole('button', { name: '3. 은퇴 목표' })).toHaveAttribute('aria-current', 'step');
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).not.toBe(screen.getByLabelText('목표 월 생활비'));

      fireEvent.click(pointer());

      expect(document.activeElement).toBe(screen.getByLabelText('목표 월 생활비'));
    });

    // 가리키기는 «한 번» 소비된다. 요청이 남아 있으면 사용자가 나중에 스스로 목표 단계로
    // 돌아올 때 카드가 다시 마운트되며 옛 요청이 되살아나, 부르지도 않은 카드로 화면이
    // 스크롤된다.
    test('스스로 목표 단계로 돌아올 때는 옛 요청이 되살아나지 않는다', () => {
      const scrollIntoView = vi.fn();
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrollIntoView;
      try {
        render(<ConfirmationHarness initial={storedHardSeed} />);
        fireEvent.click(screen.getByRole('button', { name: '생활비 안정 금액 입력하러 가기' }));
        expect(scrollIntoView).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole('button', { name: '1. 개인정보' }));
        fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));

        expect(scrollIntoView).toHaveBeenCalledOnce();
      } finally {
        Element.prototype.scrollIntoView = original;
      }
    });

    test('SOFT 목표는 씨앗 그대로도 막지 않는다', () => {
      render(<ConfirmationHarness initial={[{ ...storedHardSeed[0], constraintType: 'SOFT' }]} />);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
    });

    // 이 둘의 기준은 씨앗이 아니라 사용자가 1단계에서 «직접 입력한» 값이다(은퇴 나이·
    // 기대수명). 확인이 해결할 문제가 애초에 없으므로 관문을 세우지 않는다.
    test.each([
      [{ type: 'EARLY_RETIREMENT', priority: 1, constraintType: 'HARD', targetValue: 60 }],
      [{ type: 'ASSET_SURVIVAL', priority: 1, constraintType: 'HARD' }],
    ])('%o는 HARD여도 막지 않는다', (goal) => {
      render(<ConfirmationHarness initial={[goal]} />);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
    });

    // **호환성 관문.** 「자산 성장」에 목표액 입력칸이 생기면서, 금액을 «묻는» 목표는
    // 하나 늘었지만 금액을 «요구하는» 목표는 늘지 않아야 한다. 요구하는 쪽으로 새면
    // 지금까지 금액 없이 잘 굴러가던 계획이 — 저장된 시나리오를 포함해 — 입력칸이
    // 생겼다는 이유만으로 분석 자체를 거부당한다. 그 목표는 금액이 없어도 은퇴 시점
    // 자산과 견주어 채점되므로 잴 기준이 사라지지도 않는다.
    test('금액을 비워 둔 「자산 성장」은 분석을 막지 않는다', () => {
      render(<ConfirmationHarness initial={[
        { type: 'ASSET_GROWTH' as const, priority: 1, constraintType: 'SOFT' as const },
      ]} />);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeEnabled();
    });

    // 금액이 «필수»인 목표는 여전히 막는다. 위 예외가 optional 표시를 보지 않고 금액형
    // 목표 전체로 넓어지면 상속의 관문이 조용히 사라지는데, 상속은 금액이 없으면
    // terminalAssetGoalOf가 0으로 떨어져 기준 자체가 무너진다.
    test('금액이 필수인 「상속 자산 확보」는 비어 있으면 여전히 막는다', () => {
      render(<ConfirmationHarness initial={[
        { type: 'INHERITANCE' as const, priority: 1, constraintType: 'SOFT' as const },
      ]} />);

      expect(screen.getByRole('button', { name: '분석 시작' })).toBeDisabled();
      expect(screen.getByRole('status'))
        .toHaveTextContent('선택한 목표의 목표값을 입력해 주세요.');
    });
  });

  // 카드 시드가 «정규화된» 프로필에서 와야 한다. 저장된 옛 은퇴 나이를 그대로 시드하면
  // 「빠른 은퇴」를 처음 고른 순간 카드에는 58세가 찍히는데 계산은 65세로 돌고 있어,
  // 카드가 계산을 설명하지 못한다.
  test('「빠른 은퇴」를 처음 고르면 계산에 쓰이는 은퇴 나이가 시드된다', () => {
    const onChangeParams = vi.fn();
    render(
      <RetirementInputFlow
        params={{
          ...initialParams,
          userProfile: { ...initialParams.userProfile, retirementAge: 58 },
          retirementGoals: [
            { type: 'ASSET_SURVIVAL' as const, priority: 1, constraintType: 'HARD' as const },
          ],
        }}
        onChangeParams={onChangeParams}
        onStartAnalysis={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '3. 은퇴 목표' }));
    fireEvent.click(screen.getByRole('button', { name: /빠른 은퇴/ }));

    const next = onChangeParams.mock.calls[0][0];
    expect(next.retirementGoals.find((goal: { type: string }) => goal.type === 'EARLY_RETIREMENT'))
      .toMatchObject({ targetValue: 65 });
  });

  // 현재 나이·기대수명은 이 단계가 «유일한» 편집 경로다. 고급/전문가 설정 패널에 같은
  // 입력을 되살리면 같은 값을 두 화면이 각자 편집하던 상태로 돌아간다
  // (fieldVisibility.ts의 SECTION_FIELDS 주석, fieldVisibility.test.ts의 INPUT_FLOW_FIELDS).
  //
  // 아래 가드는 삭제한 BasicInfoSection.test.tsx에서 옮겨 왔다. 나이 입력은 디바운스
  // 자동저장(useScenarios)과 겹치므로, 값을 지운 상태(Number('') === 0)가 저장되면 E2EE
  // 저장소에 0이 영구히 남고 currentAge 0은 엔진 가드를 통과해 전혀 다른 기간을 계산한다.
  describe('개인정보 단계의 나이 입력', () => {
    const renderFlow = (onChangeParams = vi.fn()) => {
      render(
        <RetirementInputFlow
          params={initialParams}
          onChangeParams={onChangeParams}
          onStartAnalysis={vi.fn()}
        />
      );
      return onChangeParams;
    };

    test('출생연도와 기대수명을 표시한다', () => {
      renderFlow();

      expect(screen.getByLabelText('출생연도')).toHaveValue(null);
      expect(screen.queryByLabelText('현재 나이')).toBeNull();
      expect(screen.getByLabelText('기대수명')).toHaveValue(85);
    });

    // 은퇴 나이는 「은퇴 목표」의 «빠른 은퇴» 카드가 유일한 편집 경로다.
    test('은퇴 나이는 이 단계에서 편집하지 않는다', () => {
      renderFlow();

      expect(screen.queryByLabelText('목표 은퇴 나이')).toBeNull();
      expect(screen.getByLabelText('출생연도')).toBeInTheDocument();
      expect(screen.getByLabelText('기대수명')).toBeInTheDocument();
    });

    test.each([
      ['기대수명'],
    ])('%s를 비우면 아무것도 저장하지 않는다', (label) => {
      const onChangeParams = renderFlow();

      fireEvent.change(screen.getByLabelText(label), { target: { value: '' } });

      expect(onChangeParams).not.toHaveBeenCalled();
    });

    // 지운 상태를 «저장»하지 않는 것과 «화면에 보여 주지» 않는 것은 다른 문제다. 제어
    // 입력이라 저장을 건너뛰면 다음 렌더가 옛 값을 그대로 되돌려 놓고, 그러면 사용자는
    // 첫 자리를 지울 수 없다 — 값이 1이면 뒤에 덧붙이는 것 말고는 아무 편집도 못 한다.
    test.each([
      ['기대수명'],
    ])('%s를 비우면 저장은 건너뛰되 화면은 빈 칸으로 남는다', (label) => {
      const onChangeParams = renderFlow();
      const input = screen.getByLabelText(label);

      fireEvent.change(input, { target: { value: '' } });

      expect(input).toHaveValue(null);
      expect(onChangeParams).not.toHaveBeenCalled();
    });

    test('나이 입력에 min/max 범위가 걸려 있다', () => {
      renderFlow();

      expect(screen.getByLabelText('출생연도')).toHaveAttribute('min', String(new Date().getFullYear() - 120));
      expect(screen.getByLabelText('출생연도')).toHaveAttribute('max', String(new Date().getFullYear() - 1));
      expect(screen.getByLabelText('기대수명')).toHaveAttribute('max', '130');
    });

    test('범위를 벗어난 값은 클램프해서 저장한다', () => {
      const onChangeParams = renderFlow();

      fireEvent.change(screen.getByLabelText('기대수명'), { target: { value: '9999' } });

      expect(onChangeParams).toHaveBeenCalledWith({
        ...initialParams,
        userProfile: { ...initialParams.userProfile, expectancy: 130 },
      });
    });

    // 하한이 0이면 0세가 저장 가능하고, currentAge 0은 SimulationEngine의 totalYears
    // 가드(<= 0)를 통과해 91년짜리 시뮬레이션이 조용히 돈다. 사람 나이의 하한은 1이다.
    test.each([
      ['기대수명', 'expectancy'],
    ] as const)('%s의 음수·0은 1로 클램프한다', (label, key) => {
      const onChangeParams = renderFlow();

      fireEvent.change(screen.getByLabelText(label), { target: { value: '-5' } });
      fireEvent.change(screen.getByLabelText(label), { target: { value: '0' } });

      expect(onChangeParams).toHaveBeenCalledTimes(2);
      expect(onChangeParams).toHaveBeenNthCalledWith(1, {
        ...initialParams,
        userProfile: { ...initialParams.userProfile, [key]: 1 },
      });
      expect(onChangeParams).toHaveBeenNthCalledWith(2, {
        ...initialParams,
        userProfile: { ...initialParams.userProfile, [key]: 1 },
      });
    });
  });

  // 단계 이동은 상단 탭이 전담한다. 하단 이동 버튼이 되살아나면 마우스 동선이 다시 길어진다.
  test('하단 이동 버튼 없이 단계 탭만 제공한다', () => {
    render(
      <RetirementInputFlow
        params={initialParams}
        onChangeParams={vi.fn()}
        onStartAnalysis={vi.fn()}
      />
    );

    expect(screen.queryByRole('button', { name: /이전/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /다음/ })).toBeNull();
  });
});
