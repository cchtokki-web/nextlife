"use client";

import { useAppliedGoalChange } from '../../web/hooks/useAppliedGoalChange';

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { useSession, signOut } from 'next-auth/react';
import type { SimulationParams } from '../../core/entities/types';
import { LegacySimulationEngine } from '../../core/simulation/LegacySimulationEngine';
import { computeRiskAlerts } from '../../core/usecases/dashboard/computeRiskAlerts';
import { computeExecutionRoadmap, selectDepletionAge } from '../../core/usecases/dashboard/computeExecutionRoadmap';
import { computeSensitivityAnalysis } from '../../core/usecases/dashboard/computeSensitivityAnalysis';
import { resolvePlanAssetStatus } from '../../core/usecases/dashboard/resolvePlanAssetStatus';
import { computeShortfallSummary } from '../../core/usecases/dashboard/computeShortfallSummary';
import { describeDepletionAge } from '../../core/usecases/dashboard/describeDepletionAge';
import { formatCurrencyUnit, renderRiskAlertsSection, renderExecutionRoadmapSection, renderSensitivityTableSection, renderMonteCarloSection, renderShortfallSummarySection, renderPlanVerdictSection, renderGoalConflictSection, renderNationalPensionSection, renderSustainableSpendingLimitSection } from '../../web/features/Pdf/pdfReportSections';
import { buildReportHtml } from '../../web/features/Pdf/buildReportHtml';
import { generateReportPdf, ReportPageOverflowError } from '../../web/features/Pdf/generateReportPdf';
import { computePlanConfidence } from '../../core/usecases/dashboard/computePlanConfidence';
import { computePensionGapRisk } from '../../core/usecases/dashboard/computePensionGapRisk';
import { explainNationalPension } from '../../core/usecases/pension/explainNationalPension';
import { resolveTaxSettings } from '../../core/usecases/tax/taxRates';
import { LegacySimulationAdapter } from '../../core/domain/input/LegacySimulationAdapter';
import { evaluateGoalConflict } from '../../core/evaluation/evaluateGoalConflict';
import { useMediaQuery } from '../../web/hooks/useBrowserEnvironment';
import { initialParams } from '../../infrastructure/storage/localStore';
import { ScenarioManager } from '../../web/features/Scenario/ScenarioManager';
import { ConflictDraftRecovery } from '../../web/features/Scenario/ConflictDraftRecovery';
import { UnsavedDraftExport } from '../../web/features/Scenario/UnsavedDraftExport';
import { InvestmentBaselinePreview } from '../../web/features/Scenario/InvestmentBaselinePreview';
import { applyCurrentQuotes } from '../../core/usecases/investmentTracking/applyCurrentQuotes';
import { applyHistoricalEtfReturns } from '../../core/usecases/investmentTracking/applyHistoricalEtfReturns';
import { applyObservedEtfDividends } from '../../core/usecases/investmentTracking/applyObservedEtfDividends';
import { sameAnalysisInputs } from '../../core/usecases/investmentTracking/sameAnalysisInputs';
import { StrategySettingsPanel } from '../../web/features/StrategySettings/StrategySettingsPanel';
import { RetirementInputFlow } from '../../web/features/RetirementGoals/RetirementInputFlow';
import { Collapse } from '../../web/components/ui';
import { DashboardSection } from '../../web/features/Dashboard/DashboardSection';
import GlassCard from '../../web/components/GlassCard';
import { Header } from '../../web/components/Header/Header';
import styles from './page.module.css';
import controls from '../../web/styles/components.module.css';
import { AlertCircle, BarChart3, RotateCcw, PanelLeftClose, PanelLeftOpen, LogOut, FileText, Sun, Moon } from 'lucide-react';
import { useScenarios } from '../../web/features/Scenario/useScenarios';
import { E2eeKeyManager } from '../../web/components/E2eeKeyManager';
import { WithdrawAccountButton } from '../../web/features/Account/WithdrawAccountButton';
import { useWithdrawAccount } from '../../web/features/Account/useWithdrawAccount';
import { isDevMode } from '../../core/utils/isDevMode';
import { useTheme } from '../../web/components/providers/ThemeProvider';
import {
  AnalysisBoundary,
  type AnalysisRequest,
  type AnalysisRuntimeValue,
} from '../../web/features/RetirementAnalysis/AnalysisRuntime';
import { useAnalysisRequest } from '../../web/features/RetirementAnalysis/useAnalysisRequest';
import {
  STEP_STATE_LABEL,
  analysisHasFailed,
  analysisIsRunning,
  analysisSteps,
  type AnalysisStepState,
} from '../../web/features/RetirementAnalysis/analysisProgress';

// 단계 상태 -> 글리프. 상태 판정은 core 쪽 순수 모듈(analysisProgress)이 하고, 여기서는
// 그 결과를 어떻게 그릴지만 정한다.
function stepGlyph(state: AnalysisStepState): { className: string; text: string } {
  if (state === 'running') return { className: styles.analysisStepRunning, text: '…' };
  if (state === 'done') return { className: styles.analysisStepDone, text: '✓' };
  if (state === 'error') return { className: styles.analysisStepError, text: '!' };
  return { className: styles.analysisStepPending, text: '·' };
}

