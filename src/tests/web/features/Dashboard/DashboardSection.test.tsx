import { afterEach, describe, test, expect, vi } from 'vitest';
import { initialParams } from '@/infrastructure/storage/localStore';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DashboardSection } from '@/web/features/Dashboard/DashboardSection';
import {
  CompleteWithdrawalPlan,
  SimulationParams,
  SimulationResult,
  SimulationYearlyResult,
  StrategyRecommendation,
  UtilityBreakdown,
} from '@/core/entities/types';
import { makeYearlyResult as sharedYearlyResult } from '@/tests/fixtures/yearlyResult';
import { DEFAULT_RETIREMENT_STRATEGY } from '@/core/usecases/strategy/compileStrategy';
import { NO_GOAL_FAILURE, LEGACY_GOAL_CONDITIONS } from '@/tests/fixtures/goalFailure';
import { resolveSpendingCurve } from '@/core/usecases/spending/spendingCurve';
import { LegacySimulationEngine } from '@/core/simulation/LegacySimulationEngine';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null }),
}));

function makeStreamResponse(lines: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      lines.forEach((line) => controller.enqueue(encoder.encode(line + '\n')));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

// 공유 픽스처(전부 0) 위에 이 파일 공통의 값을 얹는다.
function makeYearlyResult(overrides: Partial<SimulationYearlyResult>): SimulationYearlyResult {
  return sharedYearlyResult({
    age: 60,
    year: 2026,
    totalAssets: 500000000,
    stockAssets: 200000000,
    pensionAssets: 300000000,
    spending: 36000000,
    ...overrides,
  });
}

const utility: UtilityBreakdown = {
  score: 76,
  components: { consumption: 27, depletionSafety: 20, pensionUtilization: 13, taxEfficiency: 8, taxationRisk: 8, bequestAdequacy: 0 },
};

const result: SimulationResult = {
  yearlyResults: [makeYearlyResult({ age: 60 }), makeYearlyResult({ age: 65, nationalPensionIncome: 12000000 })],
  fireAge: 60,
  depletionAge: null,
  endingAssets: 500000000,
  retirementScore: 88,
  retirementGrade: '안정',
  goalAchievementRate: 100,
  retirementAssetsAtRetirement: 400000000,
  utility,
};

const params: SimulationParams = {
  userProfile: { currentAge: 55, retirementAge: 60, expectancy: 90, targetMonthlySpending: 3000000 },
  assets: [],
  nationalPension: { expectedMonthlyAmount: 1000000 },
  privatePensions: [],
  otherIncomes: [],
  inflationRate: 0,
  inflationMode: 'real',
  baseExchangeRate: 1350,
  exchangeScenario: 'base',
  displayCurrency: 'KRW',
};

const zeroDeltas: StrategyRecommendation['deltas'] = {
  lifetimeConsumption: 0,
  totalTax: 0,
  endingAssets: 0,
  pensionEndingBalance: 0,
  comprehensiveTaxYears: 0,
  healthInsuranceTotal: 0,
  nationalPensionTotal: 0,
};

const recommendation: StrategyRecommendation = {
  currentUtility: utility,
  verifiedSentinelPlan: [],
  recommendedParams: initialParams,
  recommendedUtility: { ...utility, score: 81 },
  recommendedPlan: null,
  recommendedAssetReinvestment: null,
  verifiedAssetReinvestment: null,
  recommendedPrivatePensionChanneling: null,
  recommendedNewPensionContribution: null,
  channelingIncludesAccountTransfer: false,
  improved: true,
  reasons: ['국민연금을 70세부터 수령합니다.'],
  deltas: { ...zeroDeltas, totalTax: -1000000, endingAssets: 5000000 },
  totalCandidateCount: 12,
  failedCandidateCount: 0,
  recommendedResult: result,
  itemizedContributions: [
    { field: 'nationalPensionStartAge', label: '국민연금을 70세까지 연기 수령합니다.', utilityDelta: 5, deltas: { ...zeroDeltas, totalTax: -1000000 } },
  ],
};

// 진단 카드의 「현재 계획」 dl에서 항목 하나만 읽는다. 「지속가능 생활비」와 「목표 생활비」가
// 같은 금액인 계획이 흔해서, 좁히지 않으면 한쪽만 바뀌는 회귀를 잡지 못한다.
const planFact = (label: string): string =>
  within(screen.getByLabelText('현재 계획')).getByText(label).closest('div')!
    .querySelector('dd')!.textContent!;

describe('DashboardSection - 은퇴 1년 연기 미리보기', () => {
  class PreviewWorker {
    static last: PreviewWorker | undefined;
    onmessage: ((event: MessageEvent) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() { PreviewWorker.last = this; }
  }

  afterEach(() => {
    PreviewWorker.last = undefined;
    vi.unstubAllGlobals();
  });

  test('현재 진단에서 요청할 때만 연기안을 나란히 표시하고 원본에 적용하지 않는다', () => {
    vi.stubGlobal('Worker', PreviewWorker);
    const apply = vi.fn();
    const before = structuredClone(params);
    render(<DashboardSection params={params} result={{ ...result, calculatedTargetSpending: 2_500_000 }}
      goalChangeParams={params} onApplyGoalChange={apply} onUndoGoalChange={vi.fn()} onConfirmGoalChange={vi.fn()} />);
    const diagnosis = within(screen.getByRole('region', { name: '현재 계획 분석' }));
    const summary = within(diagnosis.getByRole('table', { name: '월 생활비 비교' }));
    expect(summary.getByRole('row', { name: '목표 월 생활비 300만원' })).toBeInTheDocument();
    expect(summary.getByRole('row', { name: '계산상 지속 가능액 250만원' })).toBeInTheDocument();
    expect(summary.getByRole('row', { name: '목표와의 차이 50만원 부족' })).toBeInTheDocument();
    expect(PreviewWorker.last).toBeUndefined();

    fireEvent.click(diagnosis.getByRole('button', { name: '1년 더 일하면?' }));
    expect(diagnosis.getByRole('status')).toHaveTextContent('비교 계산 중');
    act(() => PreviewWorker.last?.onmessage?.({ data: { kind: 'done', sustainableMonthly: 3_400_000 } } as MessageEvent));
    expect(summary.getByRole('columnheader', { name: '1년 연기' })).toBeInTheDocument();
    expect(summary.getByRole('row', { name: '은퇴 나이 60세 61세' })).toBeInTheDocument();
    expect(summary.getByRole('row', { name: '목표 월 생활비 300만원 300만원' })).toBeInTheDocument();
    expect(summary.getByRole('row', { name: '계산상 지속 가능액 250만원 340만원' })).toBeInTheDocument();
    expect(summary.getByRole('row', { name: '목표와의 차이 50만원 부족 40만원 여유' })).toBeInTheDocument();
    expect(diagnosis.getByText(/설정된 은퇴 전 납입은 연기한 기간에도 계속 반영됩니다/)).toBeInTheDocument();
    expect(diagnosis.queryByText(/추가 근로소득을 가정하지 않으며/)).not.toBeInTheDocument();
    expect(diagnosis.getByText(/원본 계획은 수정하거나 저장하지 않습니다/)).toBeInTheDocument();
    expect(apply).not.toHaveBeenCalled();
    expect(params).toEqual(before);
  });

  test('기대수명 전 마지막 은퇴 나이에서는 연기를 막고 이유를 표시한다', () => {
    vi.stubGlobal('Worker', PreviewWorker);
    const atLimit = { ...params, userProfile: { ...params.userProfile, retirementAge: 89 } };
    render(<DashboardSection params={atLimit} result={{ ...result, calculatedTargetSpending: 2_500_000 }} />);
    expect(screen.getByRole('button', { name: '1년 더 일하면?' })).toBeDisabled();
    expect(screen.getByText('은퇴 나이는 기대수명보다 낮아야 하므로 1년 연기할 수 없습니다.')).toBeInTheDocument();
    expect(PreviewWorker.last).toBeUndefined();
  });

  test('이미 지난 은퇴 나이는 1년 더 일하는 비교로 제시하지 않는다', () => {
    vi.stubGlobal('Worker', PreviewWorker);
    const retired = { ...params, userProfile: { ...params.userProfile, currentAge: 65, retirementAge: 60 } };
    render(<DashboardSection params={retired} result={{ ...result, calculatedTargetSpending: 2_500_000 }} />);
    expect(screen.getByRole('button', { name: '1년 더 일하면?' })).toBeDisabled();
    expect(screen.getByText('이미 지난 은퇴 나이는 1년 연기해 비교할 수 없습니다.')).toBeInTheDocument();
    expect(PreviewWorker.last).toBeUndefined();
  });

  test('작업자 오류를 알리고 다시 계산할 수 있다', () => {
    vi.stubGlobal('Worker', PreviewWorker);
    render(<DashboardSection params={params} result={{ ...result, calculatedTargetSpending: 2_500_000 }} />);
    fireEvent.click(screen.getByRole('button', { name: '1년 더 일하면?' }));
    const failed = PreviewWorker.last!;
    act(() => failed.onmessage?.({ data: { kind: 'error' } } as MessageEvent));
    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('비교 계산을 완료하지 못했습니다');
    fireEvent.click(screen.getByRole('button', { name: '비교 다시 계산' }));
    expect(PreviewWorker.last).not.toBe(failed);
    expect(screen.getByRole('status')).toHaveTextContent('비교 계산 중');
  });

  test('입력이 바뀌면 진행 중인 비교를 폐기하고 늦은 응답을 무시한다', () => {
    vi.stubGlobal('Worker', PreviewWorker);
    const current = { ...result, calculatedTargetSpending: 2_500_000 };
    const { rerender } = render(<DashboardSection params={params} result={current} />);
    fireEvent.click(screen.getByRole('button', { name: '1년 더 일하면?' }));
    const old = PreviewWorker.last!;
    rerender(<DashboardSection params={{ ...params, userProfile: { ...params.userProfile, retirementAge: 61 } }} result={current} />);
    expect(old.terminate).toHaveBeenCalledOnce();
    act(() => old.onmessage?.({ data: { kind: 'done', sustainableMonthly: 3_400_000 } } as MessageEvent));
    expect(screen.queryByRole('columnheader', { name: '1년 연기' })).not.toBeInTheDocument();
  });

  test('입력이 같은 다른 시나리오로 전환하면 이전 비교 요청을 폐기한다', () => {
    vi.stubGlobal('Worker', PreviewWorker);
    const current = { ...result, calculatedTargetSpending: 2_500_000 };
    const { rerender } = render(<DashboardSection scenarioId="first" params={params} result={current} />);
    fireEvent.click(screen.getByRole('button', { name: '1년 더 일하면?' }));
    const old = PreviewWorker.last!;

    rerender(<DashboardSection scenarioId="second" params={params} result={current} />);
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(screen.queryByText('비교 계산 중…')).not.toBeInTheDocument();
    act(() => old.onmessage?.({ data: { kind: 'done', sustainableMonthly: 3_400_000 } } as MessageEvent));
    expect(screen.queryByRole('columnheader', { name: '1년 연기' })).not.toBeInTheDocument();
  });
});

describe('DashboardSection - IA 순서', () => {
  test('현재 계획 분석을 표시하고 자동 추천 영역은 표시하지 않는다', () => {
    const { container } = render(
      <DashboardSection params={params} result={result} recommendation={recommendation} />
    );

    expect(screen.queryByRole('heading', { name: '현재 계획 진단' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'NextLife 추천' })).not.toBeInTheDocument();
    expect(screen.queryByText('나는 지금 괜찮은지, 무엇이 가장 취약한지부터 확인하세요.'))
      .not.toBeInTheDocument();
    expect(screen.queryByText('목표에 가장 가까운 최종 전략과 현재 계획에서 바뀌는 점만 비교합니다.'))
      .not.toBeInTheDocument();
    expect(screen.getByLabelText('현재 계획 분석')).toBeInTheDocument();
    expect(container.querySelector('section[aria-label="NextLife 추천"]')).toBeNull();
    expect(container.textContent).toContain('계획의 근거');
  });

  test('「계획의 근거」 안은 자산 흐름 → 시장 변동 검증 → 계획 상세 수치 순이다', () => {
    const { container } = render(
      <DashboardSection params={params} result={result} recommendation={recommendation} />
    );

    const text = container.textContent ?? '';
    const chartIdx = text.indexOf('자산 흐름');
    const riskIdx = text.indexOf('시장 변동 검증');
    const detailIdx = text.indexOf('계획 상세 수치');

    expect(chartIdx).toBeGreaterThanOrEqual(0);
    expect(riskIdx).toBeGreaterThan(chartIdx);
    expect(detailIdx).toBeGreaterThan(riskIdx);
  });

  test('무엇부터 바꿔야 하나 섹션을 표시하지 않는다', () => {
    const { container } = render(
      <DashboardSection params={params} result={result} recommendation={recommendation} />
    );
    expect(container.textContent).not.toContain('무엇부터 바꿔야 하나');
    expect(container.textContent).toContain('실행 로드맵');
  });

  // 「결과 요약」은 진단 카드가 이미 말한 판정·확률·목표 생활비·기말자산을 다른 이름으로 다시
  // 말했고, 체크리스트는 「NextLife 추천」과 다른 축(평생 효용)으로 두 번째 추천을 냈다.
  test('중복이던 결과 요약·효용 점수·두 번째 추천은 더 이상 렌더되지 않는다', () => {
    render(<DashboardSection params={params} result={result} recommendation={recommendation} />);

    expect(screen.queryByText('결과 요약')).not.toBeInTheDocument();
    expect(screen.queryByText('정량 목표 성공 확률')).not.toBeInTheDocument();
    expect(screen.queryByText('현재 전략 평균 실제 소비')).not.toBeInTheDocument();
    expect(screen.queryByText(/평생 효용/)).not.toBeInTheDocument();
    expect(screen.queryByText(/AI 추천 전략/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '추천안 결과 보기' })).not.toBeInTheDocument();
  });

  // 100%도 미래 보장으로 읽히지 않게 표시는 「시뮬레이션 성공률」로 한정한다.
  test('진단 확률은 판정 의미가 드러나는 목표 달성 확률로 부른다', () => {
    render(<DashboardSection params={params} result={result} recommendation={recommendation} />);

    expect(screen.getByText('목표 달성 확률')).toBeInTheDocument();
    expect(screen.queryByText('시뮬레이션 성공률')).not.toBeInTheDocument();
    expect(screen.queryByText('현재 목표 달성률')).not.toBeInTheDocument();
    expect(screen.queryByText('목표 성공확률')).not.toBeInTheDocument();
  });

  // LLM 조언 패널을 걷어냈으므로 결과 화면은 네트워크를 전혀 타지 않아야 한다. 남아 있으면
  // 화면에 보이지도 않는 응답을 위해 매 렌더 요청이 나간다.
  test('AI 조언 API를 호출하지 않는다', () => {
    const fetchSpy = vi.fn().mockResolvedValue(makeStreamResponse([JSON.stringify({ response: '안내 문구' })]));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      render(<DashboardSection params={params} result={result} recommendation={recommendation} />);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('Monte Carlo 전에는 고정소득 충당률을 목표 달성 확률로 표시하지 않는다', () => {
    const assetFundedResult: SimulationResult = {
      ...result,
      goalAchievementRate: 30,
      depletionAge: null,
      yearlyResults: result.yearlyResults.map((row) => ({ ...row, unmetSpending: 0 })),
    };

    render(<DashboardSection params={params} result={assetFundedResult} monteCarloStatus="running" />);

    const diagnosis = screen.getByLabelText('현재 계획 분석');
    expect(within(diagnosis).getByText('계산 중')).toBeInTheDocument();
    expect(within(diagnosis).queryByText(/30%/)).not.toBeInTheDocument();
    expect(within(diagnosis).getByText(/기준 시나리오에서는/)).toBeInTheDocument();
  });

  test('진단 섹션을 제거해도 실행 로드맵을 표시한다', () => {
    const { container } = render(
      <DashboardSection params={params} result={result} recommendation={recommendation} />
    );
    const text = container.textContent ?? '';
    expect(text).not.toContain('무엇부터 바꿔야 하나');
    expect(text).toContain('실행 로드맵');
  });

  // 「계획의 근거」를 한 번 여는 것으로 끝나야 한다. 예전에는 세금 표 하나를 보는 데
  // <details> → 그룹 → Collapse까지 세 번을 열어야 했다.
  test('안쪽에 또 다른 접힘을 두지 않는다', () => {
    render(
      <DashboardSection params={params} result={result} recommendation={recommendation} />
    );

    const evidence = screen.getByText('계획의 근거').closest('details');
    expect(evidence).not.toBeNull();
    expect(evidence?.querySelectorAll('details')).toHaveLength(0);
    expect(screen.getByText('세금 및 건강보험료 (은퇴 이후 연평균)')).toBeInTheDocument();
  });

  test('계획의 근거 토글은 열기와 닫기 동작을 글로 안내한다', () => {
    const { container } = render(
      <DashboardSection params={params} result={result} recommendation={recommendation} />
    );

    const details = container.querySelector('details');
    expect(details).not.toHaveAttribute('open');
    expect(screen.getByText('자세히 보기')).toBeInTheDocument();
    expect(screen.getByText('접기')).toBeInTheDocument();

    fireEvent.click(container.querySelector('summary')!);

    expect(details).toHaveAttribute('open');
  });

  test('자산 추이 차트는 기본으로 자산 구성을 표시한다', () => {
    render(<DashboardSection params={params} result={result} recommendation={recommendation} />);
    expect(screen.getByText(/자산 추이 시뮬레이션 \(현재 ~ 90세\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /주식\/ETF 자산/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: '자산 구성 상세보기' })).not.toBeInTheDocument();
  });

  test('소득·지출 구성은 키보드로 전환된다', async () => {
    const user = userEvent.setup();
    render(<DashboardSection params={params} result={result} recommendation={recommendation} />);
    const spending = screen.getByRole('button', { name: '지출 구성' });
    spending.focus();
    await user.keyboard('{Enter}');
    expect(spending).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/은퇴 후 연령별 월 생활비 재원 구성/)).toBeInTheDocument();
  });

  test('소득·지출 구성은 한 자리에서 탭으로 전환된다', () => {
    render(<DashboardSection params={params} result={result} recommendation={recommendation} />);

    const incomeTab = screen.getByRole('button', { name: '소득 구성' });
    const spendingTab = screen.getByRole('button', { name: '지출 구성' });
    expect(incomeTab).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/연령별 소득원 구성/)).toBeInTheDocument();

    fireEvent.click(spendingTab);

    expect(spendingTab).toHaveAttribute('aria-pressed', 'true');
    expect(incomeTab).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/은퇴 후 연령별 월 생활비 재원 구성/)).toBeInTheDocument();
    expect(screen.queryByText(/연령별 소득원 구성/)).not.toBeInTheDocument();
  });

  // 진단 카드의 「가장 큰 위험」은 riskAlerts[0]의 제목이고, 위험 카드 목록은 그 항목의
  // 설명과 대응까지 보여준다. 요약 → 상세 관계이므로 제목이 두 번 나오는 것은 의도다.
  test('가장 큰 위험은 진단 카드가 제목으로, 위험 카드가 상세로 말한다', () => {
    const riskParams: SimulationParams = {
      ...params,
      userProfile: { ...params.userProfile, retirementAge: 65 },
      withdrawalPlan: { nationalPensionStartAge: 65 },
    };
    const riskyResult: SimulationResult = {
      ...result,
      yearlyResults: [makeYearlyResult({ age: 65, nationalPensionIncome: 12000000, hasTaxWarning: true })],
    };

    render(<DashboardSection params={riskParams} result={riskyResult} recommendation={recommendation} />);

    const diagnosis = screen.getByLabelText('현재 계획 분석');
    expect(within(diagnosis).getByText('금융소득종합과세 진입 가능성')).toBeInTheDocument();
    expect(screen.getAllByText('금융소득종합과세 진입 가능성').length).toBeGreaterThanOrEqual(2);
  });
});

