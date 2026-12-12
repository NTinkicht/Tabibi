# TAB-P0-14 verification record

Serves issue #1163. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-14").

## Scope and baseline

- Row: Arabic RTL and French LTR flows for patient, guest, receptionist and doctor; accessibility and responsive/mobile UX. Exit criterion: Playwright key journeys in both languages and viewport widths, keyboard, screen-reader labels, validation/errors, RTL mirroring.
- Implementation: `src/modules/localization/`, `src/app/document-locale.ts`, `src/app/DocumentLocaleSync.tsx`, `src/app/foundations.css`, `src/app/wu85-accessibility.css`, and the page trees under `src/app/find`, `src/app/guest`, `src/app/account`, `src/app/operations`, `src/app/staff`.
- Baseline: `main` at `2a9ac220` (merge of #1162).

## Added here

- `tests/e2e/support/accessibility-audit.ts`: the structural audit of `tests/e2e/viewport-accessibility-matrix.spec.ts` (#996) moved unchanged into a shared module (no horizontal overflow, exactly one main landmark, a visible h1, no visible control without an accessible name). The public matrix imports it and keeps every assertion, including its positive control.
- `tests/e2e/staff-viewport-accessibility-matrix.spec.ts`: the reception console queue and the doctor view, fr and ar at 375, 1024 and 1280 px (12 tests), with mocked staff APIs. Each test asserts html `lang`/`dir`, that the computed `direction` of the main landmark matches the locale (RTL mirroring of rendered content, not only the attribute), the shared audit, and that rendering issues no write request. Negative control: appending an unnamed button and a 2000 px wide main element before the audit failed all 12 tests; the spec was restored.

## Evidence per criterion

| Criterion | Verdict | Test |
| --- | --- | --- |
| Locale x viewport sweep, public pages | COVERED | `viewport-accessibility-matrix.spec.ts` (fr/ar x 320/768/1280: staff sign-in, ETA explainer, find a doctor, four bilingual guidance pages) |
| Locale x viewport sweep, receptionist and doctor | COVERED | `staff-viewport-accessibility-matrix.spec.ts` (added here) |
| Patient journeys in both languages | COVERED | `patient-account.spec.ts` (per-locale lang/dir, labels, mobile and error focus; password change and reset, dependents, saved doctors, visits cancel and reschedule in fr and ar) |
| Guest journeys in both languages | COVERED | `guest-booking-preferred-language.spec.ts`, `guest-status.spec.ts` (fr/ltr and ar/rtl sections), `guest-eta-explainer-locale.spec.ts`, `queue-rtl-mobile.spec.ts` |
| Receptionist journeys, keyboard | COVERED | `receptionist-bilingual-accessibility.spec.ts`, `reception-console-keyboard.spec.ts` (keyboard-only check-in, call, start, complete, one command each), `wu176-bulk-no-show-keyboard.spec.ts` (fr and ar), `reception-console-tablet.spec.ts` (fr and ar, touch targets) |
| Doctor journeys | COVERED | `doctor-view.spec.ts` (fr and ar command flows, delay stepper, RTL render, wrong-locale control) |
| Screen-reader labels | COVERED for named controls and landmarks | shared audit in both matrices; per-spec accessible-name queries (`getByRole` with Arabic and French names) in the specs above |
| Validation and errors | COVERED | `guest-booking-error-focus.spec.ts` (error focus and retry per locale), `patient-account.spec.ts` (error focus, policy refusals), `find-doctor.spec.ts` (API error retry) |
| RTL mirroring (geometry) | COVERED | `reception-console-side-panel.spec.ts` "Arabic: panel on the left", `guest-help-layout.spec.ts` "mirrors AR", `ui-foundations-direction.spec.ts` (lang/dir and Arabic font) |

## Not run or still open

- The audit checks structure and accessible names only; it is not an assistive-technology run (no screen reader, no axe rule set). Contrast is not machine-checked here.
- Patient account pages, staff settings pages and the waiting-room TV are not in either locale x viewport matrix; their own specs cover lang/dir and mobile at selected widths only.
- Reviews of pre-#600 PRs were not audited. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
