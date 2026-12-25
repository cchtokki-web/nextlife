import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SimulationParams } from '@/core/entities/types';

const sessionState = { data: { user: { id: 'user-1', email: 'a@b.c' } } as unknown, status: 'authenticated' as string };
vi.mock('next-auth/react', () => ({
  useSession: () => sessionState,
  signOut: vi.fn(),
}));

vi.mock('@/core/utils/crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/crypto')>()),
  encryptData: async (p: SimulationParams) => encode(p),
  decryptData: async (p: { ciphertext: string }) => decode(p),
}));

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
const MARKER = 99;
const BASE_EXPECTANCY = 90;

const encode = (p: SimulationParams) => ({ isEncrypted: true, ciphertext: JSON.stringify(p), iv: 'y' });
const decode = (p: { ciphertext: string }): SimulationParams => JSON.parse(p.ciphertext);
const withExpectancy = (expectancy: number) => {
  const p = structuredClone(initialParams);
  p.userProfile.expectancy = expectancy;
  return p;
};

window.matchMedia = window.matchMedia ?? ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => {}, removeListener: () => {},
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
} as unknown as MediaQueryList));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

describe('simulator page with real useScenarios: dirty edit then pending GET before debounce', () => {
  let capturedBlobs: Blob[] = [];
  let counts: { get: number; put: number; post: number };

  beforeEach(() => {
    localStorage.clear();
    loadParams.mockReturnValue(null);
    saveParams.mockReset();
    sessionState.data = { user: { id: USER_ID, email: 'a@b.c' } };
    sessionState.status = 'authenticated';
    localStorage.setItem(`nextlife_e2ee_key_${USER_ID}`, 'ABCDEF');
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    capturedBlobs = [];
    counts = { get: 0, put: 0, post: 0 };
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => { capturedBlobs.push(blob); return 'blob:mock-draft'; }),
      revokeObjectURL: vi.fn(),
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  test('기대수명 편집 후 1.5초 debounce 전에 pending GET 전이 → 초안 보존·beforeunload 경고, 정상 GET 복귀 후 명시 다운로드 시 Blob JSON에 marker, 자동 복원 PUT 없음', async () => {
    const pendingGet = deferred<Response>();
    let getPhase: 'initial' | 'pending' | 'normal' = 'initial';

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === 'https://open.er-api.com/v6/latest/USD') return Promise.resolve(okJson({ rates: { KRW: 1300 } }));
      if (String(url).startsWith('/api/stock-') || url === '/api/etfs') return Promise.resolve(okJson({ success: true, data: [] }));
      if (url === '/api/scenarios' && method === 'GET') {
        counts.get += 1;
        if (getPhase === 'pending') return pendingGet.promise;
        return Promise.resolve(okJson({
          data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withExpectancy(BASE_EXPECTANCY)) }],
          e2eeEnabled: true,
          securityKeyResetPending: false,
          lastActiveScenarioId: 'A',
        }));
      }
      if (url === '/api/scenarios' && method === 'POST') { counts.post += 1; return Promise.resolve(okJson({ success: true })); }
      if (method === 'PUT') { counts.put += 1; return Promise.resolve(okJson({ success: true })); }
      return Promise.resolve(okJson({ success: true }));
    }));

    const user = userEvent.setup();
    const view = render(<ThemeProvider><Home /></ThemeProvider>);

    // 초기 정상 로드: 기대수명 필드가 보이고 기본값이 표시된다.
    const expectancyInput = await screen.findByLabelText('기대수명', undefined, { timeout: 15000 });
    expect(expectancyInput).toHaveValue(BASE_EXPECTANCY);

    // AgeField를 marker 값으로 편집한다. 디바운스(1.5초)가 아직 돌기 전이다.
    await user.clear(expectancyInput);
    await user.type(expectancyInput, String(MARKER));
    await user.tab();
    expect(counts.put).toBe(0);

    // 즉시 재조회: writable 화면에는 재조회 버튼이 노출되지 않으므로, 세션
    // 재인증(loading → authenticated)으로 로드 이펙트를 다시 돌려 GET을 유발한다.
    // 두 번째 GET은 deferred로 잡아 pending 응답을 debounce 전(1.5초 이내)에 풀어 준다.
    getPhase = 'pending';
    const getsBefore = counts.get;
    act(() => { sessionState.status = 'loading'; view.rerender(<ThemeProvider><Home /></ThemeProvider>); });
    act(() => { sessionState.status = 'authenticated'; view.rerender(<ThemeProvider><Home /></ThemeProvider>); });
    await waitFor(() => expect(counts.get).toBeGreaterThan(getsBefore), { timeout: 15000 });
    pendingGet.resolve(okJson({
      data: [{ id: 'A', name: 'A', isDefault: true, data: encode(withExpectancy(BASE_EXPECTANCY)) }],
      e2eeEnabled: true,
      securityKeyResetPending: true,
      lastActiveScenarioId: 'A',
    }));

    // pending 전이: 읽기 전용 화면 + 초안 내보내기, 편집값(marker)은 화면에 노출되지 않는다.
    expect(await screen.findByRole('region', { name: /저장되지 않은 초안 내보내기/ }, { timeout: 15000 })).toBeInTheDocument();
    expect(screen.queryByLabelText('기대수명')).not.toBeInTheDocument();
    expect(counts.put).toBe(0);

    // beforeunload 경고가 실제로 걸린다.
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    // 다시 정상 GET으로 writable 복귀: 읽기 전용 화면의 "다시 시도"를 명시 클릭한다.
    getPhase = 'normal';
    await user.click(screen.getByRole('button', { name: /다시 시도/ }));
    expect(await screen.findByLabelText('기대수명', undefined, { timeout: 15000 })).toBeInTheDocument();
    expect(counts.put).toBe(0);

    // 초안 JSON 다운로드 버튼을 명시적으로 클릭한다.
    await user.click(screen.getByRole('button', { name: /초안 JSON 파일 다운로드/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(capturedBlobs).toHaveLength(1);
    const downloaded = JSON.parse(await capturedBlobs[0].text()) as Array<{ scenarios: Array<{ id: string; data: SimulationParams }> }>;
    expect(downloaded[0].scenarios[0].id).toBe('A');
    expect(downloaded[0].scenarios[0].data.userProfile.expectancy).toBe(MARKER);

    // 다운로드만으로 자동 복원 PUT이 나가지 않는다.
    expect(counts.put).toBe(0);
  }, 30000);
});
