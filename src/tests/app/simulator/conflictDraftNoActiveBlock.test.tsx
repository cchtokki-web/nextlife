import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SimulationParams } from '@/core/entities/types';
import { LegacySimulationEngine } from '@/core/simulation/LegacySimulationEngine';

const sessionState = { data: null as unknown, status: 'loading' as string };
vi.mock('next-auth/react', () => ({
  useSession: () => sessionState,
  signOut: vi.fn(),
}));

const decryptData = vi.fn();
const encryptData = vi.fn();
vi.mock('@/core/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/utils/crypto')>();
  return { ...actual, decryptData: (...args: unknown[]) => decryptData(...args), encryptData: (...args: unknown[]) => encryptData(...args) };
});

const loadParams = vi.fn();
const saveParams = vi.fn();
vi.mock('@/infrastructure/storage/localStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/storage/localStore')>();
  return { ...actual, loadParams: () => loadParams(), saveParams: (p: SimulationParams) => saveParams(p) };
});

import Home from '@/app/simulator/page';
import { ThemeProvider } from '@/web/components/providers/ThemeProvider';
import { initialParams } from '@/infrastructure/storage/localStore';

const USER_ID = 'user-1';
const encrypted = { isEncrypted: true, ciphertext: 'x', iv: 'y' };

window.matchMedia = window.matchMedia ?? ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => {}, removeListener: () => {},
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
} as unknown as MediaQueryList));

beforeEach(() => {
  localStorage.clear();
  loadParams.mockReturnValue(null);
  saveParams.mockReset();
  decryptData.mockReset();
  encryptData.mockReset();
  sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } };
  sessionState.status = 'authenticated';
  localStorage.setItem(`nextlife_e2ee_key_${USER_ID}`, 'ABCDEF');
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:mock-draft'), revokeObjectURL: vi.fn() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('simulator page with real useScenarios: 409 conflictDraft without active scenario', () => {
  test('GET empty → POST 409 후에는 일반 편집·분석 UI가 없고, 왜 막혔는지와 복구 UI만 남는다', async () => {
    const distinctive = structuredClone(initialParams);
    distinctive.userProfile.currentAge = 44;
    distinctive.assets[0].quantity = 777;
    loadParams.mockReturnValue(distinctive);
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return { ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && init?.method === 'POST') {
        posts += 1;
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        return { ok: true, json: async () => ({ data: [], securityKeyResetPending: false }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));
    const run = vi.spyOn(LegacySimulationEngine.prototype, 'run');
    const runSingle = vi.spyOn(LegacySimulationEngine.prototype, 'runSingle');

    const user = userEvent.setup();
    render(<ThemeProvider><Home /></ThemeProvider>);

    expect(await screen.findByRole('region', { name: /보관된 초안/ }, { timeout: 15000 })).toBeInTheDocument();
    expect(posts).toBe(1);
    // 서버 저장 대상(activeScenarioId)이 없는데 일반 편집 UI를 보여주면
    // handleUpdateActiveParams가 변경을 조용히 버린다. 편집·분석 진입점은 없어야 한다.
    expect(screen.getByRole('alert')).toHaveTextContent(/서버에 저장할 시나리오가 아직 없어/);
    expect(screen.getByRole('alert')).toHaveTextContent(/편집.*분석.*중단|분석.*편집.*중단/);
    expect(screen.queryByRole('button', { name: /분석 시작/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('기대수명')).not.toBeInTheDocument();
    expect(screen.queryByText('은퇴 계획을 만들어 보세요')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '결과 다운로드' })).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();
    expect(runSingle).not.toHaveBeenCalled();
    // 허용되는 것은 다운로드와 명시 확인 폐기 재조회뿐이다.
    expect(screen.getByRole('button', { name: /초안.*다운로드/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /초안 폐기/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /초안.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(runSingle).not.toHaveBeenCalled();
  }, 30000);
});
