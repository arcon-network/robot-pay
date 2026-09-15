# Contributing

Thank you for helping improve `@arcon-network/robot-pay`.

## Development

1. Install Bun.
2. Run `bun install --frozen-lockfile`.
3. Make a focused change with tests.
4. Run `bun run check` before opening a pull request.

Please keep changes backward-compatible where practical. Breaking public API
changes require a major version bump once the package reaches 1.0.

## Pull requests

- Explain the user-facing motivation and behavior change.
- Add or update tests for behavior changes.
- Do not commit secrets, private keys, generated `dist` files, or environment
  files.
- Keep payment policy checks fail-closed.
