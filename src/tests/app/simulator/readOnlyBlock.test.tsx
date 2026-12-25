import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1', email: 'a@b.c' } }, status: 'authenticated' }),
  signOut: vi.fn(),
}));

window.matchMedia = window.matchMedia ?? ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => {}, removeListener: () => {},
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
} as unknown as MediaQueryList));

import Home from '@/app/simulator/page';
import { ThemeProvider } from '@/web/components/providers/ThemeProvider';
import { initialParams } from '@/infrastructure/storage/localStore';
import { LegacySimulationEngine } from '@/core/simulation/LegacySimulationEngine';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/scenarios') {
      return { ok: true, json: async () => ({
        data: [], pendingLegacyData: { ...initialParams, baseExchangeRate: 1234 },
        securityKeyResetPending: true,
      }) } as unknown as Response;
    }
    if (url === '/api/etfs') return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('simulator page: reset-pending account blocks calculation and inputs', () => {
  test('shows Korean reason only — no analysis button, no inputs, no dashboard, engine never runs', async () => {
    const run = vi.spyOn(LegacySimulationEngine.prototype, 'run');
    const runSingle = vi.spyOn(LegacySimulationEngine.prototype, 'runSingle');
    render(<ThemeProvider><Home /></ThemeProvider>);

    expect(await screen.findByText(/보안키 초기화가 보류 중이거나 계정 상태를 확인할 수 없어/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /분석 시작/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('기대수명')).not.toBeInTheDocument();
    expect(screen.queryByText('은퇴 계획을 만들어 보세요')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '결과 다운로드' })).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();
    expect(runSingle).not.toHaveBeenCalled();
  });
});
