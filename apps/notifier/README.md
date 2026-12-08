# @agent-plane/notifier

"Needs you" sidecar: polls the plane's `GET /api/tasks` and `GET /api/autopilot/report` over
loopback with a read-only (`tasks.read`) credential and sends one message per task that enters
`needs-you` and one per closed Autopilot window, to ntfy and/or SMTP.

Operator guide, config and boundaries: [docs/autopilot/notifier.md](../../docs/autopilot/notifier.md).
Unit: [setup/systemd/aos-notifier.service](../../setup/systemd/aos-notifier.service) (system unit, own user, runs `dist/` from `pnpm build`).

```
node --import tsx src/main.ts [--config <path>] [--once] [--test]
```
