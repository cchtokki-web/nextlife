import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { signOut, useSession } from 'next-auth/react';
import { SimulationParams, ScenarioModel } from '../../../core/entities/types';
import type { EncryptedData } from '../../../core/utils/crypto';
import { useIsHydrated } from '../../hooks/useBrowserEnvironment';
import { loadParams, saveParams, initialParams } from '../../../infrastructure/storage/localStore';
import {
  normalizeSimulationParamsWithIssues,
  reportNormalizationIssues,
} from '../../../infrastructure/storage/normalizeSimulationParams';
import { activeScenarioKeyName, e2eeKeyName, e2eeBackedUpKeyName, LOCAL_ANALYZED_AT_KEY, LOCAL_ANALYZED_PARAMS_HASH_KEY } from '../../../infrastructure/storage/storageKeys';
import { scenarioAnalysisHash } from '../../../core/utils/scenarioAnalysisHash';
import { encryptData, decryptData, isEncryptedPayload, generateBackupKey } from '../../../core/utils/crypto';
import { MAX_SCENARIO_COUNT } from '../../../core/utils/scenarioLimits';
import { MAX_COMPARE_SCENARIO_COUNT } from '../../../core/utils/compareScenarios';
import { migrateRetirementGoals } from '../../../core/usecases/goals/retirementGoalAdapter';
import { isDevMode } from '../../../core/utils/isDevMode';
import { refreshAgeFromBirthYear } from '../../../core/usecases/investmentTracking/refreshAgeFromBirthYear';

// GET /api/scenarios 응답. data의 각 항목은 평문(SimulationParams)일 수도, E2EE로 암호화된
// 형태일 수도 있어 소비처가 복호화를 시도하며 좁힌다.
interface ScenarioListResponse {
  data?: Array<Omit<ScenarioModel, 'data'> & { data: unknown }>;
  // 이 계정이 보안키로 잠겨 있는지. payload 모양과 독립적인 서버 기록이라, 평문 행이 섞여
  // 있어도 키 요구가 사라지지 않는다.
  e2eeEnabled?: boolean;
  securityKeyResetPending?: boolean;
  // Read-only legacy payload, not a persisted Scenario row.
  pendingLegacyData?: unknown;
  // 이 계정이 마지막으로 선택한 시나리오. 계정에 붙어 있으므로 다른 기기에서 로그인해도 온다.
  lastActiveScenarioId?: string | null;
  // 이 계정이 함께 비교하던 시나리오들. 같은 이유로 계정에 붙어 있다.
  compareScenarioIds?: string[];
}

// 개발 계정 전용 키다. 운영 빌드에서는 isDevMode가 false이므로 사용할 수 없다.
const DEV_E2EE_KEY = '000000';

class ScenarioRequestError extends Error {
  constructor(readonly status: number) {
    super(`서버 응답 오류 (HTTP ${status})`);
    this.name = 'ScenarioRequestError';
  }
}

const generateId = (): string => Math.random().toString(36).substr(2, 9);

const isReadablePlaintext = (data: unknown): boolean =>
  data !== null && typeof data === 'object' && !Array.isArray(data)
  && !('isEncrypted' in data) && !('ciphertext' in data)
  && 'userProfile' in data && data.userProfile !== null
  && typeof data.userProfile === 'object' && !Array.isArray(data.userProfile);

// handleRestoreKey의 결과. boolean으로는 "키가 맞지만 pending/상태 불명이라 저장·표시를
// 막았다"(verified-blocked)를 "키가 틀렸다"(invalid)와 구분할 수 없어, 호출부가 올바른 키를
// 실패로 세어 잠글 수 있었다. 그래서 결과를 판별 가능한 값으로 나눈다.
export type RestoreKeyResult = 'restored' | 'verified-blocked' | 'invalid' | 'unverifiable' | 'error';

// 기본 시나리오 생성 409 충돌 시 서버에 저장되지 않은 입력의 탭 메모리 전용 초안.
// localStorage/서버에는 쓰이지 않으며, 새로고침·계정 변경 시 사라질 수 있다.
export interface ConflictDraft {
  params: SimulationParams;
  userId: string;
  // 초안이 속한 세션 세대. 같은 계정이라도 세션이 바뀌면 값이 달라져
  // 폐기 확인 신원 대조에서 낡은 초안을 걸러낸다.
  sessionEpoch: number;
}
interface ConflictDraftInternal extends ConflictDraft {
  generation: number;
}

// 서버 재조회 GET이 빈 배열인데 같은 세션에 미저장(dirty) 로컬 시나리오가 있는 경우의
// 탭 메모리 전용 복구 초안. conflictDraft(409 기본 생성 충돌, 단일 params)와 의미가
// 다르므로 별도 구조로 둔다: 서버에 행이 없어 기존 server id를 재생성하거나 자동
// PUT하지 않고, dirty 시나리오를 그대로 별도 초안에 복사해 보존만 한다. localStorage·
// 서버에 쓰지 않으며, 새로고침·계정 변경 시 사라질 수 있다. 사용자 확인만으로
// 서버를 덮어쓰는 경로는 만들지 않는다.
export interface EmptyServerUnsavedDraft {
  scenarios: ScenarioModel[];
  userId: string;
  sessionEpoch: number;
}

// readOnly 전이(pending=true, 상태 불명, GET 오류)로 scenarios를 비우기 전에
// 같은 세션의 dirty 편집을 별도 탭 메모리 초안에 복사해 보존하는 구조.
// emptyServerUnsavedDraft(서버 빈 배열)와 달리 서버 목록 유무와 무관하며,
// 편집 화면에는 값을 표시하지 않고 서버 PUT·localStorage 쓰기도 하지 않는다.
// 세션 에폭이 소유 판정이라 A→B→A에서는 노출되지 않는다.
export interface ReadOnlyUnsavedDraft {
  scenarios: ScenarioModel[];
  userId: string;
  sessionEpoch: number;
}

// 인증 loading/계정 전환/로그아웃으로 인증이 불확실해지기 전에 있던 미저장 입력의
// 탭 메모리 전용 격리 스냅샷. 409 conflictDraft와 일반 readOnly 초안과 별도이며,
// sessionEpoch는 격리 당시의 원 에폭으로 고정한다 — 재인증 시 현재 에폭으로
// 재스탬프하지 않으므로 자동 PUT·복원·분석에 다시 연결되지 않는다.
// 소유자(userId)가 다시 authenticated로 확인되고 현재 로드(isLoaded)가 끝난 뒤에만
// 수동 JSON 다운로드로 노출한다. localStorage·서버·콘솔에는 쓰지 않으며,
// 탭을 닫거나 새로고침하면 사라질 수 있다. 동일 authenticated userId만으로는
// 원 세션의 신원을 암호학적으로 증명할 수 없으므로, 이 격리는 앱 계정 모델
// (세션 userId + 탭 메모리 수명) 경계 안의 노출 억제일 뿐이다.
// kind로 원 초안의 의미를 구분해 보존한다: conflict는 단일 params(+generation),
// 나머지는 scenarios 목록이다. dirty와 readOnly/emptyServer는 내용이 같아도
// 출처가 다르므로 kind가 다르면 별도 격리본으로 유지하고, 같은 kind·소유자·
// 에폭·내용이면 중복 격리본을 만들지 않는다.
export type AuthLoadingUnsavedDraft =
  | { kind: 'dirty'; scenarios: ScenarioModel[]; userId: string; sessionEpoch: number }
  | { kind: 'emptyServer'; scenarios: ScenarioModel[]; userId: string; sessionEpoch: number }
  | { kind: 'readOnly'; scenarios: ScenarioModel[]; userId: string; sessionEpoch: number }
  | { kind: 'conflict'; params: SimulationParams; userId: string; sessionEpoch: number; generation: number };

// 보안키 재설정 대기(pending) 계정은 원본을 어떤 형태로도 표시하지 않는다.
// migrateParams/normalizeSimulationParams는 누락·깨진 값을 기본값/0으로 보정하고
// refreshAgeFromBirthYear는 생년월력으로 나이를 다시 쓸 수 있어, 검증이 통과한 값도
// 표시되는 순간 실제 데이터와 다르게 바뀔 수 있다. 그래서 pending/상태 미확인
// (readOnly) 계정은 시나리오를 상태에 넣지 않고 페이지가 계산·입력 화면 전체를
// 차단한다. 복구는 복호화 성공(키의 암호학적 증명)으로 키의 "확인"만 알리고,
// pending/상태 불명(readOnly)에서는 키를 브라우저에 저장하거나 원본을 표시하지 않는다.
// 원본을 삭제·저장·변경하지 않는다.

const convertToRepresentativeAssets = (params: SimulationParams): SimulationParams => {
  if (!params.assets) return params;
  let changed = false;
  const convertedAssets = params.assets.map(asset => {
    if (asset.ticker === '안전자산' || asset.name === '예금/채권 혼합') {
      changed = true;
      const avgPrice = 35000;
      const qty = Math.max(1, Math.floor(asset.averagePrice / avgPrice));
      return {
        ...asset,
        ticker: '069500',
        name: 'KODEX 200',
        quantity: qty,
        averagePrice: avgPrice,
        totalReturn: 5.0,
        dividendYield: 2.0,
        currency: 'KRW' as const,
        assetMarket: 'KR_ETF' as const
      };
    }
    if (asset.ticker === '혼합자산' || asset.name === '배당ETF/채권 혼합') {
      changed = true;
      const avgPrice = 15000;
      const qty = Math.max(1, Math.floor(asset.averagePrice / avgPrice));
      return {
        ...asset,
        ticker: '360750',
        name: 'TIGER 미국S&P500',
        quantity: qty,
        averagePrice: avgPrice,
        totalReturn: 8.0,
        dividendYield: 1.5,
        currency: 'KRW' as const,
        assetMarket: 'KR_ETF' as const
      };
    }
    if (asset.ticker === '성장자산' || asset.name === '성장형 ETF') {
      changed = true;
      const avgPrice = 15000;
      const qty = Math.max(1, Math.floor(asset.averagePrice / avgPrice));
      return {
        ...asset,
        ticker: '133690',
        name: 'TIGER 미국나스닥100',
        quantity: qty,
        averagePrice: avgPrice,
        totalReturn: 9.0,
        dividendYield: 0.5,
        currency: 'KRW' as const,
        assetMarket: 'KR_ETF' as const
      };
    }
    return asset;
  });
  return changed ? { ...params, assets: convertedAssets } : params;
};

/**
 * 로드된 시나리오를 지금 버전이 쓰는 모양으로 맞춘다.
 *
 * 로드 경로 다섯 곳이 전부 이 함수를 지나므로, 저장 데이터의 «정제»도 여기서 한다. 예전에는
 * 로컬 저장소도 서버 payload도 검사 없이 `as SimulationParams`로 캐스팅됐고, 문자열 수량이나
 * NaN 이율이 그대로 엔진까지 갔다. 복호화된 payload도 마찬가지다 —
 * `decryptData<SimulationParams>`의 제네릭은 아무것도 검사하지 않는다.
 *
 * 그래서 인자를 unknown으로 받는다. 타입을 좁혀 받으면 「이미 검증된 값」이라는 거짓말이
 * 호출부마다 다시 생긴다.
 */
const migrateParams = (raw: unknown, tickers: string[]): SimulationParams => {
  const { params, issues } = normalizeSimulationParamsWithIssues(raw);
  reportNormalizationIssues('시나리오 로드', issues);
  let changed = false;
  const migratedAssets = params.assets.map(asset => {
    if (asset.type === 'etf' && tickers.includes(asset.ticker) && asset.name !== asset.ticker) {
      changed = true;
      return { ...asset, name: asset.ticker };
    }
    return asset;
  });
  const withAssets = changed ? { ...params, assets: migratedAssets } : params;
  return refreshAgeFromBirthYear(migrateRetirementGoals(withAssets), new Date().getFullYear());
};

const fetchLatestParamsInfo = async (params: SimulationParams): Promise<SimulationParams> => {
  const updatedParams = { ...params };
  
  // 1. Fetch latest USD/KRW exchange rate
  let baseExchangeRate = params.baseExchangeRate;
  try {
    const rateRes = await fetch('https://open.er-api.com/v6/latest/USD');
    if (rateRes.ok) {
      const data = await rateRes.json();
      if (data && data.rates && typeof data.rates.KRW === 'number') {
        baseExchangeRate = Math.round(data.rates.KRW * 10) / 10;
      }
    }
  } catch (err) {
    console.error('Failed to fetch latest exchange rate:', err);
  }
  updatedParams.baseExchangeRate = baseExchangeRate;

  // 2. Fetch latest stock prices and info for each asset
  if (Array.isArray(updatedParams.assets)) {
    const updatedAssets = await Promise.all(
      updatedParams.assets.map(async (asset) => {
        if (!asset.ticker || asset.ticker === 'NEW') return asset;
        
        let fetchedPrice = asset.averagePrice;
        let fetchedGrowth = asset.totalReturn;
        let fetchedYield = asset.dividendYield;

        try {
          // Fetch price
          const priceRes = await fetch(`/api/stock-price?ticker=${encodeURIComponent(asset.ticker)}`);
          if (priceRes.ok) {
            const priceData = await priceRes.json();
            const fetchedCurrency = priceData.currency;
            // **통화를 모르면 가격을 쓰지 않는다.** 예전에는 `priceData.currency || 'USD'`로
            // 미국 달러라고 «가정»했는데, 이 값은 야후 응답의 meta.currency를 그대로 넘긴
            // 것이라(stock-price/route.ts) 응답 모양이 바뀌면 undefined가 된다. 그러면
            // 069500 같은 원화 종목의 ₩35,000이 USD로 읽혀 환율이 곱해지고, 한 주 단가가
            // ₩47,250,000이 된다 — 종목도 수량도 그대로라 화면에서는 아무것도 이상해
            // 보이지 않고, 자산 총액만 1,350배가 된다. 게다가 이 값은 자동 저장을 타고
            // 저장 데이터에 그대로 남는다.
            //
            // 저장된 단가를 그대로 두는 것이 안전한 실패다. 사용자가 직접 입력한 값이고,
            // 시세 갱신은 편의 기능이지 계산의 전제가 아니다.
            if (typeof priceData.price !== 'number') {
              // 가격 자체가 없는 경우. API가 404로 답하는 정상 경로라 조용히 넘어간다.
            } else if (fetchedCurrency !== 'USD' && fetchedCurrency !== 'KRW') {
              console.error(
                `[stock-price] ${asset.ticker}: 통화를 읽지 못해 시세 갱신을 건너뜁니다`,
                { currency: fetchedCurrency },
              );
            } else if (fetchedCurrency === 'USD' && asset.currency === 'KRW') {
              fetchedPrice = Math.round(priceData.price * baseExchangeRate);
            } else if (fetchedCurrency === 'KRW' && asset.currency === 'USD') {
              fetchedPrice = Math.round((priceData.price / baseExchangeRate) * 100) / 100;
            } else {
              fetchedPrice = priceData.price;
            }
          }
        } catch (err) {
          console.error(`Failed to fetch stock price for ${asset.ticker}:`, err);
        }

        try {
          // Fetch growth rate & dividend yield
          const infoRes = await fetch(`/api/stock-info?ticker=${encodeURIComponent(asset.ticker)}`);
          if (infoRes.ok) {
            const infoData = await infoRes.json();
            if (infoData.totalReturn !== undefined) {
              fetchedGrowth = infoData.totalReturn;
            }
            if (infoData.dividendYield !== undefined) {
              fetchedYield = infoData.dividendYield;
            }
          }
        } catch (err) {
          console.error(`Failed to fetch stock info for ${asset.ticker}:`, err);
        }

        return {
          ...asset,
          averagePrice: fetchedPrice,
          totalReturn: fetchedGrowth,
          dividendYield: fetchedYield,
        };
      })
    );
    updatedParams.assets = updatedAssets;
  }

  return updatedParams;
};

// 마지막으로 선택한 시나리오를 계정에 기록한다.
//
// 결과를 기다리지 않는다. 화면은 이미 그 시나리오로 바뀌어 있고, 이 기록은 다음 로그인에만
// 쓰이므로 실패해도 지금 사용자가 하는 일을 막을 이유가 없다. 실패한 값은 다음 선택이나 다음
// 로드의 정상화가 다시 올린다.
const persistActiveScenarioId = (scenarioId: string): void => {
  // 비로그인 세션이 만든 임시 id다. 서버에 대응하는 행이 없다.
  if (scenarioId.startsWith('local-')) return;
  fetch('/api/user/active-scenario', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenarioId }),
  })
    // 실패를 화면에 띄우지는 않지만 로그는 남긴다. 이 요청이 조용히 계속 실패하면 증상은
    // "다음 로그인에서 엉뚱한 시나리오가 열린다"뿐이라, 로그가 없으면 원인에 닿을 길이 없다.
    .then(res => {
      if (!res.ok) console.error('Failed to persist active scenario: HTTP', res.status);
    })
    .catch(err => console.error('Failed to persist active scenario:', err));
};

// 함께 비교 중인 시나리오 목록을 계정에 기록한다. 위와 같은 이유로 결과를 기다리지 않는다.
const persistCompareScenarioIds = (compareScenarioIds: string[]): void => {
  fetch('/api/user/active-scenario', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ compareScenarioIds }),
  })
    .then(res => {
      if (!res.ok) console.error('Failed to persist compare scenarios: HTTP', res.status);
    })
    .catch(err => console.error('Failed to persist compare scenarios:', err));
};

