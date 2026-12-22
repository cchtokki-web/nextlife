import { render, screen } from '@testing-library/react';
import { test, expect, vi } from 'vitest';
import { initialParams } from '@/infrastructure/storage/defaultParams';
import * as assessment from '@/core/usecases/dashboard/assessCompositeStressAvailability';
import * as calculator from '@/core/usecases/dashboard/computeCompositeStress';
import { CompositeStressAvailabilityCard } from '@/web/features/Dashboard/CompositeStressAvailabilityCard';

test('shows an accessible unavailable notice without a result', () => {
  render(<CompositeStressAvailabilityCard rawParams={undefined} />);
  const region = screen.getByRole('region', { name: /복합 스트레스/ });
  expect(region).toHaveTextContent('이용할 수 없습니다');
  expect(region).toHaveTextContent('계산하지 않습니다');
});

test('screens the actual default plan and reports specific limitations without running a calculation', () => {
  const plan = structuredClone(initialParams);
  const before = structuredClone(plan);
  const assess = vi.spyOn(assessment, 'assessCompositeStressAvailability');
  const compute = vi.spyOn(calculator, 'computeCompositeStress');
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const { container } = render(<CompositeStressAvailabilityCard rawParams={plan} />);
  expect(assess).toHaveBeenCalledWith(plan);
  expect(compute).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(plan).toEqual(before);
  expect(container).toHaveTextContent('세금');
  expect(container).toHaveTextContent('국민연금');
  expect(container).toHaveTextContent('사적연금');
  expect(container.textContent).not.toMatch(/\d/);
  vi.restoreAllMocks();
});

test('malformed inputs fail closed without exposing user values', () => {
  const { container } = render(<CompositeStressAvailabilityCard rawParams={{ secret_87654321: 'private-value-12345' }} />);
  expect(container).toHaveTextContent('입력');
  expect(container.textContent).not.toMatch(/87654321|private-value-12345/);
  expect(container).toHaveTextContent('이용할 수 없습니다');
});