// 자동 채움(applyAiSentinels)은 사용자가 미정으로 둔 축을 추천값으로 채워 engine.run에
// 넘긴다 — 화면의 숫자가 사용자가 입력한 적 없는 값을 포함한다는 뜻이다. 예전에는 추천
// 체크리스트의 "이미 반영됨" 블록이 그 사실을 말했고, 그 블록을 없앤 뒤에는 진단 카드가 말한다.
describe('DashboardSection - 자동 반영된 설정 표기', () => {
  const diagnosis = () => screen.getByLabelText('현재 계획 분석');

  test('자동으로 채운 축이 있으면 진단 카드가 그 축을 밝힌다', () => {
    render(
      <DashboardSection
        params={params} result={result} recommendation={recommendation}
        sentinels={{
          compiled: { params, utilityConfig: { weights: {} } } as never,
          appliedFields: ['nationalPensionStartAge', 'assetSellOrderStrategy'],
          appliedValues: {},
        }}
      />
    );

    expect(diagnosis().textContent).toMatch(/자동으로 반영했습니다/);
    expect(diagnosis().textContent).toMatch(/국민연금 개시 나이/);
    expect(diagnosis().textContent).toMatch(/자산 매도 순서/);
  });

  test('자동으로 채운 축이 없으면 그 줄을 렌더하지 않는다', () => {
    render(
      <DashboardSection
        params={params} result={result} recommendation={recommendation}
        sentinels={{
          compiled: { params, utilityConfig: { weights: {} } } as never,
          appliedFields: [],
          appliedValues: {},
        }}
      />
    );

    expect(diagnosis().textContent).not.toMatch(/자동으로 반영했습니다/);
  });
});

