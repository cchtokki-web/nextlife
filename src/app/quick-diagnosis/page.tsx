'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { calculateQuickDiagnosis, QUICK_DIAGNOSIS_ASSUMPTIONS } from '@/core/usecases/quickDiagnosis';
import styles from '@/web/styles/components.module.css';

const fields = [
  { name: 'currentAge', label: '현재 나이', unit: '세' },
  { name: 'retirementAge', label: '희망 은퇴 나이', unit: '세' },
  { name: 'assets', label: '금융자산', unit: '만원' },
  { name: 'monthlySavings', label: '월 저축', unit: '만원' },
  { name: 'monthlySpending', label: '희망 월 생활비', unit: '만원' },
] as const;

const emptyDraft = { currentAge: '', retirementAge: '', assets: '', monthlySavings: '', monthlySpending: '' };
const exampleDraft = { currentAge: '45', retirementAge: '62', assets: '20000', monthlySavings: '150', monthlySpending: '300' };
type FieldName = keyof typeof emptyDraft;
type FieldErrors = Partial<Record<FieldName, string>>;
// 한 해 12개월을 최장 기간까지 합산해도 원 단위 안전 정수 범위를 넘지 않게 한다.
const MAX_AMOUNT_MANWON = 100_000_000; // 1조원
const panel = 'space-y-4 rounded-2xl border border-card-border bg-[var(--card-bg)] p-4 sm:p-6';
const won = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });
const { horizonAge, totalReturn, dividendYield, inflationRate } = QUICK_DIAGNOSIS_ASSUMPTIONS;

function validateAges(draft: typeof emptyDraft): FieldErrors {
  const errors: FieldErrors = {};
  for (const { name, label } of fields.filter(({ unit }) => unit === '세')) {
    const raw = draft[name].trim();
    const value = Number(raw);
    if (!raw) errors[name] = `${label}를 입력해 주세요.`;
    else if (!/^\d+$/.test(raw) || value < 1 || value > horizonAge) {
      errors[name] = `${label}는 1~${horizonAge}세 사이의 정수로 입력해 주세요.`;
    }
  }
  if (!errors.currentAge && !errors.retirementAge && Number(draft.retirementAge) < Number(draft.currentAge)) {
    errors.retirementAge = '희망 은퇴 나이는 현재 나이와 같거나 커야 합니다.';
  }
  return errors;
}

function validate(draft: typeof emptyDraft): FieldErrors {
  const errors: FieldErrors = { ...validateAges(draft) };
  for (const { name } of fields.filter(({ unit }) => unit !== '세')) {
    const raw = draft[name].trim();
    const value = Number(raw);
    if (!raw) {
      errors[name] = '금액을 입력해 주세요. 금액이 없으면 0을 입력하세요.';
    } else if (!/^\d+$/.test(raw) || value > MAX_AMOUNT_MANWON) {
      errors[name] = '0 이상 1조원 이하의 금액을 만원 단위 정수로 입력해 주세요.';
    }
  }
  return errors;
}

