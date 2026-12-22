# Composite stress — isolated MVP, not release-ready

`computeCompositeStress` is an internal-only comparison; it is not connected to UI,
PDF, persisted scenarios, or production flows. It is not a forecast. Do not expose
it without broader validation, assumption-source and duration disclosure, and UI tests.

The deliberately narrow input whitelist accepts only nominal KRW display, one
explicit KR_ETF general asset with nonnegative quantity/price, no dividends or
contributions, zero national pension, and no private pensions, ISA or other
income. Spending is a fixed real target. Healthcare, floors, custom tax/insurance
settings, withdrawal policies and all other optional inputs are rejected, even if
they might be harmless. The input is never modified. Unsupported inputs throw.
The engine's KR_ETF treatment and absence of income imply no tax or insurance in
this subset. The scenario is a three-year window beginning at retirement, with a
-10% nominal return cap and inflation elevated by 3 percentage points; it is an
illustrative assumption, not a prediction.

Both paths run the nominal engine. Closing assets are deflated by the closing
price level and yearly shortage by the opening price level. Stress years are
inclusive, and price increases accumulate permanently. Monthly shortages retain
the engine's per-month won rounding. Single-factor sensitivity and the legacy
engine's real mode are unchanged.

Known blocker: direct stressed real-mode engine calculations still use an additive
real-return approximation, not exact nominal deflation. The focused legacy
`SimulationEngine.economicStress.test.ts` deliberately exposes this discrepancy
and still fails; this MVP rejects real-mode input rather than hiding it. Wider
accounting, flows, tax, insurance, healthcare and UI remain unverified and
unsupported. The existing plan must not be silently converted or rewritten.