// **엔진이 계산해 두고도 화면이 침묵하던 값.**
//
// SimulationEngine.run은 'target' 전략에서도 findMaxSustainableValue로 "월 얼마까지 쓸 수
// 있는가"를 계산해 calculatedTargetSpending에 담는다. 그런데 배너 조건이
// spendingStrategy === 'max_sustainable'로 묶여 있어, 고정 생활비로 계획한 사용자는
// 상속 목표가 0원인데 수억을 남기거나 반대로 자산이 고갈되는데도 아무 말을 듣지 못했다.
// 「생활비 배분」을 고르면 목표 생활비가 나이대별로 달라진다. 진단 카드는 **은퇴 직후
// 구간의 금액**을 보여주고, 구간 전체는 바로 아래에서 편다.
//
// 예전에는 이 칸이 전 구간 평균(SimulationMetricsCalculator의 average(goalMonthly))을
// 「월 생활비 목표(평균)」이라는 이름으로 보여줬다. 평균이라고 밝혀 두어도 300만원을 입력한
// 사용자가 첫 화면에서 261만원을 보면 「내가 설정한 값이 왜 다르지」로 읽는다.
describe('DashboardSection - 연령대별 생활비 배분 공개', () => {
  const curved: SimulationParams = { ...params, spendingCurve: resolveSpendingCurve('care_heavy') };

  test('곡선이 있으면 은퇴 직후 구간의 금액을 보여준다', () => {
    render(<DashboardSection params={curved} result={result} />);

    // 완만한 감소형(1 / 0.93 / 0.88), 기준 300만원, 은퇴 60세 → 첫 구간은 배수 1.0.
    expect(planFact('은퇴 초기 생활비')).toBe('300만원');
  });

  // 평균을 KPI 자리에서 내린 것이지 계산에서 지운 것이 아니다. 그러나 이 카드가 그 숫자를
  // 다시 말하기 시작하면 같은 회귀가 되돌아온다.
  test('평균값을 KPI 자리에 다시 세우지 않는다', () => {
    render(<DashboardSection params={curved} result={result} />);

    expect(within(screen.getByLabelText('현재 계획')).queryByText(/평균/)).not.toBeInTheDocument();
  });

  test('곡선이 없으면 구간을 나열하지 않고 목표 금액 하나만 보여준다', () => {
    render(<DashboardSection params={params} result={result} />);

    expect(planFact('월 생활비 목표')).toBeTruthy();
    expect(screen.queryByTestId('spending-band-note')).not.toBeInTheDocument();
  });
});

describe('DashboardSection - 지속가능 생활비 제안 배너', () => {
  test('지속가능 생활비는 목표액과 분리해 엔진 역산액을 표시한다', () => {
    const tightResult: SimulationResult = { ...result, calculatedTargetSpending: 2160000 };

    render(<DashboardSection params={params} result={tightResult} />);

    // 지속가능액(216만)은 과소비 배너가, 사용자가 세운 목표(300만)는 진단 카드가 말한다.
    // 둘이 같은 카드에 붙어 있으면 어느 쪽이 "내가 정한 값"인지 구분되지 않는다.
    expect(screen.getByText(/지속하기 어렵습니다/)).toBeInTheDocument();
    expect(screen.getAllByText(/216만원/).length).toBeGreaterThan(0);
    expect(planFact('월 생활비 목표')).toBe('300만원');
  });

  test('여유가 있어도 행동을 권하지 않고 계산상 상한으로 표시한다', () => {
    const richResult: SimulationResult = { ...result, calculatedTargetSpending: 4420000 };

    render(<DashboardSection params={params} result={richResult} />);

    expect(screen.getAllByText(/442만원/).length).toBeGreaterThan(0);
    expect(screen.getByText('계산상 최대 지속 가능 생활비')).toBeInTheDocument();
    expect(screen.queryByText(/더 쓸 수 있습니다/)).not.toBeInTheDocument();
  });

  test('목표가 지속 불가능하면 줄여야 할 금액을 경고한다', () => {
    const tightResult: SimulationResult = { ...result, calculatedTargetSpending: 2400000 };

    render(<DashboardSection params={params} result={tightResult} />);

    expect(screen.getAllByText(/240만원/).length).toBeGreaterThan(0);
    expect(screen.getByText(/지속하기 어렵습니다/)).toBeInTheDocument();
  });

  // **같은 화면이 「목표 달성 확률 71%」를 말하고 있다.** 기준 없이 금액만 놓으면 사용자는
  // 그 확률을 이 금액에도 적용해 「442만원을 써도 71%는 된다」로 읽는다. 그 값은 결정론
  // 이진탐색의 한계값이라 확률과 아무 관계가 없다.
  test('두 배너 모두 그 금액이 어느 세계의 값인지 밝힌다', () => {
    for (const calculatedTargetSpending of [4420000, 2400000]) {
      const { unmount } = render(
        <DashboardSection params={params} result={{ ...result, calculatedTargetSpending }} />
      );

      const note = screen.getByTestId('sustainable-basis-note');
      expect(note).toHaveTextContent('현재 수익률과 연금, 물가, 기대수명 가정이 그대로 유지될 경우');
      expect(note).toHaveTextContent('90세까지');
      expect(note).toHaveTextContent('권장 생활비를 의미하지 않습니다');
      unmount();
    }
  });

  test('차이가 미미하면 배너를 띄우지 않는다', () => {
    const closeResult: SimulationResult = { ...result, calculatedTargetSpending: 3100000 };

    render(<DashboardSection params={params} result={closeResult} />);

    expect(screen.queryByText(/더 쓸 수 있습니다/)).not.toBeInTheDocument();
    expect(screen.queryByText(/지속하기 어렵습니다/)).not.toBeInTheDocument();
  });

  // max_sustainable은 이미 그 값이 실제 생활비로 적용된 상태라, 「평생 소비 최적화 결과」
  // 배너가 담당한다. 두 배너가 같은 숫자를 두 번 말하면 안 된다.
  test('max_sustainable 전략에서는 제안 배너 대신 역산 결과 배너만 보여준다', () => {
    const maxSusParams: SimulationParams = { ...params, spendingStrategy: 'max_sustainable' };
    const maxSusResult: SimulationResult = { ...result, calculatedTargetSpending: 4420000 };

    render(<DashboardSection params={maxSusParams} result={maxSusResult} />);

    expect(screen.queryByText(/더 쓸 수 있습니다/)).not.toBeInTheDocument();
    expect(screen.getByText('평생 소비 최적화 결과')).toBeInTheDocument();
  });
});

