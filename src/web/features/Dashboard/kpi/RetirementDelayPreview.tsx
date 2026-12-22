'use client';

import { useEffect, useRef, useState } from 'react';
import { MAX_RETIREMENT_GOAL_AGE } from '../../../../core/entities/retirementGoal';
import type { SimulationParams } from '../../../../core/entities/types';
import { retirementDelayLimit } from '../../../../core/usecases/dashboard/compareRetirementDelay';
import { describeSustainableSpendingBasis } from '../../../../core/usecases/dashboard/describeSustainableSpendingBasis';
import type { RetirementDelayResponse } from '../../../workers/retirementDelay.worker';
import { formatValue } from '../charts/chartFormatters';

type State = { kind: 'idle' | 'running' } | RetirementDelayResponse;

export function RetirementDelayPreview({ params, sustainableMonthly }: {
  params: SimulationParams;
  sustainableMonthly: number | undefined;
}) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const worker = useRef<Worker | null>(null);
  useEffect(() => () => { worker.current?.terminate(); worker.current = null; }, []);

  const { retirementAge, targetMonthlySpending, expectancy } = params.userProfile;
  const limit = retirementDelayLimit(params.userProfile);
  const comparison = state.kind === 'done' ? state : undefined;
  const money = (value: number) => value === 0 && params.displayCurrency === 'USD'
    ? '$ 0' : formatValue(value, params.displayCurrency);
  const gap = (value: number | undefined) => {
    if (value === undefined) return '확인 불가';
    const delta = value - targetMonthlySpending;
    return delta === 0 ? '차이 없음' : `${money(Math.abs(delta))} ${delta < 0 ? '부족' : '여유'}`;
  };

  function run() {
    if (limit || worker.current) return;
    try {
      const next = new Worker(new URL('../../../workers/retirementDelay.worker.ts', import.meta.url), { type: 'module' });
      worker.current = next;
      const finish = (response: RetirementDelayResponse) => {
        if (worker.current !== next) return;
        worker.current = null;
        next.terminate();
        setState(response);
      };
      next.onmessage = (event: MessageEvent<RetirementDelayResponse>) => finish(event.data);
      next.onerror = next.onmessageerror = () => finish({ kind: 'error' });
      setState({ kind: 'running' });
      next.postMessage(params);
    } catch {
      worker.current?.terminate();
      worker.current = null;
      setState({ kind: 'error' });
    }
  }

  return <div className="mt-4 border-t border-current/15 pt-3 text-sm">
    <table aria-label="월 생활비 비교" className="w-full text-left tabular-nums [&_td]:px-2 [&_td]:py-1 [&_th]:py-1">
      <thead><tr><td /><th scope="col" className="px-2">현재 계획</th>{comparison && <th scope="col" className="px-2">1년 연기</th>}</tr></thead>
      <tbody>
        {comparison && <tr><th scope="row">은퇴 나이</th><td>{retirementAge}세</td><td>{retirementAge + 1}세</td></tr>}
        <tr><th scope="row">목표 월 생활비</th><td>{money(targetMonthlySpending)}</td>{comparison && <td>{money(targetMonthlySpending)}</td>}</tr>
        <tr><th scope="row">계산상 지속 가능액</th><td>{sustainableMonthly === undefined ? '확인 불가' : money(sustainableMonthly)}</td>{comparison && <td>{money(comparison.sustainableMonthly)}</td>}</tr>
        <tr><th scope="row">목표와의 차이</th><td>{gap(sustainableMonthly)}</td>{comparison && <td>{gap(comparison.sustainableMonthly)}</td>}</tr>
      </tbody>
    </table>
    <p className="mt-2">현재 시점의 금액 기준입니다. {describeSustainableSpendingBasis(expectancy)} 시장 변동과 필수 목표 달성 여부는 이 금액으로 판단할 수 없습니다.</p>
    <button type="button" className="mt-3 rounded-lg border border-primary px-3 py-2 text-primary disabled:opacity-60"
      disabled={!!limit || state.kind === 'running'} onClick={comparison ? () => setState({ kind: 'idle' }) : run}>
      {comparison ? '비교 닫기' : state.kind === 'error' ? '비교 다시 계산' : '1년 더 일하면?'}
    </button>
    {limit === 'past' && <p className="mt-2">이미 지난 은퇴 나이는 1년 연기해 비교할 수 없습니다.</p>}
    {limit === 'horizon' && <p className="mt-2">은퇴 나이는 기대수명보다 낮아야 하므로 1년 연기할 수 없습니다.</p>}
    {limit === 'maxAge' && <p className="mt-2">은퇴 나이 상한은 {MAX_RETIREMENT_GOAL_AGE}세이므로 1년 연기할 수 없습니다.</p>}
    <p className="mt-2">은퇴 나이만 바꿔 계산합니다. 설정된 은퇴 전 납입은 연기한 기간에도 계속 반영됩니다. 원본 계획은 수정하거나 저장하지 않습니다.</p>
    {state.kind === 'running' && <p role="status">비교 계산 중…</p>}
    {state.kind === 'error' && <p role="alert">비교 계산을 완료하지 못했습니다. 다시 시도해 주세요.</p>}
  </div>;
}