export default function Home() {
  const { theme, toggleTheme } = useTheme();
  const { data: session, status: sessionStatus } = useSession();
  const scenarioState = useScenarios();
  const { 
    scenarios,
    activeParams,
    activeScenarioId,
    handleUpdateActiveParams,
    compareScenarioIds,
    setScenarioAnalyzed,
    isLoaded,
    needsKeyRestore,
    handleRestoreKey,
    isSaving,
    saveStatus,
    lastSaved,
    loadError,
    reloadPreservedUnsavedEdits,
    reloadPreservedScenarioIds,
    readOnly,
    handleRetryLoad,
    conflictDraft,
    emptyServerUnsavedDraft,
    readOnlyUnsavedDraft,
    readOnlyUnsavedDraftSnapshots,
    authLoadingUnsavedDrafts,
    hasAuthLoadingIsolatedDrafts,
    conflictReloadBlockedByUnsavedEdits,
    conflictReloadBlockedByInFlightSave,
    handleRetryLoadWithConfirmation,
    keyNotice,
    handleAcknowledgeKey,
    handleRetrySendKey,
    restoreError,
    restoreUnverifiable,
    handleResetAndReissueKey,
    disarmUnsavedGuard
  } = scenarioState;

  // 탈퇴 후 signOut으로 페이지를 떠날 때 미저장 경고가 뜨면, 사용자가 "머무르기"를 눌러
  // 이미 삭제된 계정 위에 남을 수 있다.
  const handleWithdraw = useWithdrawAccount({ onBeforeSignOut: disarmUnsavedGuard });

  // 훅이 계정·세션 에폭으로 게이트한 초안만 내보낸다. 스냅샷이 있으면 전부를,
  // 없으면 단일 readOnly 초안만 전달한다.
  const readOnlyExportDrafts = readOnlyUnsavedDraftSnapshots?.length
    ? readOnlyUnsavedDraftSnapshots
    : readOnlyUnsavedDraft ? [readOnlyUnsavedDraft] : [];

  // 인증 불확실 구간에 격리된 초안: 훅 필터(status authenticated + 동일 user +
  // isLoaded)와 페이지 게이트를 함께 적용하고, 원 sessionEpoch별로만 묶어
  // 서로 다른 에폭을 한 컴포넌트에 섞지 않는다. 기존 readOnly/empty 초안과
  // 동일(userId·에폭·시나리오 내용)한 항목은 이미 출력되므로 다시 내지 않는다.
  // 에폭을 재스탬프하지 않으며, 이 목록만으로 자동 복원/저장을 하지 않는다.
  const draftFingerprint = (d: { userId: string; sessionEpoch: number; kind?: string; scenarios?: unknown; params?: unknown; generation?: number }): string =>
    d.kind === 'conflict'
      ? `${d.userId}\n${d.sessionEpoch}\nconflict\n${d.generation}\n${JSON.stringify(d.params)}`
      : `${d.userId}\n${d.sessionEpoch}\n${JSON.stringify(d.scenarios)}`;
  // 격리본이 메모리에만 남아 있을 때의 일반 경고: 소유자·내용을 밝히지 않으며
  // 내보내기(현재 사용자에게만 노출)와 별개로, 다른 계정·로그아웃·불명에서도 보인다.
  const isolatedDraftWarning = hasAuthLoadingIsolatedDrafts ? (
    <div role="alert" style={{ maxWidth: '560px', fontSize: '0.95rem', lineHeight: 1.6, color: 'var(--foreground, #f8fafc)' }}>
      저장되지 않은 초안이 이 탭의 메모리에만 남아 있을 수 있습니다. 페이지를 벗어나거나 새로고침하면
      사라질 수 있으니, 필요하면 남는 동안에만 확인해 주세요.
    </div>
  ) : null;
  const authLoadingDraftGroups: Array<{ key: string; drafts: typeof authLoadingUnsavedDrafts }> = (() => {
    if (sessionStatus !== 'authenticated' || !isLoaded) return [];
    const alreadyShown = new Set(
      [...readOnlyExportDrafts, ...(emptyServerUnsavedDraft ? [emptyServerUnsavedDraft] : [])]
        .map(draftFingerprint),
    );
    const groups = new Map<string, typeof authLoadingUnsavedDrafts>();
    for (const draft of authLoadingUnsavedDrafts ?? []) {
      if (alreadyShown.has(draftFingerprint(draft))) continue;
      const key = `${draft.userId}\n${draft.sessionEpoch}`;
      const group = groups.get(key) ?? [];
      group.push(draft);
      groups.set(key, group);
    }
    return [...groups.entries()].map(([key, drafts]) => ({ key, drafts }));
  })();
  const authLoadingExports = (
    <>
      {authLoadingDraftGroups.map(({ key, drafts }) => (
        <UnsavedDraftExport key={key} drafts={drafts} />
      ))}
    </>
  );

  const isPro = session?.user?.tier === 'pro' || isDevMode();

  // 좁은 화면에서는 사이드바를 접어 둔다. 사용자가 직접 접거나 편 뒤에는 그 선택이 이긴다.
  //
  // 예전에는 마운트 이펙트에서 window.innerWidth를 읽어 setState했는데, 그러면 펼친 상태로
  // 한 번 커밋한 뒤 접혀서 모바일에서 사이드바가 깜빡였다. 미디어 쿼리를 구독하면 첫 렌더부터
  // 올바르고, 창 크기가 바뀔 때도 따라간다.
  const isNarrowScreen = useMediaQuery('(max-width: 1023px)');
  const [sidebarOverride, setSidebarOverride] = useState<boolean | null>(null);
  const isSidebarOpen = sidebarOverride ?? !isNarrowScreen;
  const setIsSidebarOpen = setSidebarOverride;
  const [engine] = useState(() => new LegacySimulationEngine());
  const [hoveredBtn, setHoveredBtn] = useState<string | null>(null);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState<boolean>(false);


  // 분석 요청을 만드는 곳은 여기 하나다. 「분석 시작」 버튼과 추천 전략 적용·되돌리기, 그리고
  // 저장된 계획의 복원이 같은 요청을 만들어야 비교 시나리오가 어느 경로에서든 함께 따라간다.
  const buildAnalysisRequest = useCallback((params: SimulationParams): AnalysisRequest => ({
    params,
    compareScenarios: scenarios
      .filter((scenario) => compareScenarioIds.includes(scenario.id))
      .map(({ id, name, data }) => ({ id, name, data })),
  }), [scenarios, compareScenarioIds]);

  // 다시 로그인해도 분석했던 계획이 그대로 열려야 한다. 결과를 저장해 두는 것이 아니라,
  // 시나리오에 남은 「분석함」 표시를 보고 저장된 params로 같은 계산을 다시 돌린다.
  const activeScenario = scenarios.find((scenario) => scenario.id === activeScenarioId) ?? null;
  const persistRestoredAnalysis = useCallback((scenarioId: string, params: SimulationParams) => {
    if (reloadPreservedScenarioIds.includes(scenarioId)) return;
    setScenarioAnalyzed(scenarioId, true, params);
  }, [setScenarioAnalyzed, reloadPreservedScenarioIds]);
  // 409 충돌 초안만 있고 저장 대상(activeScenarioId)이 없으면 편집은
  // handleUpdateActiveParams에서 조용히 버려지므로, 분석 요청도 만들지 않는다.
  const conflictDraftBlocksEditing = Boolean(conflictDraft && !activeScenarioId);
  const emptyServerUnsavedDraftBlocks = Boolean(emptyServerUnsavedDraft);
  const isEmptyServerDraftScenario = useCallback((id: string | null | undefined) => Boolean(id && emptyServerUnsavedDraft?.scenarios.some(s => s.id === id)), [emptyServerUnsavedDraft]);
  // 재조회로 보존된 활성 시나리오: 서버가 바뀐지 비교하지 않았으므로 분석·분석
  // 기록을 만들지 않는다. 로컬 편집은 화면에 보존되고 이탈 경고가 유지된다.
  const activeReloadPreserved = Boolean(activeScenarioId && reloadPreservedScenarioIds.includes(activeScenarioId));
  const isReloadPreservedScenario = useCallback((id: string | null | undefined) => Boolean(id && reloadPreservedScenarioIds.includes(id)), [reloadPreservedScenarioIds]);
  const { request: analysisRequest, setRequest: setAnalysisRequest } = useAnalysisRequest({
    isLoaded,
    // 선임 결정(데이터 안전성 검증 전): readOnly면 scenarios 수와 무관하게 자동 복원·
    // 분석 요청을 만들지 않는다. isLoaded만으로 세우면 차단된 값으로 엔진이 돈다.
    // conflictDraftBlocksEditing도 같은 이유로 차단한다.
    blocked: readOnly || conflictDraftBlocksEditing || emptyServerUnsavedDraftBlocks || activeReloadPreserved,
    activeScenarioId,
    analyzedAt: activeScenario?.analyzedAt ?? null,
    buildRequest: () => buildAnalysisRequest(activeParams),
    onRestore: persistRestoredAnalysis,
  });
  // 직접 분석 호출(버튼·목표 변경안·비교 기준 적용·생성 직후)은 useAnalysisRequest의
  // blocked를 거치지 않으므로, 여기서도 보존 시나리오를 막는다. 분석 기록
  // (setScenarioAnalyzed)은 훅에서도 한 번 더 막는다.
  const startAnalysis = useCallback((params: SimulationParams, scenarioId: string | null | undefined) => {
    const targetId = scenarioId ?? activeScenarioId;
    if (isReloadPreservedScenario(targetId)) return;
    if (isEmptyServerDraftScenario(targetId)) return;
    setAnalysisRequest(buildAnalysisRequest(params));
    if (targetId) setScenarioAnalyzed(targetId, true, params);
  }, [activeScenarioId, buildAnalysisRequest, isReloadPreservedScenario, isEmptyServerDraftScenario, setAnalysisRequest, setScenarioAnalyzed]);

  const goalChange = useAppliedGoalChange({
    activeParams, activeScenarioId,
    onChangeParams: handleUpdateActiveParams,
    onReanalyze: (params) => { if (!activeReloadPreserved) setAnalysisRequest(buildAnalysisRequest(params)); },
  });

  // Dynamically update document body preset attribute for dynamic styling/glows
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.body.setAttribute('data-preset', activeParams.yieldPreset || 'base');
    }
  }, [activeParams.yieldPreset]);

  const formatValue = (val: number): string => {
    const currency = activeParams.displayCurrency;
    if (val <= 0) return currency === 'KRW' ? '0원' : '$ 0';
    if (currency === 'KRW') {
      const valueInMan = Math.round(val / 10000);
      if (valueInMan === 0) return '0원';

      const gyeong = Math.floor(valueInMan / 1000000000000);
      const jo = Math.floor((valueInMan % 1000000000000) / 100000000);
      const eok = Math.floor((valueInMan % 100000000) / 10000);
      const man = valueInMan % 10000;

      const parts = [];
      if (gyeong > 0) parts.push(`${gyeong.toLocaleString()}경`);
      if (jo > 0) parts.push(`${jo.toLocaleString()}조`);
      if (eok > 0) parts.push(`${eok.toLocaleString()}억`);
      if (man > 0) parts.push(`${man.toLocaleString()}만`);

      return parts.join(' ') + '원';
    } else {
      if (val >= 1000000) {
        return `$ ${(val / 1000000).toFixed(2)}M`;
      }
      if (val >= 1000) {
        return `$ ${(val / 1000).toFixed(1)}K`;
      }
      return `$ ${Math.round(val).toLocaleString()}`;
    }
  };

  const handleDownload = async (analysis: AnalysisRuntimeValue | null) => {
    if (isGeneratingPdf || !analysis) return;
    const {
      effective, recommendation, result, monteCarlo, sequenceRisk,
    } = analysis;
    setIsGeneratingPdf(true);

    try {

      // retirementGrade는 꺼내지 않는다 — 1페이지 판정은 시장 변동을 반영한 밴드
      // (PlanConfidence.band)가 말하고, 결정론 등급만 크게 찍는 것이 정확히 이번에 없앤 문제다.
      //
      // goalAchievementRate·fireAge·avgRetirementMonthlyIncome도 더는 꺼내지 않는다. 옛 1페이지
      // 요약 그리드가 쓰던 값인데, 그 그리드는 「사망 시 잔여 자산」을 같은 페이지의 판정 블록과
      // 중복 인쇄했고 나머지 두 지표는 각주 세 줄을 붙여야 뜻이 통하는 파생 지표였다.
      const { retirementScore, depletionAge, endingAssets } = result;
      // 리포트가 인쇄하는 모든 값은 "결과(result)를 만든 params", 즉 effective.params에서 읽는다.
      // compiled.params(AI 센티널 적용 전)나 activeParams(사용자가 입력한 원본)를 읽으면
      // 경제 시나리오·리스크 성향·연금 전략이 지배하는 필드에서 화면에 찍힌 숫자와
      // 실제 시뮬레이션이 쓴 숫자가 달라진다
      // (물가상승률·국민연금 개시 나이·저율과세 한도 내 인출 등).
      // 예외는 "사용자가 무엇을 입력했는가"를 보여주는 설정 UI뿐이며 이 리포트는 결과 설명이다.
      const reportParams = effective.params;
      // 조립에 필요한 나머지 필드(자산·연금·물가 등)는 buildReportHtml이 params에서 직접 읽는다.
      const { userProfile, displayCurrency, taxSettings } = reportParams;

      const currentTaxSettings = resolveTaxSettings(taxSettings);
      const displayCurrencyUnit = formatCurrencyUnit(displayCurrency);

      const formatValuePrint = (val: number): string => formatValue(val);

      // 시계는 한 번만 읽는다. 예전에는 출력 일시와 저작권 연도가 각각 new Date()를 불러,
      // 자정을 걸치면 한 문서 안에서 두 값이 다른 날짜를 가리킬 수 있었다.
      // 아래 조립부에 넘길 때는 이미 포맷된 문자열로 넘긴다 — toLocaleString()은 실행
      // 환경의 로케일에 따라 결과가 달라져, 조립을 순수 함수로 뽑은 뒤 테스트에서
      // 재현할 수 없게 된다.
      const generatedAt = new Date();
      const generatedAtText = generatedAt.toLocaleString();
      const copyrightYear = generatedAt.getFullYear();

      const riskAlerts = computeRiskAlerts(result, reportParams, effective.utilityConfig);
      const riskAlertsSectionHtml = renderRiskAlertsSection(riskAlerts);
      const shortfallSummarySectionHtml = renderShortfallSummarySection(
        computeShortfallSummary(reportParams, result),
        formatValuePrint,
        { expectancy: userProfile.expectancy, spendingSuccessRate: monteCarlo?.spendingSuccessRate }
      );
      // 화면(DashboardSection)과 같은 함수로 자산 상태를 판정한다 — PDF와 화면이 서로 다른
      // 근거로 "고갈"과 "미보유"를 말하면 같은 계획의 두 문서가 어긋난다.
      const planAssetStatus = resolvePlanAssetStatus(result, reportParams);
      // 설정액(월 200만원)이 표의 금액(월 135만원)이 되기까지의 단계. 이 내역이 없으면
      // 사용자는 두 숫자의 차이를 계산 오류로 읽는다.
      const nationalPensionSectionHtml = renderNationalPensionSection(
        explainNationalPension(reportParams),
        formatValuePrint
      );
      // 결정론 점수에 시장 변동 성공률을 반영한 판정. 화면의 진단 카드와 같은 함수를 쓴다.
      // MC가 아직 계산되지 않았으면 basis가 'deterministic'으로 떨어지고, 리포트는 그 사실을
      // 조용히 넘기지 않고 명시한다(renderPlanVerdictSection).
      const planConfidence = computePlanConfidence(
        retirementScore,
        monteCarlo && {
          spendingSuccessRate: monteCarlo.spendingSuccessRate,
          assetSuccessRate: monteCarlo.successRate,
          goalSuccessProbability: monteCarlo.goalSuccessProbability,
        }
      );
      // 목표 충돌 판정. 화면(DashboardSection)과 «같은 규칙»에 묻는다 — 판정을 여기서 다시
      // 세우면 같은 계획의 두 문서가 다른 충돌을 말할 수 있다.
      //
      // 묻는 창구는 충돌만 답하는 진입점이다. 예전에는 이 «한 필드»를 읽으려고
      // LegacyEvaluationEngine을 새로 만들어 evaluate()를 통째로 돌렸고, 그 한 번에 리스크
      // 알림·차트 캡션·부족 요약·지속가능액 조언이 함께 계산됐다 — 리포트는 그중 어느 것도
      // 그 호출에서 읽지 않고 아래위에서 제 손으로 다시 계산한다. 이 평가는 예나 지금이나
      // 시뮬레이션을 다시 돌리지 않는다. 이미 나온 result를 읽기만 한다.
      const domainInput = LegacySimulationAdapter.fromLegacy(reportParams, effective.utilityConfig);
      const goalConflictSectionHtml = renderGoalConflictSection(
        evaluateGoalConflict(domainInput.profile, domainInput.goals, domainInput.strategy, result),
      );
      // 「이 금액은 권장액이 아니라 한계값」 고지. 화면(DashboardSection)과 «같은 함수»를
      // 부른다 — 리포트가 제 문구를 지으면 화면보다 오래 남는 쪽이 갈라진다.
      const sustainableSpendingLimitSectionHtml = renderSustainableSpendingLimitSection({
        override: result.sustainableSpendingOverride,
        endingAssets,
        depletionAge,
        expectancy: userProfile.expectancy,
        formatValue: formatValuePrint,
      });
      const planVerdictSectionHtml = renderPlanVerdictSection({
        expectancy: userProfile.expectancy,
        deterministicDepletionText: describeDepletionAge(depletionAge, userProfile.expectancy, planAssetStatus),
        endingAssets,
        confidence: planConfidence,
        monteCarlo,
        params: reportParams,
        formatValue: formatValuePrint,
      });
      // 로드맵과 고갈 나이는 화면과 같은 현재 계획 기준이다.
      const roadmap = computeExecutionRoadmap(reportParams, undefined, selectDepletionAge(undefined, result), planAssetStatus);
      const executionRoadmapSectionHtml = renderExecutionRoadmapSection(roadmap, result.yearlyResults, displayCurrency);
      // 기준선을 넘기지 않는다 — computeSensitivityAnalysis가 6개 시나리오와 같은 고정 계획으로
      // 직접 계산한다. 예전에는 화면과 PDF가 서로 다른 기준선을 넘겨(화면은 runForUtility(params),
      // 여기는 run()의 result) 같은 계획의 두 문서가 다른 증감을 보여줄 수 있었다.
      const sensitivity = computeSensitivityAnalysis(reportParams, engine);
      const sensitivityTableSectionHtml = renderSensitivityTableSection(sensitivity.scenarios, {
        depletionAge: sensitivity.baselineDepletionAge,
        unmetSpendingYears: sensitivity.baselineUnmetSpendingYears,
        planAssetStatus: sensitivity.baselinePlanAssetStatus,
        frozenMonthlySpending: sensitivity.frozenMonthlySpending,
        weightedTotalReturn: sensitivity.baselineWeightedTotalReturn,
        endingAssets: sensitivity.baselineEndingAssets,
        hardViolations: sensitivity.baselineHardViolations,
      }, sensitivity.hardRequirementGoals);
      // 페이지 HTML 조립은 buildReportHtml이 전담한다 — DOM도 jsPDF도 모르는 순수 함수라
      // 골든 스냅샷으로 잠글 수 있다(buildReportHtml.test.ts). 예전에는 이 자리에 376줄이
      // 들어 있었고, 조립 결과만 따로 확인할 방법이 없어 표기 결함이 실물 PDF를 눈으로
      // 훑기 전까지 드러나지 않았다.
      const pagesHtml = buildReportHtml({
        params: reportParams,
        result,
        taxSettings: currentTaxSettings,
        displayCurrencyUnit,
        formatValue: formatValuePrint,
        generatedAtText,
        copyrightYear,
        monteCarlo,
        sections: {
          planVerdict: planVerdictSectionHtml,
          sustainableSpendingLimit: sustainableSpendingLimitSectionHtml,
          goalConflict: goalConflictSectionHtml,
          strategyRecommendation: '',
          riskAlerts: riskAlertsSectionHtml,
          shortfallSummary: shortfallSummarySectionHtml,
          nationalPension: nationalPensionSectionHtml,
          executionRoadmap: executionRoadmapSectionHtml,
          sensitivityTable: sensitivityTableSectionHtml,
          keyLevers: '',
          monteCarlo: renderMonteCarloSection(monteCarlo, sequenceRisk, reportParams),
        },
      });

      await generateReportPdf(pagesHtml, 'NextLife_Simulation_Report.pdf');
    } catch (error) {
      console.error('Failed to generate report:', error);
      // 오류를 구분해서 알린다. 예전에는 무엇이 터졌든 "다시 시도해 주세요"였는데, 이 자리에
      // 오는 오류는 대부분 «결정적»이라 다시 눌러도 똑같이 실패한다. 사용자를 무한 재시도로
      // 보내는 안내이자, ReportPageOverflowError가 일부러 실어 온 「몇 쪽이 넘쳤는가」를
      // 유일한 표시 지점에서 버리는 처리였다.
      if (error instanceof ReportPageOverflowError) {
        alert(
          `리포트 ${error.pageNumbers.join(', ')}쪽의 내용이 페이지를 넘어서 저장을 중단했습니다.\n`
          + '잘린 문서가 만들어지지 않도록 막은 것이며, 화면의 분석 결과는 정상입니다.'
        );
      } else if (error instanceof Error && /dynamically imported module/i.test(error.message)) {
        // jspdf·html2canvas는 동적 import다. 오프라인이거나 배포 직후 낡은 청크를 물고 있으면
        // 여기로 온다 — 이때만 「다시 시도」가 실제로 통하고, 필요한 것은 새로고침이다.
        alert('리포트 생성 모듈을 불러오지 못했습니다. 네트워크를 확인한 뒤 새로고침해 주세요.');
      } else {
        alert('리포트를 만드는 중 오류가 발생했습니다. 화면의 분석 결과는 정상입니다.');
      }
    } finally {
      setIsGeneratingPdf(false);
    }
  };





  const handleReset = () => {
    if (confirm('현재 시나리오의 입력사항이 기본값으로 초기화됩니다. 계속하시겠습니까?')) {
      handleUpdateActiveParams(initialParams);
      setAnalysisRequest(null);
      // 「분석함」 표시도 함께 지운다. 남겨 두면 다음 로그인에서 기본값 위에 결과 화면이
      // 복원되어, 초기화가 그 시나리오에서만 잠깐 통한 것처럼 보인다.
      if (activeScenarioId) setScenarioAnalyzed(activeScenarioId, false);
    }
  };

  // loadError가 있어도 readOnly면 아래 읽기 전용 안내가 우선이다 — pending 원본 차단
  // 문구는 훅이 loadError로도 싣지만, 사용자에게 보여줄 화면은 키 복구 안내 하나여야 한다.
  if (loadError && !readOnly) {
    return (
      <div style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        height: '100vh',
        color: 'var(--foreground, #f8fafc)',
        backgroundColor: 'var(--background, #0b0f19)',
        gap: '1.5rem',
        padding: '2rem',
        textAlign: 'center'
      }}>
        <div style={{ color: 'var(--danger, #ef4444)', fontSize: '1.2rem', fontWeight: 600 }}>
          시나리오 데이터를 불러오는 데 실패했습니다.
        </div>
        <p style={{ color: 'var(--foreground-muted, #94a3b8)', maxWidth: '400px', margin: 0, fontSize: '0.9rem', lineHeight: 1.5 }}>
          {loadError}
        </p>
        {readOnlyExportDrafts.length > 0 && (
          <UnsavedDraftExport drafts={readOnlyExportDrafts} />
        )}
        {emptyServerUnsavedDraft && (
          <UnsavedDraftExport drafts={[emptyServerUnsavedDraft]} />
        )}
        {isolatedDraftWarning}
        {authLoadingExports}
        {conflictDraft && (
          <ConflictDraftRecovery
            conflictDraft={conflictDraft}
            hasUnsavedEdits={conflictReloadBlockedByUnsavedEdits}
            hasInFlightSave={conflictReloadBlockedByInFlightSave}
            onDiscardConfirmed={(confirmed, confirmedDraft) => handleRetryLoadWithConfirmation(confirmed, confirmedDraft)}
          />
        )}
        <button
          onClick={handleRetryLoad}
          style={{
            padding: '0.6rem 1.5rem',
            backgroundColor: 'var(--primary, #3b82f6)',
            color: '#fff',
            border: 'none',
            borderRadius: '12px',
            fontSize: '0.9rem',
            fontWeight: 600,
            cursor: 'pointer',
            transition: 'opacity 0.2s',
          }}
          onMouseEnter={(e) => e.currentTarget.style.opacity = '0.9'}
          onMouseLeave={(e) => e.currentTarget.style.opacity = '1'}
        >
          다시 시도
        </button>
      </div>
    );
  }

  if (!isLoaded) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', height: '100vh', color: 'var(--foreground-muted)', gap: '1.5rem', padding: '2rem' }}>
        <div>시뮬레이션 엔진을 준비하고 있습니다...</div>
        {readOnlyExportDrafts.length > 0 && (
          <UnsavedDraftExport drafts={readOnlyExportDrafts} />
        )}
        {emptyServerUnsavedDraft && (
          <UnsavedDraftExport drafts={[emptyServerUnsavedDraft]} />
        )}
        {/* 게이트(!isLoaded) 때문에 authLoadingExports는 비어 있다. */}
        {isolatedDraftWarning}
        {authLoadingExports}
        {conflictDraft && (
          <ConflictDraftRecovery
            conflictDraft={conflictDraft}
            hasUnsavedEdits={conflictReloadBlockedByUnsavedEdits}
            hasInFlightSave={conflictReloadBlockedByInFlightSave}
            onDiscardConfirmed={(confirmed, confirmedDraft) => handleRetryLoadWithConfirmation(confirmed, confirmedDraft)}
          />
        )}
      </div>
    );
  }

  // 읽기 전용(보안키 재설정 대기 등)은 scenarios 수와 무관하게 분석·입력 화면을 표시하지
  // 않는다(선임 결정: 데이터 안전성 검증 전까지 항상 차단). activeParams의 initialParams
  // 폴백을 입력 패널과 분석에 흘려보내지 않고, 키 복구 안내만 보여준다.
  if (readOnly) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center',
        height: '100vh', color: 'var(--foreground, #f8fafc)', backgroundColor: 'var(--background, #0b0f19)',
        gap: '1.5rem', padding: '2rem', textAlign: 'center',
      }}>
        <div role="alert" style={{ color: 'var(--danger, #ef4444)', fontSize: '1.2rem', fontWeight: 600 }}>
          저장된 계획을 표시할 수 없습니다.
        </div>
        <p style={{ color: 'var(--foreground-muted, #94a3b8)', maxWidth: '400px', margin: 0, fontSize: '0.9rem', lineHeight: 1.5 }}>
          {loadError && !/보류|확인할 수 없/.test(loadError)
            ? '시나리오를 불러오지 못해 계정 상태를 확인할 수 없어 읽기 전용입니다.'
            : '보안키 초기화가 보류 중이거나 계정 상태를 확인할 수 없어 읽기 전용입니다.'}
          확인되지 않은 값으로 계획을 표시하지 않으므로, 기존 보안키로 복구해 주세요.
        </p>
        {readOnlyExportDrafts.length > 0 && (
          <UnsavedDraftExport drafts={readOnlyExportDrafts} />
        )}
        {emptyServerUnsavedDraft && (
          <UnsavedDraftExport drafts={[emptyServerUnsavedDraft]} />
        )}
        {isolatedDraftWarning}
        {authLoadingExports}
        {conflictDraft && (
          <ConflictDraftRecovery
            conflictDraft={conflictDraft}
            hasUnsavedEdits={conflictReloadBlockedByUnsavedEdits}
            hasInFlightSave={conflictReloadBlockedByInFlightSave}
            onDiscardConfirmed={(confirmed, confirmedDraft) => handleRetryLoadWithConfirmation(confirmed, confirmedDraft)}
          />
        )}
        {!isDevMode() && (
          <E2eeKeyManager
            keyNotice={keyNotice}
            onAcknowledgeKey={handleAcknowledgeKey}
            onRetrySendKey={handleRetrySendKey}
            needsKeyRestore={needsKeyRestore}
            handleRestoreKey={handleRestoreKey}
            restoreError={restoreError}
            onResetScenarios={handleResetAndReissueKey}
            restoreUnverifiable={restoreUnverifiable}
            readOnly={readOnly}
          />
        )}
        <button
          onClick={handleRetryLoad}
          style={{
            padding: '0.6rem 1.5rem', backgroundColor: 'var(--primary, #3b82f6)', color: '#fff',
            border: 'none', borderRadius: '12px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer',
          }}
        >
          다시 시도
        </button>
      </div>
    );
  }

  // 위 조기 반환들을 지난 뒤에만 도달한다: loadError 없음, isLoaded, readOnly 아님.
  // 충돌 초안이 있는데 저장 대상(activeScenarioId)이 없으면 일반 편집 UI를 보여주면
  // 변경이 handleUpdateActiveParams에서 버려진다. 활성 시나리오가 있는 경우의 미저장
  // 편집은 별도 작업이므로 여기서 건드리지 않는다. 다운로드·명시 확인 폐기 재조회만 허용한다.
  if (conflictDraft && !activeScenarioId) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center',
        minHeight: '100vh', color: 'var(--foreground, #f8fafc)', backgroundColor: 'var(--background, #0b0f19)',
        gap: '1.5rem', padding: '2rem', textAlign: 'center',
      }}>
        <div role="alert" style={{ maxWidth: '560px', fontSize: '1.1rem', fontWeight: 600, lineHeight: 1.6 }}>
          서버에 저장할 시나리오가 아직 없어 편집과 분석을 일시 중단했습니다. 기본 시나리오가 이미 있어
          새 시나리오를 만들지 못했고, 저장 대상이 없는 상태에서 편집하면 변경이 버려집니다.
        </div>
        {readOnlyExportDrafts.length > 0 && (
          <UnsavedDraftExport drafts={readOnlyExportDrafts} />
        )}
        {emptyServerUnsavedDraft && (
          <UnsavedDraftExport drafts={[emptyServerUnsavedDraft]} />
        )}
        {isolatedDraftWarning}
        {authLoadingExports}
        <ConflictDraftRecovery
          conflictDraft={conflictDraft}
          hasUnsavedEdits={conflictReloadBlockedByUnsavedEdits}
          hasInFlightSave={conflictReloadBlockedByInFlightSave}
          onDiscardConfirmed={(confirmed, confirmedDraft) => handleRetryLoadWithConfirmation(confirmed, confirmedDraft)}
        />
      </div>
    );
  }

  // 서버가 비어 있는데 로컬에 미저장 편집이 남아 있으면(다른 기기 삭제 등) 편집·분석을
  // 중단하고 세션 메모리 초안만 보존한다. 서버에 쓰지 않으며, 사용자 확인만으로
  // 덮어쓰거나 기존 server id를 재생성하는 버튼도 두지 않는다.
  if (emptyServerUnsavedDraft) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center',
        minHeight: '100vh', color: 'var(--foreground, #f8fafc)', backgroundColor: 'var(--background, #0b0f19)',
        gap: '1.5rem', padding: '2rem', textAlign: 'center',
      }}>
        <div role="alert" style={{ maxWidth: '640px', fontSize: '1.1rem', fontWeight: 600, lineHeight: 1.7 }}>
          서버가 비어 있고, 아직 저장되지 않은 로컬 편집이 있습니다. 저장되지 않은 편집이
          있는 시나리오를 이 탭의 메모리에만 별도 초안으로 보존했습니다. 기본 시나리오를
          새로 만들거나 서버에 자동 저장하지 않았으며, 편집과 분석은 중단되어 있습니다.
        </div>
        <p style={{ maxWidth: '640px', margin: 0, fontSize: '0.9rem', lineHeight: 1.6, color: 'var(--foreground-muted, #94a3b8)' }}>
          이 초안은 서버나 브라우저 저장소에 쓰이지 않았습니다. 새로고침하거나 계정을 바꾸면
          사라질 수 있습니다. 페이지를 벗어나기 전에 저장되지 않은 편집을 확인해 주세요.
        </p>
        {readOnlyExportDrafts.length > 0 && (
          <UnsavedDraftExport drafts={readOnlyExportDrafts} />
        )}
        <UnsavedDraftExport drafts={[emptyServerUnsavedDraft]} />
        {isolatedDraftWarning}
        {authLoadingExports}
      </div>
    );
  }

  const renderPage = (analysis: AnalysisRuntimeValue | null) => {
    const analysisIsCurrent = !!analysis && sameAnalysisInputs(analysis.sourceParams, activeParams);
    const analysisInProgress = analysisIsRunning(analysis);
    const analysisFailed = analysisHasFailed(analysis);
    // 「분석 시작」은 분석이 실패했을 때 다시 열어 둔다. 워커 오류는 일시적일 수 있는데,
    // 결과가 「최신」이라는 이유로 버튼을 잠그면 설정을 억지로 건드리거나 새로고침하는 것 외에
    // 재시도할 방법이 없다. 대시보드와 PDF는 analysisIsCurrent 그대로 둔다 — 결정론 결과는
    // 멀쩡하므로 화면을 내릴 이유가 없다.
    //
    // 예전에는 전략 최적화 실패만 이 문을 열었다. 그래서 몬테카를로가 실패하면 진행 패널은
    // 「다시 눌러 주세요」라고 말하는데 그 버튼은 잠겨 있었다 — 안내가 가리키는 곳에 길이
    // 없었다. 실패를 세는 곳이 하나뿐이어야 그런 어긋남이 생기지 않는다.
    const canReanalyze = !analysisIsCurrent || analysisFailed;
    return (
    <main className={styles.main}>
      {/* 409 충돌 초안은 본문과 loadError/!isLoaded/readOnly 조기 반환 화면 모두에서
          다운로드·명시 확인 폐기로 이어지도록 표시한다. */}
      <ConflictDraftRecovery
        conflictDraft={conflictDraft}
        hasUnsavedEdits={conflictReloadBlockedByUnsavedEdits}
        hasInFlightSave={conflictReloadBlockedByInFlightSave}
        onDiscardConfirmed={(confirmed, confirmedDraft) => handleRetryLoadWithConfirmation(confirmed, confirmedDraft)}
      />
      {readOnlyExportDrafts.length > 0 && (
        <UnsavedDraftExport drafts={readOnlyExportDrafts} />
      )}
      {isolatedDraftWarning}
      {authLoadingExports}
      {readOnly && <div role="alert" style={{ padding: '1rem', background: '#7f1d1d', color: 'white' }}>보안키 초기화가 보류 중이거나 계정 상태를 확인할 수 없어 읽기 전용입니다. 변경 및 자동 저장은 중단되어 있습니다. 새 보안키 발급과 초기화도 일시 중단되었습니다. 암호화된 데이터는 기존 보안키가 있어야 열 수 있으니 키를 보관해 주세요.</div>}
      {reloadPreservedUnsavedEdits && <div role="status" style={{ padding: '1rem', background: '#713f12', color: 'white' }}>재조회 중 저장되지 않은 편집이 있어, 서버 값이 바뀔 수 있는지 비교하지 않고 화면에 있던 값을 로컬에만 유지했습니다. 이 값은 서버에 저장되었는지 확인되지 않았으며, 자동 저장과 분석(분석 시작·백그라운드 복원 포함)이 중단되어 있습니다. 서버 값을 확인하기 전까지 페이지를 벗어나지 마세요.</div>}
      <Header
        saveStatus={saveStatus}
        isSaving={isSaving}
        lastSaved={lastSaved}
        utilityActions={(
          <button
            onClick={() => setIsSidebarOpen(!isSidebarOpen)}
            aria-label={isSidebarOpen ? '설정 패널 접기' : '설정 패널 열기'}
            title={isSidebarOpen ? '설정 패널 접기' : '설정 패널 열기'}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem',
              padding: '0.6rem 1.2rem',
              background: 'var(--card-bg)',
              border: '1px solid var(--card-border)',
              borderRadius: '12px',
              color: 'var(--foreground-muted)',
              cursor: 'pointer',
              fontSize: '0.85rem',
              fontWeight: 600,
              transition: 'all 0.2s ease',
              whiteSpace: 'nowrap',
            }}
          >
            {isSidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
            <span className={styles.buttonLabel}>
              {isSidebarOpen ? '설정 패널 접기' : '설정 패널 열기'}
            </span>
          </button>
        )}
      >
        <div className={styles.actionContainer}>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'light' ? '다크 모드로 전환' : '라이트 모드로 전환'}
              title={theme === 'light' ? '다크 모드로 전환' : '라이트 모드로 전환'}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '40px',
                height: '40px',
                padding: 0,
                background: 'var(--card-bg)',
                border: '1px solid var(--card-border)',
                borderRadius: '12px',
                color: 'var(--foreground-muted)',
                cursor: 'pointer',
              }}
            >
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
            </button>

            <button 
              onClick={handleReset}
              aria-label="초기화"
              title="초기화"
              onMouseEnter={() => setHoveredBtn('reset')}
              onMouseLeave={() => setHoveredBtn(null)}
              style={{
                display: 'flex', 
                alignItems: 'center', 
                gap: '0.5rem', 
                padding: '0.6rem 1.2rem', 
                background: hoveredBtn === 'reset' ? 'rgba(255, 77, 79, 0.1)' : 'var(--card-bg)', 
                border: `1px solid ${hoveredBtn === 'reset' ? 'var(--danger, #ff4d4f)' : 'var(--card-border)'}`, 
                borderRadius: '12px', 
                color: 'var(--danger, #ff4d4f)', 
                cursor: 'pointer', 
                fontSize: '0.85rem', 
                fontWeight: 600, 
                transition: 'all 0.2s ease',
                whiteSpace: 'nowrap',
              }}
            >
              <RotateCcw size={16} />
              <span className={styles.buttonLabel}>초기화</span>
            </button>
            <button 
              onClick={() => handleDownload(analysisIsCurrent ? analysis : null)}
              disabled={isGeneratingPdf || !analysisIsCurrent}
              aria-label="결과 다운로드"
              aria-describedby="download-status"
              title="결과 다운로드"
              onMouseEnter={() => setHoveredBtn('download')}
              onMouseLeave={() => setHoveredBtn(null)}
              style={{
                display: 'flex', 
                alignItems: 'center', 
                gap: '0.5rem', 
                padding: '0.6rem 1.2rem', 
                background: hoveredBtn === 'download' ? 'rgba(255, 255, 255, 0.05)' : 'var(--card-bg)', 
                border: `1px solid ${hoveredBtn === 'download' ? 'var(--primary)' : 'var(--card-border)'}`, 
                borderRadius: '12px', 
                color: hoveredBtn === 'download' ? 'var(--primary)' : 'var(--foreground-muted)', 
                cursor: isGeneratingPdf || !analysisIsCurrent ? 'not-allowed' : 'pointer',
                opacity: isGeneratingPdf || !analysisIsCurrent ? 0.6 : 1,
                fontSize: '0.85rem', 
                fontWeight: 600, 
                transition: 'all 0.2s ease',
                whiteSpace: 'nowrap',
              }}
            >
              <FileText size={16} />
              {/* 생성 중 문구는 느린 PDF 렌더의 유일한 진행 표시라 모바일에서도 남긴다. */}
              <span className={isGeneratingPdf ? undefined : styles.buttonLabel}>
                {isGeneratingPdf ? '보고서 생성 중...' : '결과 다운로드'}
              </span>
            </button>


            <button 
              onClick={() => signOut({ callbackUrl: '/' })}
              aria-label="로그아웃"
              title="로그아웃"
              onMouseEnter={() => setHoveredBtn('logout')}
              onMouseLeave={() => setHoveredBtn(null)}
              style={{
                display: 'flex', 
                alignItems: 'center', 
                gap: '0.5rem', 
                padding: '0.6rem 1.2rem', 
                background: hoveredBtn === 'logout' ? 'rgba(255, 255, 255, 0.05)' : 'var(--card-bg)', 
                border: `1px solid ${hoveredBtn === 'logout' ? 'var(--foreground)' : 'var(--card-border)'}`, 
                borderRadius: '12px', 
                color: hoveredBtn === 'logout' ? 'var(--foreground)' : 'var(--foreground-muted)', 
                cursor: 'pointer', 
                fontSize: '0.85rem', 
                fontWeight: 600, 
                transition: 'all 0.2s ease',
                whiteSpace: 'nowrap',
              }}
            >
              <LogOut size={16} />
              <span className={styles.buttonLabel}>로그아웃</span>
            </button>

            {/* 가장 바깥에 둔다. 자주 쓰는 로그아웃으로 가는 길에 포인터가 이 위를 지나지 않는다. */}
            <WithdrawAccountButton
              onWithdraw={handleWithdraw}
              scenarioCount={scenarios.length}
              hovered={hoveredBtn === 'withdraw'}
              onHoverChange={(h) => setHoveredBtn(h ? 'withdraw' : null)}
              labelClassName={styles.buttonLabel}
            />
        </div>
      </Header>

      <p id="download-status" role="status" aria-label="다운로드 상태" className="mb-2 text-sm text-[var(--foreground-muted)]">
        {isGeneratingPdf
          ? '보고서를 생성하고 있습니다.'
          : !analysisIsCurrent ? '현재 설정을 분석한 뒤 결과를 다운로드할 수 있습니다.' : ''}
      </p>

      <div className="mb-4 flex justify-end">
        <Link href="/quick-diagnosis" target="_blank" rel="noopener noreferrer" prefetch={false}
          className={`${controls.button} ${controls.buttonSecondary}`}>
          빠른 은퇴 진단 (새 탭)
        </Link>
      </div>

      {!isDevMode() && (
        <E2eeKeyManager
          keyNotice={keyNotice}
          onAcknowledgeKey={handleAcknowledgeKey}
          onRetrySendKey={handleRetrySendKey}
          needsKeyRestore={needsKeyRestore}
          handleRestoreKey={handleRestoreKey}
          restoreError={restoreError}
          onResetScenarios={handleResetAndReissueKey}
          restoreUnverifiable={restoreUnverifiable}
          readOnly={readOnly}
        />
      )}

      {/* 실패했는데 더 도는 것이 없으면 이 패널은 사라진다 — 사용자는 아무 설명도 없이
          결과만 이상한 화면을 보게 된다. 그래서 진행 중이 «아니어도» 실패가 있으면 남긴다. */}
      {analysis && (analysisInProgress || analysisFailed) && (
        <div role="status" className={styles.analysisProgress}>
          <span
            className={analysisInProgress ? styles.analysisProgressDot : styles.analysisProgressFailedDot}
            aria-hidden="true"
          />
          <div className={styles.analysisProgressBody}>
            <strong>
              {analysisInProgress
                ? '은퇴 계획을 분석하고 있습니다.'
                : '분석을 끝내지 못한 단계가 있습니다.'}
            </strong>
            <span className={styles.analysisProgressHint}>
              {analysisFailed
                // 실패한 단계를 두고 "완료된 단계를 표시합니다"라고만 말하면, 사용자는
                // 초록이 아닌 줄을 아직 안 끝난 것으로 읽고 계속 기다린다.
                ? '아래에서 실패한 단계를 확인하고 「분석 시작」을 다시 눌러 주세요.'
                : '완료된 단계와 진행 중인 작업을 표시합니다.'}
            </span>
            <ul className={styles.analysisProgressSteps}>
              {analysisSteps(analysis).map((step) => (
                <li key={step.label}>
                  <span className={stepGlyph(step.state).className} aria-hidden="true">
                    {stepGlyph(step.state).text}
                  </span>
                  {step.label}
                  <span className={styles.srOnly}>{STEP_STATE_LABEL[step.state]}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* 2. Content Layout */}
      <div style={{ position: 'relative' }}>
        <div className={styles.layoutGrid}>
          
          {/* Left Side: User Inputs & Scenarios */}
          <section className={`${styles.leftColumn} ${!isSidebarOpen ? styles.leftColumnHidden : ''}`}>
            {/* 시나리오가 상위 컨텍스트이고, 아래 설정은 선택한 시나리오에 종속된다. */}
            <GlassCard>
              <ScenarioManager
                scenarioState={scenarioState}
                analysisIsCurrent={analysisIsCurrent}
                analysisFailed={analysisFailed}
                onScenarioCreated={(createdScenario) => {
                  // 생성 API가 성공해 실제 활성 시나리오가 된 뒤에만 분석한다.
                  // 생성 전 activeParams를 사용하면 원본 시나리오를 다시 분석할 수 있다.
                  startAnalysis(createdScenario.data, createdScenario.id);
                  if (isNarrowScreen) setIsSidebarOpen(false);
                }}
              />

              <div className="pt-4">
                {!activeParams.investmentBaseline && (
                  <>
                    <button type="button" className="mt-2 rounded-lg border border-primary px-3 py-2 text-sm font-semibold text-primary" onClick={() => handleUpdateActiveParams((previous) => {
                      if (previous.investmentBaseline) return previous;
                      const { investmentBaseline: _baseline, ...params } = previous;
                      void _baseline;
                      return { ...previous, investmentBaseline: { capturedAt: new Date().toISOString(), params: structuredClone(params) } };
                    })}>
                      현재 계획을 비교 기준으로 저장
                    </button>
                  </>
                )}
                {(activeParams.investmentBaseline || activeParams.assets.some((asset) => asset.type === 'etf')) && (
                  <InvestmentBaselinePreview key={`${activeScenarioId}:${activeParams.investmentBaseline?.capturedAt ?? 'none'}`}
                    baseline={activeParams.investmentBaseline} currentParams={activeParams} onApply={(quotes, returns = [], dividends = []) => {
                      const prices = applyCurrentQuotes(activeParams, quotes);
                      const history = applyHistoricalEtfReturns(prices.params, returns, new Date().toISOString().slice(0, 10));
                      const updated = applyObservedEtfDividends(history.params, dividends);
                      if (prices.appliedCount === 0 && history.appliedCount === 0 && updated.appliedCount === 0) return;
                      handleUpdateActiveParams(updated.params);
                      if ((analysisIsCurrent || sameAnalysisInputs(analysisRequest?.params, activeParams)) && activeScenarioId) {
                        startAnalysis(updated.params, activeScenarioId);
                      }
                    }} />
                )}
              </div>

              <div className="pt-5">
                <RetirementInputFlow
                  params={activeParams}
                  onChangeParams={handleUpdateActiveParams}
                  // 결과가 현재 설정으로 계산된 것이면 다시 누를 이유가 없다. 판정은 두 값을
                  // 모두 쥔 이곳에서만 할 수 있다(추천 검증 실패는 예외 — canReanalyze 주석).
                  analysisIsCurrent={!canReanalyze}
                  onStartAnalysis={() => {
                    if (activeReloadPreserved) return;
                    startAnalysis(activeParams, activeScenarioId);
                    if (isNarrowScreen) setIsSidebarOpen(false);
                  }}
                />
              </div>
            </GlassCard>

            {/* 기존의 세부 전략·연금·경제·세금 입력은 삭제하지 않고 기본 흐름 밖에 보존한다. */}
            <GlassCard>
              <Collapse title={<span className="text-sm font-semibold">고급 / 전문가 설정</span>}>
                <div className="pt-4">
                  {/* 추천은 여기서 한 번만 계산해 내려보낸다. 패널이 자체적으로 계산하면
                      이 앱에서 가장 무거운 계산(최대 218개 후보 시뮬레이션)이 두 배가 된다. */}
                  <StrategySettingsPanel
                    params={activeParams}
                    onChangeParams={handleUpdateActiveParams}
                    recommendation={analysisIsCurrent ? analysis.recommendation : undefined}
                    recommendationFailed={analysisIsCurrent ? analysis.recommendationFailed : false}
                    sentinels={analysisIsCurrent ? analysis.sentinels : undefined}
                  />
                </div>
              </Collapse>
            </GlassCard>
          </section>

          {/* Right Side: Visual Dashboard */}
          <section className={styles.rightColumn}>
            {analysisIsCurrent ? (
              <DashboardSection
                scenarioId={activeScenarioId}
                params={analysis.effective.params}
                result={analysis.result}
                compareResults={analysis.compareResults}
                isPro={isPro}
                recommendation={analysis.recommendation}
                sentinels={analysis.sentinels}
                monteCarlo={analysis.monteCarlo}
                monteCarloStatus={analysis.monteCarloStatus}
                sequenceRisk={analysis.sequenceRisk}
                goalChangeParams={activeScenarioId ? activeParams : undefined}
                canUndoGoalChange={goalChange.canUndo}
                onApplyGoalChange={goalChange.apply}
                onUndoGoalChange={goalChange.undo}
                onConfirmGoalChange={goalChange.confirm}
              />
            ) : (
              <GlassCard>
                <div className="flex min-h-64 flex-col items-center justify-center px-6 py-12 text-center">
                  <BarChart3 size={30} className="text-primary" aria-hidden="true" />
                  <h2 className="mt-4 text-lg font-bold text-foreground">
                    {analysis ? '입력 변경사항을 다시 분석해 주세요' : '은퇴 계획을 만들어 보세요'}
                  </h2>
                  {/* 한국어 문장이 '눌러 / 주세요.'처럼 어절 중간에서 끊기지 않도록
                      break-keep으로 어절을 붙이고 text-balance로 줄 길이를 고르게 맞춘다. */}
                  <p className="mt-2 max-w-md text-sm leading-relaxed text-balance break-keep text-foreground-muted">
                    {analysis
                      ? '현재 결과는 이전 입력 기준이므로 숨겼습니다. 입력 패널 위쪽의 분석 시작을 다시 눌러 주세요.'
                      : <>개인정보와 자산정보를 확인하고 원하는 은퇴 목표를 선택한 뒤 &lsquo;분석 시작&rsquo;을 눌러 주세요.</>}
                  </p>
                </div>
              </GlassCard>
            )}
          </section>

        </div>
      </div>

      {/* 3. Footer Area & Compliance disclaimer */}
      <footer className={styles.footer}>
        <div className={styles.disclaimer}>
          <div className={styles.disclaimerTitle}>
            <AlertCircle size={14} />
            <span>중요 투자 및 시뮬레이션 법적 면책 고지</span>
          </div>
          <p>
            본 NextLife 웹 서비스에서 산출 및 표시되는 모든 결과(은퇴 점수, 자산 고갈 시점, 소득 달성률 등)는 사용자가 기입한 가정치와 과거 시장 데이터에 기반한 시뮬레이션 결과입니다. 이는 미래의 실제 자산 가치 및 수익률을 보장하지 않습니다.
          </p>
          <p style={{ marginTop: '0.4rem' }}>
            본 서비스가 제공하는 모든 분석 정보는 단순 참고용일 뿐이며, 특정 금융 상품에 대한 투자 권유나 재무적 의사 결정을 대행하지 않습니다. 실제 투자 결정 시에는 반드시 전문 공인 재무 설계사 또는 투자 자문 전문가와 상의하시기 바랍니다.
          </p>
          <div className={styles.copyright}>
            &copy; {new Date().getFullYear()} NextLife. Created by TokkiLab. All rights reserved.
          </div>
        </div>
      </footer>
    </main>
    );
  };

  return (
    <AnalysisBoundary request={analysisRequest} engine={engine}>
      {renderPage}
    </AnalysisBoundary>
  );
}