describe('DashboardSection - 평생 소비 최적화 결과 배너', () => {
  const curve = { breakpointAges: [70, 80], multipliers: [1.2, 1.0, 0.8] };
  const optimizedParams = (overrides: Partial<SimulationParams> = {}): SimulationParams => ({
    ...params,
    spendingStrategy: 'max_sustainable',
    userProfile: { ...params.userProfile, retirementAge: 60, expectancy: 90 },
    ...overrides,
  });
  const optimizedResult: SimulationResult = { ...result, calculatedTargetSpending: 5_000_000 };

  // 배너 안으로 범위를 좁힌다 — 대시보드의 다른 조각에도 리스트와 성공률 문구가 있다.
  const banner = () => screen.getByText('평생 소비 최적화 결과').closest('div')!;
  const bannerItems = () => within(banner()).queryAllByRole('listitem').map((el) => el.textContent);

  test('곡선이 없으면 단일 금액을 말한다', () => {
    render(<DashboardSection params={optimizedParams()} result={optimizedResult} />);

    expect(screen.getByText('평생 소비 최적화 결과')).toBeInTheDocument();
    expect(bannerItems()).toEqual([]);
  });

  test('곡선이 있으면 연령 구간별 금액을 나열한다', () => {
    render(
      <DashboardSection params={optimizedParams({ spendingCurve: curve })} result={optimizedResult} />
    );

    const items = bannerItems();
    expect(items).toHaveLength(3);
    expect(items[0]).toMatch(/60~69세/);
    expect(items[2]).toMatch(/80~90세/);
  });

  test('목표 상속자산이 있으면 그 금액을 남긴다고 말한다', () => {
    render(
      <DashboardSection
        params={optimizedParams({ spendingCurve: curve, assetFloor: 100_000_000 })}
        result={optimizedResult}
      />
    );

    expect(screen.getByText(/90세에/)).toBeInTheDocument();
  });

  test('역산액이 최소 생활비에 못 미치면 경고한다', () => {
    render(
      <DashboardSection
        params={optimizedParams({
          spendingCurve: curve, // 최저 구간 = 5,000,000 × 0.8 = 400만원
          strategy: { ...DEFAULT_RETIREMENT_STRATEGY, minMonthlySpending: 4_500_000 },
        })}
        result={optimizedResult}
      />
    );

    expect(screen.getByText('역산된 생활비가 최소 기준에 못 미칩니다')).toBeInTheDocument();
  });

  test('최소 생활비를 충족하면 경고하지 않는다', () => {
    render(
      <DashboardSection
        params={optimizedParams({
          spendingCurve: curve,
          strategy: { ...DEFAULT_RETIREMENT_STRATEGY, minMonthlySpending: 3_000_000 },
        })}
        result={optimizedResult}
      />
    );

    expect(screen.queryByText('역산된 생활비가 최소 기준에 못 미칩니다')).not.toBeInTheDocument();
  });

  // successRate가 아니라 spendingSuccessRate를 쓴다. 목표 상속자산을 정하면 엔진이 그 선
  // 아래로 인출을 막아 고갈이 구조적으로 일어나지 않으므로 successRate는 거의 항상 100%다
  // (하니스 실측: 자산 보존 100% / 생활 유지 43%). 배너의 주장이 "이만큼 쓸 수 있다"이므로
  // 물어야 할 확률은 "그 금액을 실제로 다 쓰는 비율"이다.
  test('확률은 자산 보존율이 아니라 생활 유지율을 말한다', () => {
    const { rerender } = render(
      <DashboardSection params={optimizedParams()} result={optimizedResult} monteCarloStatus="running" />
    );
    expect(banner().textContent).not.toMatch(/유지할 확률/);

    rerender(
      <DashboardSection
        params={optimizedParams()} result={optimizedResult}
        monteCarloStatus="done"
        // 배너는 successRate만 읽지만, 같은 화면의 MonteCarloSection이 나머지 필드를
        // 렌더하므로 실제 결과 형태를 그대로 넘긴다.
        monteCarlo={{
          trials: 1000, seed: 20260101, successAge: 90,
          // 목표 상속자산이 고갈을 막아 성공률은 100%지만, 그 금액을 온전히 쓰는 것은
          // 43%뿐인 상황(하니스 실측 형태).
          successRate: 1, spendingSuccessRate: 0.43, goalSuccessProbability: 0.43,
          goalFailure: NO_GOAL_FAILURE, goalConditions: LEGACY_GOAL_CONDITIONS,
          plannedMonthlySpending: 2230000,
          endingAssets: { p10: 0, p50: 1, p90: 2 },
          assetBands: [], depletion: { count: 0, earliestAge: null, medianAge: null },
          deterministicEndingAssets: 1,
        }}
      />
    );
    // 위험 분석 섹션도 같은 확률을 말하므로 배너 안으로 좁혀서 본다.
    // successRate 100%가 아니라 spendingSuccessRate 43%를 말해야 한다.
    expect(banner().textContent).toMatch(/43%/);
    expect(banner().textContent).not.toMatch(/100%/);
  });
});

// 국민연금(월 180만)만 등록하고 투자자산을 하나도 넣지 않은 계획.
// 엔진이 첫 해에 depletionAge를 잡으므로, 화면 전체가 "51세에 자산이 고갈될 위험"이라고
// 말하던 것이 이 스위트가 막는 회귀다.
describe('DashboardSection - 투자자산 미보유 계획', () => {
  const noAssetParams: SimulationParams = {
    ...params,
    userProfile: { currentAge: 50, retirementAge: 60, expectancy: 90, targetMonthlySpending: 3500000 },
    assets: [],
    privatePensions: [],
    nationalPension: { expectedMonthlyAmount: 1800000 },
  };

  const noAssetResult: SimulationResult = {
    ...result,
    yearlyResults: [
      sharedYearlyResult({ age: 51, totalAssets: 0 }),
      sharedYearlyResult({ age: 65, totalAssets: 0, nationalPensionIncome: 21600000 }),
      sharedYearlyResult({ age: 90, totalAssets: 0 }),
    ],
    depletionAge: 51,
    endingAssets: 0,
    retirementScore: 32,
    retirementGrade: '위험',
    goalAchievementRate: 55,
    utility: { ...utility, score: 32 },
  };

  // 엔진은 첫 해에 depletionAge=51을 잡는다. 화면이 그것을 그대로 결론으로 말하면
  // "51세에 자산이 고갈되는 계획"이 되는데, 실제로는 굴릴 투자자산을 처음부터 넣지 않은 것뿐이다.
  test('고갈이 아니라 투자자산 미보유로 말한다', () => {
    render(<DashboardSection params={noAssetParams} result={noAssetResult} />);

    expect(screen.getByText(/등록된 투자자산이 없어 자산 잔액은 0원으로 유지됩니다/)).toBeInTheDocument();
    expect(screen.queryByText(/51세에 자산이 고갈될 위험/)).not.toBeInTheDocument();
    expect(screen.queryByText(/51세에 투자자산이 모두 소진/)).not.toBeInTheDocument();
  });

  test('자산 추이 차트가 0원 축 대신 안내를 보여주고 상세보기 토글을 숨긴다', () => {
    render(<DashboardSection params={noAssetParams} result={noAssetResult} />);

    expect(screen.getByText(/자산 추이를 표시할 수 없습니다/)).toBeInTheDocument();
    // 펼칠 구성(주식/연금/ISA/현금)이 전부 0원이라 토글이 있어도 아무 일이 일어나지 않는다.
    expect(screen.queryByRole('button', { name: '자산 구성 상세보기' })).not.toBeInTheDocument();
  });

  // 계획 판정(투자자산 소진 / 생활비 부족 / 유지됨)은 이 카드가 말하지 않는다. 같은 사실을
  // 계획 진단 줄과 「생활비 재원 구성」 캡션, 「계획 상세 수치」가 이미 말하고 있어, 차트
  // 머리의 배지는 가장 좁은 자리에서 같은 말을 반복하며 시선만 먼저 가져갔다.
  test('자산 추이 차트 머리에 계획 판정 배지를 두지 않는다', () => {
    render(<DashboardSection params={params} result={result} />);

    const header = screen.getByText(/자산 추이 시뮬레이션/).closest('div');
    expect(header).not.toBeNull();
    expect(header!.textContent).not.toMatch(/투자자산 소진|생활비 부족|안정적인 노후 자산 유지됨/);
  });

  test('실행 로드맵에서 없는 계좌의 인출 개시와 고갈 노드를 그리지 않는다', () => {
    render(<DashboardSection params={noAssetParams} result={noAssetResult} />);

    expect(screen.queryByText('일반자산 인출 개시')).not.toBeInTheDocument();
    expect(screen.queryByText('사적연금 수령 개시')).not.toBeInTheDocument();
    expect(screen.queryByText('자산 고갈 예상')).not.toBeInTheDocument();
    expect(screen.getByText('퇴직')).toBeInTheDocument();
  });

  // 인출할 자산이 없는 계획에 "인출 전략을 검토하라"고 하면 할 수 없는 일을 시키는 것이 된다.
  test('과소비 배너가 인출 전략 대신 저축·은퇴 시점을 제안한다', () => {
    const overspendingResult: SimulationResult = { ...noAssetResult, calculatedTargetSpending: 1910000 };

    render(<DashboardSection params={noAssetParams} result={overspendingResult} />);

    expect(screen.getByText(/지속하기 어렵습니다/)).toBeInTheDocument();
    expect(screen.getByText(/추가 저축·투자로 자산을 마련해야 합니다/)).toBeInTheDocument();
    expect(screen.queryByText(/인출 전략을 다시 검토/)).not.toBeInTheDocument();
  });
});

