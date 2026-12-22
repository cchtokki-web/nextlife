# Composite stress — isolated draft, not release-ready

This branch contains interrupted stage 4 work. Do not merge or expose it to users.
The existing single-factor sensitivity must remain unchanged and the original plan must not be mutated.

## Known blockers

- `computeCompositeStress` has not been implemented; its test cannot resolve the import. No UI comparison, assumption source, duration or non-prediction disclosure exists yet.
- The stressed real-return calculation subtracts inflation percentage points instead of deflating the nominal growth factor. The independent no-flow test demonstrates the difference: ₩1 billion at -10% nominal and 5% inflation ends at ₩857,142,857.14 real, not ₩850 million. The baseline engine also uses an additive real-rate approximation; resolving compatibility and nominal/real consistency requires an explicit design and comprehensive tests, not an isolated patch.
- Healthcare, dividends, cash, taxes, contributions, multiple account types, stress boundaries, inflation timing and comparison of shortages remain insufficiently verified independently. Existing tests do not establish financial correctness.
- No complete regression suite, production build, or UI testing has been run for this draft.

Focused tests intentionally remain failing to preserve evidence and guide further work.
