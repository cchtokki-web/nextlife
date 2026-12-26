import { useId } from 'react';
import type { SimulationParams } from '@/core/entities/types';
import { assessCompositeStressAvailability } from '@/core/usecases/dashboard/assessCompositeStressAvailability';

// Fixed text prevents untrusted input paths and values from appearing in the UI.
const reasonText: Record<string, string> = {
  REAL_MODE_UNVERIFIED: '실제 계획의 복합 스트레스 결과는 아직 검증되지 않았습니다.',
  INVALID_OBJECT: '입력 형식이 올바르지 않습니다. 저장된 계획의 입력을 확인해 주세요.',
  UNSUPPORTED_FIELD: '현재 지원하지 않는 입력 항목이 있습니다. 계획 입력을 확인해 주세요.',
  HEALTHCARE_UNSUPPORTED: '건강보험 가정은 아직 검증되지 않았습니다.',
  TAX_UNVERIFIED: '지출·인출 또는 세금 설정의 세금 처리가 아직 검증되지 않았습니다.',
  HORIZON_UNSUPPORTED: '나이와 계획 기간을 확인해 주세요. 스트레스 기간이 계획 기간 안에 있어야 합니다.',
  INFLATION_UNSUPPORTED: '물가 설정은 현재 지원 범위 밖입니다. 입력을 확인해 주세요.',
  CURRENCY_UNSUPPORTED: '통화 또는 환율 설정은 현재 지원 범위 밖입니다. 입력을 확인해 주세요.',
  NATIONAL_PENSION_UNSUPPORTED: '국민연금 소득은 아직 지원하지 않습니다.',
  PRIVATE_PENSION_UNSUPPORTED: '사적연금 계좌는 아직 지원하지 않습니다.',
  ISA_UNSUPPORTED: 'ISA 계좌는 아직 지원하지 않습니다.',
  INCOME_UNSUPPORTED: '기타 소득은 아직 지원하지 않습니다.',
  ASSETS_UNSUPPORTED: '자산 구성이 현재 지원 범위 밖입니다. 계획의 자산 입력을 확인해 주세요.',
};
const fallback = '입력을 확인할 수 없거나 아직 지원하지 않습니다. 계획 입력을 확인해 주세요.';

/** Isolated pre-release notice; it never computes or displays a stress result. */
export function CompositeStressAvailabilityCard({ rawParams }: { rawParams: unknown }) {
  const titleId = useId();
  let messages: string[];
  try {
    const assessment = assessCompositeStressAvailability(rawParams as SimulationParams);
    messages = [...new Set(assessment.reasons.map(({ code }) =>
      Object.hasOwn(reasonText, code) ? reasonText[code] : fallback))];
    if (messages.length === 0) messages = [fallback];
  } catch {
    messages = [fallback];
  }
  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId}>복합 스트레스</h2>
      <p>현재 이용할 수 없습니다. 실제 계획에 대한 결과는 검증되지 않아 계산하지 않습니다.</p>
      <ul>{messages.map(message => <li key={message}>{message}</li>)}</ul>
      <p>설정을 바꿔 제한을 우회하지 말고, 지원 및 검증이 완료될 때까지 기다려 주세요.</p>
    </section>
  );
}