// 다른 KPI는 전부 "결과가 이렇다"만 말한다. 사용자가 행동으로 옮길 숫자(얼마가 모자라고
// 얼마를 더 준비해야 하는가)가 화면 어디에도 없었다.
describe('DashboardSection - 현재 계획을 유지하면 요약 카드', () => {
  const shortParams: SimulationParams = {
    ...params,
    userProfile: { currentAge: 55, retirementAge: 60, expectancy: 62, targetMonthlySpending: 3500000 },
  };

  const shortResult: SimulationResult = {
    ...result,
    yearlyResults: [60, 61, 62].map((age) =>
      makeYearlyResult({ age, spending: 1910000 * 12 })
    ),
  };

  test('부족액이 있으면 부족 생활비·기간·필요 자산과 가정 각주를 보여준다', () => {
    render(<DashboardSection params={shortParams} result={shortResult} />);

    expect(screen.getByText('현재 계획을 유지하면')).toBeInTheDocument();
    expect(screen.getByText('계획 기준 평균 부족액')).toBeInTheDocument();
    expect(screen.getByText('부족 기간')).toBeInTheDocument();
    expect(screen.getByText('추가로 필요한 자산')).toBeInTheDocument();
    // 가정을 밝히지 않으면 사용자가 확정된 목표 금액으로 읽는다.
    expect(screen.getByText(/수익률이 물가상승률과 같다고 볼 때/)).toBeInTheDocument();
  });

  test('부족액이 없으면 카드를 렌더링하지 않는다', () => {
    const enoughResult: SimulationResult = {
      ...shortResult,
      yearlyResults: [60, 61, 62].map((age) => makeYearlyResult({ age, spending: 3500000 * 12 })),
    };

    render(<DashboardSection params={shortParams} result={enoughResult} />);

    expect(screen.queryByText('현재 계획을 유지하면')).not.toBeInTheDocument();
  });

  // **리포트가 "목표 월 350만원"과 "부족 생활비 월 평균 0원"을 나란히 찍은 상황.**
  //
  // 「평생 소비 최적화」는 목표를 지속가능액으로 낮춰 잡는다. 계획 기준으로만 보면 부족이
  // 0이라 문제 없는 계획으로 읽히지만, 사용자가 세운 목표에는 매달 118만원이 모자란다.
  describe('평생 소비 최적화 계획', () => {
    const optimizedParams: SimulationParams = {
      ...shortParams,
      spendingStrategy: 'max_sustainable',
    };
    const optimizedResult: SimulationResult = {
      ...result,
      calculatedTargetSpending: 2320000,
      yearlyResults: [60, 61, 62].map((age) => makeYearlyResult({ age, spending: 2320000 * 12 })),
    };

    test('목표 기준 부족을 별도 블록으로 보여준다', () => {
      render(<DashboardSection params={optimizedParams} result={optimizedResult} />);

      expect(screen.getByText('목표 생활비 기준')).toBeInTheDocument();
      expect(screen.getAllByText('지속가능 생활비').length).toBeGreaterThan(0);
      expect(screen.getByText('목표 대비 평균 부족액')).toBeInTheDocument();
    });

    // 예전에는 이 계획에서 "부족 생활비 월 평균 0원 / 부족 기간 3년"이 찍혔다 —
    // 이진탐색 잔차를 부족으로 셌고 금액은 표시 단위 아래라 0원으로 보였기 때문이다.
    test('계획 기준 부족 블록은 띄우지 않고 유지 가능하다고 말한다', () => {
      render(<DashboardSection params={optimizedParams} result={optimizedResult} />);

      expect(screen.queryByText('계획한 생활비조차 채우지 못하는 구간')).not.toBeInTheDocument();
      expect(screen.queryByText('부족 기간')).not.toBeInTheDocument();
      expect(screen.getByText(/기준 수익률이 실현된다는 가정에서는/)).toBeInTheDocument();
    });
  });
});

// 예전에는 로드맵만 추천안을 그려서, KPI·차트가 현재 설정을 보여주는데 로드맵은 추천 나이를
// 말했다. 지금 이 화면의 모든 숫자는 현재 계획 하나를 기준으로 하므로 로드맵도 같아야 한다.
// (추천안의 연령별 일정은 「NextLife 추천」 카드의 "달라지는 점"이 담당한다.)
describe('DashboardSection - 실행 로드맵은 언제나 현재 계획 기준이다', () => {
  const earlyPensionPlan: CompleteWithdrawalPlan = {
    privatePensionMonthlyTarget: 0,
    nationalPensionStartAge: 60, // 현재 설정(65)에서 조기수령으로 당겨짐
    assetSellOrderStrategy: 'input_order',
    isaMaturityDestination: 'pension',
    generalAssetWithdrawalStartAge: 60,
    monthlySpendingMultiplier: 1,
  };
  const rec: StrategyRecommendation = { ...recommendation, recommendedPlan: earlyPensionPlan };

  test('추천안이 있어도 현재 설정 기준으로 그리고 변경 배지를 붙이지 않는다', () => {
    render(<DashboardSection params={params} result={result} recommendation={rec} />);

    expect(screen.getByText(/현재 설정 기준/)).toBeInTheDocument();
    expect(screen.queryByText(/AI 추천 전략 기준/)).not.toBeInTheDocument();
    expect(screen.queryByText(/현재 65세 → 추천 60세/)).not.toBeInTheDocument();
    // 국민연금은 현재 설정인 65세 노드에 있어야 한다.
    expect(screen.getByText('65세')).toBeInTheDocument();
  });
});

