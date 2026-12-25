import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SimulationParams } from '@/core/entities/types';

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

describe('simulator page with real useScenarios: 409 conflictDraft', () => {
  test('초기 GET empty → POST 409 시 실제 훅 초안이 페이지에 보이고, 다운로드 후 확인 폐기만 재로드를 유발한다', async () => {
    const distinctive = structuredClone(initialParams);
    distinctive.userProfile.currentAge = 44;
    distinctive.assets[0].quantity = 777;
    loadParams.mockReturnValue(distinctive);
    encryptData.mockResolvedValue(encrypted);
    decryptData.mockResolvedValue(initialParams);
    let gets = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://open.er-api.com/v6/latest/USD') return { ok: true, json: async () => ({ rates: { KRW: 1300 } }) } as unknown as Response;
      if (String(url).startsWith('/api/stock-')) return { ok: true, json: async () => ({}) } as unknown as Response;
      if (url === '/api/scenarios' && init?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: '기본 시나리오가 이미 있습니다.', code: 'DEFAULT_SCENARIO_EXISTS' }) } as unknown as Response;
      }
      if (url === '/api/scenarios') {
        gets += 1;
        return { ok: true, json: async () => gets === 1
          ? { data: [], securityKeyResetPending: false }
          : { data: [{ id: 'existing-default', name: '기존 기본', isDefault: true, data: encrypted }], e2eeEnabled: true, securityKeyResetPending: false } } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true }) } as unknown as Response;
    }));

    const user = userEvent.setup();
    render(<ThemeProvider><Home /></ThemeProvider>);
    expect(await screen.findByRole('region', { name: /보관된 초안/ }, { timeout: 15000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /초안.*다운로드/ })).toBeInTheDocument();
    const getsBefore = gets;
    // 다운로드만으로는 폐기·재로드가 없어야 한다.
    await user.click(screen.getByRole('button', { name: /초안.*다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(gets).toBe(getsBefore);
    // 폐기 취소: 재로드 없음, 초안 유지.
    vi.stubGlobal('confirm', vi.fn(() => false));
    await user.click(screen.getByRole('button', { name: /초안 폐기/ }));
    expect(gets).toBe(getsBefore);
    expect(screen.getByRole('region', { name: /보관된 초안/ })).toBeInTheDocument();
    // 명시 승인: 초안 폐기 후 GET 재호출, 기존 시나리오 로드.
    vi.mocked(window.confirm).mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: /초안 폐기/ }));
    await waitFor(() => expect(gets).toBeGreaterThan(getsBefore), { timeout: 15000 });
    await waitFor(() => expect(screen.queryByRole('region', { name: /보관된 초안/ })).not.toBeInTheDocument(), { timeout: 15000 });
  }, 30000);
});