export default function QuickDiagnosisPage() {
  const [draft, setDraft] = useState(emptyDraft);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [result, setResult] = useState<ReturnType<typeof calculateQuickDiagnosis> | null>(null);
  const [calculationFailed, setCalculationFailed] = useState(false);
  const [hasSubmitted, setHasSubmitted] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setHasSubmitted(true);
    const nextErrors = validate(draft);
    setErrors(nextErrors);
    const invalidField = fields.find(({ name }) => nextErrors[name]);
    if (invalidField) {
      const input = event.currentTarget.elements.namedItem(invalidField.name);
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    calculate(draft);
  }

  function calculate(values: typeof emptyDraft) {
    try {
      setResult(calculateQuickDiagnosis({
        currentAge: Number(values.currentAge), retirementAge: Number(values.retirementAge),
        assetsWon: Number(values.assets) * 10_000,
        monthlySavingsWon: Number(values.monthlySavings) * 10_000,
        monthlySpendingWon: Number(values.monthlySpending) * 10_000,
      }));
      setCalculationFailed(false);
    } catch {
      setResult(null);
      setCalculationFailed(true);
    }
  }

  return (
    <main className="mx-auto grid max-w-2xl gap-5 px-4 py-8 sm:py-12">
      <nav aria-label="NextLife" className="flex flex-wrap gap-2">
        <Link className={`${styles.button} ${styles.buttonSecondary}`} href="/">홈</Link>
        <Link className={`${styles.button} ${styles.buttonSecondary}`} href="/simulator" prefetch={false}>상세 계획 열기</Link>
      </nav>
      <header className="space-y-2">
        <h1 className="text-2xl font-bold">빠른 은퇴 진단</h1>
        <p className="text-foreground-muted">다섯 가지 값으로 은퇴 후 목표 생활비를 언제까지 충당할 수 있는지 확인합니다. 입력값과 결과는 저장하지 않으며 기존 계획에 반영하지 않습니다.</p>
      </header>
      <form onSubmit={submit} className={panel}>
        <p className="text-sm text-foreground-muted">나이와 만원 단위 금액은 정수로 입력하세요. 금액이 없으면 비워 두지 말고 0을 입력하세요.</p>
        {fields.map(({ name, label, unit }) => (
          <div className="grid gap-1.5" key={name}>
            <label htmlFor={name} className="text-sm font-medium">{label}</label>
            <div className={styles.inputWrapper}>
              {/* No name: a native form submit before hydration must not serialize these values. */}
              <input id={name} type="text" inputMode="numeric" autoComplete="off"
                aria-invalid={errors[name] ? true : undefined}
                aria-describedby={`${name}-unit${errors[name] ? ` ${name}-error` : ''}`}
                className={`${styles.input} ${styles.inputWithSuffix}`} value={draft[name]}
                onChange={(event) => {
                  const nextDraft = { ...draft, [name]: event.target.value };
                  setDraft(nextDraft);
                  setErrors((previous) => {
                    if (name === 'currentAge' || name === 'retirementAge') {
                      // 최초 제출 전에는 조용한 입력 UX를 유지한다. 제출 이후에는
                      // 표시된 오류가 없어도 나이 쌍(범위+관계)을 새 값으로 다시
                      // 검증한다. 고친 뒤 다시 잘못 입력하면 오류가 재표시되고,
                      // 관계가 해소되면 오류도 함께 사라진다.
                      if (!hasSubmitted) {
                        return { ...previous, [name]: undefined };
                      }
                      const ageErrors = validateAges(nextDraft);
                      return { ...previous, currentAge: ageErrors.currentAge, retirementAge: ageErrors.retirementAge };
                    }
                    return { ...previous, [name]: undefined };
                  });
                  setResult(null);
                  setCalculationFailed(false);
                }} />
              <span id={`${name}-unit`} className={styles.suffix}>{unit}</span>
            </div>
            {errors[name] && <p id={`${name}-error`} className="text-sm text-[var(--danger)]">{errors[name]}</p>}
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <button className={`${styles.button} ${styles.buttonPrimary}`} type="submit">결과 보기</button>
          <button className={`${styles.button} ${styles.buttonSecondary}`} type="button" onClick={() => {
            setDraft(exampleDraft);
            setErrors({});
            calculate(exampleDraft);
          }}>예시로 결과 보기</button>
        </div>
        {calculationFailed && <p role="alert">계산하지 못했습니다. 입력값을 확인하고 다시 시도해 주세요.</p>}
      </form>
      <div aria-live="polite" aria-atomic="true">
        <section className={panel} aria-labelledby="diagnosis-heading">
          <h2 id="diagnosis-heading" className="text-lg font-bold">{result ? '빠른 진단 결과' : '계산 가정과 제외 항목'}</h2>
          {result && draft === exampleDraft && <p className="text-sm font-semibold">가상의 예시 계획입니다. 예시 금액은 권장값이 아닙니다.</p>}
          {result && <dl className="space-y-2">
            <div><dt>은퇴 시작 금융자산</dt> <dd className="font-semibold">{won.format(result.retirementAssetsWon)}원</dd></div>
            <div><dt>희망 월 생활비</dt> <dd className="font-semibold">{won.format(result.monthlySpendingWon)}원</dd></div>
            <div><dt>처음 생활비가 부족해지는 나이</dt> <dd className="font-semibold">{result.firstShortfallAge === undefined ? `${horizonAge}세까지 부족 없음` : `${result.firstShortfallAge}세`}</dd></div>
            <div><dt>{horizonAge}세 말 금융자산</dt> <dd className="font-semibold">{won.format(result.endingAssetsWon)}원</dd></div>
          </dl>}
          <div className="space-y-2 text-sm text-foreground-muted">
            {result && <h3 className="font-semibold text-foreground">계산 가정과 제외 항목</h3>}
            <p>은퇴 전에는 매달 같은 금액을 저축하고, 은퇴한 해부터 {horizonAge}세가 끝날 때까지 같은 생활비를 금융자산에서 매달 인출합니다.</p>
            <p>{totalReturn === dividendYield && dividendYield === inflationRate
              ? `수익률·배당률·물가상승률은 각각 연 ${totalReturn}%`
              : `연 수익률 ${totalReturn}% · 배당률 ${dividendYield}% · 물가상승률 ${inflationRate}%`}로 고정합니다. 시장 예측이 아닌 단순 비교를 위한 가정입니다.</p>
            <p><strong>반영하지 않은 항목:</strong> 국민연금·사적연금, 기타 소득, 세금·건강보험료, 계좌별 인출 제약, 부채, 주거·의료 등 별도 지출. 희망 월 생활비로 입력한 금액만 지출로 반영됩니다.</p>
            <p>결과는 시뮬레이션이며 투자 권고나 실제 노후 자금의 보장이 아닙니다.</p>
          </div>
        </section>
      </div>
    </main>
  );
}