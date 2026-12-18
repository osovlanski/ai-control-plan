# Floating Pill composer review

Captured against a real local Fastify/SQLite harness using fake providers, with no credentials or inference. Before: main at `465852f`. After: the composer implementation in this PR. Both 1440×900 and 390×844, populated draft. In light captures the existing shared `shell-overview` palette is applied explicitly; Missions itself still uses the default dark palette. These are review captures, not changes to visual regression baselines. Chromium 158 (local executable; Playwright's pinned-browser download was refused).

| Theme | Desktop | Phone |
| --- | --- | --- |
| Dark before | [1440](before-dark-1440.jpg) | [390](before-dark-390.jpg) |
| Dark after | [1440](after-dark-1440.jpg) | [390](after-dark-390.jpg) |
| Light before | [1440](before-light-1440.jpg) | [390](before-light-390.jpg) |
| Light after | [1440](after-light-1440.jpg) | [390](after-light-390.jpg) |

The new E2E spec captures the expanded options and tests the keyboard dismissal, preview-only shortcut, absence of horizontal overflow, simulated dictation, and unsupported browser behavior. No physical microphone/provider service was exercised.
