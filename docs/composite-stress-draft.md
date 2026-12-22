# Composite stress — isolated MVP, not release-ready

`computeCompositeStress` is an internal-only comparison; it is not connected to UI,
PDF, persisted scenarios, or production flows. It is not a forecast. Do not expose
it without broader validation, assumption-source and duration disclosure, and UI tests.

The deliberately narrow input whitelist accepts only nominal KRW display, one
explicit KR_ETF general asset with nonnegative quantity and safe-integer won price
and valuation, no dividends or
contributions, zero national pension, and no private pensions, ISA or other
income. Spending must be zero; unexpected general-asset withdrawals are rejected.
Healthcare, floors, custom tax/insurance
settings, withdrawal policies and all other optional inputs are rejected, even if
they might be harmless. The input is never modified. Unsupported inputs throw.
KR_ETF does not establish tax-exempt sale treatment; no sale is supported until
asset tax classification and an independently verified tax model exist. No tax or
insurance is observed in this restricted no-spending, no-sale subset; this is not
a claim about actual asset taxation. The entire three-year window must lie within
the modeled horizon. The window begins at retirement, with a
-10% nominal return cap and inflation elevated by 3 percentage points; it is an
illustrative assumption, not a prediction.

Both paths run the nominal engine. Closing assets are deflated by the closing
price level. The shortage fields are not useful for planning because spending is
rejected. Stress years are inclusive, and price increases accumulate permanently.
Single-factor sensitivity and the legacy
engine's real mode are unchanged.

Known blocker: direct stressed real-mode engine calculations used an additive
real-return approximation, not exact nominal deflation. They are now explicitly
rejected, including when real mode is the default; non-stress legacy real-mode
runs are unchanged. In a no-flow first-year example the approximation produced
850,000,000 KRW instead of 900,000,000 / 1.05 = 857,142,857.14 KRW.
The composite MVP uses separately run nominal projections and deflates them,
but still rejects real-mode inputs rather than silently changing the plan.

Realistic spending remains unsupported: the engine classifies all `KR_ETF` sales
as capital-gains-tax-free, but the market identifier does not establish the actual
fund's tax treatment. Before relaxing the guard, define explicit asset-level tax
classification with authoritative review, then independently reconcile monthly
cashflows, contribution timing, taxes, pensions, insurance, depletion, and nominal
to real conversion against closed-form or hand-calculated fixtures. A nominal run
alone does not validate those assumptions. No UI or production integration until
those checks pass.
