import { render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import LandingPage from '@/app/page';

vi.mock('@/web/features/Landing/SimpleSimulator', () => ({ SimpleSimulator: () => null }));

test('홈에서 로그인 없이 빠른 은퇴 진단으로 이동할 수 있다', () => {
  render(<LandingPage />);
  expect(screen.getByRole('link', { name: '빠른 은퇴 진단' })).toHaveAttribute('href', '/quick-diagnosis');
});