# Contributing to mcp-sandbox-inspector

Thanks for helping improve `mcp-sandbox-inspector`.

## Design Rules

1. **Zero external dependencies.** Everything runs on Node.js 20+ built-ins (`node:child_process`, `node:http`, `node:fs`, `fetch`, etc.). Do not add runtime or dev npm packages.
2. **Keep modules focused.** Each file in `src/` owns one job: transport framing, MCP lifecycle client, token profiling, security fuzzing, golden snapshot testing, or the local web inspector.
3. **Prove every change.** Add or update tests in `test/run.mjs` and make sure `npm test` passes cleanly with immediate exit (no lingering child processes or open sockets).
4. **Defensive testing only.** Fuzzer probes must stay non-destructive, safe canary checks designed to verify input validation and error handling on servers you own or are authorized to test.

## Local Workflow

```bash
# Run the full test suite (stdio + Streamable HTTP + CLI + UI)
npm test

# Run the built-in mock server demos
npm run demo:audit
npm run demo:tokens
npm run demo:fuzz
npm run demo:test
```