// C3: "현재 계획 진단" 섹션의 두 가지 결정을 고정한다.
//   (1) 표시하는 확률이 goalSuccessProbability인가 (spendingSuccessRate 대체 금지)
//   (2) 신호등 임계값이 computePlanConfidence의 밴드를 쓰는가 (인라인 0.9/0.7 금지)
// 두 값을 일부러 크게 벌리고, 옛 임계값과 새 임계값의 판정이 갈리는 0.85를 쓴다.
describe('DashboardSection - 현재 계획 진단', () => {
  const diagnosis = () => screen.getByLabelText('현재 계획 분석');

  const monteCarloWith = (goal: number, spending: number) => ({
    trials: 1000, seed: 20260101, successAge: 90,
    successRate: 1,
    spendingSuccessRate: spending,
    goalSuccessProbability: goal,
    goalFailure: NO_GOAL_FAILURE, goalConditions: LEGACY_GOAL_CONDITIONS,
    plannedMonthlySpending: 3_000_000,
    endingAssets: { p10: 0, p50: 1, p90: 2 },
    assetBands: [], depletion: { count: 0, earliestAge: null, medianAge: null },
    deterministicEndingAssets: 1,
  });

  test('생활 유지율이 아니라 목표 성공확률을 표시한다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(0.85, 0.30)}
      />
    );

    // 두 지표는 정의가 다르다. 대체하면 목표를 못 지키는 계획이 안정적으로 보일 수 있다.
    expect(diagnosis().textContent).toMatch(/85%/);
    expect(diagnosis().textContent).not.toMatch(/30%/);
  });

  test('100%일 때 성공 횟수와 비보장 안내를 함께 표시한다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(1, 1)}
      />
    );

    expect(diagnosis()).toHaveTextContent('목표 달성 확률');
    expect(diagnosis()).toHaveTextContent('1,000회 중 1,000회가 판정 조건 충족');
    expect(diagnosis()).toHaveTextContent('미래를 보장하지 않습니다');
  });

  // 요구 ④: 시행 수와 신뢰수준을 «함께» 명시한다. 시행 수만으로는 그 정밀도를 알 수 없고,
  // 구간만으로는 무엇으로 얻은 정밀도인지 알 수 없다.
  test('목표 달성 확률 옆에 신뢰구간을 함께 표시한다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(0.85, 0.85)}
      />
    );

    // 1000회·85%의 Wilson 95% 구간은 82.65~87.08%다(독립 계산).
    expect(diagnosis()).toHaveTextContent('95% 신뢰구간 83~87%');
    expect(diagnosis()).toHaveTextContent('시행 횟수에 따른 추정의 불확실성');
    expect(diagnosis()).toHaveTextContent('판정 조건:');
  });

  // 전 시행 성공에서 「100~100%」로 찍히면 폭이 0이라는 거짓말이 된다.
  test('전 시행 성공이어도 구간이 한 점으로 뭉개지지 않는다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(1, 1)}
      />
    );

    expect(diagnosis()).toHaveTextContent('95% 신뢰구간 99.6~100.0%');
  });

  test('판정 전에는 신뢰구간을 표시하지 않는다', () => {
    render(
      <DashboardSection params={params} result={result} monteCarloStatus="running" />
    );

    expect(diagnosis()).not.toHaveTextContent('신뢰구간');
  });

  test('0.85는 computePlanConfidence 밴드에 따라 안정(🟢)으로 판정한다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(0.85, 0.85)}
      />
    );

    // 옛 인라인 임계값(>= 0.9)이라면 🟡이 된다. 도메인 밴드는 0.80 이상을 stable(green)로 본다.
    expect(diagnosis().textContent).toContain('🟢');
    expect(diagnosis().textContent).not.toContain('🟡');
  });

  // 판정하지 않은 목표를 밝히지 않으면 "판정하지 않음"이 "판정해서 통과함"으로 읽힌다.
  test('새 입력을 계산하는 동안 이전 결과의 목표 판정 안내를 숨긴다', () => {
    const previous = {
      ...monteCarloWith(0.9, 0.9),
      goalConditions: {
        ...LEGACY_GOAL_CONDITIONS,
        basis: 'selected_goals' as const,
        unmeasuredGoals: ['TAX_OPTIMIZATION' as const],
      },
    };
    const { rerender } = render(<DashboardSection params={params} result={result} monteCarloStatus="done" monteCarlo={previous} />);
    expect(diagnosis()).toHaveTextContent('반영되지 않은 목표: 세금 최소화');
    rerender(<DashboardSection params={{ ...params, userProfile: { ...params.userProfile, retirementAge: 62 } }} result={result} monteCarloStatus="running" monteCarlo={previous} />);
    expect(diagnosis()).not.toHaveTextContent('반영되지 않은 목표: 세금 최소화');
    expect(diagnosis()).toHaveTextContent('계산 중');
  });

  test('확률에 반영되지 않은 목표를 밝힌다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          goalConditions: {
            basis: 'selected_goals',
            requireSpendingTarget: true,
            requireAssetSurvival: false,
            terminalAssetGoal: 0,
            hardTerminalAssetGoal: 0,
            unmeasuredGoals: ['TAX_OPTIMIZATION', 'PENSION_OPTIMIZATION'],
            // 이 테스트는 미반영 목표 안내 문구만 검증한다. HARD 강도는 관여하지 않으므로
            // 전부 false — 값을 지어내 컴파일러만 조용히 시키지 않는다.
            hardRequirements: { spendingTarget: false, assetSurvival: false, terminalAsset: false },
            hardRequirementGoals: { spendingTarget: [], assetSurvival: [], terminalAsset: [] },
          },
        }}
      />
    );

    expect(diagnosis().textContent).toContain('반영되지 않은 목표: 세금 최소화, 연금 최대 활용');
  });

  // 「확률에 반영되지 않았다」와 「점수 산정 대상이 아니다」는 다른 사실이다. 연금·세금 목표는
  // 앞의 것만 참이고(점수 산식은 있다), 주거 안정은 둘 다 참이다. 뒤엣것을 밝히지 않으면
  // 그 목표의 0점이 「판정했는데 실패했다」로 읽힌다(known-issues 15번).
  test('점수 산정 대상이 아닌 목표는 0점이 실패가 아님을 함께 밝힌다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          goalConditions: {
            basis: 'selected_goals',
            requireSpendingTarget: true,
            requireAssetSurvival: false,
            terminalAssetGoal: 0,
            hardTerminalAssetGoal: 0,
            unmeasuredGoals: ['TAX_OPTIMIZATION', 'HOUSING_STABILITY'],
            // 점수 산정 대상 여부 안내를 검증하는 테스트라 HARD 강도는 무관하다. 전부 false.
            hardRequirements: { spendingTarget: false, assetSurvival: false, terminalAsset: false },
            hardRequirementGoals: { spendingTarget: [], assetSurvival: [], terminalAsset: [] },
          },
        }}
      />
    );

    const text = diagnosis().textContent ?? '';
    expect(text).toContain('반영되지 않은 목표: 세금 최소화, 주거 안정');
    // 점수 산정 대상이 아닌 것은 주거 안정«뿐»이다 — 세금 최소화까지 싸잡으면
    // 실제로 후보를 변별하고 있는 점수를 없는 것이라고 말하게 된다.
    expect(text).toContain('「주거 안정」은 점수 산정 대상이 아닙니다');
    expect(text).toContain('감점으로 이어지지는 않습니다');
    expect(text).not.toContain('「세금 최소화」은 점수 산정 대상');
  });

  test('점수 산식이 있는 목표만 미반영이면 점수 안내를 붙이지 않는다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          goalConditions: {
            basis: 'selected_goals',
            requireSpendingTarget: true,
            requireAssetSurvival: false,
            terminalAssetGoal: 0,
            hardTerminalAssetGoal: 0,
            unmeasuredGoals: ['TAX_OPTIMIZATION', 'PENSION_OPTIMIZATION'],
            // 점수 안내 문구가 붙지 않음을 확인하는 테스트라 HARD 강도는 무관하다. 전부 false.
            hardRequirements: { spendingTarget: false, assetSurvival: false, terminalAsset: false },
            hardRequirementGoals: { spendingTarget: [], assetSurvival: [], terminalAsset: [] },
          },
        }}
      />
    );

    expect(diagnosis().textContent).not.toContain('점수 산정 대상이 아닙니다');
  });

  test('판정 가능한 목표가 없으면 기본 조건으로 계산했다고 밝힌다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          goalConditions: {
            basis: 'plan_defaults',
            requireSpendingTarget: true,
            requireAssetSurvival: true,
            terminalAssetGoal: 0,
            hardTerminalAssetGoal: 0,
            unmeasuredGoals: ['TAX_OPTIMIZATION'],
            // plan_defaults는 활성 조건이 없어 계획 기본값으로 떨어진 갈래다 — 사용자가 못박은
            // HARD 목표가 아니므로 전부 false다(Task 1의 규칙 그대로).
            hardRequirements: { spendingTarget: false, assetSurvival: false, terminalAsset: false },
            hardRequirementGoals: { spendingTarget: [], assetSurvival: [], terminalAsset: [] },
          },
        }}
      />
    );

    expect(diagnosis().textContent).toContain('계획의 기본 조건');
  });

  test('레거시 시나리오에는 목표 안내를 붙이지 않는다', () => {
    // 목표를 고른 적 없는 사용자에게 "선택한 목표"를 말하면 없는 선택을 있다고 하는 것이다.
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(0.9, 0.9)}
      />
    );

    expect(diagnosis().textContent).not.toContain('반영되지 않은 목표');
    expect(diagnosis().textContent).not.toContain('계획의 기본 조건');
  });

  test('실패 원인이 없으면 이유 블록을 그리지 않는다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(1, 1)}
      />
    );

    expect(diagnosis().textContent).not.toContain('목표를 달성하지 못한 시행의 원인');
  });

  test('0.60은 주의(🟡)로 판정한다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(0.60, 0.60)}
      />
    );

    // 옛 인라인 임계값(>= 0.7 미만은 🔴)이라면 🔴이 된다. 도메인 밴드는 0.50 이상을 orange로 본다.
    expect(diagnosis().textContent).toContain('🟡');
    expect(diagnosis().textContent).not.toContain('🔴');
  });

  // 이 카드의 확률과 실패 시행 수는 몬테카를로인데 「예상자산」만 결정론 1회 실행이었다.
  // 두 값은 같은 계획에서도 크게 벌어진다(실측 11.44억 대 2.67억) — 사용자에게는 추천을
  // 적용하면 자산이 반토막 나는 것처럼 읽혔다. 기준을 하나로 맞추고, 어느 기준인지 밝힌다.
  const facts = () => within(diagnosis()).getByLabelText('현재 계획');

  test('몬테카를로가 끝나면 예상자산은 중앙값을 쓴다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.67, 0.67),
          endingAssets: { p10: 0, p50: 100_000_000, p90: 900_000_000 },
        }}
      />
    );

    // result.endingAssets는 5억이다. 그 값이 이 칸에 남아 있으면 기준이 섞인 상태 그대로다.
    expect(within(facts()).getByText('90세 예상자산(중앙값)')).toBeInTheDocument();
    expect(facts().textContent).toContain('1억원');
    expect(facts().textContent).not.toContain('5억원');
  });

  test('몬테카를로 전에는 기준 수익률 경로임을 밝히고 그 값을 쓴다', () => {
    render(<DashboardSection params={params} result={result} monteCarloStatus="running" />);

    // 칸을 비우면 계산이 실패한 것으로 읽힌다. 대신 무엇을 보고 있는지를 말한다.
    expect(within(facts()).getByText('90세 예상자산(기준 수익률)')).toBeInTheDocument();
    expect(facts().textContent).toContain('5억원');
    expect(screen.queryByTestId('terminal-asset-basis-note')).not.toBeInTheDocument();
  });

  // 옛 폴백(monteCarlo.simulationSuccessRate ?? monteCarlo.goalSuccessProbability)이 사라진
  // 자리는 resolveSimulationVerdict가 채운다. monteCarlo가 아예 없으면 verdict.available은
  // false이고 goalSuccess.rate는 NaN이다 — 그 값을 가드 없이 그대로 포맷하거나
  // getPlanConfidenceBand 같은 임계 사다리에 넘기면 "0%"나 엉뚱한 신호등으로 조용히
  // 새어 나간다. 이 화면은 currentGoalProbability를 verdict.available로 먼저 가른 뒤에만
  // 읽으므로, MC가 없을 때는 '계산 중'만 보이고 0%도 NaN도 찍히지 않아야 한다.
  test('MC가 없으면 0%도 NaN도 찍지 않고 계산 중임을 알린다', () => {
    render(<DashboardSection params={params} result={result} />);

    const text = diagnosis().textContent ?? '';
    expect(text).toContain('계산 중');
    expect(text).not.toContain('0%');
    expect(text).not.toContain('NaN');
  });

  // known-issues #1: 주거 안정을 HARD로 고정해도 계산은 정확했지만, 화면이 그 조건이
  // 지켜진 것처럼 보여준 결함이었다. HARD 목표 중 시행으로 판정할 수 없는 것(주거 안정)이
  // 섞여 있는데 비율만 찍으면 같은 결함을 새 지표에서 반복한다 — 비율 옆에 반드시 판정
  // 대상의 크기가 함께 있어야 한다.
  test('판정하지 못한 HARD 목표가 있으면 비율 옆에 그 사실을 밝힌다', () => {
    const hardParams = {
      ...params,
      retirementGoals: [
        { type: 'ASSET_SURVIVAL', priority: 1, constraintType: 'HARD' },
        { type: 'HOUSING_STABILITY', priority: 2, constraintType: 'HARD' },
      ],
    } as unknown as SimulationParams;

    render(
      <DashboardSection
        params={hardParams} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          hardGoalSuccessProbability: 0.5,
          goalConditions: {
            ...LEGACY_GOAL_CONDITIONS,
            hardRequirements: { spendingTarget: false, assetSurvival: true, terminalAsset: false },
            // assetSurvival 축을 켠 목표가 ASSET_SURVIVAL이라는 뜻 — hardRequirements와
            // 짝을 맞추지 않으면 judged가 빈 채로 남아 이 테스트가 검증하려는 「판정됨/
            // 판정 안 됨」 구분 자체가 성립하지 않는다.
            hardRequirementGoals: { spendingTarget: [], assetSurvival: ['ASSET_SURVIVAL'], terminalAsset: [] },
          },
        }}
      />
    );

    const text = diagnosis().textContent ?? '';
    expect(text).toMatch(/HARD 목표 .*중 .*기준|판정하지 않/);
    expect(text).toContain('HARD 목표 판정 확률 50%');
    expect(text).toContain('주거 안정');
  });

  // 확정 HARD 목표가 없으면(요구 조건 자체가 없으면) 이 절을 아예 그리지 않는다 — 요구가
  // 없는데 100%로 찍히면 "HARD 목표를 다 지켰다"로 오해를 부른다.
  test('확정 HARD 목표가 없으면 HARD 판정 절을 그리지 않는다', () => {
    render(
      <DashboardSection
        params={params} result={result}
        monteCarloStatus="done"
        monteCarlo={monteCarloWith(0.9, 0.9)}
      />
    );

    expect(diagnosis().textContent).not.toContain('HARD 목표 판정 확률');
  });

  // 「모두 포함됩니다」 갈래는 unjudged와 planEmbedded가 «둘 다» 비었을 때만 말할 수 있다.
  // 이 분기는 종전까지 테스트가 없어 여덟 번의 리뷰를 통과했다 — 실제로는 judged 유형
  // 멤버십만으로 판정해도 이 문구가 그대로 찍혀, 화면이 판정되지 않은 목표까지 "포함된다"고
  // 잘못 말해도 아무 테스트도 실패하지 않았다.
  test('확정 HARD 목표가 모두 이 비율에 반영되면 "모두 포함됩니다"라고 밝힌다', () => {
    const hardParams = {
      ...params,
      retirementGoals: [{ type: 'ASSET_SURVIVAL', priority: 1, constraintType: 'HARD' }],
    } as unknown as SimulationParams;

    render(
      <DashboardSection
        params={hardParams} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          hardGoalSuccessProbability: 0.8,
          goalConditions: {
            ...LEGACY_GOAL_CONDITIONS,
            hardRequirements: { spendingTarget: false, assetSurvival: true, terminalAsset: false },
            hardRequirementGoals: { spendingTarget: [], assetSurvival: ['ASSET_SURVIVAL'], terminalAsset: [] },
          },
        }}
      />
    );

    const text = diagnosis().textContent ?? '';
    expect(text).toContain('HARD 목표 판정 확률 80%');
    expect(text).toContain('HARD 목표 1개 모두 이 확률의 판정 기준에 포함됩니다');
    // Fix 2: HARD 비율이 항상 목표 달성 확률 이상이라는 관계를 밝힌다 — 그렇지 않으면
    // 옆의 낮은 목표 달성 확률 위에 얹힌 안전 마진으로 잘못 읽힌다.
    expect(text).toContain('항상 같거나 높습니다');
  });

  // EARLY_RETIREMENT는 계획에 이미 반영되어 모든 시행이 지키므로 조건으로 세지 않는다.
  // unjudged(「반영되지 않았다」)와 같은 말로 적으면 지켜진 목표를 안 지켜진 것처럼
  // 보고하게 된다 — 그래서 반드시 다른 문구를 쓴다.
  test('계획에 이미 반영된 HARD 목표(빠른 은퇴)는 반영되지 않았다고 말하지 않는다', () => {
    const hardParams = {
      ...params,
      retirementGoals: [
        { type: 'ASSET_SURVIVAL', priority: 1, constraintType: 'HARD' },
        { type: 'EARLY_RETIREMENT', priority: 2, constraintType: 'HARD', targetValue: 60 },
      ],
    } as unknown as SimulationParams;

    render(
      <DashboardSection
        params={hardParams} result={result}
        monteCarloStatus="done"
        monteCarlo={{
          ...monteCarloWith(0.9, 0.9),
          hardGoalSuccessProbability: 0.8,
          goalConditions: {
            ...LEGACY_GOAL_CONDITIONS,
            hardRequirements: { spendingTarget: false, assetSurvival: true, terminalAsset: false },
            hardRequirementGoals: { spendingTarget: [], assetSurvival: ['ASSET_SURVIVAL'], terminalAsset: [] },
          },
        }}
      />
    );

    const text = diagnosis().textContent ?? '';
    expect(text).not.toContain('HARD 목표 2개 모두 이 확률의 판정 기준에 포함됩니다');
    expect(text).toContain('HARD 목표 2개 중 1개만 이 판정 기준에 포함됩니다');
    expect(text).toContain('계획에 이미 반영되어 모든 시행이 지키는 HARD 목표');
    expect(text).toContain('빠른 은퇴');
    expect(text).not.toContain('시행으로 판정할 수 없어 반영되지 않은 HARD 목표: 빠른 은퇴');
  });
});

