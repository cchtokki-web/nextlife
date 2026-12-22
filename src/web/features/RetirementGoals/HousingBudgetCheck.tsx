import { useState } from 'react';
import { compareMonthlyHousingCost, projectHousingBudget } from '../../../core/usecases/goals/evaluateHousingBudget';
import type { SimulationParams } from '../../../core/entities/types';
import InputField from '../../components/InputField';

function readWholeNumber(raw: string): number | undefined {
  const value = raw.trim();
  return value === '' ? undefined : /^\d+$/.test(value) ? Number(value) : NaN;
}

export function HousingBudgetCheck({ currency, startAge, endAge }: { currency: SimulationParams['displayCurrency']; startAge: number; endAge: number }) {
  const [eventAmount, setEventAmount] = useState('');
  const [eventAge, setEventAge] = useState('');
  const [cost, setCost] = useState('');
  const [cap, setCap] = useState('');
  const unit = currency === 'KRW' ? '원' : '달러';
  const money = (value: number) => `${value.toLocaleString('ko-KR')}${unit}`;
  const comparison = compareMonthlyHousingCost(readWholeNumber(cost), readWholeNumber(cap));
  const monthlyResult = comparison.status === 'missing'
    ? '월 상한 미평가: 예상 월 주거비와 상한을 모두 입력해 주세요.'
    : comparison.status === 'invalid'
      ? '월 상한 미평가: 금액에 0 이상의 정수를 입력해 주세요.'
      : comparison.difference > 0
        ? `월 상한 ${money(comparison.difference)} 초과`
        : comparison.difference < 0
          ? `월 상한보다 ${money(-comparison.difference)} 적음`
          : `월 상한과 같음: 차이 ${money(0)}`;

  const projection = projectHousingBudget({ startAge, endAge, monthlyCost: readWholeNumber(cost), eventAmount: readWholeNumber(eventAmount), eventAge: readWholeNumber(eventAge) });
  const projectionMessage = {
    'missing-amount': '연간 주거비 미평가: 월 주거비와 일회성 지출을 입력해 주세요. 지출이 없으면 0을 입력하세요.',
    'invalid-amount': '연간 주거비 미평가: 안전한 범위의 0 이상 정수 금액을 입력해 주세요.',
    'missing-age': '연간 주거비 미평가: 지출 나이를 입력해 주세요.',
    'invalid-age': `연간 주거비 미평가: 지출 나이를 ${startAge}~${endAge}세 사이의 정수로 입력해 주세요.`,
    'invalid-horizon': '연간 주거비 미평가: 현재 나이와 기대수명을 확인해 주세요.',
  };

  return (
    <div className="mt-4 flex flex-col gap-3 rounded-xl border border-card-border p-3">
      <h3 className="text-sm font-bold text-foreground">주거비 따로 확인하기</h3>
      <p className="text-xs leading-relaxed text-foreground-muted">
        모든 금액은 현재 가치 기준입니다. 예상 월 주거비에서 월 상한을 뺀 차이를 확인합니다.
        기존 생활비나 자산에 더하지 않으며, 계획·점수·달성 확률에 반영하거나 저장하지 않습니다.
      </p>
      <InputField label={`예상 월 주거비 (${unit})`} inputMode="numeric" value={cost} onChange={(event) => setCost(event.target.value)} />
      <InputField label={`월 주거비 상한 (${unit})`} inputMode="numeric" value={cap} onChange={(event) => setCap(event.target.value)} />
      <p className="text-xs font-semibold text-foreground">{monthlyResult}</p>
      <InputField label={`일회성 주거 지출 (${unit})`} inputMode="numeric" value={eventAmount} onChange={(event) => setEventAmount(event.target.value)} />
      <InputField label="지출 나이 (세)" inputMode="numeric" value={eventAge} onChange={(event) => setEventAge(event.target.value)} />
      <p className="text-xs leading-relaxed text-foreground-muted">
        현재 나이부터 기대수명까지 매년 월 주거비 × 12에 해당 나이의 일회성 지출만 더합니다. 현재 연도의 남은 기간은 고려하지 않습니다.
        이 표는 주거비만 표시하며 생활비 전체가 아닙니다. 물가 변화, 대출, 세금, 보증금 반환과 투자수익은 계산하지 않습니다.
        보증금을 입력하면 반환 가능한 자산이 아닌 해당 연도 지출로만 표시됩니다.
        입력은 임시 상태로, 이 단계를 벗어나거나 주거 목표를 제거하거나 통화를 바꾸면 지워집니다.
      </p>
      {projection.status === 'projected' ? (
        <div className="max-h-72 overflow-auto">
          <table aria-label="나이별 연간 주거비" className="w-full text-xs">
            <thead><tr><th>나이</th><th>일회성 지출</th><th>연간 주거비</th></tr></thead>
            <tbody>{projection.rows.map((row) => <tr key={row.fromAge}>
              <td>{row.fromAge}세</td><td>{money(row.eventCost)}</td><td>{money(row.total)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      ) : <p className="text-xs">{projectionMessage[projection.status]}</p>}
    </div>
  );
}