// 분석 요청이 실행된 사실과 그 입력 해시를 서버에 기록한다.
//
// 시나리오 «데이터»는 보내지 않는다. 다만 analyzedParamsHash는 그 데이터에서 유도된 값이라
// 이 요청이 E2EE와 완전히 무관하지는 않다 — 서버는 복원 불가능한 고정폭 해시만 보관한다는
// 것이 그 안전성의 근거다(scenarioAnalysisHash의 계약). 키가 없는 세션에서 안전한 이유는
// 여전히 같다: 보낼 평문이 없으므로 잠긴 계정을 덮어쓸 수 없다.
const persistScenarioAnalyzed = (scenarioId: string, analyzed: boolean, analyzedParamsHash: string | null, userId: string): void => {
  fetch(`/api/scenarios/${scenarioId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': userId },
    body: JSON.stringify({
      analyzed,
      // truthiness가 아니라 «값을 아느냐»로 보낸다. 예전에는 해시가 null이면 키를 통째로
      // 빼서 보냈는데, 서버는 키가 없으면 기존 값을 유지하므로(route.ts) analyzedAt만
      // 새로 찍히고 해시는 옛 것이 남았다. 그 시나리오는 다음 접속부터 영원히
      // 「재분석 필요」다. 모르면 모른다고(null) 명시적으로 말한다.
      ...(analyzedParamsHash !== undefined ? { analyzedParamsHash } : {}),
    }),
  })
    // 조용히 계속 실패하면 증상은 "다시 로그인하면 결과 화면이 비어 있다"뿐이다.
    .then(res => {
      if (!res.ok) console.error('Failed to persist analyzed mark: HTTP', res.status);
    })
    .catch(err => console.error('Failed to persist analyzed mark:', err));
};

// 발급된 보안키를 로그인 계정의 이메일로 보낸다.
//
// 훅 본문이 아니라 모듈 스코프에 두는 이유: 이 함수를 부르는 로딩 이펙트가 반환 객체보다
// 앞에 있어, 반환 객체 안에 선언하면 선언 전 참조가 된다(handleCreateScenario를 위로 끌어올린
// 것과 같은 이유).
const EMAIL_SEND_TIMEOUT_MS = 15000;

export interface SendKeyResult {
  success: boolean;
  error?: string;
}

// 서버가 준 문구를 모달에 그대로 띄워도 되는지 판단한다. 사용자용 문구는 우리가 쓴 짧은
// 한국어 문장이다 — 한글이 없거나(영문 내부 메시지), 구조화된 데이터의 흔적이 있거나
// (중괄호·대괄호·따옴표·URL), 한 문장을 넘길 만큼 길면 사용자에게 보여줄 문구가 아니다.
const isUserFacingMessage = (message: string): boolean =>
  message.length <= 120 && /[가-힣]/.test(message) && !/[{}[\]"<>]|https?:\/\//.test(message);

async function postBackupKey(key: string, expectedUserId: string): Promise<SendKeyResult> {
  // 메일 서버가 응답하지 않으면 발급 모달이 '전송 중'에 영원히 갇힌다. 타임아웃을 두어
  // 반드시 실패 상태(= 키를 화면에 보여 주고 재시도를 제공하는 상태)로 빠져나오게 한다.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EMAIL_SEND_TIMEOUT_MS);
  try {
    const res = await fetch('/api/user/send-backup-key', {
      method: 'POST',
      // 요청을 시작한 시점의 계정 ID를 고정해 보낸다. 호출부가 이 값을 호출 전에
      // 캡처하므로, 지연 중 세션이 바뀌어도 헤더는 시작 계정으로 남는다.
      // 서버는 이를 인증 수단으로 쓰지 않고 인증된 세션과의 일치만 확인한다.
      headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': expectedUserId },
      body: JSON.stringify({ key }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) return { success: true };
    // 서버가 이유를 알려주면(레이트 리밋 429 등) 그대로 보여 준다. 사용자가 무엇을 기다려야
    // 하는지 아는 것과 모르는 것의 차이가 크다. 다만 모달에 띄우는 문구이므로 사용자용으로
    // 다듬어진 문장만 통과시킨다 — 예외 메시지나 외부 API 응답 본문이 새어 나오면
    // 사용자에게는 읽을 수 없는 잡음이고, 우리에게는 내부 사정의 노출이다.
    const reason = typeof data.error === 'string' && isUserFacingMessage(data.error) ? data.error : undefined;
    return {
      success: false,
      error: reason ?? '이메일 전송에 실패했습니다.',
    };
  } catch (err) {
    console.error('Failed to send backup key by email:', err);
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    return { success: false, error: aborted ? '메일 서버가 응답하지 않습니다.' : '네트워크 오류가 발생했습니다.' };
  } finally {
    clearTimeout(timeoutId);
  }
}

// 보안키 발급 진행 상태. 사용자가 '확인'을 누르기 전까지 앱 진입을 막는 근거가 된다.
// userId는 이 발급이 누구 것인지 고정하는 소유자 표시다 — 계정이 바뀌면 낡은 발급
// 안내가 새 계정 화면에 남지 않게, keyNotice 파생 시 소유자를 현재 계정과 대조한다.
export type KeyIssuance =
  | { status: 'sending'; key: string; userId?: string }
  | { status: 'sent'; key: string; userId?: string }
  | { status: 'failed'; key: string; error?: string; userId?: string };

// 발급 상태에 더해, "키는 있는데 백업이 확인되지 않은" 상태까지 포함한 모달 표시용 값.
export type KeyNotice = KeyIssuance | { status: 'unbacked'; key: string };

// 키 콜백(복구/확인/재전송)과 지연 발급 응답을 무효화하는 출처 스냅샷.
// userId/status/readOnly가 바뀌면 렌더 중 조정으로 generation이 올라가, A→B→A로
// 돌아와도 최초 작업의 출처는 어긋난다.
interface KeyWorkSnapshot { userId: string | null; status: string; readOnly: boolean; generation: number; noticeKey: string | null; noticeStatus: string | null; noticeGeneration: number }

export function useScenarios() {
  const { data: session, status } = useSession();
  // 키 콜백(복구/확인/재전송)과 지연 발급 응답을 무효화하는 최신 렌더 스냅샷.
  // 계정·인증 상태·readOnly가 바뀌는 렌더마다 세대(generation)를 올리는 상태로
  // 들고 있어, 보관된 옛 콜백이 호출되는 시점의 최신 상태를 대조할 수 있다.
  // A→B→A로 돌아와도 세대가 다르므로 최초 작업은 무효다.
  // 최신 커밋 스냅샷. 렌더 중에는 읽거나 쓰지 않는다 — 콜백 실행 시점(핸들러/비동기
  // 계속 실행)에만 읽는다. useLayoutEffect가 커밋 직후·페인트 전에 동기적으로 갱신하고,
  // cleanup이 다음 커밋/언마운트 전에 ref를 무효화하므로, 저장된 옛 콜백은 새 커밋이
  // 보이기 전에 이미 어긋난다. (useEffect면 페인트·비동기 계속 실행이 cleanup보다 먼저
  // 올 수 있다.)
  const latestKeyContextRef = useRef<KeyWorkSnapshot | null>(null);
  // 동기 발급 시도 토큰. setKeyIssuance({sending})는 커밋이 필요하지만 fetch 응답은
  // 그 커밋 전에 올 수 있어, 커밋된 noticeStatus만으로 판단하면 정상 응답을 버린다.
  // POST를 시작하는 순간(커밋 전) 토큰을 심고, 응답은 토큰+세대+최신 readOnly로
  // 판단한다. 확인(acknowledge)은 토큰을 비워 늦은 응답이 확인을 되돌리지 않게 한다.
  const issuanceAttemptRef = useRef<{ token: number; userId: string; key: string } | null>(null);
  const issuanceTokenCounterRef = useRef(0);
  // 재시도도 발급과 같은 커밋 전 응답 경합이 있다: setKeyIssuance({sending})
  // 커밋보다 postBackupKey 응답이 먼저 오면 noticeStatus가 아직 failed다.
  // 그래서 재시도 시작 순간의 동기 토큰+세션 에폭을 심고, 응답은 커밋된
  // noticeStatus가 아니라 토큰·에폭·최신 컨텍스트로 판단한다.
  // 이 ref는 응답 판정 토큰이자 동기 단일 진행 잠금이다: POST를 시작하는
  // 순간(커밋 전) 동기적으로 채우고 응답이 오면 토큰이 일치할 때만 비운다.
  // 같은 계정·키·에폭·세대의 두 번째 호출은 여기서 POST 전에 막힌다.
  const retryAttemptRef = useRef<{ token: number; userId: string; key: string; epoch: number; generation: number } | null>(null);
  const retryTokenCounterRef = useRef(0);
  const [scenarios, setScenarios] = useState<ScenarioModel[]>([]);
  const [activeScenarioId, setActiveScenarioIdState] = useState<string | null>(null);
  const [compareScenarioIds, setCompareScenarioIds] = useState<string[]>([]);
  // 시나리오 데이터가 어느 sessionKey·sessionEpoch 로드에서 왔는지의 소유자 스탬프.
  // sessionKey 변경 커밋 직후(renderSessionEpoch 불일치)와, 이펙트 후에도
  // 새 로드가 끝나기 전(에폭 불일치)에는 이전 소유자의 데이터를 노출하지 않는다.
  const [scenarioDataOwner, setScenarioDataOwner] = useState<{ sessionKey: string; epoch: number } | null>(null);
  // 로딩 상태는 "무엇을 불러오려 했는가(loadRequestKey)"와 "무엇까지 불러왔는가"의 비교로
  // 얻는다. 상태로 들고 있으면 요청 조건이 바뀔 때마다 이펙트에서 false로 되돌려야 하는데,
  // 그 되돌림이 곧 렌더를 한 번 더 만든다(React Compiler의 set-state-in-effect).
  // 키가 바뀌는 순간 isLoaded는 저절로 false가 되므로 되돌릴 일이 없다.
  const [loadedRequestKey, setLoadedRequestKey] = useState<string | null>(null);
  const [etfTickers, setEtfTickers] = useState<string[]>(['VOO', 'QQQ', 'SCHD', 'SPY', 'JEPI', 'TLT', 'VNQ', 'SPLG']);
  const lastSavedParamsRef = useRef<Record<string, string>>({});
  // 렌더용 저장 스냅샷 미러. 렌더에서 lastSavedParamsRef를 읽으면 react-hooks/refs
  // 오류가 나고, 저장 완료 시점에 별도 setState가 없어 재렌더가 누락될 수 있다.
  // recordLastSaved/forgetLastSaved가 ref(콜백·이벤트 시점 검사)와 이 state를
  // 항상 함께 갱신하므로 UI 차단 판정은 이 state만으로 reactive하게 도출된다.
  const [lastSavedParams, setLastSavedParams] = useState<Record<string, string>>({});
  const recordLastSaved = (id: string, value: string) => {
    lastSavedParamsRef.current[id] = value;
    setLastSavedParams(prev => (prev[id] === value ? prev : { ...prev, [id]: value }));
  };
  const forgetLastSaved = (id: string) => {
    delete lastSavedParamsRef.current[id];
    setLastSavedParams(prev => (id in prev ? Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)) : prev));
  };
  // 시나리오별 편집 세대. handleUpdateActiveParams가 동기적으로 올린다. 비동기
  // 저장(import PUT)이 시작된 뒤 사용자가 같은 시나리오를 편집하면 응답 시점에
  // 세대가 달라져, 성공 응답이 시작 시점 값으로 최신 편집을 덮지 않고 저장됨
  // 기록도 거짓으로 남기지 않게 한다(서버 순서 역전 overwrite는 별도 단계).
  const scenarioEditGenerationRef = useRef<Record<string, number>>({});
  // 시나리오 data PUT(자동저장 디바운스 포함, 평문 재암호화, 가져오기 저장)의
  // 진행/미확정 잠금. 현재 값과 lastSaved가 같아져도(편집 후 되돌림) PUT이
  // in-flight면 늦은 저장이 재조회(GET)로 덮은 화면을 다시 덮을 수 있으므로
  // conflictDraft 폐기·재조회를 막는다.
  // 개별 요청마다 독립 토큰으로 추적한다. id별 최신 토큰 하나만 저장하면
  // PUT A·B가 겹친 뒤 B가 먼저 끝나도 A가 진행 중인데 잠금이 풀린다.
  // finish는 자기 토큰의 in-flight 항목만 지우고, 다른 요청의 완료·예약 취소는
  // 그 요청의 항목만 지운다. 모든 실제 진행 요청이 끝나고 미확정 결과가 없을
  // 때만 해제된다.
  // 네트워크 예외와 HTTP 500(>=500)은 commit 이후 실패일 수 있어 결과 미확정으로
  // 유지한다. 미확정은 토큰 단위로 sticky이며, 같은 세션(에폭)에서는 GET이나
  // 후행 HTTP 성공으로 절대 해제하지 않는다 — 서버에 실제 revision이나 원자적
  // 조건부 쓰기가 없어, 그 응답이 미확정 요청이 서버에 실제로 쓰였는지를 증명하지
  // 못하기 때문이다. 결과 불명은 보수적으로 무기한 차단하고, 해당 시나리오의
  // 로컬 데이터·이탈 경고·자동 PUT/초안 재조회 금지를 유지한다.
  // 4xx 응답은 확정적 거부로 본다. 미확정·진행 항목은 시작 시점의 세션 에폭을
  // 들고 있어, 계정 전환 뒤 늦은 완료가 새 계정의 잠금을 만들거나 풀지 않는다.
  interface ScenarioSaveEntry { token: number; id: string; sessionEpoch: number }
  const isUnconfirmedHttpStatus = (status: number): boolean => status >= 500;
  const scenarioSaveTokenCounterRef = useRef(0);
  const inFlightScenarioSaveRef = useRef(new Map<number, ScenarioSaveEntry>());
  const unconfirmedScenarioSaveRef = useRef(new Map<number, ScenarioSaveEntry>());
  // 발송된 PUT이 성공 응답을 받았으나 출처(계정·인증·readOnly·generation·세션
  // 에폭)가 낡아 UI/lastSaved에 적용할 수 없는 경우. 서버 쓰기는 실제로 일어났을
  // 수 있으므로 pending 제거를 안전하다고 가정하지 않고, 같은 세션 에폭에서는
  // 위험 기록으로 유지해 후행 PUT·재조회 덮어쓰기를 막는다. 데이터 reconciliation
  // (재조회 보존 판정)이 이를 대체할 때까지 해제하지 않는다.
  const staleSuccessfulScenarioSaveRef = useRef(new Map<number, ScenarioSaveEntry>());
  const scenarioSaveStartedRef = useRef(new Set<number>());
  const [pendingScenarioSaveEntries, setPendingScenarioSaveEntries] = useState<ScenarioSaveEntry[]>([]);
  const [unconfirmedScenarioSaveEntries, setUnconfirmedScenarioSaveEntries] = useState<ScenarioSaveEntry[]>([]);
  const [staleSuccessfulScenarioSaveEntries, setStaleSuccessfulScenarioSaveEntries] = useState<ScenarioSaveEntry[]>([]);
  const syncScenarioSaveState = (): void => {
    const pending = [...inFlightScenarioSaveRef.current.values()];
    const unconfirmed = [...unconfirmedScenarioSaveRef.current.values()];
    const staleSuccessful = [...staleSuccessfulScenarioSaveRef.current.values()];
    setPendingScenarioSaveEntries(prev => (prev.length === pending.length && prev.every((e, i) => e.token === pending[i].token) ? prev : pending));
    setUnconfirmedScenarioSaveEntries(prev => (prev.length === unconfirmed.length && prev.every((e, i) => e.token === unconfirmed[i].token) ? prev : unconfirmed));
    setStaleSuccessfulScenarioSaveEntries(prev => (prev.length === staleSuccessful.length && prev.every((e, i) => e.token === staleSuccessful[i].token) ? prev : staleSuccessful));
  };
  const beginScenarioSave = (id: string, sessionEpoch: number): number => {
    const token = ++scenarioSaveTokenCounterRef.current;
    inFlightScenarioSaveRef.current.set(token, { token, id, sessionEpoch });
    syncScenarioSaveState();
    return token;
  };
  const finishScenarioSave = (id: string, token: number): void => {
    if (inFlightScenarioSaveRef.current.get(token)?.id !== id) return;
    inFlightScenarioSaveRef.current.delete(token);
    scenarioSaveStartedRef.current.delete(token);
    syncScenarioSaveState();
  };
  const markScenarioSaveUnconfirmed = (id: string, token: number): void => {
    const entry = inFlightScenarioSaveRef.current.get(token);
    if (!entry || entry.id !== id || unconfirmedScenarioSaveRef.current.has(token)) return;
    unconfirmedScenarioSaveRef.current.set(token, entry);
    syncScenarioSaveState();
  };
  const markScenarioSaveStaleSuccess = (id: string, token: number): void => {
    const entry = inFlightScenarioSaveRef.current.get(token);
    if (!entry || entry.id !== id || staleSuccessfulScenarioSaveRef.current.has(token)) return;
    staleSuccessfulScenarioSaveRef.current.set(token, entry);
    syncScenarioSaveState();
  };
  const hasPendingScenarioSave = (): boolean => {
    const epoch = sessionEpoch.current;
    return [...inFlightScenarioSaveRef.current.values(), ...unconfirmedScenarioSaveRef.current.values(), ...staleSuccessfulScenarioSaveRef.current.values()]
      .some(entry => entry.sessionEpoch === epoch);
  };
  // 이벤트 시점 최신 scenarios. 보관된 핸들러가 캡처한 옛 scenarios를 쓰면
  // 그 사이에 생긴 미저장 편집을 놓친다. useLayoutEffect가 커밋 직후 동기
  // 갱신하므로 핸들러 호출 시점에는 최신 커밋 값이 들어 있다.
  const latestScenariosRef = useRef<ScenarioModel[]>([]);
  // 활성 시나리오가 아닌 시나리오까지 포함한 미저장 집합. beforeunload는
  // 커밋된 최신 scenarios와 lastSaved를 비교해 재계산한다(아래 layout effect).
  // 디바운스 타이머 취소·in-flight 해제만으로 사라지지 않으므로, A 편집 후
  // B로 전환해 A 타이머가 취소돼도 A가 남는다. JSON 비교는 커밋·저장 기록
  // 변경 시점에만 일어나고, beforeunload 이벤트마다 전체를 직렬화하지 않는다.
  // 계정 전환 중에는 isLoaded가 false라 이 집합이 새 계정을 오염시키지 않으며,
  // 새 로드가 커밋되면 layout effect가 목록 기준으로 다시 계산·정리한다.
  const unsavedScenarioIdsRef = useRef<Set<string>>(new Set());
  // 미저장 집합이 어느 계정·세션 에폭의 것인지. 로딩 중(isLoaded=false)에도
  // 같은 세션의 미저장 값만 보호하고, 계정 전환 뒤에는 이전 계정의 집합이
  // 새 계정 로드/경고를 오염시키지 않게 소유자를 대조한다.
  const unsavedOwnerRef = useRef<{ userId: string | null; sessionEpoch: number } | null>(null);
  const markUnsavedOwner = (): void => { unsavedOwnerRef.current = { userId: currentUserId, sessionEpoch: sessionEpoch.current }; };
  const syncUnsavedScenarioIds = (): void => {
    // 소유자는 집합이 비어 있던 상태에서 처음 더러워질 때만 찍는다. 이미
    // 더러운 집합이 있는 채로 이 함수가 다시 도는 경우(세션 전환 중
    // saveStatus 변경으로 layout effect가 재실행되는 등)에는 현재 렌더의
    // 계정·세션 에폭으로 재스탬프하지 않는다 — 그 시점의 latestScenariosRef는
    // 아직 이전 세션의 dirty 값일 수 있고, sessionEpoch도 passive effect가
    // 돌기 전일 수 있어 이전 세션 소유 dirty가 새 세션 소유로 둔갑한다.
    // 재스탬프하지 않아 decryptAll의 소유자 대조가 어긋나 보존을 거부하게
    // 되므로 새 세션에 노출되지 않는다(fail closed). 같은 세션 reload에서는
    // 소유자가 그대로라 보존이 유지된다.
    const wasEmpty = unsavedScenarioIdsRef.current.size === 0;
    const present = new Set<string>();
    for (const scenario of latestScenariosRef.current) {
      present.add(scenario.id);
      if (JSON.stringify(scenario.data) !== lastSavedParamsRef.current[scenario.id]) {
        unsavedScenarioIdsRef.current.add(scenario.id);
      } else {
        unsavedScenarioIdsRef.current.delete(scenario.id);
      }
    }
    for (const id of [...unsavedScenarioIdsRef.current]) {
      if (!present.has(id)) unsavedScenarioIdsRef.current.delete(id);
    }
    if (unsavedScenarioIdsRef.current.size > 0) {
      if (wasEmpty) markUnsavedOwner();
    } else unsavedOwnerRef.current = null;
  };
  // beforeunload 핸들러용 최신 스냅샷. 핸들러가 scenarios/activeScenarioId/
  // isLoaded/currentUserId를 클로저로 캡처하면 재등록 사이에 생긴 편집·세션
  // 교체를 놓친다. useLayoutEffect가 커밋 직후 동기 갱신하므로 이벤트 시점
  // .current가 최신 커밋 값이다(렌더 중 ref 쓰기 금지).
  const latestActiveScenarioIdRef = useRef<string | null>(null);
  const latestIsLoadedRef = useRef(false);
  const latestCurrentUserIdRef = useRef<string | null>(null);
  // handleRestoreKey에서 "키는 맞는데 이 시나리오만 데이터가 손상됨"으로 확인된 시나리오 ID.
  // 여기 포함된 시나리오는 로드 시 복호화가 계속 실패해도 needsKeyRestore를 다시 띄우지 않는다
  // (그렇지 않으면 방금 검증된 올바른 키를 사용자가 무한히 다시 요구받는 루프에 빠진다).
  const corruptedScenarioIdsRef = useRef<Set<string>>(new Set());
  // 탈퇴처럼 "떠나는 것이 확정된" 이동에서 미저장 경고를 끈다.
  //
  // state가 아니라 ref다. 이 값이 바뀔 때 리렌더할 이유가 없고, beforeunload 핸들러는
  // 이벤트마다 .current를 다시 읽으므로 재등록도 필요 없다.
  const unsavedGuardDisarmedRef = useRef(false);

  // Error & Retry States
  // 오류도 같은 방식이다. 어느 요청에서 난 오류인지 함께 들고 있으면, 요청 조건이 바뀐 뒤에
  // 낡은 오류가 화면에 남아 있는 일이 없다.
  const [loadErrorState, setLoadErrorState] = useState<{ key: string; message: string } | null>(null);
  // 재조회 중 같은 세션의 미저장 시나리오가 있어 서버 값으로 덮지 않고
  // 화면 값을 보존했는지. 페이지 배너가 이 값으로 사용자에게 알린다.
  const [reloadPreservedUnsavedEdits, setReloadPreservedUnsavedEdits] = useState(false);
  // 재조회로 보존된 시나리오 id(렌더용). 서버가 그 사이 바뀌었는지 비교하지
  // 않으므로, 보존된 id는 이번 세션에서 데이터 PUT·분석 기록을 fail-closed로
  // 차단한다. 소유자(계정·세션 에폭)를 함께 들고 있어 세션 격리를 유지한다.
  const [reloadPreservedScenarioIds, setReloadPreservedScenarioIds] = useState<string[]>([]);
  const reloadPreservedRef = useRef(new Map<string, { userId: string | null; sessionEpoch: number }>());
  const isReloadPreservedBlocked = (id: string, userId: string | null, epoch: number): boolean => {
    const entry = reloadPreservedRef.current.get(id);
    return Boolean(entry && entry.userId === userId && entry.sessionEpoch === epoch);
  };
  const [conflictDraftState, setConflictDraftState] = useState<ConflictDraftInternal | null>(null);
  const conflictDraftRef = useRef<ConflictDraftInternal | null>(null);
  const [emptyServerUnsavedDraftState, setEmptyServerUnsavedDraftState] = useState<EmptyServerUnsavedDraft | null>(null);
  const emptyServerUnsavedDraftRef = useRef<EmptyServerUnsavedDraft | null>(null);
  const [readOnlyUnsavedDraftState, setReadOnlyUnsavedDraftState] = useState<ReadOnlyUnsavedDraft | null>(null);
  const readOnlyUnsavedDraftRef = useRef<ReadOnlyUnsavedDraft | null>(null);
  // 동일 세션에서 읽기전용 전이가 반복되면 기존 초안을 덮지 않고 새 dirty를
  // 별도 스냅샷으로 탭 메모리에 격리하기 위한 전체 목록. 첫 스냅샷은
  // readOnlyUnsavedDraft와 동일하며, 둘 다 계정·세션 에폭으로만 노출한다.
  const [readOnlyUnsavedDraftSnapshotsState, setReadOnlyUnsavedDraftSnapshotsState] = useState<ReadOnlyUnsavedDraft[]>([]);
  const readOnlyUnsavedDraftSnapshotsRef = useRef<ReadOnlyUnsavedDraft[]>([]);
  // 인증 불확실 전이 시 격리하는 다운로드 전용 스냅샷. sessionKey effect의
  // cleanup에서 새 에폭으로 증분하기 전에 원 소유자·원 에폭으로 채우고,
  // 그 cleanup은 이 목록을 비우지 않는다(언마운트 시에만 React가 버린다).
  const [authLoadingUnsavedDraftsState, setAuthLoadingUnsavedDraftsState] = useState<AuthLoadingUnsavedDraft[]>([]);
  const authLoadingUnsavedDraftsRef = useRef<AuthLoadingUnsavedDraft[]>([]);
  const [retryCount, setRetryCount] = useState(0);
  const [resetStatus, setResetStatus] = useState<{ key: string; safe: boolean } | null>(null);

  // E2EE States
  const [localKey, setLocalKey] = useState<string | null>(null);
  const [needsKeyRestore, setNeedsKeyRestore] = useState(false);
  // 복구를 요구하면서도 대조할 암호문이 서버에 없는 상태. handleRestoreKey가 맞는 키조차
  // 받아들일 수 없으므로, 모달이 초기화 버튼을 처음부터 열어 두게 하는 근거가 된다.
  const [restoreUnverifiable, setRestoreUnverifiable] = useState(false);
  const [isBackupKeyBackedUp, setIsBackupKeyBackedUp] = useState(true);
  const [keyIssuance, setKeyIssuance] = useState<KeyIssuance | null>(null);
  // pending/unknown 전이로 응답이 무효화된 sending. keyIssuance는 readOnly 동안
  // sending으로 남고(기존 단언 유지), writable 복귀 렌더에서만 failed로 파생해
  // 재시도를 제시한다. 자동 재발송은 하지 않는다.
  const [staleSending, setStaleSending] = useState<{ userId: string; key: string; error: string } | null>(null);
  // 복구 실패 사유. "키가 틀렸다"와 "검증할 암호문을 못 찾았다"는 사용자가 취해야 할 행동이
  // 다르므로 구분해서 전달한다.
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // 이 사용자에게 보안키를 이미 발급했는지. 상태가 아니라 ref여야 한다 — StrictMode의 이펙트
  // 이중 실행은 같은 커밋의 같은 값을 두 클로저가 보므로 setState 가드로는 막히지 않고,
  // 그러면 키가 두 개 발급되어 이메일에 서로 다른 키가 두 번 도착한다.
  const keyIssuedForUserRef = useRef<string | null>(null);

  // Cloud Save States
  //
  // isSaving은 상태가 아니라 saveStatus에서 파생된다. 예전에는 둘이 따로 있었고, isSaving을
  // false로 되돌리는 곳이 디바운스 콜백의 finally 하나뿐이었다. 이펙트 cleanup이 그 타이머를
  // 지우면 finally는 영영 안 돌아 isSaving이 true로 굳었고, Header는 isSaving을 saveStatus보다
  // 먼저 보므로(Header.tsx) 저장에 실패한 화면에 "저장 중..."이 떠 있었다 — 사실과 정반대다.
  // 디바운스 1.5초 안에 값을 되돌리기만 해도 재현됐다.
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'success' | 'error'>('idle');
  const isSaving = saveStatus === 'saving';
  const [lastSaved, setLastSaved] = useState<Date | null>(null);

  // 이번에 불러와야 할 대상을 식별하는 키. 아래 로딩 이펙트의 의존성과 정확히 같은 값으로
  // 만들어야 한다 — 어긋나면 이펙트는 다시 도는데 isLoaded는 true로 남거나 그 반대가 된다.
  const loadRequestKey = `${status}:${session?.user?.id ?? ''}:${localKey ?? ''}:${retryCount}`;
  const isLoaded = loadedRequestKey === loadRequestKey;
  const loadError = loadErrorState?.key === loadRequestKey ? loadErrorState.message : null;
  const readOnly = status === 'authenticated' && (resetStatus?.key !== loadRequestKey || !resetStatus.safe);

  // 최신 렌더 스냅샷 조정(렌더 중 setState 패턴, syncedSessionKey와 동일).
  // contextKey가 바뀌면 세대 증가 — 옛 콜백의 origin과 어긋나 무효가 된다.
  // 이 state 자체는 렌더 중에만 읽는다. 콜백이 대조하는 것은 아래 useLayoutEffect가
  // 커밋한 ref이며, isCurrentKeyWork는 콜백 실행 시점에만 ref를 읽는다.
  const [keyContext, setKeyContext] = useState<Omit<KeyWorkSnapshot, 'noticeKey' | 'noticeStatus' | 'noticeGeneration'> & { contextKey: string }>({ contextKey: '', userId: null, status: 'loading', readOnly: false, generation: 0 });
  const currentUserId = session?.user?.id ?? null;
  const keyContextKey = `${status}:${currentUserId ?? ''}:${readOnly ? 'readOnly' : 'writable'}`;
  if (keyContext.contextKey !== keyContextKey) {
    setKeyContext({ contextKey: keyContextKey, userId: currentUserId, status, readOnly, generation: keyContext.generation + 1 });
  }
  // keyNotice는 아래에서 계산되므로, notice 세대를 포함한 최신 스냅샷 발행은
  // keyNotice 정의 직후에 둔다. 그 전까지는 발행하지 않는다(렌더 중 ref 쓰기 금지).
  // 키 콜백(복구/확인/재전송)과 지연 발급 응답을 무효화하는 최신 렌더 스냅샷.
  // 계정·인증 상태·readOnly가 바뀌는 렌더마다 세대(generation)가 올라가, 보관된 옛 콜백이 호출되는 시점의 최신 상태를 대조할 수 있다.
  // A→B→A로 돌아와도 세대가 다르므로 최초 작업은 무효다.

  // 선택은 계산 결과를 바꾸는 사용자 의도이므로 새로고침 뒤에도, 다시 로그인한 뒤에도 유지한다.
  //
  // 두 군데에 적는다.
  //   계정(서버) — 진짜 출처. 로그인은 브라우저가 아니라 계정 단위의 사건이므로, 다른 기기나
  //     시크릿 창에서 들어와도 마지막 선택이 따라와야 한다.
  //   localStorage — 서버에 아직 값이 없는 계정(이 기능 이전부터 쓰던 사용자)을 위한 폴백.
  //     계정별 키를 써야 같은 브라우저에서 다른 계정으로 로그인했을 때 서로의 선택이 섞이지 않는다.
  const setActiveScenarioId = useCallback((id: string) => {
    // 생성 렌더의 generation을 캡처한다. userId/status만 대조하면 A→B→A에서
    // 같은 값으로 돌아와 옛 콜백이 통과한다. generation은 세션 변경마다 올라간다.
    // (이 지점에서는 sessionEpoch 선언 전이라 generation이 세션 식별자다.)
    const latest = latestKeyContextRef.current;
    if (!latest || latest.generation !== keyContext.generation || latest.status !== status || latest.userId !== (session?.user?.id ?? null)) return;
    setActiveScenarioIdState(id);
    const userId = session?.user?.id;
    if (status === 'authenticated' && userId && !readOnly) {
      localStorage.setItem(activeScenarioKeyName(userId), id);
      persistActiveScenarioId(id);
    }
  }, [session?.user?.id, status, readOnly, keyContext.generation]);

  const restoreActiveScenarioId = useCallback((
    list: Array<{ id: string }>,
    userId: string,
    serverId: string | null | undefined,
    writable: boolean,
  ) => {
    const inList = (id: string | null | undefined): id is string =>
      Boolean(id) && list.some(scenario => scenario.id === id);
    const storedId = localStorage.getItem(activeScenarioKeyName(userId));
    // 서버 값이 브라우저 값보다 우선한다 — 다른 기기에서 고른 선택은 여기에만 있고, 이 브라우저의
    // 기록은 그보다 낡았을 수 있다. 서버에 값이 없을 때만 localStorage로 내려간다.
    const restoredId = inList(serverId) ? serverId : inList(storedId) ? storedId : list[0]?.id;
    if (!restoredId) return;

    setActiveScenarioIdState(restoredId);
    // 삭제된 시나리오를 가리키는 낡은 값도 즉시 정상화한다.
    if (writable && storedId !== restoredId) {
      localStorage.setItem(activeScenarioKeyName(userId), restoredId);
    }
    // 서버가 다른 값을 들고 있거나(삭제된 시나리오를 가리킴) 아직 아무 값도 없으면 지금 올린다.
    // 후자가 브라우저에만 있던 기존 사용자의 선택을 계정으로 옮기는 유일한 지점이다.
    if (writable && serverId !== restoredId) {
      persistActiveScenarioId(restoredId);
    }
  }, []);

  // 계정에 기록된 비교 목록을 복원한다.
  //
  // 목록에 없는 id는 걸러 낸다 — 다른 기기에서 지운 시나리오가 남아 있으면 비교 계산이
  // 존재하지 않는 시나리오를 찾아 조용히 건너뛴다. 걸러 낸 결과가 서버 값과 다르면 지금
  // 정정해 올려, 다음 로그인에서 같은 정리를 반복하지 않는다.
  const restoreCompareScenarioIds = useCallback((
    list: Array<{ id: string }>,
    serverIds: string[] | undefined,
    writable: boolean,
  ) => {
    if (!serverIds || serverIds.length === 0) return;
    const restored = serverIds
      .filter(id => list.some(scenario => scenario.id === id))
      .slice(0, MAX_COMPARE_SCENARIO_COUNT);
    setCompareScenarioIds(restored);
    if (writable && restored.length !== serverIds.length) {
      persistCompareScenarioIds(restored);
    }
  }, []);

  // E2EE 키를 localStorage에서 읽어 온다.
  //
  // 이펙트가 아니라 세션이 바뀐 순간 렌더 중에 조정한다. 이펙트로 하면 키가 없는 상태로 한 번
  // 커밋되어, 그 사이에 도는 아래 로딩 이펙트가 "키 없음"으로 잘못 분기한다.
  // 서버에는 localStorage가 없으므로 하이드레이션이 끝난 뒤부터 읽는다.
  const hydrated = useIsHydrated();
  const sessionKey = `${status}:${session?.user?.id ?? ''}`;
  const [syncedSessionKey, setSyncedSessionKey] = useState<string | null>(null);
  if (hydrated && syncedSessionKey !== sessionKey) {
    const isFirstSession = syncedSessionKey === null;
    setSyncedSessionKey(sessionKey);
    setKeyIssuance(null);
    setStaleSending(null);
    const userId = session?.user?.id;
    if (status === 'authenticated' && userId) {
      if (isFirstSession) {
        // 최초 세션만 저장 키를 렌더 중 채운다 — unbacked 안내는 서버 응답보다
        // 먼저 뜰 수 있어야 한다. 이후 계정 전환에서는 이전 계정의 키가 새
        // 계정에 새지 않도록 비우고, 로딩 이펙트가 서버가 명시적으로
        // nonpending이라고 확인한 뒤에만 채운다(readOnly unknown 상태에서의
        // 채움은 pending 계정의 키를 쓸 수 있게 한다).
        const key = localStorage.getItem(e2eeKeyName(userId));
        if (key) {
          setIsBackupKeyBackedUp(localStorage.getItem(e2eeBackedUpKeyName(userId)) === 'true');
          setLocalKey(key);
        } else {
          setLocalKey(null);
        }
      } else {
        setLocalKey(null);
        setIsBackupKeyBackedUp(true);
        setNeedsKeyRestore(false);
      }
    } else {
      setLocalKey(null);
      setNeedsKeyRestore(false);
    }
  }

  // Session epochs survive load-effect restarts (including completion) but invalidate
  // async work across account changes, including A → B → A and unmount.
  const sessionEpoch = useRef(0);
  // 이 렌더에서 생성되는 핸들러가 캡처하는 세션 에폭은 아래 renderSessionEpoch
  // state에서만 얻는다(렌더 중 ref.current 읽기 금지).
  // 내부 기본 생성 전용 로드 출처. load effect가 실제 시작 시점에 캡처한
  // sessionKey·sessionEpoch·loadEpoch·key context를 담고, 객체 신원(identity)
  // 자체가 인증 토큰이다 — 외부 콜백은 이 객체를 얻을 수 없으므로 임의의
  // epoch를 만들어 전달하거나 우회할 수 없다(Set 멤버십이 위조를 차단).
  interface InternalLoadCreateOrigin { userId: string | null; status: string; readOnly: boolean; generation: number; sessionEpoch: number; loadEpoch: number; sessionKey: string }
  const internalLoadCreateOriginsRef = useRef(new Set<InternalLoadCreateOrigin>());
  const sessionKeyRef = useRef(sessionKey);
  useLayoutEffect(() => { sessionKeyRef.current = sessionKey; }, [sessionKey]);
  interface ScenarioOrigin { userId: string | null; status: string; readOnly: boolean; generation: number; sessionEpoch: number }
  const isCurrentScenarioOrigin = (origin: ScenarioOrigin): boolean => {
    if (!mountedRef.current || sessionEpoch.current !== origin.sessionEpoch) return false;
    const latest = latestKeyContextRef.current;
    return Boolean(latest && latest.userId === origin.userId && latest.status === origin.status
      && latest.readOnly === origin.readOnly && latest.generation === origin.generation);
  };
  // 렌더용 세션 에폭 미러. 렌더 중에는 ref를 읽지 않으므로, 이펙트가 커밋 후
  // ref 값을 state로 옮긴다. sessionKey가 어긋나면 아직 이펙트가 돌기 전
  // 렌더이므로 null(미확인) 취급해 초안을 노출하지 않는다.
  const [renderSessionEpoch, setRenderSessionEpoch] = useState<{ sessionKey: string; epoch: number }>({ sessionKey: '', epoch: 0 });
  // 렌더 시점 세션 에폭. renderSessionEpoch가 현재 sessionKey와 일치할 때만
  // 확인된 에폭을 쓰고, 아직 세션 이펙트가 확인하지 않은 렌더는 -1로 fail closed
  // 한다(sessionEpoch.current와 어긋나 isCurrentScenarioOrigin이 거부한다).
  // 콜백 본문에서 ref를 읽지 않으므로 A→B→A 뒤에도 캡처된 에폭으로 stale 판정한다.
  const originSessionEpoch = renderSessionEpoch.sessionKey === sessionKey ? renderSessionEpoch.epoch : -1;
  // 이 렌더가 현재 sessionKey의 에폭을 확인했고, 시나리오 데이터가 그 에폭의
  // 로드에서 왔는지를 함께 판정한다. 둘 중 하나라도 어긋나면 이전 소유자 데이터다.
  const scenarioOwnerMatches = renderSessionEpoch.sessionKey === sessionKey
    && scenarioDataOwner !== null && scenarioDataOwner.sessionKey === sessionKey
    && scenarioDataOwner.epoch === renderSessionEpoch.epoch;
  // 이벤트 당시(호출 시점) 최신 게이트. 콜백이 캡처한 render-time
  // scenarioOwnerMatches는 세션 전환 후에도 true로 남아 있으므로, stale
  // 콜백은 이 ref(layout effect로 커밋 후 갱신)를 대조한다. isLoaded도
  // 포함해 서버 응답 도착 전(재로드 중) 이전 소유자 값을 쓰지 못하게 한다.
  const scenarioOwnerGateRef = useRef(false);
  useLayoutEffect(() => {
    scenarioOwnerGateRef.current = scenarioOwnerMatches && isLoaded;
  }, [scenarioOwnerMatches, isLoaded]);
  useEffect(() => {
    sessionEpoch.current += 1;
    setRenderSessionEpoch({ sessionKey, epoch: sessionEpoch.current });
    return () => {
      // 에폭 증분·다른 초안 폐기 전에, 인증이 불확실해지는 전이(loading·
      // unauthenticated·계정 변경)에서 원 소유자·원 에폭의 dirty와 그 외
      // 초안(conflict/emptyServer/readOnly)을 각 의미(kind) 그대로 별도
      // 격리본으로 복사한다. 소유자 대조가 어긋나면(세션 전환 중 오염)
      // 캡처하지 않는다(fail closed). 직렬화 실패한 초안은 격리 성공을
      // 가정하지 않고 원본 ref/state를 그대로 둔다 — 다음 전이에서 다시
      // 시도하며, 에폭 불일치 게이트로 노출되지 않는다.
      const epoch = sessionEpoch.current;
      const sep = sessionKey.indexOf(':');
      const prevStatus = sep >= 0 ? sessionKey.slice(0, sep) : '';
      const prevUserId = sep >= 0 ? sessionKey.slice(sep + 1) : '';
      const isPrevOwner = (draft: { userId: string; sessionEpoch: number }): boolean =>
        prevStatus === 'authenticated' && Boolean(prevUserId)
        && draft.userId === prevUserId && draft.sessionEpoch === epoch;
      const tryCopy = <T,>(value: T): T | null => {
        try { return JSON.parse(JSON.stringify(value)) as T; } catch { return null; }
      };
      let next = authLoadingUnsavedDraftsRef.current;
      let changed = false;
      // 이미 같은 kind·소유자·에폭·내용의 격리본이 있으면 중복을 만들지
      // 않고 원본 폐기가 안전하다고 보고한다. 참조 공유가 아닌 내용으로
      // 판정하며, 새로 만든 격리본은 항상 깊은 복사본이다.
      const isDuplicate = (draft: AuthLoadingUnsavedDraft): boolean => next.some(existing =>
        existing.kind === draft.kind && existing.userId === draft.userId
        && existing.sessionEpoch === draft.sessionEpoch
        && (draft.kind === 'conflict'
          ? (existing as Extract<AuthLoadingUnsavedDraft, { kind: 'conflict' }>).generation === draft.generation
            && JSON.stringify((existing as Extract<AuthLoadingUnsavedDraft, { kind: 'conflict' }>).params) === JSON.stringify(draft.params)
          : JSON.stringify((existing as { scenarios: ScenarioModel[] }).scenarios)
            === JSON.stringify((draft as { scenarios: ScenarioModel[] }).scenarios)));
      const commitIsolated = (draft: AuthLoadingUnsavedDraft): void => {
        if (isDuplicate(draft)) return;
        next = [...next, draft]; changed = true;
      };
      let clearConflict = false;
      let clearEmpty = false;
      let readOnlyFailed = false;
      // dirty: 현재 scenarios의 미저장분만.
      if (prevStatus === 'authenticated' && prevUserId
        && unsavedOwnerRef.current?.userId === prevUserId
        && unsavedOwnerRef.current.sessionEpoch === epoch) {
        const dirty = latestScenariosRef.current.filter(local =>
          JSON.stringify(local.data) !== lastSavedParamsRef.current[local.id]);
        if (dirty.length > 0) {
          const copied = tryCopy(dirty);
          if (copied) commitIsolated({ kind: 'dirty', scenarios: copied, userId: prevUserId, sessionEpoch: epoch });
        }
      }
      const conflict = conflictDraftRef.current;
      if (conflict && isPrevOwner(conflict)) {
        const copied = tryCopy(conflict.params);
        if (copied) {
          commitIsolated({ kind: 'conflict', params: copied, userId: conflict.userId, sessionEpoch: conflict.sessionEpoch, generation: conflict.generation });
          clearConflict = true;
        }
      }
      const empty = emptyServerUnsavedDraftRef.current;
      if (empty && isPrevOwner(empty)) {
        const copied = tryCopy(empty.scenarios);
        if (copied) {
          commitIsolated({ kind: 'emptyServer', scenarios: copied, userId: empty.userId, sessionEpoch: empty.sessionEpoch });
          clearEmpty = true;
        }
      }
      // readOnly 단일 초안과 스냅샷 목록은 첫 스냅샷이 같은 객체 참조를
      // 공유하므로 참조로 중복 제거하고, 내용은 kind·소유자·에폭으로 판정한다.
      const seenReadOnly = new Set<ReadOnlyUnsavedDraft>();
      const readOnlySources: ReadOnlyUnsavedDraft[] = [
        ...(readOnlyUnsavedDraftRef.current ? [readOnlyUnsavedDraftRef.current] : []),
        ...readOnlyUnsavedDraftSnapshotsRef.current,
      ];
      for (const source of readOnlySources) {
        if (seenReadOnly.has(source)) continue;
        seenReadOnly.add(source);
        if (!isPrevOwner(source)) continue;
        const copied = tryCopy(source.scenarios);
        if (copied) {
          commitIsolated({ kind: 'readOnly', scenarios: copied, userId: source.userId, sessionEpoch: source.sessionEpoch });
        } else {
          readOnlyFailed = true;
        }
      }
      if (changed) {
        authLoadingUnsavedDraftsRef.current = next;
        setAuthLoadingUnsavedDraftsState(next);
      }
      sessionEpoch.current += 1;
      if (clearConflict) { conflictDraftRef.current = null; setConflictDraftState(null); }
      if (clearEmpty) { emptyServerUnsavedDraftRef.current = null; setEmptyServerUnsavedDraftState(null); }
      if (!readOnlyFailed) {
        readOnlyUnsavedDraftRef.current = null; setReadOnlyUnsavedDraftState(null);
        readOnlyUnsavedDraftSnapshotsRef.current = []; setReadOnlyUnsavedDraftSnapshotsState([]);
      }
      reloadPreservedRef.current.clear();
    };
  }, [sessionKey]);
  // Load generation: bumped when a *new* load target starts (account/auth/key/retry),
  // not when isLoaded flips. Delayed create/fetchLatest work from the previous load
  // is stale once this moves, even for the same account.
  const loadEpochRef = useRef(0);
  useEffect(() => {
    return () => { loadEpochRef.current += 1; };
  }, [status, session?.user?.id, localKey, retryCount]);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // ── per-scenario data PUT 직렬화 큐 (단일 훅 인스턴스/한 탭 한정) ──────────
  // 자동저장·가져오기·평문 재암호화의 data PUT은 시나리오 id별 체인으로
  // 하나씩만 보낸다. 선행 PUT 응답 전에는 후행 PUT을 발송하지 않으므로
  // 늦은 응답이 최신 편집을 덮는 순서 역전이 생기지 않는다.
  // 선행이 네트워크 불명/5xx로 결과 미확정이면 후행 쓰기는 발송하지 않는다
  // (fail closed). 성공/확정 4xx 거부 뒤에만 큐에서 다음 요청 직전
  // 현재 세션·읽기 권한·데이터 최신성을 다시 검사한다.
  // 이 보장은 이 탭의 이 훅 인스턴스 내 순서만이다. 다중 탭/다중 기기
  // 간 서버 쓰기 순서는 보장하지 않는다.
  interface DataSaveOrigin { key: string; userId: string | null; status: string; readOnly: boolean; generation: number; sessionEpoch: number }
  type DataSaveResult =
    | { kind: 'success' } | { kind: 'skipped' } | { kind: 'rejected' }
    | { kind: 'unconfirmed' } | { kind: 'stale' } | { kind: 'blocked' }
    | { kind: 'error-before-send' } | { kind: 'superseded' };
  const scenarioDataSaveQueueRef = useRef(new Map<string, Promise<unknown>>());
  // 시나리오별 저장 의도(논리) 순서. 예약 시점(디바운스 타이머 포함)에 발급하고,
  // 큐에서 실제로 성공한 의도만 committed로 기록한다. import가 예약된
  // autosave보다 먼저 큐에 들어간 뒤 타이머가 만료되면, 큐 직렬화만으로는
  // 오래된 autosave가 import 뒤에 발송돼 덮어쓴다 — 발송 직전에 committed
  // 의도가 자기 의도보다 새로우면 그 예약은 무효다. 실패한 import는
  // committed를 갱신하지 않으므로, 그 뒤에 도는 예약 autosave는 편집을 보존한다.
  const scenarioSaveIntentCounterRef = useRef<Record<string, number>>({});
  const committedScenarioSaveIntentRef = useRef<Record<string, number>>({});
  const nextScenarioSaveIntent = (id: string): number => {
    const next = (scenarioSaveIntentCounterRef.current[id] ?? 0) + 1;
    scenarioSaveIntentCounterRef.current[id] = next;
    return next;
  };
  const hasUnconfirmedScenarioSave = (id: string, epoch: number): boolean =>
    [...unconfirmedScenarioSaveRef.current.values()].some(e => e.id === id && e.sessionEpoch === epoch);
  const hasPendingScenarioSaveFor = (id: string): boolean => {
    const epoch = sessionEpoch.current;
    return [...inFlightScenarioSaveRef.current.values(), ...unconfirmedScenarioSaveRef.current.values(), ...staleSuccessfulScenarioSaveRef.current.values()]
      .some(e => e.id === id && e.sessionEpoch === epoch);
  };
  const hasStaleSuccessfulScenarioSave = (id: string, epoch: number): boolean =>
    [...staleSuccessfulScenarioSaveRef.current.values()].some(e => e.id === id && e.sessionEpoch === epoch);
  // 진행 중/미확정 data PUT이 있는 시나리오 id를 세션 에폭으로 독립 검사한다.
  // 현재 값이 lastSaved와 같아도(편집 후 되돌림) 그 PUT이 늦게 커밋되면
  // 서버가 로컬 X와 어긋나므로, dirty-by-value 판정과 별도로 보존 대상이다.
  // 토큰의 sessionEpoch만으로 세션을 판정해 다른 계정/A→B→A의 쓰기는
  // 현재 에폭과 어긋나 포함되지 않는다.
  const hasRiskyScenarioSaveForEpoch = (id: string, epoch: number): boolean =>
    [...inFlightScenarioSaveRef.current.values(), ...unconfirmedScenarioSaveRef.current.values(), ...staleSuccessfulScenarioSaveRef.current.values()]
      .some(e => e.id === id && e.sessionEpoch === epoch);
  // 빈 목록/읽기전용 전이에서 scenarios를 비우기 전 보존할 로컬 시나리오.
  // (1) 같은 소유자(계정·에폭)의 dirty-by-value, (2) 값 동등 여부와 무관한
  // 같은 에폭의 pending/미확정 토큰. 어느 쪽도 없으면 clean으로 본다.
  const collectPreservableScenarios = (userId: string, epoch: number): ScenarioModel[] =>
    latestScenariosRef.current.filter(local =>
      hasRiskyScenarioSaveForEpoch(local.id, epoch)
      || (unsavedOwnerRef.current?.userId === userId
        && unsavedOwnerRef.current.sessionEpoch === epoch
        && JSON.stringify(local.data) !== lastSavedParamsRef.current[local.id]));
  const enqueueScenarioDataSave = (
    id: string, data: SimulationParams, origin: DataSaveOrigin, token: number, forceSend = false, intent?: number,
  ): Promise<DataSaveResult> => {
    const job = async (): Promise<DataSaveResult> => {
      const isSuperseded = (): boolean =>
        intent !== undefined && (committedScenarioSaveIntentRef.current[id] ?? 0) > intent;
      const isCurrent = (): boolean => {
        if (!mountedRef.current || sessionEpoch.current !== origin.sessionEpoch) return false;
        if (!inFlightScenarioSaveRef.current.has(token)) return false;
        const latest = latestKeyContextRef.current;
        return Boolean(latest && latest.userId === origin.userId && latest.status === origin.status
          && latest.readOnly === origin.readOnly && latest.generation === origin.generation);
      };
      // 선행 미확정: 후행 쓰기 금지. 같은 세션에서는 GET·후행 성공으로도
      // 해소되지 않으므로 인앱 복구 경로는 없다.
      // 재조회 보존 상태: 서버 변경 여부를 비교하지 않으므로 PUT 금지.
      if (isReloadPreservedBlocked(id, origin.userId, origin.sessionEpoch)) { finishScenarioSave(id, token); return { kind: 'blocked' }; }
      if (hasUnconfirmedScenarioSave(id, origin.sessionEpoch)) { finishScenarioSave(id, token); return { kind: 'blocked' }; }
      if (hasStaleSuccessfulScenarioSave(id, origin.sessionEpoch)) { finishScenarioSave(id, token); return { kind: 'blocked' }; }
      if (isSuperseded()) { finishScenarioSave(id, token); return { kind: 'superseded' }; }
      if (!isCurrent()) { finishScenarioSave(id, token); return { kind: 'stale' }; }
      // 큐 진입 시점 이후 선행이 같은 값을 승인했으면 중복 전송 불필요.
      // 되돌림 케이스는 선행 성공으로 lastSaved가 바뀌었으므로 여기서 걸리지 않는다.
      if (!forceSend && JSON.stringify(data) === lastSavedParamsRef.current[id]) {
        finishScenarioSave(id, token);
        return { kind: 'skipped' };
      }
      let sent = false;
      try {
        const encrypted = await encryptData(data, origin.key, origin.userId as string);
        if (hasUnconfirmedScenarioSave(id, origin.sessionEpoch)) { finishScenarioSave(id, token); return { kind: 'blocked' }; }
        if (hasStaleSuccessfulScenarioSave(id, origin.sessionEpoch)) { finishScenarioSave(id, token); return { kind: 'blocked' }; }
        if (isReloadPreservedBlocked(id, origin.userId, origin.sessionEpoch)) { finishScenarioSave(id, token); return { kind: 'blocked' }; }
        if (isSuperseded()) { finishScenarioSave(id, token); return { kind: 'superseded' }; }
        if (!isCurrent()) { finishScenarioSave(id, token); return { kind: 'stale' }; }
        sent = true;
        scenarioSaveStartedRef.current.add(token);
        const res = await fetch(`/api/scenarios/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': origin.userId as string },
          body: JSON.stringify({ data: encrypted }),
        });
        if (res.ok) {
          // 이미 발송된 PUT은 취소할 수 없어 서버 부작용이 가능하지만, 응답 시점에
          // 출처(계정·인증·readOnly·generation·세션 에폭)가 어긋났으면 success로
          // 보고하지 않는다 — 호출부가 lastSaved/saveStatus를 갱신해 readOnly
          // 세션 UI를 오염시키는 것을 막는다. 호출부는 stale로 보고 아무것도
          // 적용하지 않는다. 단, 서버 쓰기는 일어났을 수 있으므로 위험 기록으로
          // 남겨 후행 PUT·재조회 덮어쓰기를 막는다.
          if (!isCurrent()) { markScenarioSaveStaleSuccess(id, token); finishScenarioSave(id, token); return { kind: 'stale' }; }
          if (intent !== undefined && intent > (committedScenarioSaveIntentRef.current[id] ?? 0)) {
            committedScenarioSaveIntentRef.current[id] = intent;
          }
          finishScenarioSave(id, token); return { kind: 'success' };
        }
        // 발송된 요청의 5xx/네트워크 결과는 출처가 낡아도 같은 세션의 미확정
        // sticky로 남긴다 — 서버에 실제로 쓰였는지 증명할 수 없으므로 재조회·
        // 후행 성공으로 해소하지 않는다. UI 적용 여부는 출처 검사로 분리한다.
        if (isUnconfirmedHttpStatus(res.status)) markScenarioSaveUnconfirmed(id, token);
        const wasCurrent = isCurrent();
        finishScenarioSave(id, token);
        if (!wasCurrent) return { kind: 'stale' };
        return isUnconfirmedHttpStatus(res.status) ? { kind: 'unconfirmed' } : { kind: 'rejected' };
      } catch {
        if (sent && scenarioSaveStartedRef.current.has(token)) markScenarioSaveUnconfirmed(id, token);
        const wasCurrent = sent ? isCurrent() : false;
        finishScenarioSave(id, token);
        if (sent && !wasCurrent) return { kind: 'stale' };
        return sent ? { kind: 'unconfirmed' } : { kind: 'error-before-send' };
      }
    };
    const previous = scenarioDataSaveQueueRef.current.get(id) ?? Promise.resolve();
    const run = previous.then(job, job);
    scenarioDataSaveQueueRef.current.set(id, run);
    void run.finally(() => {
      if (scenarioDataSaveQueueRef.current.get(id) === run) scenarioDataSaveQueueRef.current.delete(id);
    });
    return run;
  };

  // 아래 로딩 이펙트가 이 함수를 부르므로 그보다 앞에 둔다. 뒤에 두면 const 선언 전에
  // 참조하게 되어(런타임에는 호출 시점이 늦어 동작했지만) React Compiler가 막는다.
  // 이 함수가 읽는 값은 모두 위쪽 상태 선언부에 있어 위치를 옮겨도 안전하다.
  // 만들어진 시나리오를 «돌려준다». 호출부가 이름으로 새 시나리오를 되찾으려 하면(프리셋은
  // 이름이 고정 리터럴이라 중복된다) 같은 이름의 옛 시나리오를 붙잡는다. id만이 신원이다.
  // 실패는 null이다 — 호출부가 성공과 구분해 사용자에게 말할 수 있어야 한다.
  const handleCreateScenario = async (
    name: string, data: SimulationParams, isDefault = false, overrideKey?: string,
    internalLoadOrigin?: InternalLoadCreateOrigin,
  ): Promise<ScenarioModel | null> => {
    // 내부 로드 전용 호출은 위조 불가한 origin 객체 신원으로만 허용한다.
    // 외부(반환 콜백)가 plain object를 만들어도 Set에 없어 즉시 거부된다.
    if (internalLoadOrigin !== undefined && !internalLoadCreateOriginsRef.current.has(internalLoadOrigin)) return null;
    // 작업 시작 시점의 계정을 고정한다. 이후 세션이 바뀌어도 헤더·암호화 수신자는
    // 시작 계정으로 남고, 서버가 인증 세션과의 일치를 precondition으로 확인한다.
    const expectedUserId = internalLoadOrigin?.userId ?? session?.user?.id ?? null;
    // 비동기 응답 격리: 시작 시점의 계정·인증·readOnly·세대·세션/로드 에폭·마운트를 캡처하고,
    // await 경계마다 최신 커밋 스냅샷과 대조한다. 서버가 이미 수락한 POST는 되돌릴 수 없으므로
    // (클라이언트 취소 불가) 늦은 응답의 상태·localStorage·활성 선택·alert 적용만 차단한다.
    // unknown(readOnly)→nonpending 전이는 기본 시나리오 초기 생성의 정상 진행이므로
    // readOnly 시작 작업만 정확히 한 세대 뒤의 writable 전이를 허용한다.
    // 내부 호출은 load effect가 실제 시작 시점에 캡처한 origin을 그대로 쓰고,
    // 렌더 시점 originSessionEpoch를 쓰지 않는다(세션 effect의 epoch 증분 전에
    // 렌더된 closure가 붙잡히는 경우를 내부 전용 경로에서 제거).
    const createOrigin = internalLoadOrigin
      ? { ...internalLoadOrigin }
      : {
          userId: expectedUserId, status, readOnly, generation: keyContext.generation,
          sessionEpoch: originSessionEpoch, loadEpoch: loadEpochRef.current, sessionKey,
        };
    const isCurrentCreateWork = (): boolean => {
      if (!mountedRef.current || sessionEpoch.current !== createOrigin.sessionEpoch
        || loadEpochRef.current !== createOrigin.loadEpoch
        || sessionKeyRef.current !== createOrigin.sessionKey) return false;
      const latest = latestKeyContextRef.current;
      if (!latest || latest.userId !== createOrigin.userId || latest.status !== createOrigin.status) return false;
      if (latest.generation === createOrigin.generation) return latest.readOnly === createOrigin.readOnly;
      return createOrigin.readOnly && !latest.readOnly && latest.generation === createOrigin.generation + 1;
    };
    // conflictDraft 보관 전용: loadEpoch(키 동기화 등)는 무시하되 계정·인증·
    // 세션 에폭이 유효해야 한다. 같은 사용자·세션 에폭 안에서는 readOnly 전이로
    // generation이 몇 번 바뀌어도 보관한다 — generation은 키 작업의 출처 판정용이며
    // 초안 소유가 아니다. 계정 변경(A→B→A)은 세션 에폭이 달라져 여전히 차단된다.
    const isValidConflictWork = (): boolean => {
      if (!mountedRef.current || sessionEpoch.current !== createOrigin.sessionEpoch
        || sessionKeyRef.current !== createOrigin.sessionKey) return false;
      const latest = latestKeyContextRef.current;
      return Boolean(latest && latest.userId === createOrigin.userId && latest.status === createOrigin.status);
    };
    // 내부 호출은 origin의 readOnly/status로 판정한다(최신 렌더 closure가
    // origin을 그대로 쓰므로 동일하지만, stale 렌더 값이 새지 않게 명시).
    // 외부 호출은 기존대로 렌더 값으로 판정한다.
    if (internalLoadOrigin ? (createOrigin.readOnly && !(isDefault && overrideKey)) : (readOnly && !(isDefault && overrideKey))) return null;
    if (internalLoadOrigin ? createOrigin.status === 'loading' : status === 'loading') return null;
    if (internalLoadOrigin && !isCurrentCreateWork()) return null;
    if (!isDefault && scenarios.length >= MAX_SCENARIO_COUNT) {
      alert(`시나리오는 최대 ${MAX_SCENARIO_COUNT}개까지만 생성할 수 있습니다.`);
      return null;
    }

    if (status === 'authenticated') {
      const keyToUse = overrideKey || localKey;
      const userId = expectedUserId;
      // 키 없이 저장하면 서버에 평문이 남는다. 그 순간부터 이 계정은 어느 브라우저에서든 키 없이
      // 열리므로(E2EE가 조용히 꺼진다), 저장을 포기하는 쪽이 낫다.
      //
      // 키가 없는 인증 세션은 E2eeKeyManager가 발급 모달이나 복구 모달로 화면을 덮고 있어
      // 여기까지 오지 않는다(로딩 경로가 키를 쥐여 주기 때문이 아니다 — 잠긴 계정을 키 없는
      // 브라우저에서 열면 localKey는 계속 null이다). 걸린다면 그 게이트가 뚫린 것이다.
      if (!keyToUse || !userId) {
        console.error('[E2EE] Refusing to create scenario without a key');
        setSaveStatus('error');
        alert('보안키가 준비되지 않아 시나리오를 만들 수 없습니다. 페이지를 새로고침해 주세요.');
        return null;
      }
      try {
        // 실제 암호화 입력과 409 초안·성공 복호화 실패 fallback이 공유하는 독립
        // 깊은 복사. 암호화 대기 중 호출자 원본이 바뀌어도 전송·초안·fallback은
        // 시작 시점 값 그대로다. 직렬화 불가하면 null로 남겨 원본 암호화와
        // 409 미보관 안내라는 기존 계약을 유지한다.
        let sentSnapshot: SimulationParams | null = null;
        try { sentSnapshot = JSON.parse(JSON.stringify(data)) as SimulationParams; } catch { sentSnapshot = null; }
        const conflictSnapshot = isDefault ? sentSnapshot : null;
        const payloadToSave: EncryptedData = await encryptData(sentSnapshot ?? data, keyToUse, userId);
        if (!isCurrentCreateWork()) return null;
        const res = await fetch('/api/scenarios', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': userId },
          body: JSON.stringify({ name, data: payloadToSave, isDefault }),
        });
        // POST는 이미 서버에 나갔을 수 있다. 늦은 응답은 상태·저장소·alert에 반영하지 않는다.
        // 단, 빈 목록 초기 로드의 기본 생성은 호출 시점 클로저가 로드 에포크를
        // 들고 있어(키 동기화가 에포크를 올린다) 일반 최신성 검사에 걸릴 수 있다.
        // 그 경우에도 같은 계정·세션 에포크면 충돌을 보고할 수 있다.
        // res.ok를 먼저 본다. 서버가 500을 주면 본문이 { error: ... }라 newScenario가
        // undefined가 되고, if 블록을 조용히 건너뛴 채 함수가 정상 종료했다. 그러면 시나리오가
        // 없는데 화면은 정상으로 보이고(activeParams가 initialParams로 폴백) 자동저장은
        // activeScenarioId가 null이라 한 번도 돌지 않는다 — 사용자가 입력한 것이 전부 사라진다.
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { code?: unknown };
          if (isDefault && res.status === 409 && body.code === 'DEFAULT_SCENARIO_EXISTS' && isValidConflictWork()) {
            // 안전 계약: 자동 reload·POST 재시도 금지. 로드된 시나리오/활성 선택/
            // lastSavedParamsRef는 건드리지 않고, 성공적으로 직렬화된 스냅샷만
            // 별도 conflictDraft state에 둔다. 서버에 저장되지 않은 탭 메모리
            // 전용이라 새로고침·계정 변경 시 사라질 수 있음을 정직하게 알린다.
            // 기존 초안은 두 번째 충돌로 덮어쓰지 않는다.
            setSaveStatus('error');
            if (conflictDraftRef.current) {
              alert('기본 시나리오가 이미 있습니다. 이미 보관된 초안은 유지했습니다. 다시 불러오기 전에는 초안이 있는 계정에서만 다시 불러올 수 있습니다.');
              return null;
            }
            if (!conflictSnapshot) {
              alert('기본 시나리오가 이미 있습니다. 입력은 저장하거나 보관하지 못했습니다. 기존 시나리오를 확인하려면 다시 불러오기 또는 새로고침을 눌러 주세요.');
              return null;
            }
            const draft: ConflictDraftInternal = {
              params: conflictSnapshot,
              userId,
              generation: latestKeyContextRef.current?.generation ?? createOrigin.generation,
              sessionEpoch: createOrigin.sessionEpoch,
            };
            conflictDraftRef.current = draft;
            setConflictDraftState(draft);
            alert('기본 시나리오가 이미 있습니다. 입력은 서버에 저장되지 않았고, 이 탭의 메모리에만 임시 보관했습니다. 새로고침하거나 계정을 바꾸면 사라질 수 있습니다. 다시 불러오기 전에 초안을 폐기할지 확인합니다.');
            return null;
          }
          if (!isCurrentCreateWork()) return null;
          throw new Error(`시나리오를 만들지 못했습니다 (HTTP ${res.status})`);
        }
        if (!isCurrentCreateWork()) return null;
        const { data: newScenario } = await res.json();
        if (!isCurrentCreateWork()) return null;
        if (newScenario) {
          // 서버가 반환한 payload는 방금 우리가 암호화해서 보낸 것과 동일하므로, 복호화에
          // 실패해도 암호문 blob을 그대로 SimulationParams 자리에 남기지 않고 원본 평문(data)으로
          // 폴백한다 (로드 경로의 initialParams 폴백과 동일한 안전장치).
          let decryptedData = newScenario.data;
          if (isEncryptedPayload(newScenario.data)) {
            try {
              decryptedData = await decryptData<SimulationParams>(newScenario.data, keyToUse, userId);
            } catch (err) {
              console.error('Failed to decrypt created scenario:', err);
              if (!isCurrentCreateWork()) return null;
              // 실제 전송한 스냅샷과 일치시킨다. 직렬화 불가 시에는 암호화에도
              // 원본을 썼으므로 그 원본이 전송한 값이다.
              decryptedData = sentSnapshot ?? data;
              setNeedsKeyRestore(true);
            }
          }
          if (!isCurrentCreateWork()) return null;
          recordLastSaved(newScenario.id, JSON.stringify(decryptedData));
          const created: ScenarioModel = {
            ...newScenario,
            data: decryptedData,
            analyzedAt: newScenario.analyzedAt ?? null,
            analyzedParamsHash: newScenario.analyzedParamsHash ?? null,
          };
          setScenarios(prev => {
            const filtered = prev.filter(s => s.id !== newScenario.id && !(isDefault && s.isDefault));
            return [...filtered, created];
          });
          setActiveScenarioId(newScenario.id);
          return created;
        }
        return null;
      } catch (err) {
        // stale 작업의 실패도 현재 계정에 alert/saveStatus로 새지 않게 한다. 이미 나간 POST는 취소 불가.
        if (!isCurrentCreateWork()) return null;
        console.error('Failed to create scenario:', err);
        // 조용히 넘어가면 사용자는 저장되고 있다고 믿은 채 계속 입력한다.
        setSaveStatus('error');
        alert('시나리오를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.');
        return null;
      }
    } else {
      // guest도 생성 렌더 출처와 대조한다. unauthenticated만 검사하면
      // guest→auth→guest(A→B→A 형태)에서 옛 콜백이 새 guest 세션에 만든다.
      if (!isCurrentCreateWork()) return null;
      const newId = 'local-' + generateId();
      const newScenario: ScenarioModel = {
        id: newId,
        name,
        isDefault,
        data,
        // 새로 만든 시나리오는 아직 분석한 적이 없다. 복제본도 마찬가지다 — 설정이 같아도
        // 「분석 시작」은 사용자가 그 시나리오에서 직접 누른 적이 있어야 한다.
        analyzedAt: null,
        analyzedParamsHash: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      setScenarios(prev => [...prev, newScenario]);
      setActiveScenarioId(newId);
      return newScenario;
    }
  };

  // 최신 렌더의 handleCreateScenario를 항상 가리키는 내부 ref. load effect가
  // 붙잡은 옛 closure(세션 effect 증분 전 렌더) 대신 이 ref를 통해 호출한다.
  const handleCreateScenarioRef = useRef<typeof handleCreateScenario | null>(null);
  useLayoutEffect(() => {
    handleCreateScenarioRef.current = handleCreateScenario;
    return () => { if (handleCreateScenarioRef.current === handleCreateScenario) handleCreateScenarioRef.current = null; };
  });
  // 내부 기본 생성 전용 진입점. load effect가 캡처한 origin을 매 호출마다
  // 현재 ref(sessionEpoch·loadEpoch·sessionKey·latestKeyContext)와 재검증하고,
  // 통과한 경우에만 최신 handler에 origin을 전달한다. 실패하면 origin을 폐기한다.
  const createDefaultScenarioFromLoad = (origin: InternalLoadCreateOrigin, params: SimulationParams, key: string): void => {
    const release = () => { internalLoadCreateOriginsRef.current.delete(origin); };
    if (!mountedRef.current || sessionEpoch.current !== origin.sessionEpoch
      || loadEpochRef.current !== origin.loadEpoch || sessionKeyRef.current !== origin.sessionKey
      || !internalLoadCreateOriginsRef.current.has(origin)) { release(); return; }
    const latest = latestKeyContextRef.current;
    if (!latest || latest.userId !== origin.userId || latest.status !== origin.status
      || !(latest.generation === origin.generation && latest.readOnly === origin.readOnly
        || (origin.readOnly && !latest.readOnly && latest.generation === origin.generation + 1))) { release(); return; }
    const fn = handleCreateScenarioRef.current;
    if (!fn) { release(); return; }
    void fn('기본 시나리오', params, true, key, origin).finally(release);
  };

  // Fetch dynamic ETF tickers from API
  useEffect(() => {
    fetch('/api/etfs')
      .then(res => res.json())
      .then(json => {
        if (json.success && json.data) {
          setEtfTickers(prev => Array.from(new Set([...prev, ...json.data])));
        }
      })
      .catch(err => console.error('Failed to load dynamic ETF tickers:', err));
  }, []);

  // ETF 티커 목록이 서버에서 도착하면 이미 불러온 시나리오를 다시 마이그레이션한다.
  //
  // 이펙트가 아니라 티커 목록이 바뀐 순간 렌더 중에 조정한다. 이펙트로 하면 옛 분류로 한 번
  // 커밋한 뒤 다시 렌더되어, 그 사이 대시보드가 잘못 분류된 자산으로 계산된다.
  // 루프는 migratedForTickers 래치가 막는다 — 같은 etfTickers 참조에 대해 한 번만 돈다.
  const [migratedForTickers, setMigratedForTickers] = useState<string[] | null>(null);
  if (isLoaded && scenarios.length > 0 && etfTickers.length > 10 && migratedForTickers !== etfTickers) {
    setMigratedForTickers(etfTickers);
    const updated = scenarios.map(s => {
      const migrated = migrateParams(s.data, etfTickers);
      // 참조가 아니라 «내용»으로 비교한다. migrateParams는 normalizeSimulationParams를 지나며
      // 언제나 새 객체를 만들므로, 참조 비교는 «바뀐 것이 없어도» 항상 다르다고 답한다.
      // 그러면 여기서 setScenarios가 매번 돌고, page.tsx가 `analysis.sourceParams ===
      // activeParams`로 분석의 신선도를 판정하므로 되돌아온 사용자의 대시보드가 아무것도
      // 건드리지 않았는데 「다시 분석해 주세요」로 바뀐다(PDF 버튼도 함께 잠긴다).
      //
      // 내용 비교가 안전한 이유: 정규화는 값에 대해 멱등이고(같은 입력 → 같은 출력),
      // lastSavedParamsRef도 이미 정규화된 JSON 문자열을 저장한다.
      return JSON.stringify(migrated) === JSON.stringify(s.data) ? s : { ...s, data: migrated };
    });
    // 변형 가능한 플래그를 쌓지 않고 결과만 비교한다 — 렌더 중 변수 변형은 컴파일러가 막는다.
    if (updated.some((next, i) => next !== scenarios[i])) {
      setScenarios(updated);
    }
  }

  // Helper to generate a local mock scenario ID — 모듈 범위 generateId 사용.

  // 비로그인 사용자는 로컬 저장소의 값으로 기본 시나리오 하나를 만든다.
  //
  // 렌더 중 조정으로 옮겨 보았으나 되돌렸다. 이 블록은 lastSavedParamsRef에 "방금 불러온
  // 값"을 적어 둬야 하는데(그래야 로드 직후 불필요한 저장이 나가지 않는다) 렌더 중 ref 쓰기는
  // 컴파일러가 막는다(react-hooks/refs). 즉 setState만의 문제가 아니라 이 초기화가 본질적으로
  // 부수 효과를 포함한다 — 이펙트가 제자리다.
  useEffect(() => {
    if (status !== 'unauthenticated' || isLoaded) return;
    const loaded = loadParams();
    const migrated = migrateParams(loaded || initialParams, etfTickers);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Local storage hydration is an external-system synchronization.
    recordLastSaved('local-default', JSON.stringify(migrated));
    setScenarios([{
      id: 'local-default',
      name: '기본 시나리오',
      isDefault: true,
      data: migrated,
      // 로그인 계정의 Scenario.analyzedAt에 해당한다. 이게 없으면 비로그인 사용자는
      // 새로고침 한 번에 결과 화면을 잃는다.
      analyzedAt: localStorage.getItem(LOCAL_ANALYZED_AT_KEY),
      analyzedParamsHash: localStorage.getItem(LOCAL_ANALYZED_PARAMS_HASH_KEY),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }]);
    setActiveScenarioId('local-default');
    setScenarioDataOwner({ sessionKey, epoch: sessionEpoch.current });
    setLoadedRequestKey(loadRequestKey);
    // etfTickers/loadRequestKey are intentionally captured for this one-shot hydration;
    // later ticker normalization has its own guarded migration path above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, isLoaded]);

  // readOnly 전이로 scenarios를 비우기 전에 dirty 편집을 세션 메모리 초안에 복사한다.
  // 소유자(계정·세션 에폭)가 일치하는 dirty만, 기존 초안이 있으면 덮지 않는다.
  // 서버·localStorage에 쓰지 않으며, 복사가 불가능하면 false를 반환해 호출부가
  // fail-closed로 남는다. 반환값 true면 호출부는 scenarios를 비울 수 있다.
  const preserveDirtyToReadOnlyDraft = (userId: string | null, epoch: number): boolean => {
    if (!userId) return false;
    const dirty = collectPreservableScenarios(userId, epoch);
    if (dirty.length === 0) {
      // 새 dirty가 없으면 기존 초안 유지만으로 화면 비우기가 안전하다.
      return Boolean(readOnlyUnsavedDraftRef.current
        && readOnlyUnsavedDraftRef.current.userId === userId
        && readOnlyUnsavedDraftRef.current.sessionEpoch === epoch);
    }
    try {
      const copied = JSON.parse(JSON.stringify(dirty)) as ScenarioModel[];
      // 이미 보존한 스냅샷과 내용까지 동일하면 중복 스냅샷을 만들지 않는다.
      const isDuplicate = readOnlyUnsavedDraftSnapshotsRef.current.some(existing =>
        existing.userId === userId && existing.sessionEpoch === epoch
        && JSON.stringify(existing.scenarios) === JSON.stringify(copied));
      if (isDuplicate) return true;
      const draft: ReadOnlyUnsavedDraft = { scenarios: copied, userId, sessionEpoch: epoch };
      // 기존 초안(및 다른 스냅샷)을 덮지 않고 새 스냅샷으로 격리한다.
      const next = [...readOnlyUnsavedDraftSnapshotsRef.current, draft];
      readOnlyUnsavedDraftSnapshotsRef.current = next;
      setReadOnlyUnsavedDraftSnapshotsState(next);
      if (!readOnlyUnsavedDraftRef.current
        || readOnlyUnsavedDraftRef.current.userId !== userId
        || readOnlyUnsavedDraftRef.current.sessionEpoch !== epoch) {
        readOnlyUnsavedDraftRef.current = draft;
        setReadOnlyUnsavedDraftState(draft);
      }
      return true;
    } catch { return false; }
  };

  // Fetch scenarios when logged in
  useEffect(() => {
    const userId = session?.user?.id;
    const epoch = sessionEpoch.current;
    const loadEpoch = loadEpochRef.current;
    // 기본 생성 전용 origin: 이 로드 시작 시점의 실제 epoch·sessionKey·
    // loadEpoch·key context를 한 번에 고정하고 신원 토큰으로 등록한다.
    // (세션 effect가 이 이펙트보다 먼저 실행돼 epoch 증분이 반영된 값이다.)
    const loadCreateOrigin: InternalLoadCreateOrigin = {
      userId: userId ?? null, status, readOnly, generation: keyContext.generation,
      sessionEpoch: epoch, loadEpoch, sessionKey,
    };
    internalLoadCreateOriginsRef.current.add(loadCreateOrigin);
    const sessionIsCurrent = () => sessionEpoch.current === epoch && loadEpochRef.current === loadEpoch;
    let cancelled = false;
    // isLoaded를 가드와 의존성에 함께 둔다(바로 위 비로그인 이펙트와 같은 형태).
    //
    // 이게 없으면 handleRestoreKey가 요청 키를 무효화해도 이 이펙트를 다시 돌릴 방법이 없다.
    // 보통은 같은 함수의 setLocalKey가 의존성을 바꿔 주지만, 복구한 키가 이미 들고 있던 키와
    // 같으면(시나리오 하나만 손상돼 키 자체는 맞는 경우 — corruptedScenarioIdsRef가 다루는
    // 바로 그 상황) React가 bail-out해 의존성이 그대로다. 그러면 화면이 로딩에 갇힌다.
    if (isLoaded) return;
    if (status === 'authenticated') {
      // 저장 키가 있어도 localKey가 비어 있으면(계정 전환 직후) 바로 진행한다.
      // 아래 응답 처리에서 서버가 명시적으로 nonpending이라고 확인한 뒤에만
      // localKey를 채우므로, 상태 불명인 채로 키를 쓰지 않는다.
      // Helper for retrying fetches (helps with NextJS rebuild/compilation delay)
      const fetchWithRetry = async (url: string, retries = 3, delay = 1500): Promise<ScenarioListResponse> => {
        try {
          // 이펙트 시작 시 캡처한 userId를 재시도마다 그대로 고정한다.
          const res = await fetch(url, ...(userId ? [{ headers: { 'X-Expected-User-Id': userId } }] : []));
          if (!res.ok) {
            throw new ScenarioRequestError(res.status);
          }
          return await res.json();
        } catch (err) {
          // 401은 일시적인 서버 장애가 아니다. 특히 탈퇴 직후에는 DB의 User 행은 지워졌지만
          // JWT 쿠키가 브라우저에 잠시 남을 수 있다. 같은 요청을 반복해도 성공하지 않으므로
          // 재시도하지 않고 바깥에서 세션을 정리한다.
          if (err instanceof ScenarioRequestError && err.status === 401) {
            throw err;
          }
          if (retries > 0) {
            console.warn(`[useScenarios] Fetch failed, retrying in ${delay}ms... (${retries} left). Error:`, err);
            await new Promise(resolve => setTimeout(resolve, delay));
            return fetchWithRetry(url, retries - 1, delay);
          }
          throw err;
        }
      };

      fetchWithRetry('/api/scenarios')
        .then(({ data, e2eeEnabled, securityKeyResetPending, pendingLegacyData, lastActiveScenarioId, compareScenarioIds: serverCompareIds }) => {
          if (cancelled) return;
          setResetStatus({ key: loadRequestKey, safe: securityKeyResetPending === false });
          if (!userId) {
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
            return;
          }
          const list = data ?? [];
          const multipleDefaults = list.filter(s => s.isDefault).length > 1;
          const displayName = (s: typeof list[number]) =>
            s.isDefault && !multipleDefaults ? '기본 시나리오' : s.name;
          const keyName = e2eeKeyName(userId);
          // 개발 키도 서버의 현재 상태가 명시적으로 안전하다고 확인된 뒤에만 기록한다.
          // pending 또는 구버전 응답에서는 기존 키와 백업 표시를 그대로 둔다.
          if (isDevMode() && securityKeyResetPending === false) {
            const key = localStorage.getItem(keyName) || DEV_E2EE_KEY;
            localStorage.setItem(keyName, key);
            localStorage.setItem(e2eeBackedUpKeyName(userId), 'true');
            setIsBackupKeyBackedUp(true);
            if (localKey !== key) {
              setLocalKey(key);
              return;
            }
          }
          const activeKey = localKey || localStorage.getItem(keyName);
          // 계정 전환으로 비워 둔 localKey는 서버가 명시적으로 nonpending이라고
          // 확인한 응답에서만 채운다. pending/상태 불명 응답에서는 채우지 않아
          // pending 계정의 저장 키를 쓸 수 없게 한다.
          if (securityKeyResetPending === false && activeKey && localKey !== activeKey) {
            setLocalKey(activeKey);
            setIsBackupKeyBackedUp(localStorage.getItem(e2eeBackedUpKeyName(userId)) === 'true');
          }
          if (securityKeyResetPending === true && list.length === 0 && isReadablePlaintext(pendingLegacyData)) {
            // 유효성을 판단하더라도 정규화가 값을 바꾸거나 누락을 채울 수 있으므로 표시하지 않는다.
            preserveDirtyToReadOnlyDraft(userId, epoch);
            setScenarios([]);
            setLoadErrorState({ key: loadRequestKey, message: '보안키 초기화가 보류되어 이전 데이터를 표시할 수 없습니다. 기존 보안키로 복구해 주세요.' });
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
            return;
          }

          if (securityKeyResetPending === true && list.length === 0 && isEncryptedPayload(pendingLegacyData)) {
            // Require explicit key entry, even when this browser has a stored key.
            preserveDirtyToReadOnlyDraft(userId, epoch);
            setScenarios([]);
            setNeedsKeyRestore(true);
            setRestoreUnverifiable(false);
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
            return;
          }

          // 키를 요구할지는 서버 기록(e2eeEnabled)으로 판단한다. 예전에는 "받아 온 payload가
          // 암호문이냐"만 봤는데, 그러면 평문 행이 하나 생기는 순간 그 계정은 어느 브라우저에서든
          // 키 없이 열렸다.
          //
          // payload 판정은 e2eeEnabled 필드를 아예 모르는 응답(롤아웃 중의 구버전 서버, 캐시된
          // 응답)만을 위한 폴백이다. 필드가 오기만 하면 서버 판정이 이미 hasCiphertext를 포함하므로
          // (route.ts의 `Boolean(e2eeEnabledAt) || hasCiphertext`) 이 항이 false를 true로 뒤집을 일은
          // 없다.
          const hasCiphertext = list.some(s => isEncryptedPayload(s.data));
          const keyRequired = e2eeEnabled === true || hasCiphertext || securityKeyResetPending === true;

          if (!activeKey) {
            if (securityKeyResetPending === true && !hasCiphertext) {
              // 정규화가 값을 바꿀 수 있으므로 평문 행도 표시하지 않는다. 비교 스냅샷까지 포함해 전체를 차단한다.
              preserveDirtyToReadOnlyDraft(userId, epoch);
              setScenarios([]);
              setLoadErrorState({ key: loadRequestKey, message: '보안키 초기화가 보류되어 이전 데이터를 표시할 수 없습니다. 기존 보안키로 복구해 주세요.' });
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }
            if (securityKeyResetPending !== false && !keyRequired) {
              if (preserveDirtyToReadOnlyDraft(userId, epoch)) {
                setScenarios([]); setActiveScenarioIdState(null); setCompareScenarioIds([]);
              }
              setLoadErrorState({ key: loadRequestKey, message: '계정 상태를 확인할 수 없어 새 보안키 발급을 중단했습니다. 다시 시도해 주세요.' });
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }
            if (keyRequired) {
              preserveDirtyToReadOnlyDraft(userId, epoch);
              // 잠긴 계정인데 이 브라우저에는 키가 없다. 시나리오 이름만 남기고 데이터는
              // 자리표시자로 덮어 복구를 요구한다 — 평문으로 남아 있던 행도 마찬가지다.
              setScenarios(list.map(s => {
                recordLastSaved(s.id, JSON.stringify(initialParams));
                return {
                  ...s,
                  name: displayName(s),
                  data: initialParams,
                  analyzedAt: s.analyzedAt ?? null,
                  analyzedParamsHash: s.analyzedParamsHash ?? null,
                };
              }));
              restoreActiveScenarioId(list, userId, lastActiveScenarioId, securityKeyResetPending === false);
              restoreCompareScenarioIds(list, serverCompareIds, securityKeyResetPending === false);
              setNeedsKeyRestore(true);
              // 잠겼다는데 대조할 암호문이 없으면 handleRestoreKey는 맞는 키도 받아들일 수 없다.
              // 그 상태를 모달에 알려 초기화 버튼을 처음부터 열어 준다 — 그렇지 않으면 사용자는
              // 맞는 키를 세 번 넣어 "틀렸다"는 거짓말을 세 번 듣고서야 탈출구를 본다.
              setRestoreUnverifiable(!hasCiphertext);
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }

            // 키를 한 번도 발급받지 않은 계정 — 신규 가입이거나, E2EE 도입 이전에 만들어져
            // 평문만 갖고 있는 계정이다. 후자도 키를 받아야 평문이 암호화되지만, 이번 패스는
            // 아니다 — 아래 재암호화는 사용자가 '확인'을 눌러 setLocalKey가 불리고 이펙트가
            // 다시 돈 뒤에 돈다.
            //
            // 보안키는 시스템이 발급한다. 사용자가 직접 정하게 두면 111111 같은 키가 들어오는데,
            // 암호문은 로그인만 하면 통째로 받아갈 수 있어 오프라인 대입에 그대로 뚫린다.
            // generateBackupKey()는 모호한 0/O/1/I를 뺀 32자 집합에서 뽑아 32^6(약 30비트)를
            // 보장한다.
            if (keyIssuedForUserRef.current !== userId) {
              // await 이전에 래치를 건다 — StrictMode 이중 실행이 두 번 발급하는 것을 막는다.
              keyIssuedForUserRef.current = userId;
              const newKey = generateBackupKey();
              if (!newKey) {
                // window가 없으면 빈 문자열이 온다. 그대로 진행하면 빈 키로 암호화되어
                // 데이터를 영구히 잃는다.
                setLoadErrorState({ key: loadRequestKey, message: '보안키를 생성하지 못했습니다. 페이지를 새로고침해 주세요.' });
              } else {
                // 발급 즉시 기록한다. 확인 전에 창을 닫아도 다음 로그인이 같은 키로
                // 이어지고, 이메일에 서로 다른 키가 두 개 쌓이지 않는다.
                localStorage.setItem(keyName, newKey);
                localStorage.setItem(e2eeBackedUpKeyName(userId), 'false');
                setIsBackupKeyBackedUp(false);
                setKeyIssuance({ status: 'sending', key: newKey, userId });
                const issuanceToken = ++issuanceTokenCounterRef.current;
                issuanceAttemptRef.current = { token: issuanceToken, userId, key: newKey };
                const issuanceGeneration = keyContext.generation;
                const issuanceReadOnly = keyContext.readOnly;
                postBackupKey(newKey, userId).then(result => {
                  // 동기 토큰으로 시작 시점을 증명한다: 빠른 응답이 sending 커밋 전에
                  // 와도 허용하되, 토큰이 무효(확인/새 시도)나 계정·인증이 바뀌었으면
                  // (sessionEpoch, A→B→A 포함) 버린다. 세대(generation)는 readOnly
                  // 전이로도 올라가므로, 시작 세대와 같거나, 시작이 unknown(readOnly)
                  // 이었을 때만 정확히 한 세대 뒤의 writable(unknown→nonpending
                  // 정상 전이)을 허용한다. writable→readOnly→writable 왕복은 세대가
                  // 두 번 올라가므로 현재 값이 같아도 무효다.
                  // loadEpoch가 아닌 세션 에폭으로만 게이트한다. handleRetryLoad로
                  // loadEpoch가 바뀌어도 같은 계정의 발급 응답은 토큰·세대 검사로
                  // 판정해, 무효화된 sending을 staleSending으로 남겨 writable 복귀 시
                  // failed로 파생할 수 있어야 한다. 계정·인증 변경(sessionEpoch)은
                  // 여전히 조용히 버린다.
                  if (sessionEpoch.current !== epoch) return;
                  const attempt = issuanceAttemptRef.current;
                  if (!attempt || attempt.token !== issuanceToken || attempt.userId !== userId || attempt.key !== newKey) return;
                  const latest = latestKeyContextRef.current;
                  if (!latest || latest.userId !== userId || latest.status !== status) return;
                  const generationValid = latest.generation === issuanceGeneration
                    || (issuanceReadOnly && latest.generation === issuanceGeneration + 1 && !latest.readOnly);
                  if (!generationValid) {
                    issuanceAttemptRef.current = null;
                    // 같은 계정·인증인데 상태 전이로만 무효화된 경우, writable 복귀
                    // 시 sending에 갇히지 않도록 재시도 가능한 failed로 표시한다.
                    // 계정이 바뀐 경우의 setState는 세션 동기화가 notice를 비우므로
                    // 여기까지는 오지 않는다(위 userId/status 검사).
                    setStaleSending({ userId, key: newKey, error: '전송 중 계정 또는 상태가 변경되어 결과를 적용하지 않았습니다. 다시 시도해 주세요.' });
                    return;
                  }
                  issuanceAttemptRef.current = null;
                  setStaleSending(null);
                  setKeyIssuance(result.success
                    ? { status: 'sent', key: newKey, userId }
                    : {
                        status: 'failed',
                        key: newKey,
                        error: result.error,
                        userId,
                      });
                });
                // setLocalKey는 일부러 부르지 않는다. 사용자가 '확인'을 누를 때 비로소
                // 호출되고, 그때 이 이펙트가 다시 돌아 키가 있는 경로로 들어간다.
              }
            }
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
            return;
          }

          // 여기부터는 이 브라우저에 키가 있다.
          if (list.length === 0) {
            if (securityKeyResetPending !== false) {
              // 이전 계정/이전 로드의 시나리오가 pending 상태에서 노출되지 않도록
              // pending 빈 목록도 명시적으로 비운다. (다른 pending 분기와 동일)
              preserveDirtyToReadOnlyDraft(userId, epoch);
              setScenarios([]);
              setLoadErrorState({ key: loadRequestKey, message: '계정 상태를 확인할 수 없어 시나리오 생성을 중단했습니다. 기존 보안키를 보관해 주세요.' });
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }
            setLocalKey(activeKey);
            // 기존 빈 서버 초안이 있으면 scenarios가 비워져 dirty를 다시 찾지
            // 못해도 기본 생성 POST·자동 PUT을 금지하고 기존 초안을 유지한다.
            const existingEmptyDraft = emptyServerUnsavedDraftRef.current;
            // 인증 전이로 격리된 emptyServer 초안도 같은 의미의 보존이다.
            // 원 에폭이 다르므로 epoch 대조가 아니라 소유자만으로 막아,
            // 다운로드 전용 격리본이 있는데 기본 생성을 자동 POST하지 않는다.
            const isolatedEmptyDraft = authLoadingUnsavedDraftsRef.current.some(
              draft => draft.kind === 'emptyServer' && draft.userId === userId);
            if ((existingEmptyDraft && existingEmptyDraft.userId === userId && existingEmptyDraft.sessionEpoch === epoch)
              || isolatedEmptyDraft) {
              setScenarios([]);
              setActiveScenarioIdState(null);
              setCompareScenarioIds([]);
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }
            // 같은 세션·계정의 미저장(dirty) 로컬 시나리오가 있으면 기본 생성을 하지 않는다.
            // 빈 서버 응답을 "신규 계정"으로 오인해 POST로 새 기본 시나리오를 만들면
            // 로컬 편집이 대체되고, 기존 server id를 정상 시나리오로 재생성/자동 PUT하는
            // 것도 금지한다. dirty 값은 세션 메모리 별도 초안에 복사해 보존만 하고,
            // 시나리오 화면은 비운 채로 fail-closed 한다(편집·분석 차단, beforeunload 경고).
            const dirtyLocals = collectPreservableScenarios(userId, epoch);
            if (dirtyLocals.length > 0) {
              if (!emptyServerUnsavedDraftRef.current) {
                let copied: ScenarioModel[] | null = null;
                try { copied = JSON.parse(JSON.stringify(dirtyLocals)) as ScenarioModel[]; } catch { copied = null; }
                if (copied) {
                  const draft: EmptyServerUnsavedDraft = { scenarios: copied, userId, sessionEpoch: epoch };
                  emptyServerUnsavedDraftRef.current = draft;
                  setEmptyServerUnsavedDraftState(draft);
                } else {
                  // 복사조차 못하면 POST로 대체하지 않고 오류로 fail-closed 한다.
                  setLoadErrorState({ key: loadRequestKey, message: '서버가 비어 있고 저장되지 않은 편집이 있어 기본 시나리오를 만들지 못했습니다. 페이지를 벗어나지 마세요.' });
                }
              }
              setScenarios([]);
              setActiveScenarioIdState(null);
              setCompareScenarioIds([]);
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }
            const loaded = loadParams();
            const migrated = convertToRepresentativeAssets(migrateParams(loaded || initialParams, etfTickers));
            fetchLatestParamsInfo(migrated).then(latestParams => {
              // cancelled는 쓰지 않는다. setLoadedRequestKey(아래)가 isLoaded를 true로
              // 만들면 이 이펙트의 cleanup이 돌아 cancelled가 서는데, 그건 로드가
              // 끝난 것이지 언마운트·계정 변경이 아니다 — loadEpoch/sessionEpoch는
              // isLoaded 전파로 올라가지 않는다. cancelled로 막으면 늦은 응답일수록
              // 기본 생성이 조용히 누락된다. 언마운트는 mountedRef, 계정·로드 변경은
              // sessionIsCurrent()가 막고, handleCreateScenario도 진입 시 다시 검사한다.
              if (!mountedRef.current || !sessionIsCurrent()) return;
              createDefaultScenarioFromLoad(loadCreateOrigin, latestParams, activeKey);
            }).catch(err => {
              if (!mountedRef.current || !sessionIsCurrent()) return;
              console.error('Failed to fetch initial parameters info:', err);
              createDefaultScenarioFromLoad(loadCreateOrigin, migrated, activeKey);
            });
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
            return;
          }

          const decryptAll = async () => {
            if (securityKeyResetPending !== false) {
              // 키로 열 수 있어도 정규화·나이 갱신이 값을 바꿀 수 있으므로, pending·상태 불명
              // 계정은 복호화된 원본을 상태에 넣지 않고 전체를 차단한다. dirty 편집은
              // scenarios를 비우기 전에 세션 초안에 복사해 보존한다.
              preserveDirtyToReadOnlyDraft(userId, epoch);
              setScenarios([]);
              setLoadErrorState({ key: loadRequestKey, message: '보안키 초기화가 보류 중이거나 계정 상태를 확인할 수 없어 읽기 전용입니다. 기존 보안키로 복구해 주세요.' });
              // 암호문이 있으면 저장된 키가 맞는지 handleRestoreKey로 검증하게 한다.
              // 검증은 키 저장·계획 표시 없이 성공/실패만 알리고, 기존 키·백업 상태는 바꾸지 않는다.
              setNeedsKeyRestore(list.some(s => isEncryptedPayload(s.data)));
              setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
              return;
            }
            let hasDecryptionFailure = false;
            let preservedUnsaved = false;
            const preservedIds: string[] = [];
            // 반영 직전 재조사의 dirty 판정은 이 로드 시작 시점의 lastSaved
            // 기준으로 한다. 루프 중 recordLastSaved가 새 서버값으로 갱신되면
            // 아직 갱신되지 않은 옛 로컬 스냅샷(예: B 40 vs 새 lastSaved 41)이
            // 편집이 아니어도 dirty로 오판돼 새 서버값이 버려진다.
            const lastSavedAtLoadStart = { ...lastSavedParamsRef.current };
            // 로드 시작 시점의 편집 세대. 최종 적용 전에 세대와 값이 함께 바뀌었는지
            // 비교해, dirty 캡처 뒤 되돌린 최신 편집을 옛 캡처값으로 복원하지 않는다.
            const editGenerationAtLoadStart = { ...scenarioEditGenerationRef.current };
            // 최종 반영 직전 검사용: 로드 시작 시점의 편집 세대. (미확정은
            // 로드 시작 전이든 로드 중이든 GET으로 절대 해소하지 않으므로
            // 시작 시점 집합을 만들지 않는다.)
            // 서버 복호화 결과만 별도로 보유한다. dirty 로컬값은 이 배열에 넣지 않고
            // 최종 재조사에서 latestScenariosRef와 대조한다.
            const serverEntries: ScenarioModel[] = [];
            const dirtyAtCaptureIds = new Set<string>();
            // 서버에 평문으로 남아 있던 시나리오. 아래에서 즉시 암호화해 되돌린다.
            const plaintextIds: string[] = [];
            for (const s of list) {
              if (cancelled || !sessionIsCurrent()) return;
              // 행 처리 시작 시점의 dirty 여부만 기록하고 서버 복호화는 항상 수행한다.
              // dirty 로컬값을 여기서 최종값으로 고정하면, 이후 행 await 중 되돌림·
              // 새 편집이 있어도 옛 캡처값이 복원된다. lastSaved도 갱신하지 않아
              // 최종 재조사 전까지 dirty 판정이 유지되고, 계정이 바뀌면 소유자
              // 에폭이 어긋나 보존하지 않는다.
              const localAtCapture = latestScenariosRef.current.find(local => local.id === s.id);
              const dirtyAtCapture = Boolean(localAtCapture
                && unsavedOwnerRef.current?.userId === userId
                && unsavedOwnerRef.current.sessionEpoch === epoch
                && JSON.stringify(localAtCapture.data) !== lastSavedAtLoadStart[s.id]);
              if (dirtyAtCapture) dirtyAtCaptureIds.add(s.id);
              const name = displayName(s);
              if (isEncryptedPayload(s.data)) {
                try {
                  const decryptedData = await decryptData<SimulationParams>(s.data, activeKey, userId);
                  if (cancelled || !sessionIsCurrent()) return;
                  const migrated = convertToRepresentativeAssets(migrateParams(decryptedData, etfTickers));
                  serverEntries.push({ ...s, name, data: migrated, analyzedAt: s.analyzedAt ?? null, analyzedParamsHash: s.analyzedParamsHash ?? null });
                } catch (err) {
                  if (cancelled || !sessionIsCurrent()) return;
                  console.error('Decryption failed for scenario', s.id, err);
                  // 이미 handleRestoreKey에서 "키는 맞지만 이 시나리오만 손상됨"으로 확인된
                  // 경우에는 키를 다시 요구하지 않는다 (무한 복구 루프 방지).
                  if (!corruptedScenarioIdsRef.current.has(s.id)) {
                    hasDecryptionFailure = true;
                  }
                  serverEntries.push({ ...s, name, data: initialParams, analyzedAt: s.analyzedAt ?? null, analyzedParamsHash: s.analyzedParamsHash ?? null });
                }
              } else {
                // E2EE 도입 이전에 저장된 평문 params, 또는 이 커밋 이전에 키 없는 세션이 덮어쓴
                // 평문. 새로 생기지는 않는다 — 저장 경로 셋 모두, 그리고 서버가 잠긴 계정에 대한
                // 평문 쓰기를 거부한다. pending 계정은 decryptAll 진입부에서 이미 전체 차단했으므로
                // 여기에는 오지 않는다.
                // 캐스팅하지 않는다 — migrateParams가 unknown을 받아 정제까지 맡는다.
                const migrated = convertToRepresentativeAssets(migrateParams(s.data, etfTickers));
                serverEntries.push({ ...s, name, data: migrated, analyzedAt: s.analyzedAt ?? null, analyzedParamsHash: s.analyzedParamsHash ?? null });
                plaintextIds.push(s.id);
              }
            }
            // 최종 적용 직전에 서버 결과와 최신 로컬값을 분리해 다시 비교한다.
            // dirty로 캡처된 행도 서버 복호화 결과를 별도로 들고 있으므로, 최신
            // 로컬값이 서버값과 같으면 clean으로 확정한다(옛 캡처값 복원 금지).
            // dirty 캡처 또는 로드 시작 이후 편집 세대 변경이 있고 최신 로컬값이
            // 서버값과 다르면 — 되돌린 값이 로드 시작값과 같아도 — 최신 편집을
            // 보존하고 preservedIds로 PUT·분석·평문 재암호화를 차단한다.
            // 세대·dirty가 모두 없으면 clean reload로 서버값을 적용한다.
            if (cancelled || !sessionIsCurrent()) return;
            const decryptedList: ScenarioModel[] = [];
            for (const entry of serverEntries) {
              const local = latestScenariosRef.current.find(candidate => candidate.id === entry.id);
              const generationChanged = (scenarioEditGenerationRef.current[entry.id] ?? 0) !== (editGenerationAtLoadStart[entry.id] ?? 0);
              // 최종 반영 직전: 같은 계정·세션 에폭의 진행 중 쓰기, 또는 어떤
              // 시점이든 같은 세션의 미확정 쓰기가 있으면 GET이 그 쓰기보다
              // 오래된 스냅샷일 수 있고, 뒤늦게 커밋된 값이 로컬을 덮을 수
              // 있다. 서버 revision/조건부 쓰기가 없으므로 GET으로 확정·해소하지 않는다.
              const riskyWrite = [...inFlightScenarioSaveRef.current.values()]
                .some(e => e.id === entry.id && e.sessionEpoch === epoch)
                || [...unconfirmedScenarioSaveRef.current.values()]
                  .some(e => e.id === entry.id && e.sessionEpoch === epoch)
                || [...staleSuccessfulScenarioSaveRef.current.values()]
                  .some(e => e.id === entry.id && e.sessionEpoch === epoch);
              const hasLocalIntent = Boolean(local && (dirtyAtCaptureIds.has(entry.id) || generationChanged || riskyWrite));
              if (hasLocalIntent && JSON.stringify(local!.data) !== JSON.stringify(entry.data)) {
                decryptedList.push({ ...entry, data: local!.data });
                preservedUnsaved = true;
                preservedIds.push(entry.id);
              } else if (riskyWrite) {
                // 로컬과 서버값이 같아도 진행/신규 미확정 쓰기가 서버를 뒤집을 수
                // 있으므로 저장 완료로 기록하지 않고 보존 차단으로 격리한다.
                decryptedList.push(local ?? entry);
                preservedUnsaved = true;
                if (!preservedIds.includes(entry.id)) preservedIds.push(entry.id);
              } else {
                decryptedList.push(entry);
                // 실제로 적용한 행만 최종 시점에 기록한다(루프 중 조기 기록 금지).
                // 보존되지 않은 clean 항목은 dirty→clean 회귀 없이 정상 반영된다.
                recordLastSaved(entry.id, JSON.stringify(entry.data));
                // 미확정은 여기에서도 절대 삭제하지 않는다(위 riskyWrite가 미확정
                // 행을 clean 경로에 들어오지 않게 한다).
              }
            }
            // 서버 목록에 없어도 같은 세션의 미저장 로컬 시나리오는 보존한다.
            // 로드 시작 이후 세대 변경이 있어 로드 시작값으로 되돌려도 마찬가지다.
            // 단, 매칭 행과 달리 dirty 판정에 소유자 대조가 없으면 이전 계정의
            // 로컬 행이 새 계정 목록에 섞인다. unsavedOwnerRef가 이 로드와
            // 동일한 userId·sessionEpoch인 경우에만 허용하고, userId가 null이거나
            // 소유자가 미확인/불일치하면 fail-closed로 버린다.
            const missingOwnerMatches = Boolean(userId)
              && unsavedOwnerRef.current?.userId === userId
              && unsavedOwnerRef.current.sessionEpoch === epoch;
            for (const local of latestScenariosRef.current) {
              if (decryptedList.some(s => s.id === local.id)) continue;
              const generationChanged = (scenarioEditGenerationRef.current[local.id] ?? 0) !== (editGenerationAtLoadStart[local.id] ?? 0);
              // 서버 목록에서 누락된 행도 같은 세션 에폭의 진행/미확정/늦은
              // 성공 토큰이 있으면 fail-closed로 보존한다. 토큰의
              // sessionEpoch가 이 로드의 에폭과 일치하는 것이 소유자 증거라
              // unsavedOwnerRef(되돌림 시 비워지는 dirty 소유자)와 무관하게
              // 검사한다 — 값 동등 여부(되돌림)와 무관하게 늦은 PUT이 서버를
              // 뒤집을 수 있기 때문이다. 토큰이 없으면 유령 시나리오를 만들지
              // 않고 누락을 그대로 반영한다. 보존된 id는 아래
              // reloadPreservedRef에 소유자 스탬프와 함께 기록돼 자동 PUT·
              // 분석 기록이 차단되고, 서버 행이 아니므로 자동 PUT으로
              // 되살리지도 않는다.
              const riskyWrite = Boolean(userId) && hasRiskyScenarioSaveForEpoch(local.id, epoch);
              if (riskyWrite || (missingOwnerMatches && (JSON.stringify(local.data) !== lastSavedAtLoadStart[local.id] || generationChanged))) {
                decryptedList.push(local);
                preservedUnsaved = true;
                if (!preservedIds.includes(local.id)) preservedIds.push(local.id);
              }
            }
            if (cancelled || !sessionIsCurrent()) return;
            setScenarios(decryptedList);
            setReloadPreservedUnsavedEdits(preservedUnsaved);
            // 이번 로드에서 서버값을 실제로 적용한 id는 보존 차단을 해제한다
            // (clean reload 회귀). 보존된 id만 소유자 스탬프와 함께 새로 기록한다.
            reloadPreservedRef.current = new Map(preservedIds.map(id => [id, { userId, sessionEpoch: epoch }]));
            setReloadPreservedScenarioIds(preservedIds);
            setNeedsKeyRestore(hasDecryptionFailure);

            restoreActiveScenarioId(decryptedList, userId, lastActiveScenarioId, securityKeyResetPending === false);
            restoreCompareScenarioIds(decryptedList, serverCompareIds, securityKeyResetPending === false);
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);

            // 평문 행을 지금 암호화해 되돌린다. 다음 편집을 기다리면 그 사이에 다른 브라우저가
            // 이 계정을 키 없이 열 수 있다 — 편집은 며칠 뒤일 수도 있다.
            //
            // 단, 이 키로 암호문이 하나도 열리지 않았다면(hasDecryptionFailure) 이 키는 틀린
            // 키다. 틀린 키로 평문을 암호화하면 멀쩡히 읽히던 데이터가 아무도 못 여는 blob이
            // 된다 — 사용자가 곧 맞는 키를 넣어도 그때는 이미 늦다. 검증되지 않은 키로는
            // 아무것도 암호화하지 않는다.
            //
            // 열 암호문이 애초에 없었던 레거시 평문 계정은 hasDecryptionFailure가 false라
            // 정상적으로 통과한다 — 키와 어긋날 암호문 자체가 없기 때문이다.
            if (hasDecryptionFailure || securityKeyResetPending !== false) return;

            // 화면을 그린 뒤에 돌린다. 실패해도 데이터는 읽히는 상태이므로 사용자를 막지 않는다.
            for (const id of plaintextIds) {
              if (!sessionIsCurrent()) return;
              // 반영 직전 재조사로 보존된 id는 로컬 편집이므로 평문 재암호화
              // PUT으로도 서버에 올리지 않는다(enqueue 가드의 이중 방어).
              if (preservedIds.includes(id)) continue;
              // 최종 반영 후에도 진행/미확정 쓰기가 있으면 재암호화 PUT을 만들지
              // 않고 저장 기록을 건드리지 않는다(미확정은 enqueue에서도 차단).
              if (hasPendingScenarioSaveFor(id)) continue;
              const target = decryptedList.find(s => s.id === id);
              if (!target) continue;
              const saveToken = beginScenarioSave(id, sessionEpoch.current);
              const result = await enqueueScenarioDataSave(id, target.data, {
                key: activeKey, userId, status, readOnly, generation: keyContext.generation, sessionEpoch: sessionEpoch.current,
              }, saveToken, true, nextScenarioSaveIntent(id));
              if (result.kind === 'success' || result.kind === 'skipped' || result.kind === 'stale' || result.kind === 'superseded') continue;
              // 5xx/네트워크 미확정·4xx 확정 거부·암호화 실패 모두 재시도 경로를 연다.
              // 위 루프가 이 행을 "저장됨"으로 적어 두었다. 그대로 두면 자동저장이 동일성
              // 비교에서 영원히 건너뛰어, 이 행은 사용자가 값을 고칠 때까지 평문으로 남는다
              // — 재암호화를 서두른 이유가 통째로 사라진다. 기록을 지워 재시도 경로를 연다.
              forgetLastSaved(id);
              // 계정이 아직 무방비라는 사실을 최소한 배지에는 남긴다.
              setSaveStatus('error');
            }
          };
          // 이 안의 예외는 전부 개별 try가 받지만, 그 바깥에서 터지면 unhandled rejection이 된다.
          decryptAll().catch(err => {
            if (cancelled || !sessionIsCurrent()) return;
            console.error('Failed to load scenarios:', err);
            setLoadErrorState({ key: loadRequestKey, message: '시나리오를 불러오지 못했습니다. 다시 시도해 주세요.' });
            setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
          });
        })
        .catch(async err => {
          if (cancelled) return;
          if (err instanceof ScenarioRequestError && err.status === 401) {
            // 서버가 더는 이 JWT의 사용자를 인정하지 않는다. 오류 화면에 가두면 "다시 시도"가
            // 영원히 같은 401만 만든다. 로컬 세션 쿠키를 지우고 재로그인할 수 있게 보낸다.
            await signOut({ callbackUrl: '/login?callbackUrl=/simulator' });
            return;
          }
          console.error('[useScenarios] Failed to load scenarios:', err);
          // GET 오류로 readOnly가 되더라도 같은 세션 dirty 편집은 초안에 복사한 뒤에만
          // 화면에서 비운다. clean이면 기존 표시를 유지한다.
          if (preserveDirtyToReadOnlyDraft(userId ?? null, epoch)) {
            setScenarios([]); setActiveScenarioIdState(null); setCompareScenarioIds([]);
          }
          setLoadErrorState({ key: loadRequestKey, message: err.message || '시나리오 데이터를 가져오지 못했습니다.' });
          setScenarioDataOwner({ sessionKey, epoch });
            setLoadedRequestKey(loadRequestKey);
        });
    }
    return () => { cancelled = true; };
    // The request lifecycle is keyed by the explicit state values below. Adding callback
    // identities would restart decryption while a request is in flight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, session?.user?.id, localKey, retryCount, isLoaded]);

  // Get current active params
  const activeParams = scenarios.find(s => s.id === activeScenarioId)?.data || initialParams;

  // 발급 모달에 무엇을 보여 줄지. 발급이 진행 중이면 그것을, 아니면 "키는 있는데 백업이
  // 확인되지 않은" 상태를 보여 준다. 후자는 발급 도중 창을 닫았거나 이메일 전송이 실패한
  // 채로 넘어간 사용자를 다음 접속에서 자동으로 구제한다.
  const keyNotice: KeyNotice | null = needsKeyRestore ? null : (keyIssuance && keyIssuance.userId === currentUserId
    ? (keyIssuance.status === 'sending' && !readOnly && staleSending
        && staleSending.userId === keyIssuance.userId && staleSending.key === keyIssuance.key
      ? { status: 'failed', key: keyIssuance.key, error: staleSending.error, userId: keyIssuance.userId }
      : keyIssuance)
    : (localKey && !isBackupKeyBackedUp ? { status: 'unbacked', key: localKey } : null));

  // notice/key 세대: 같은 계정·인증·readOnly여도 keyNotice의 status/key가 바뀌면
  // (sending->sent, failed->sending, 확인 후 null, 다른 키의 unbacked 등) 세대까지 올려
  // 보관한 옛 acknowledge/retry가 이전 키를 쓰지 못하게 한다.
  const [keyNoticeContext, setKeyNoticeContext] = useState<{ fingerprint: string; noticeKey: string | null; noticeStatus: string | null; generation: number }>({ fingerprint: '', noticeKey: null, noticeStatus: null, generation: 0 });
  const noticeFingerprint = `${keyNotice?.status ?? 'none'}:${keyNotice?.key ?? ''}`;
  if (keyNoticeContext.fingerprint !== noticeFingerprint) {
    setKeyNoticeContext({ fingerprint: noticeFingerprint, noticeKey: keyNotice?.key ?? null, noticeStatus: keyNotice?.status ?? null, generation: keyNoticeContext.generation + 1 });
  }
  useLayoutEffect(() => {
    latestKeyContextRef.current = {
      userId: keyContext.userId, status: keyContext.status, readOnly: keyContext.readOnly, generation: keyContext.generation,
      noticeKey: keyNoticeContext.noticeKey, noticeStatus: keyNoticeContext.noticeStatus, noticeGeneration: keyNoticeContext.generation,
    };
    return () => { latestKeyContextRef.current = null; };
  }, [keyContext, keyNoticeContext]);
  useLayoutEffect(() => {
    latestScenariosRef.current = scenarios;
    syncUnsavedScenarioIds();
  }, [scenarios, lastSavedParams, saveStatus, currentUserId]);
  useLayoutEffect(() => {
    latestActiveScenarioIdRef.current = activeScenarioId;
    latestIsLoadedRef.current = isLoaded;
    latestCurrentUserIdRef.current = currentUserId;
  }, [activeScenarioId, isLoaded, currentUserId]);
  const isCurrentKeyWork = (origin: KeyWorkSnapshot): boolean => {
    const latest = latestKeyContextRef.current;
    return latest !== null
      && latest.generation === origin.generation
      && latest.userId === origin.userId && latest.status === origin.status && latest.readOnly === origin.readOnly
      && latest.noticeGeneration === origin.noticeGeneration
      && latest.noticeKey === origin.noticeKey && latest.noticeStatus === origin.noticeStatus;
  };
  // 재전송 응답 전용: 동기 토큰·세션 에폭·컨텍스트 세대(gen)로 시작 시점을 증명한다.
  // sending 커밋 전 응답도 허용하되, 확인/새 재시도가 토큰을 비웠거나, 계정·인증·
  // readOnly가 바뀌었으면(에폭·세대 포함 A→B→A, writable→readOnly→writable 왕복) 버린다.
  const isCurrentRetryResponse = (origin: KeyWorkSnapshot, token: number): boolean => {
    const latest = latestKeyContextRef.current;
    const attempt = retryAttemptRef.current;
    return latest !== null
      && attempt !== null && attempt.token === token && attempt.epoch === sessionEpoch.current
      && latest.generation === origin.generation
      && attempt.userId === origin.userId && attempt.key === origin.noticeKey
      && latest.userId === origin.userId && latest.status === origin.status && latest.readOnly === origin.readOnly
      && latest.noticeKey === origin.noticeKey
      // sending 커밋 전(출처 상태 그대로)이나 이 재시도의 sending 커밋 후만 허용한다.
      // 그 외로 notice가 교체됐으면(다른 status로 전이·확인 후 null·다른 키) 오래된 응답은 버린다.
      && (latest.noticeStatus === origin.noticeStatus || latest.noticeStatus === 'sending');
  };

  // Auto-save debounced
  useEffect(() => {
    // 인증 불확실(loading) 구간에는 어떤 저장 경로로도 보내지 않는다.
    if (status === 'loading') return;
    if (!scenarioOwnerMatches) return;
    // 키가 없으면 서버 데이터를 기본값으로 덮어쓰지 않는다. 지켜야 할 대상은 암호문만이
    // 아니다 — 잠긴 계정의 아직 평문인 행도 자리표시자로 덮여 있어 똑같이 위험하다.
    if (needsKeyRestore || readOnly) return;
    // 재조회로 보존된 활성 시나리오는 서버 변경 여부를 알 수 없으므로 예약 자체를 막는다.
    // 큐 가드(enqueueScenarioDataSave)가 최종 방어선이다.
    if (activeScenarioId && isReloadPreservedBlocked(activeScenarioId, session?.user?.id ?? null, sessionEpoch.current)) return;
    if (isLoaded && activeScenarioId) {
      const activeScenario = scenarios.find(s => s.id === activeScenarioId);
      // 방어선. 지금은 로드/생성 경로 모두 평문 params만 상태에 넣으므로 이 조건이 거짓이 될
      // 일은 없다(암호문이 상태에 남으면 그대로 다시 암호화되어 이중 암호문이 된다).
      if (activeScenario && !isEncryptedPayload(activeScenario.data)) {
        const currentDataStr = JSON.stringify(activeScenario.data);
        const lastSavedDataStr = lastSavedParamsRef.current[activeScenario.id];

        // Skip saving if data is identical to the last saved/loaded state — unless a
        // save for this scenario is already pending. If a newer PUT (e.g. Y) is in
        // flight and the user reverts to the last-saved X, skipping would let Y's
        // late success overwrite the revert. Queue a follow-up for X instead.
        if (currentDataStr === lastSavedDataStr && !hasPendingScenarioSaveFor(activeScenarioId)) {
          return;
        }

        if (status === 'authenticated' && !activeScenarioId.startsWith('local-')) {
          const userId = session?.user?.id;
          // 키가 없으면 저장하지 않는다. 예전에는 조용히 평문으로 올렸는데, 그 한 번의 저장이
          // 계정의 E2EE를 영구히 꺼 버린다(그 뒤로는 어느 브라우저에서든 키 없이 열린다).
          if (!localKey || !userId) {
            console.error('[E2EE] Refusing to auto-save without a key');
            // eslint-disable-next-line react-hooks/set-state-in-effect -- This branch reports an external key-store invariant failure.
            setSaveStatus('error');
            return;
          }
          // 로그인 사용자의 데이터는 서버에 E2EE로 암호화되어 저장되므로,
          // 로컬 저장소에는 평문 폴백을 남기지 않는다(기기 탈취 시 평문 노출 방지).
          setSaveStatus('saving');
          // 예약(큐) 단계부터 잠근다. cleanup이 타이머를 지우면 요청이 나가지
          // 않았으므로 그때만 푼다 — fetch가 시작된 뒤의 cleanup은 풀지 않는다.
          const saveEpoch = sessionEpoch.current;
          const saveToken = beginScenarioSave(activeScenarioId, saveEpoch);
          // PUT 직전(암호화 await 뒤)에도 다시 대조할 출처 스냅샷. 세션 에폭만으로는
          // 같은 계정의 readOnly 왕복(에폭 불변, 세대만 증가)을 걸러내지 못한다.
          const saveOrigin = { key: localKey, userId, status, readOnly, generation: keyContext.generation, sessionEpoch: saveEpoch };
          const saveEditGeneration = scenarioEditGenerationRef.current[activeScenarioId] ?? 0;
          const saveIntent = nextScenarioSaveIntent(activeScenarioId);
          let saveStarted = false;
          const timeoutId = setTimeout(async () => {
            saveStarted = true;
            const result = await enqueueScenarioDataSave(activeScenarioId, activeScenario.data, saveOrigin, saveToken, false, saveIntent);
            // 응답 시점 출처 검사: 같은 계정이라도 readOnly/context generation이
            // 바뀌었으면(세션 에폭 불변) 큐가 stale로 돌려준 경우뿐 아니라
            // success/skipped·실패까지 현재 세션 UI·lastSaved 기록에 적용하지
            // 않는다. 발송 자체는 이미 끝난 요청이므로 취소할 수 없다.
            const isCurrentSaveWork = (): boolean => {
              if (!mountedRef.current || sessionEpoch.current !== saveOrigin.sessionEpoch) return false;
              const latest = latestKeyContextRef.current;
              return Boolean(latest && latest.userId === saveOrigin.userId && latest.status === saveOrigin.status
                && latest.readOnly === saveOrigin.readOnly && latest.generation === saveOrigin.generation);
            };
            if (result.kind === 'success' || result.kind === 'skipped') {
              if (!isCurrentSaveWork()) return;
              // 서버가 승인한 스냅샷은 기록하되, success는 최신 화면이 그
              // 스냅샷과 같을 때만 표시한다. 그 사이 새 편집이 있으면 saving.
              // 되돌림 후속 PUT은 이 기록(Y)과 비교해 발송되므로 지우지 않는다.
              recordLastSaved(activeScenarioId, currentDataStr);
              if (JSON.stringify(latestScenariosRef.current.find(s => s.id === activeScenarioId)?.data) === currentDataStr
                && (scenarioEditGenerationRef.current[activeScenarioId] ?? 0) === saveEditGeneration) {
                setSaveStatus('success');
                setLastSaved(new Date());
              } else {
                setSaveStatus('saving');
              }
            } else if (result.kind === 'stale' || result.kind === 'superseded') {
              // 낡은 작업의 실패는 현재 계정 배지에 새지 않게 한다. superseded는
              // 더 새로운 의도(import/편집)가 이미 커밋했으므로 옛 스냅샷을
              // lastSaved로 기록하지 않는다.
            } else if (isCurrentSaveWork()) {
              setSaveStatus('error');
            }
          }, 1500);
          // 예약만 해 두고 실행되지 않은 저장은 '저장 중'이 아니다. 여기서 되돌리지 않으면
          // 디바운스 안에 값을 되돌리거나 needsKeyRestore가 켜지는 순간 배지가 그대로 굳는다.
          return () => {
            clearTimeout(timeoutId);
            if (!saveStarted) finishScenarioSave(activeScenarioId, saveToken);
            setSaveStatus(prev => (prev === 'saving' ? 'idle' : prev));
          };
        } else {
          // Unauthenticated or local scenario - saved to local storage instantly
          saveParams(activeScenario.data);
          setSaveStatus('success');
          setLastSaved(new Date());
          recordLastSaved(activeScenarioId, currentDataStr);
        }
      }
    }
  }, [activeParams, isLoaded, status, activeScenarioId, scenarios, localKey, needsKeyRestore, session?.user?.id, readOnly]);

  // Alert user when they try to leave the page with unsaved changes
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const warn = (e: BeforeUnloadEvent): string => {
      e.preventDefault();
      e.returnValue = ''; // Required for Chrome/Firefox
      return '';
    };
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (unsavedGuardDisarmedRef.current) return;
      // 활성 시나리오가 없어도, 같은 계정·세션 에폭의 conflictDraft가 있으면
      // 서버에 저장되지 않은 입력이 있으므로 경고한다. 다운로드된 것으로 가정하지 않는다.
      const draft = conflictDraftRef.current;
      if (draft && draft.userId === latestCurrentUserIdRef.current && draft.sessionEpoch === sessionEpoch.current) {
        return warn(e);
      }
      const emptyDraft = emptyServerUnsavedDraftRef.current;
      if (emptyDraft && emptyDraft.userId === latestCurrentUserIdRef.current && emptyDraft.sessionEpoch === sessionEpoch.current) {
        return warn(e);
      }
      const readOnlyDraft = readOnlyUnsavedDraftRef.current;
      if (readOnlyDraft && readOnlyDraft.userId === latestCurrentUserIdRef.current && readOnlyDraft.sessionEpoch === sessionEpoch.current) {
        return warn(e);
      }
      if (readOnlyUnsavedDraftSnapshotsRef.current.some(draft =>
        draft.userId === latestCurrentUserIdRef.current && draft.sessionEpoch === sessionEpoch.current)) {
        return warn(e);
      }
      // 인증 격리 스냅샷이 메모리에 하나라도 있으면 현재 사용자와 무관하게
      // 일반 경고한다: 같은 소유자 재인증뿐 아니라 다른 계정·로그아웃·사용자
      // 불명 상태에서도 이탈하면 격리본이 소실될 수 있다. warn()은 returnValue를
      // 빈 문자열로만 설정하므로 소유자·내용 등 개인정보를 밝히지 않는다.
      if (authLoadingUnsavedDraftsRef.current.length > 0) {
        return warn(e);
      }
      // 예약(디바운스)·큐 대기·in-flight·미확정(5xx/네트워크) data PUT이
      // 같은 세션에 있으면 현재 값이 lastSaved와 같아도 경고한다 — 예컨대
      // 저장된 X에서 Y를 발송한 뒤 X로 되돌린 경우, 아직 Y가 서버에
      // 커밋될 수 있어 이탈하면 화면 X와 서버가 어긋난다. 시작 에폭이
      // 현재 세션과 같은 항목만 보므로 세션 교체 후 이전 계정의 쓰기가
      // 새 계정 경고를 오염시키지 않는다. 모든 저장이 확정 완료되면
      // 이 검사는 통과해 기존대로 동작한다.
      if (hasPendingScenarioSave()) return warn(e);
      // 재조회로 보존된 충돌 id는 로컬값이 로드 시작 저장값과 같아도 서버값과
      // 다르므로, unsaved 집합이 비워져도 경고한다.
      if ([...reloadPreservedRef.current.values()].some(entry =>
        entry.userId === latestCurrentUserIdRef.current && entry.sessionEpoch === sessionEpoch.current)) {
        return warn(e);
      }
      // isLoaded=false(재조회/계정 전환 중)여도 소유자(계정·sessionEpoch)가
      // 현재 계정·세션과 일치하는 dirty 집합이 있으면 경고한다. 소유자가
      // 어긋나면(다른 계정/새 세션) 이전 계정의 미저장 편집을 새 계정에
      // 노출하지 않으므로 경고하지 않는다.
      const unsavedOwner = unsavedOwnerRef.current;
      if (unsavedOwner && unsavedOwner.userId !== null
        && unsavedOwner.userId === latestCurrentUserIdRef.current
        && unsavedOwner.sessionEpoch === sessionEpoch.current
        && unsavedScenarioIdsRef.current.size > 0) {
        return warn(e);
      }
      // 활성 시나리오만 보지 않는다. 비활성 시나리오의 디바운스 타이머가
      // 전환으로 취소돼 pending 잠금이 풀려도, 커밋된 dirty 집합에는 남는다.
      // 탈퇴 disarm은 위에서 먼저 검사한다.
      if (latestIsLoadedRef.current && unsavedScenarioIdsRef.current.size > 0) {
        return warn(e);
      }
      if (latestIsLoadedRef.current && latestActiveScenarioIdRef.current) {
        const activeScenario = latestScenariosRef.current.find(s => s.id === latestActiveScenarioIdRef.current);
        if (activeScenario) {
          const currentDataStr = JSON.stringify(activeScenario.data);
          const lastSavedDataStr = lastSavedParamsRef.current[activeScenario.id];
          if (currentDataStr !== lastSavedDataStr) {
            return warn(e);
          }
        }
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  const handleUpdateActiveParams = useCallback((newParams: SimulationParams | ((prev: SimulationParams) => SimulationParams)) => {
    const origin: ScenarioOrigin = { userId: currentUserId, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
    if (readOnly || status === 'loading' || !scenarioOwnerGateRef.current || !isCurrentScenarioOrigin(origin)) return;
    if (activeScenarioId) {
      scenarioEditGenerationRef.current[activeScenarioId] = (scenarioEditGenerationRef.current[activeScenarioId] ?? 0) + 1;
      // 커밋/layout effect 전에 beforeunload가 와도 경고한다. 되돌림이면
      // 커밋 후 syncUnsavedScenarioIds가 집합에서 다시 지운다.
      // 이미 더러운 집합이 있으면 소유자를 재스탬프하지 않는다 — 세션
      // 전환 중 stale UI 편집이 이전 세션 dirty의 소유자를 새 세션으로
      // 바꿔 decryptAll 보존/경고를 오염시키는 것을 막는다.
      const hadUnsaved = unsavedScenarioIdsRef.current.size > 0;
      unsavedScenarioIdsRef.current.add(activeScenarioId);
      if (!hadUnsaved) markUnsavedOwner();
    }
    setScenarios(prev => prev.map(s => {
      if (s.id === activeScenarioId) {
        const nextData = typeof newParams === 'function' ? newParams(s.data) : newParams;
        return { ...s, data: nextData };
      }
      return s;
    }));
  }, [activeScenarioId, readOnly, currentUserId, status, scenarioOwnerMatches, keyContext.generation, originSessionEpoch, isCurrentScenarioOrigin]);


  const duplicateOrigin: ScenarioOrigin = { userId: currentUserId, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
  const handleDuplicateScenario = async (
    id: string, copyName?: string, copyData?: SimulationParams,
  ): Promise<ScenarioModel | null> => {
    if (!isCurrentScenarioOrigin(duplicateOrigin)) return null;
    const source = scenarios.find(s => s.id === id);
    if (!source) {
      // 조용히 끝내면 「비교안 만들기」를 누른 사용자에게는 아무 일도 일어나지 않은 것처럼
      // 보인다. 다른 기기에서 지웠거나 목록을 다시 불러오는 사이 사라진 경우가 실제로 있다.
      console.error('Cannot duplicate a scenario that no longer exists:', id);
      alert('복제할 시나리오를 찾을 수 없습니다. 목록을 새로고침한 뒤 다시 시도해 주세요.');
      return null;
    }
    // Deep copy to prevent reference sharing in state
    const clonedData = copyData
      ? JSON.parse(JSON.stringify(copyData))
      : JSON.parse(JSON.stringify(source.data));
    return handleCreateScenario(copyName?.trim() || `${source.name} (복사본)`, clonedData);
  };

  const deleteOrigin: ScenarioOrigin = { userId: currentUserId, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
  const handleDeleteScenario = async (id: string) => {
    if (readOnly || status === 'loading' || !scenarioOwnerGateRef.current || !isCurrentScenarioOrigin(deleteOrigin)) return;
    const expectedUserId = session?.user?.id;
    const target = scenarios.find(s => s.id === id);
    if (!target) return;
    if (target.isDefault) {
      alert('기본 시나리오는 삭제할 수 없습니다.');
      return;
    }

    // 지운 시나리오를 빼고 남는 첫 시나리오. scenarios[0]을 그대로 쓰면 지운 것이 첫 항목일 때
    // 이미 없는 시나리오를 선택한 채로 남는다 — 이제 그 값은 계정에도 기록되므로(404가 나고,
    // 다음 로그인의 복원 대상이 어긋난다) 남는 것 중에서 고른다.
    const fallback = scenarios.find(s => s.id !== id);
    const selectFallback = () => {
      if (activeScenarioId === id && fallback) setActiveScenarioId(fallback.id);
    };

    if (status === 'authenticated' && !id.startsWith('local-')) {
      try {
        const res = await fetch(`/api/scenarios/${id}`, { method: 'DELETE', ...(expectedUserId ? { headers: { 'X-Expected-User-Id': expectedUserId } } : {}) });
        // 이미 발송된 DELETE는 서버 취소 불가. 응답 뒤 출처가 어긋났으면
        // (A→B→A 포함) 새 세션 UI·활성 선택·비교 목록을 적용하지 않는다.
        if (!isCurrentScenarioOrigin(deleteOrigin)) return;
        if (res.ok) {
          setScenarios(prev => prev.filter(s => s.id !== id));
          selectFallback();
          setCompareScenarioIds(prev => prev.filter(compId => compId !== id));
        }
      } catch (err) {
        console.error('Failed to delete scenario:', err);
      }
    } else {
      setScenarios(prev => prev.filter(s => s.id !== id));
      selectFallback();
      setCompareScenarioIds(prev => prev.filter(compId => compId !== id));
    }
  };

  const renameOrigin: ScenarioOrigin = { userId: currentUserId, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
  const handleRenameScenario = async (id: string, newName: string) => {
    if (readOnly || status === 'loading' || !scenarioOwnerGateRef.current || !isCurrentScenarioOrigin(renameOrigin)) return;
    const expectedUserId = session?.user?.id;
    setScenarios(prev => prev.map(s => s.id === id ? { ...s, name: newName } : s));
    if (status === 'authenticated' && !id.startsWith('local-')) {
      try {
        await fetch(`/api/scenarios/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...(expectedUserId ? { 'X-Expected-User-Id': expectedUserId } : {}) },
          body: JSON.stringify({ name: newName }),
        });
      } catch (err) {
        console.error('Failed to rename scenario:', err);
      }
    }
  };

  // 다음 값을 «업데이터 밖에서» 계산한다. 예전에는 setState 업데이터 안에서 계산하며 한도
  // 초과 시 alert까지 띄웠는데, 업데이터는 StrictMode에서 두 번 불리므로 경고가 두 번 뜬다.
  // 이제는 서버 기록까지 따라붙어 요청도 두 번 나갈 자리다.
  const compareOrigin: ScenarioOrigin = { userId: currentUserId, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
  const toggleCompareScenario = (id: string) => {
    if (status === 'loading' || !scenarioOwnerGateRef.current || !isCurrentScenarioOrigin(compareOrigin)) return;
    let next: string[];
    if (compareScenarioIds.includes(id)) {
      next = compareScenarioIds.filter(compId => compId !== id);
    } else {
      if (compareScenarioIds.length >= MAX_COMPARE_SCENARIO_COUNT) {
        alert(`비교 시나리오는 최대 ${MAX_COMPARE_SCENARIO_COUNT}개까지만 추가할 수 있습니다.`);
        return;
      }
      next = [...compareScenarioIds, id];
    }
    setCompareScenarioIds(next);
    // 비교 대상은 결과 화면을 바꾸는 결정이므로 다음 로그인까지 남아야 한다.
    if (status === 'authenticated' && !readOnly) persistCompareScenarioIds(next);
  };

  /**
   * 이 시나리오의 분석 요청 실행과 입력 해시를 기록한다(또는 그 기록을 지운다).
   *
   * 분석 «결과»는 저장하지 않는다. 저장하는 것은 사실 하나뿐이고, 다음 접속에서 화면이
   * 저장된 params로 같은 계산을 다시 돌려 결과를 세운다(Scenario.analyzedAt 주석 참조).
   *
   * data 참조는 절대 건드리지 않는다. 화면의 대시보드는 activeParams의 참조 비교로 결과가
   * 최신인지 판정하므로(page.tsx의 analysisIsCurrent), 여기서 새 params 객체를 만들면
   * 「분석 시작」을 누른 바로 그 순간 결과가 stale로 판정되어 대시보드가 사라진다.
   */
  const setScenarioAnalyzed = useCallback((id: string, analyzed: boolean, params?: SimulationParams) => {
    const origin: ScenarioOrigin = { userId: currentUserId, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
    if (readOnly || status === 'loading' || !scenarioOwnerGateRef.current || !isCurrentScenarioOrigin(origin)) return;
    // 재조회 보존 상태에서는 분석 기록(서버 PUT)도 보존한다 — 서버값이 바뀐 뒤
    // 로컬 Y 기준 해시를 남기면 다음 접속에서 잘못된 신선도로 보일 수 있다.
    if (isReloadPreservedBlocked(id, currentUserId, sessionEpoch.current)) return;
    const emptyDraft = emptyServerUnsavedDraftRef.current;
    if (emptyDraft && emptyDraft.userId === currentUserId && emptyDraft.sessionEpoch === sessionEpoch.current
      && emptyDraft.scenarios.some(s => s.id === id)) return;
    const analyzedAt = analyzed ? new Date().toISOString() : null;
    const analyzedParamsHash = analyzed && params ? scenarioAnalysisHash(params) : null;
    setScenarios(prev => prev.map(s => (s.id === id ? { ...s, analyzedAt, analyzedParamsHash } : s)));

    if (id.startsWith('local-')) {
      // 비로그인 세션에는 서버에 대응하는 행이 없다. 브라우저 저장소가 그 자리를 대신한다.
      if (analyzedAt) localStorage.setItem(LOCAL_ANALYZED_AT_KEY, analyzedAt);
      else localStorage.removeItem(LOCAL_ANALYZED_AT_KEY);
      if (analyzedParamsHash) localStorage.setItem(LOCAL_ANALYZED_PARAMS_HASH_KEY, analyzedParamsHash);
      else localStorage.removeItem(LOCAL_ANALYZED_PARAMS_HASH_KEY);
      return;
    }
    if (status === 'authenticated' && origin.userId) persistScenarioAnalyzed(id, analyzed, analyzedParamsHash, origin.userId);
  }, [status, readOnly, currentUserId, isReloadPreservedBlocked, scenarioOwnerMatches, keyContext.generation, originSessionEpoch, isCurrentScenarioOrigin]);

  const handleUpdateScenarioData = useCallback(async (id: string, newData: SimulationParams) => {
    const origin: ScenarioOrigin = { userId: session?.user?.id ?? null, status, readOnly, generation: keyContext.generation, sessionEpoch: originSessionEpoch };
    if (readOnly || status === 'loading' || !scenarioOwnerGateRef.current || !isCurrentScenarioOrigin(origin)) return false;
    // 커밋 전·PUT 대기 중에도 경고가 생략되지 않게 동기 표시한다. 실패 시
    // setSaveStatus('error') 렌더가 layout effect를 다시 돌려 되돌린다.
    unsavedScenarioIdsRef.current.add(id);
    // 시작 시점 입력의 불변 복사본. 암호화·PUT 대기 중 호출자가 원본을 바꿔도
    // 전송·적용되는 값은 시작 시점 값으로 고정한다.
    const importData = JSON.parse(JSON.stringify(newData)) as SimulationParams;
    // 응답 시점 최신 편집 판정 기준: 시작 시점의 편집 세대.
    const importStartGeneration = scenarioEditGenerationRef.current[id] ?? 0;
    // 작업 시작 시점 출처를 고정한다. 암호화 await 중 계정(A→B→A)·인증·
    // readOnly·세대·세션 에폭이 바뀌면(또는 언마운트되면) PUT 전·후 재검증에서
    // 낡은 작업이 서버·UI를 바꾸지 못한다.
    const importOrigin = {
      userId: session?.user?.id ?? null,
      status,
      readOnly,
      generation: keyContext.generation,
      sessionEpoch: originSessionEpoch,
    };
    const isCurrentImportWork = (): boolean => {
      if (!mountedRef.current || sessionEpoch.current !== importOrigin.sessionEpoch) return false;
      const latest = latestKeyContextRef.current;
      return Boolean(latest && latest.userId === importOrigin.userId && latest.status === importOrigin.status
        && latest.readOnly === importOrigin.readOnly && latest.generation === importOrigin.generation);
    };

    if (status === 'authenticated' && !id.startsWith('local-')) {
      const userId = importOrigin.userId;
      // 자동저장과 같은 이유로 평문 저장을 거부한다.
      if (!localKey || !userId) {
        console.error('[E2EE] Refusing to save imported scenario without a key');
        setSaveStatus('error');
        alert('보안키가 준비되지 않아 저장할 수 없습니다. 페이지를 새로고침해 주세요.');
        return false;
      }
      // 잠금은 암호화 전에 요청별 독립 토큰으로 시작한다. 암호화 대기 중에도
      // conflictDraft 폐기·재조회가 이 잠금으로 차단된다.
      const saveToken = beginScenarioSave(id, importOrigin.sessionEpoch);
      const result = await enqueueScenarioDataSave(id, importData, {
        key: localKey, userId, status: importOrigin.status, readOnly: importOrigin.readOnly,
        generation: importOrigin.generation, sessionEpoch: importOrigin.sessionEpoch,
      }, saveToken, false, nextScenarioSaveIntent(id));
      if (result.kind === 'stale' || result.kind === 'superseded') return false;
      if (result.kind !== 'success' && result.kind !== 'skipped') {
        if (!isCurrentImportWork()) return false;
        console.error('Failed to save imported scenario data:', new Error(result.kind));
        setSaveStatus('error');
        alert('가져온 시나리오를 저장하지 못했습니다. 화면의 내용은 아직 서버에 반영되지 않았습니다. 잠시 후 다시 시도해 주세요.');
        return false;
      }
      if (!isCurrentImportWork()) return false;
      // 서버 승인 스냅샷은 기록하되, 대기 중 편집 세대(generation)가
      // 바뀌었으면 화면을 덮지 않는다. 세대 변경이 있으면 latestScenariosRef
      // 가 아직 커밋되지 않은 같은 batch 편집을 반영하지 않았을 수 있으므로
      // ref 값과 importData가 우연히 같아도 success로 단정하지 않는다
      // (fail-closed: 항상 saving, 이탈 경고 유지). 커밋된 편집은 이후
      // autosave가 최종값을 서버에 올리고 그때 success로 확정한다.
      recordLastSaved(id, JSON.stringify(importData));
      if ((scenarioEditGenerationRef.current[id] ?? 0) !== importStartGeneration) {
        unsavedScenarioIdsRef.current.add(id);
        setSaveStatus('saving');
        return true;
      }
      setScenarios(prev => prev.map(s => (s.id === id ? { ...s, data: importData } : s)));
      setSaveStatus('success');
      setLastSaved(new Date());
      return true;
    } else {
      setScenarios(prev => prev.map(s => {
        if (s.id === id) {
          return { ...s, data: importData };
        }
        return s;
      }));
      saveParams(importData);
      recordLastSaved(id, JSON.stringify(importData));
    }
    return true;
  }, [status, localKey, session, readOnly, keyContext.generation, scenarioOwnerMatches, originSessionEpoch, isCurrentScenarioOrigin]);

  // 파일 불러오기도 다른 로드 경로와 같은 정제(migrateParams)를 지나야 한다. 예전에는
  // ScenarioManager가 `json.userProfile`의 존재만 확인하고 handleUpdateScenarioData로
  // 직행했다 — 조작된 JSON의 expectancy: 1e9가 상태·엔진·E2EE 저장소까지 그대로 들어가고,
  // 그 값은 오류 없이 10억 번 도는 루프가 된다(normalizeSimulationParams의 humanAge 주석).
  //
  // raw를 unknown으로 받는 이유는 migrateParams와 같다: 타입을 좁혀 받으면 「이미 검증된
  // 값」이라는 거짓말이 호출부마다 다시 생긴다.
  const importScenarioData = useCallback((id: string, raw: unknown) => {
    return handleUpdateScenarioData(id, migrateParams(raw, etfTickers));
  }, [handleUpdateScenarioData, etfTickers]);

  // 이 렌더에서 만든 키 콜백들의 출처. 호출 시점에는 최신 렌더 스냅샷과 대조한다 —
  // 출처와 어긋나면(계정/인증/readOnly/세대) 부작용 전에 버린다.
  const keyWorkOrigin: KeyWorkSnapshot = {
    userId: keyContext.userId, status: keyContext.status, readOnly: keyContext.readOnly, generation: keyContext.generation,
    noticeKey: keyNoticeContext.noticeKey, noticeStatus: keyNoticeContext.noticeStatus, noticeGeneration: keyNoticeContext.generation,
  };
  const keyWorkKey = keyNotice?.key;

  // conflictDraft 공개값: 현재 계정·렌더 세션 에폭과 일치할 때만 노출한다.
  // generation은 소유 판정에 쓰지 않는다 — 같은 사용자·세션 에폭 안에서는
  // readOnly 전이로 generation이 여러 번 바뀌어도 초안이 보이며, 계정 변경
  // (A→B→A)은 세션 에폭이 달라져 낡은 초안은 보이지 않는다.
  // 렌더 중에는 ref를 읽지 않으므로 renderSessionEpoch(state)를 쓴다. sessionKey가
  // 어긋난 렌더(아직 에폭 이펙트 전)에서는 미확인으로 보고 노출하지 않는다.
  const currentRenderEpoch = renderSessionEpoch.sessionKey === sessionKey ? renderSessionEpoch.epoch : null;
  const conflictDraft: ConflictDraft | null = conflictDraftState
    && conflictDraftState.userId === currentUserId
    && currentRenderEpoch !== null && conflictDraftState.sessionEpoch === currentRenderEpoch
    ? { params: conflictDraftState.params, userId: conflictDraftState.userId, sessionEpoch: conflictDraftState.sessionEpoch } : null;
  const emptyServerUnsavedDraft: EmptyServerUnsavedDraft | null = emptyServerUnsavedDraftState
    && emptyServerUnsavedDraftState.userId === currentUserId
    && currentRenderEpoch !== null && emptyServerUnsavedDraftState.sessionEpoch === currentRenderEpoch
    ? emptyServerUnsavedDraftState : null;
  const readOnlyUnsavedDraft: ReadOnlyUnsavedDraft | null = readOnlyUnsavedDraftState
    && readOnlyUnsavedDraftState.userId === currentUserId
    && currentRenderEpoch !== null && readOnlyUnsavedDraftState.sessionEpoch === currentRenderEpoch
    ? readOnlyUnsavedDraftState : null;
  const readOnlyUnsavedDraftSnapshots: ReadOnlyUnsavedDraft[] = currentRenderEpoch === null
    ? [] : readOnlyUnsavedDraftSnapshotsState.filter(draft =>
      draft.userId === currentUserId && draft.sessionEpoch === currentRenderEpoch);
  // 인증 격리 스냅샷: 원 에폭 재스탬프 없이, 소유자가 다시 authenticated로
  // 확인되고 현재 로드(isLoaded)가 끝난 뒤에만 그 userId에 노출한다.
  // loading/unauthenticated/다른 계정에서는 절대 노출하지 않는다.
  const authLoadingUnsavedDrafts: AuthLoadingUnsavedDraft[] = status === 'authenticated' && isLoaded && renderSessionEpoch.sessionKey === sessionKey
    ? authLoadingUnsavedDraftsState.filter(draft => draft.userId === currentUserId)
    : [];
  // 소유자(sessionKey·에폭)가 현재 로드와 일치하고 로드(isLoaded)가 끝났을
  // 때만 노출한다. loading만이 아니라 unauthenticated·직접 A→B 커밋 직후·
  // 로드 효과 전·서버 응답 전에도 이전 계정 데이터가 보이지 않는다.
  const exposedGate = scenarioOwnerMatches && isLoaded;
  const exposedScenarios = exposedGate ? scenarios : [];
  const exposedActiveScenarioId = exposedGate ? activeScenarioId : null;
  const exposedCompareScenarioIds = exposedGate ? compareScenarioIds : [];
  const exposedActiveParams = exposedScenarios.find(s => s.id === exposedActiveScenarioId)?.data || initialParams;
  // 키 복구 UI(keyNotice/needsKeyRestore/restoreError/localKey)는 시나리오 데이터
  // 게이트(scenarioOwnerMatches·isLoaded)와 별개로, 현재 인증 세션의 소유자·
  // sessionKey·sessionEpoch가 확인된 뒤에만 노출한다. isLoaded=false(서버 응답
  // 대기·재로드)인 현재 계정의 키 안내는 보여야 하지만, sessionKey가 어긋난
  // 렌더(에폭 이펙트 전)·loading·다른 계정에서는 이전 계정의 키·알림을
  // fail closed로 숨긴다. 세션 변경 렌더의 동기화가 키 상태를 비우므로
  // A→B→A에서도 낡은 마커가 되살아나지 않는다. 콜백의 readOnly·세대·에폭
  // 가드는 이 노출 게이트와 무관하게 그대로 적용된다.
  const keySessionConfirmed = status === 'authenticated' && Boolean(currentUserId) && currentRenderEpoch !== null;
  const exposedKeyNotice = keySessionConfirmed ? keyNotice : null;
  const exposedLocalKey = keySessionConfirmed ? localKey : null;
  const exposedNeedsKeyRestore = keySessionConfirmed ? needsKeyRestore : false;
  const exposedRestoreError = keySessionConfirmed ? restoreError : null;
  const exposedRestoreUnverifiable = keySessionConfirmed ? restoreUnverifiable : false;
  const exposedIsLoaded = exposedGate ? isLoaded : false;
  // 핸들러는 호출 시점(렌더 후)에 ref와 대조하므로, 에폭 미확인 렌더에서 만든
  // 출처는 -1로 두어 어떤 ref 값과도 일치하지 않게 한다.
  const conflictWorkOrigin = { userId: currentUserId, status, generation: keyContext.generation, sessionEpoch: currentRenderEpoch ?? -1 };
  const isCurrentConflictWork = (origin: typeof conflictWorkOrigin): boolean => {
    if (!mountedRef.current || sessionEpoch.current !== origin.sessionEpoch) return false;
    const latest = latestKeyContextRef.current;
    return Boolean(latest && latest.userId === origin.userId && latest.status === origin.status && latest.generation === origin.generation);
  };
  const discardConflictDraft = (origin: typeof conflictWorkOrigin, confirmedDraft?: ConflictDraft | null): boolean => {
    if (!isCurrentConflictWork(origin)) return false;
    // 진행 중/미확정 data PUT이 있으면 현재 값과 lastSaved가 같아도 늦은 저장으로
    // 재조회 화면이 다시 덮일 수 있으므로 폐기·GET 모두 금지한다.
    if (hasPendingScenarioSave()) return false;
    // fail-closed: 마지막으로 서버에 저장·로드된 스냅샷과 다른 시나리오 데이터가
    // 하나라도 있으면(자동저장 디바운스/진행 중 포함 — 완료를 가정하지 않는다)
    // 초안 폐기·재조회 모두 막는다. 재조회가 로드된 편집을 덮어쓰기 때문이다.
    // 초안과 편집을 둘 다 유지하고 부수효과(GET/POST/저장소 쓰기)는 발생시키지 않는다.
    // 이벤트 시점의 최신 scenarios를 검사한다. 핸들러가 캡처한 옛 scenarios를
    // 쓰면 보관 시점 이후 편집을 놓치고, lastSavedParamsRef는 저장·로드 시
    // 동기 갱신되므로 저장 완료를 가정하지 않고 현재 값으로 fail-closed 한다.
    if (latestScenariosRef.current.some(scenario => JSON.stringify(scenario.data) !== lastSavedParamsRef.current[scenario.id])) return false;
    const draft = conflictDraftRef.current;
    if (!draft || draft.userId !== origin.userId || draft.sessionEpoch !== origin.sessionEpoch) return false;
    // 확인된 초안 신원이 전달되면 폐기 직전에 현재 ref와 정확히 대조한다.
    // params 참조·계정·세션 세대가 하나라도 다르면(교체·세션 전환) 아무것도 하지 않는다.
    if (confirmedDraft !== undefined
      && (confirmedDraft === null || draft.params !== confirmedDraft.params
        || draft.userId !== confirmedDraft.userId || draft.sessionEpoch !== confirmedDraft.sessionEpoch)) return false;
    conflictDraftRef.current = null;
    setConflictDraftState(null);
    return true;
  };
  const retryLoadWithConflictGuard = (origin: typeof conflictWorkOrigin, confirmed: boolean, confirmedDraft?: ConflictDraft | null): void => {
    if (!isCurrentConflictWork(origin)) return;
    const draft = conflictDraftRef.current;
    if (draft) {
      if (draft.userId !== origin.userId || draft.sessionEpoch !== origin.sessionEpoch) return;
      // 명시 확인이 없으면(취소) 초안과 로드 모두 하지 않는다. window를 쓰지 않아 SSR 안전.
      if (!confirmed) return;
      // 초안이 있는데 확인 신원이 없거나 낡으면 폐기·GET 모두 금지한다.
      if (confirmedDraft === undefined) return;
      if (!discardConflictDraft(origin, confirmedDraft)) return;
    } else if (confirmedDraft !== undefined) {
      // 확인 신원이 있었는데 현재 초안이 없다면 낡은 확인이다.
      return;
    }
    setRetryCount(prev => prev + 1);
  };

  return {
    scenarios: exposedScenarios,
    activeScenarioId: exposedActiveScenarioId,
    setActiveScenarioId,
    compareScenarioIds: exposedCompareScenarioIds,
    toggleCompareScenario,
    setScenarioAnalyzed,
    activeParams: exposedActiveParams,
    handleUpdateActiveParams,
    handleUpdateScenarioData,
    importScenarioData,
    handleCreateScenario,
    handleDuplicateScenario,
    handleDeleteScenario,
    handleRenameScenario,
    isLoaded: exposedIsLoaded,
    readOnly,
    localKey: exposedLocalKey,
    needsKeyRestore: exposedNeedsKeyRestore,
    restoreError: exposedRestoreError,
    handleRestoreKey: async (enteredKey: string): Promise<RestoreKeyResult> => {
      // 출처(계정/인증/readOnly/세대)가 최신 렌더와 어긋나면 호출 자체가 무효다.
      // 부작용·fetch 전에 버린다. (출처 자체가 readOnly였던 경우만 아래 확인 전용 경로.)
      if (!isCurrentKeyWork(keyWorkOrigin)) return 'error';
      const wasReadOnly = keyWorkOrigin.readOnly;
      // 길이만 본다. 예전에 사용자가 직접 정한 키에는 생성기가 쓰지 않는 0/O/1/I가 들어갈 수
      // 있으므로 문자셋으로 좁히면 그 사용자들이 자기 데이터를 못 연다.
      const cleanKey = enteredKey.trim().toUpperCase();
      if (cleanKey.length !== 6) {
        setRestoreError('보안키는 6자리입니다.');
        return 'invalid';
      }
      const userId = keyWorkOrigin.userId;
      if (!userId) return 'error';
      setRestoreError(null);
      const isCurrent = () => isCurrentKeyWork(keyWorkOrigin);

      // Verify key correctness by attempting to decrypt the encrypted scenarios on the server
      try {
        // 복구 작업 시작 시 출처(keyWorkOrigin)에 고정된 계정을 헤더로 보낸다.
        const res = await fetch('/api/scenarios', { headers: { 'X-Expected-User-Id': userId } });
        if (!res.ok) throw new Error('Failed to fetch scenarios');
        const { data, securityKeyResetPending, pendingLegacyData }: ScenarioListResponse = await res.json();
        if (!isCurrent()) return 'error';
        // 정책 변경(선임 리뷰): pending뿐 아니라 securityKeyResetPending이 명시적으로
        // false가 아닌 모든 응답(누락·유효하지 않은 값 포함)과 readOnly 상태에서는
        // 복호화 "확인"만 하고, 키를 브라우저에 저장하거나 시나리오를 표시하거나 서버에
        // 쓰지 않는다. 확인 성공은 'verified-blocked'로, 틀린 키는 'invalid'로 구분한다.
        if (securityKeyResetPending !== false || wasReadOnly) {
          // 키 없음 로드에서 넣은 자리표시자(실제 원본이 아닌 initialParams)까지
          // 비운다. 검증 결과와 무관하게 pending 상태에서는 시나리오 목록·활성
          // 선택·비교 목록이 남지 않아야 한다.
          preserveDirtyToReadOnlyDraft(userId, sessionEpoch.current);
          setScenarios([]);
          setActiveScenarioIdState(null);
          setCompareScenarioIds([]);
          const candidates: unknown[] = [
            ...(Array.isArray(data) ? data.map((s: { data: unknown }) => s.data) : []),
            pendingLegacyData,
          ].filter((candidate) => isEncryptedPayload(candidate));
          let verified = false;
          for (const candidate of candidates) {
            try {
              await decryptData(candidate as EncryptedData, cleanKey, userId);
              if (!isCurrent()) return 'error';
              verified = true;
              break;
            } catch {
              if (!isCurrent()) return 'error';
            }
          }
          if (!isCurrent()) return 'error';
          setRestoreError(candidates.length === 0
            ? '서버에서 암호화된 데이터를 찾지 못해 보안키를 확인할 수 없습니다. 보안키 초기화가 보류 중이라 이전 데이터는 표시할 수 없습니다.'
            : verified
            ? '보안키는 확인할 수 있지만, 보안키 초기화가 보류 중이라 이전 데이터를 표시하거나 키를 저장할 수 없습니다. 데이터 안전성 검증이 끝난 뒤 다시 시도해 주세요.'
            : '보안키가 올바르지 않습니다.');
          // 어떤 암호문도 열리지 않았으면 검증 불가, 하나라도 열리면 올바른 키의 확인 전용 성공.
          return candidates.length === 0 ? 'unverifiable' : verified ? 'verified-blocked' : 'invalid';
        }

        const encryptedItems: Array<{ id: string; data: unknown }> = (Array.isArray(data) ? data : [])
          .filter((s: { data: unknown }) => isEncryptedPayload(s.data));

        // 검증할 암호문이 하나도 없으면 이 키가 맞는지 확인할 방법이 없다.
        //
        // 예전에는 이 경우 검증 블록을 통째로 건너뛰고 아래로 흘러내려, 사용자가 입력한 아무
        // 6자리 문자열이나 정답으로 저장했다. 그 키로 이후 데이터가 암호화되면 사용자는 자기
        // 데이터를 영원히 열 수 없다.
        //
        // 예전 주석은 "복구 모달이 떴다는 것은 애초에 암호문이 있었다는 뜻"이라고 적었지만
        // 더는 참이 아니다. 서버 플래그(e2eeEnabled)만으로도 모달이 뜨므로, 행이 전부 평문인
        // 계정도 여기에 도달한다. 그 계정에서는 맞는 키도 여기서 막히므로 restoreUnverifiable로
        // 모달에 알린다. 초기화 기능은 데이터 보호를 위해 일시 중단되어 있다.
        if (encryptedItems.length === 0) {
          setRestoreUnverifiable(true);
          setRestoreError('서버에서 암호화된 데이터를 찾지 못해 보안키를 확인할 수 없습니다. 새 보안키 발급은 데이터 보호를 위해 일시적으로 이용할 수 없습니다.');
          return 'unverifiable';
        }

        let decryptedSuccessfully = false;
        const failedScenarioIds: string[] = [];

        for (const s of encryptedItems) {
          try {
            await decryptData(s.data as EncryptedData, cleanKey, userId);
            if (!isCurrent()) return 'error';
            decryptedSuccessfully = true;
          } catch {
            if (!isCurrent()) return 'error';
            failedScenarioIds.push(s.id);
          }
        }

        if (!isCurrent()) return 'error';
        if (!decryptedSuccessfully) {
          // 암호화된 시나리오가 있는데 단 하나도 복호화되지 않았다면 키 자체가 틀린 것이다.
          setRestoreError('보안키가 올바르지 않습니다.');
          return 'invalid';
        }

        if (failedScenarioIds.length > 0) {
          // 키는 맞지만(다른 시나리오는 복호화됨) 일부 시나리오만 복호화에 실패했다면,
          // 그건 키 문제가 아니라 해당 시나리오 데이터 자체가 손상된 것이다. 이후 로드에서
          // 같은 키를 다시 요구하는 무한 루프에 빠지지 않도록 손상된 것으로 기록해둔다.
          failedScenarioIds.forEach((id) => corruptedScenarioIdsRef.current.add(id));
          alert(`일부 시나리오(${failedScenarioIds.length}개)는 데이터가 손상되어 복구할 수 없습니다. 해당 시나리오는 기본값으로 표시됩니다. 필요하면 삭제 후 다시 만들어주세요.`);
        }
      } catch (err) {
        if (!isCurrent()) return 'error';
        console.error('Verification of restore key failed:', err);
        setRestoreError('시나리오를 불러오지 못해 보안키를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.');
        return 'error';
      }

      // 방어선: 위 확인 전용 분기가 이미 nonpending이 아니면 반환하므로, 여기까지 온
      // 경우는 명시적 false이고 readOnly도 아니다. 그래도 상태가 바뀌어 저장되면 안 되므로
      // 다시 확인한다.
      if (wasReadOnly) {
        setRestoreError('보안키는 확인할 수 있지만, 계정 상태를 확인할 수 없어 키를 저장할 수 없습니다. 다시 시도해 주세요.');
        return 'verified-blocked';
      }
      setRestoreError(null);
      localStorage.setItem(e2eeKeyName(userId), cleanKey);
      localStorage.setItem(e2eeBackedUpKeyName(userId), 'true');
      setLocalKey(cleanKey);
      setIsBackupKeyBackedUp(true);
      setNeedsKeyRestore(false);
      setRestoreUnverifiable(false);
      // 요청 키를 무효화해 재적재를 촉발한다. 로딩 이펙트가 isLoaded를 의존성으로 갖고
      // 있으므로, 위 setLocalKey가 값을 바꾸지 않는 경우(같은 키로 복구)에도 다시 돈다.
      setLoadedRequestKey(null);
      return 'restored';
    },
    loadError,
    reloadPreservedUnsavedEdits,
    reloadPreservedScenarioIds,
    conflictDraft,
    emptyServerUnsavedDraft,
    readOnlyUnsavedDraft,
    readOnlyUnsavedDraftSnapshots,
    authLoadingUnsavedDrafts,
    // 격리본 존재 여부만(내용·소유자 없음) 노출한다. 페이지가 현재 사용자에게
    // 노출되지 않는 격리본(다른 계정·로그아웃·불명)도 일반 경고로 알릴 수 있게 한다.
    hasAuthLoadingIsolatedDrafts: authLoadingUnsavedDraftsState.length > 0,
    // 미저장 편집이 있으면 ConflictDraftRecovery가 폐기를 비활성화하고 안내한다.
    // 훅의 폐기 게이트와 같은 기준(저장·로드 스냅샷과의 내용 차이)이며, 저장 완료를 가정하지 않는다.
    // 렌더 중 ref 접근 금지: 저장 스냅샷 state와 scenarios만으로 reactive하게 도출한다.
    // recordLastSaved가 저장 완료 시 state를 갱신하므로 추가 상호작용 없이 해제된다.
    conflictReloadBlockedByUnsavedEdits: Boolean(conflictDraft)
      && scenarios.some(scenario => JSON.stringify(scenario.data) !== lastSavedParams[scenario.id]),
    // 예약/진행 중/미확정 data PUT이 있으면 현재 값과 lastSaved가 같아도 차단한다.
    // 시작 에폭이 현재 렌더 세션과 같은 항목만 본다 — 전환 전 항목이 새 계정을 막지 않는다.
    conflictReloadBlockedByInFlightSave: Boolean(conflictDraft)
      && currentRenderEpoch !== null
      && (pendingScenarioSaveEntries.some(entry => entry.sessionEpoch === currentRenderEpoch)
        || unconfirmedScenarioSaveEntries.some(entry => entry.sessionEpoch === currentRenderEpoch)
        || staleSuccessfulScenarioSaveEntries.some(entry => entry.sessionEpoch === currentRenderEpoch)),
    handleDiscardConflictDraft: () => { discardConflictDraft(conflictWorkOrigin); },
    // onClick(마우스 이벤트)에도 그대로 쓸 수 있는 인자 없는 void 동작이다.
    // 초안이 있으면 확인 없이 폐기하지 않고 차단한다.
    handleRetryLoad: () => {
      retryLoadWithConflictGuard(conflictWorkOrigin, false);
    },
    // 초안 폐기를 승인했음을 명시적 boolean(true)으로만 전달하는 별도 경로.
    // truthy 이벤트 객체·문자열 등 다른 값은 확인으로 취급하지 않는다.
    // 두 번째 인자는 확인 대화 시점에 사용자가 본 초안의 신원(params 참조·계정·
    // 세션 세대)이며, 폐기 직전에 현재 ref와 대조해 일치할 때만 폐기·GET한다.
    handleRetryLoadWithConfirmation: (confirmed: boolean, confirmedDraft?: ConflictDraft | null) => {
      retryLoadWithConflictGuard(conflictWorkOrigin, confirmed === true, confirmedDraft);
    },
    // 탈퇴가 signOut으로 페이지를 떠나기 직전에 부른다. 위 beforeunload 주석 참조.
    disarmUnsavedGuard: () => {
      unsavedGuardDisarmedRef.current = true;
    },
    isSaving,
    saveStatus,
    lastSaved,
    keyNotice: exposedKeyNotice,
    // 발급된 키를 사용자가 확인했다. 여기서 비로소 setLocalKey가 불리고, 그 결과
    // loadRequestKey가 바뀌어 로딩 이펙트가 다시 돈다. 이번에는 키가 있으므로 시나리오가
    // 없으면 기본 시나리오를 만들고, 평문 행이 있으면 그것을 암호화해 되돌린다 — 어느 쪽이든
    // 생성/재암호화 로직을 여기에 복제하지 않는다.
    handleAcknowledgeKey: () => {
      // 출처가 최신과 어긋나거나 출처 자체가 readOnly이면 어떤 쓰기/전이도 하지 않는다.
      if (!isCurrentKeyWork(keyWorkOrigin) || keyWorkOrigin.readOnly) return;
      const userId = keyWorkOrigin.userId;
      const key = keyWorkKey;
      if (!userId || !key) return;
      localStorage.setItem(e2eeBackedUpKeyName(userId), 'true');
      setIsBackupKeyBackedUp(true);
      issuanceAttemptRef.current = null;
      retryAttemptRef.current = null;
      setStaleSending(null);
      setKeyIssuance(null);
      setLocalKey(key);
      // localKey가 이미 같은 값이면(unbacked 경로) setLocalKey가 bail-out해 의존성이
      // 그대로이므로, handleRestoreKey와 같은 방식으로 요청 키를 무효화해 재적재를 보장한다.
      setLoadedRequestKey(null);
    },
    // 같은 키를 다시 보낸다. 새 키를 만들면 이미 발송된 키로 암호화된 데이터를 열 수 없게 된다.
    handleRetrySendKey: async (): Promise<SendKeyResult> => {
      // 출처가 최신과 어긋나면 POST 전에 중단한다. 이미 시작된 POST는 취소할 수 없으므로
      // 응답 뒤에도 출처를 다시 검사하고, 어긋나면 저장·UI 갱신을 하지 않는다.
      if (!isCurrentKeyWork(keyWorkOrigin) || keyWorkOrigin.readOnly) {
        return { success: false, error: '계정 또는 상태가 변경되어 보안키 전송을 중단했습니다. 다시 시도해 주세요.' };
      }
      const key = keyWorkKey;
      const userId = keyWorkOrigin.userId;
      if (!key || !userId) return { success: false, error: '보낼 보안키가 없습니다.' };
      // 동기 단일 진행 잠금: 같은 계정·키·세션 에폭·세대의 재시도가 이미 진행
      // 중이면 POST·토큰 덮어쓰기·상태 변경 없이 즉시 거부한다. setState 커밋을
      // 기다리지 않으므로 같은 React 배치의 연속 호출도 막힌다. 계정(A→B→A)이나
      // readOnly 왕복으로 에폭/세대가 바뀌면 옛 잠금은 무효가 된 것이므로 새
      // 명시적 재시도는 통과한다(응답이 늦게 와도 영원히 막지 않는다).
      const inFlight = retryAttemptRef.current;
      if (inFlight && inFlight.userId === userId && inFlight.key === key
        && inFlight.epoch === sessionEpoch.current && inFlight.generation === keyWorkOrigin.generation) {
        return { success: false, error: '보안키 전송이 이미 진행 중입니다. 완료 후 다시 시도해 주세요.' };
      }
      // POST보다 먼저(커밋 전) 토큰을 심는다: 빠른 응답은 sending 커밋을 기다리지
      // 않고 토큰으로 판정되고, 더 새로운 retry는 이 토큰을 덮어써 오래된 응답을 무효화한다.
      const retryToken = ++retryTokenCounterRef.current;
      retryAttemptRef.current = { token: retryToken, userId, key, epoch: sessionEpoch.current, generation: keyWorkOrigin.generation };
      setStaleSending(null);
      setKeyIssuance({ status: 'sending', key, userId });
      const result = await postBackupKey(key, userId);
      if (!isCurrentRetryResponse(keyWorkOrigin, retryToken)) {
        // 토큰·에폭·계정·키가 같은데 세대/readOnly만 바뀐 경우(pending/unknown 전이)
        // 에 한해 writable 복귀 시 failed로 파생한다. 확인·새 재시도로 토큰이 무효화된
        // 경우는 notice가 이미 교체됐으므로 건드리지 않는다.
        const attempt = retryAttemptRef.current;
        const latest = latestKeyContextRef.current;
        const deriveStaleSending = Boolean(attempt && attempt.token === retryToken && attempt.epoch === sessionEpoch.current
          && attempt.userId === userId && attempt.key === key
          && latest && latest.userId === userId && latest.status === keyWorkOrigin.status);
        // 무효 응답이어도 이 요청의 잠금은 반드시 푼다(토큰 일치 시에만 — 새
        // 재시도가 이미 잠금을 쥔 경우를 지우지 않는다). 계정 왕복·unmount·
        // 빠른 resolve/rejection 모두 여기서 정리되어 복귀 후 재시도를 막지 않는다.
        // postBackupKey는 예외를 삼키지만, 응답 후 코드가 던져도 잠금이 남지
        // 않도록 아래 return 전에 비운다.
        if (attempt && attempt.token === retryToken) {
          retryAttemptRef.current = null;
        }
        if (deriveStaleSending) {
          setStaleSending({ userId, key, error: '전송 중 계정 또는 상태가 변경되어 결과를 적용하지 않았습니다. 다시 시도해 주세요.' });
        }
        return { success: false, error: '전송 중 계정 또는 상태가 변경되어 결과를 적용하지 않았습니다. 이미 시작된 요청은 취소할 수 없습니다.' };
      }
      retryAttemptRef.current = null;
      setStaleSending(null);
      if (result.success) {
        localStorage.setItem(e2eeBackedUpKeyName(userId), 'true');
        setIsBackupKeyBackedUp(true);
      }
      setKeyIssuance(result.success
        ? { status: 'sent', key, userId }
        : {
            status: 'failed',
            key,
            error: result.error,
            userId,
          });
      return result;
    },
    // 복구를 요구받으면서도 대조할 암호문이 없는 상태인지.
    restoreUnverifiable: exposedRestoreUnverifiable,
    // 원자적인 초기화가 가능해질 때까지 직접 호출도 차단한다.
    handleResetAndReissueKey: async () => {
      alert('시나리오 초기화 및 새 보안키 발급은 데이터 보호를 위해 일시적으로 이용할 수 없습니다. 기존 보안키로 복구해 주세요.');
    },
  };
}