// 목표 충돌 블록. 문장은 describeGoalConflict 한 곳에서만 나온다 — 여기서 시험하는 것은
// 「그 문장이 화면에 닿는가」와 「닿지 않아야 할 때 자리를 비우는가」다.
describe('동시에 달성하기 어려운 목표', () => {
  /** 세금이 한 푼도 붙지 않는 단순 계좌 하나. 자산 곡선이 곧 인출 곡선이 되어 읽기 쉽다. */
  const taxFreeAssets = (valueKRW: number) => ([{
    id: 'a', type: 'etf', ticker: 'X', name: 'X', quantity: 1, averagePrice: valueKRW,
    totalReturn: 0, dividendYield: 0, monthlyContribution: 0,
    reinvestDividend: true, currency: 'KRW', assetMarket: 'OTHER',
  }]);

  // 「반드시 지키기」 생활비가 「반드시 지키기」 상속 하한선을 이기고도 둘 다 못 채우는 계획.
  // 결과는 실제 엔진에서 받는다 — 원장의 진단(assetFloor를 깼다)이 없으면 판정 자체가 서지
  // 않으므로, 손으로 만든 결과는 이 배선을 시험하지 못한다.
  const conflictParams = {
    userProfile: { currentAge: 60, retirementAge: 60, expectancy: 63, targetMonthlySpending: 5_000_000 },
    assets: taxFreeAssets(100_000_000),
    isaAccounts: [], otherIncomes: [], privatePensions: [],
    nationalPension: { expectedMonthlyAmount: 0 },
    inflationRate: 0, inflationMode: 'nominal', baseExchangeRate: 1400,
    exchangeScenario: 'base', displayCurrency: 'KRW',
    assetFloor: 80_000_000,
    hardSpendingFloor: 5_000_000,
    retirementGoals: [
      { type: 'LIVING_EXPENSE_STABILITY', priority: 1, constraintType: 'HARD', targetValue: 5_000_000, targetValueSource: 'user' },
      { type: 'INHERITANCE', priority: 2, constraintType: 'HARD', targetValue: 80_000_000, targetValueSource: 'user' },
    ],
  } as unknown as SimulationParams;

  test('충돌한 목표와 «양쪽» 미달을 그대로 옮긴다', () => {
    const conflictResult = new LegacySimulationEngine().run(conflictParams);
    render(<DashboardSection params={conflictParams} result={conflictResult} />);

    const notice = screen.getByRole('note', { name: '동시에 달성하기 어려운 목표가 있습니다' });
    // 「지켰다」가 아니라 「우선했다」다 — 이긴 쪽도 미달이라 「지켰다」는 여기서 거짓이 된다.
    expect(notice.textContent).toContain(
      '「반드시 지키기」로 설정한 생활비를 상속 자산 확보 목표보다 우선했습니다.'
      + ' 그래도 두 목표를 모두 충족하기에는 자산이 부족합니다.'
    );
    // 이긴 쪽 미달을 빼면 「양보해서 지켜냈다」로 읽힌다. 두 항목이 함께 있어야 한다.
    expect(within(notice).getByText('생활비 안정 월 500만원 부족')).toBeInTheDocument();
    expect(within(notice).getByText('상속 자산 확보 8,000만원 부족')).toBeInTheDocument();
  });

  test('충돌 안내는 실행 시점 앞에 놓인다', () => {
    const conflictResult = new LegacySimulationEngine().run(conflictParams);
    const { container } = render(<DashboardSection params={conflictParams} result={conflictResult} />);

    const notice = screen.getByRole('note', { name: '동시에 달성하기 어려운 목표가 있습니다' });
    // 진단 카드는 「내 계획이 어떤가」를 말하고, 충돌은 「내가 고른 목표들이 서로 맞지 않는다」는
    // 다른 층위다(스펙). 그리고 추천보다 «앞»에 있어야 추천이 왜 그런 모양인지 이해된다.
    expect(container.querySelector('[aria-label="현재 계획 분석"]')?.contains(notice)).toBe(false);
    const roadmap = screen.getByText('실행 로드맵');
    expect(notice.compareDocumentPosition(roadmap) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  test('충돌이 없으면 블록 자체가 없다', () => {
    // 빈 껍데기도, 「충돌 없음」 문구도 두지 않는다 — 없는 것은 말하지 않는다.
    render(<DashboardSection params={params} result={result} />);

    expect(screen.queryByRole('note', { name: '동시에 달성하기 어려운 목표가 있습니다' }))
      .not.toBeInTheDocument();
    expect(screen.queryByText('동시에 달성하기 어려운 목표가 있습니다')).not.toBeInTheDocument();
  });
});

// 「지속가능 생활비」가 HARD 바닥을 존중해 다시 계산된 계획의 고지.
//
// 숫자만 바꾸고 이 고지를 두지 않으면 **3.35억이 남던 계획과 0원 계획이 같은 얼굴로 보인다.**
// 「월 345만원」을 권장액으로 읽은 사용자는 자산을 소진하는 계획을 세우게 된다.
describe('DashboardSection - HARD 바닥을 우선한 한계 계획 고지', () => {
  const LIMIT_TITLE = '「반드시 지키기」로 정한 생활비를 우선한 한계 계획입니다';

  // 실측 픽스처(사적연금 5억·저율과세 한도 ON)의 값을 그대로 얹는다.
  const overrideResult: SimulationResult = {
    ...result,
    endingAssets: 5,
    calculatedTargetSpending: 3_446_597,
    sustainableSpendingOverride: {
      preferenceRespectingMonthly: 1_181_250,
      floorHonoringMonthly: 3_446_597,
      deliveredMonthly: 3_446_597,
      hardSpendingFloor: 2_500_000,
    },
  };

  test('네 가지 중 뜰 것이 문장 그대로 뜬다', () => {
    render(<DashboardSection params={params} result={overrideResult} />);

    expect(screen.getByText(LIMIT_TITLE)).toBeInTheDocument();
    // 1. 왜 인출이 늘었는지
    expect(screen.getByText(
      '설정한 생활비를 반드시 충족하도록 인출한 결과, 지속 가능한 생활비가 '
      + '월 118만원에서 월 345만원으로 올랐습니다. '
      + '「반드시 지키기」로 정한 월 250만원이 세제 최적화·계좌 인출 순서·월 인출 목표보다 '
      + '우선하기 때문입니다.'
    )).toBeInTheDocument();
    // 3. 권장액이 아니라 한계값
    expect(screen.getByText('이 금액은 권장 생활비가 아니라 자산을 거의 소진하는 한계 수준입니다.'))
      .toBeInTheDocument();
    // 2. 기말 잔여자산
    expect(screen.getByText(
      '기대수명 90세 시점 잔여자산은 0원입니다. 예상치 못한 지출이나 상속에 쓸 여유가 남지 않습니다.'
    )).toBeInTheDocument();
    // 4. 이 계획의 바닥(250만)은 한계(345만)의 72.5%라 여유가 있다 — 뜨지 «않는다».
    expect(screen.queryByText(/거의 닿아 있습니다/)).not.toBeInTheDocument();
    expect(screen.queryByText(/버티지 못합니다/)).not.toBeInTheDocument();
  });

  test('바닥이 한계를 넘어 고갈하면 4번 위험 경고가 함께 뜬다', () => {
    const depleting: SimulationResult = {
      ...overrideResult,
      depletionAge: 67,
      sustainableSpendingOverride: {
        preferenceRespectingMonthly: 1_181_250,
        floorHonoringMonthly: 3_446_597,
        deliveredMonthly: 5_000_000,
        hardSpendingFloor: 5_000_000,
      },
    };
    render(<DashboardSection params={params} result={depleting} />);

    expect(screen.getByText(
      '자산이 67세에 바닥나 기대수명 90세까지 버티지 못합니다. '
      + '「반드시 지키기」로 정한 월 500만원이 이 계획이 감당하는 한계(월 345만원)를 '
      + '넘기 때문입니다.'
    )).toBeInTheDocument();
  });

  test('잔여자산이 남으면 2번 경고는 뜨지 않는다', () => {
    render(<DashboardSection params={params} result={{ ...overrideResult, endingAssets: 500_000_000 }} />);

    expect(screen.getByText(LIMIT_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(/시점 잔여자산은/)).not.toBeInTheDocument();
  });

  test('바닥이 구속하지 않은 계획에는 블록 자체가 없다', () => {
    // 종전과 한 발도 다르지 않은 계획에 고지를 띄우면 소음만 는다.
    render(<DashboardSection params={params} result={result} />);

    expect(screen.queryByText(LIMIT_TITLE)).not.toBeInTheDocument();
    expect(screen.queryByText('이 금액은 권장 생활비가 아니라 자산을 거의 소진하는 한계 수준입니다.'))
      .not.toBeInTheDocument();
  });
});
