# dp-wasm

Sandboxed grading of student programs in WebAssembly language runtimes
(Elixir via Popcorn first, SWI-Prolog next). See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design and the findings of the proof of concept it is based on.

## Development

Requires Node.js 24 or later.

```sh
npm install
npm run check        # format:check + lint + build + test
npm run build        # tsc -b → packages/*/dist
npm test             # node:test, straight from TypeScript sources
npm run lint         # ESLint (typescript-eslint strictTypeChecked)
npm run format       # Prettier
```

Conventions:

- Packages export a `source` condition pointing at `src/*.ts`; Node runs it via
  type stripping (`node --conditions=source …`), so code must use erasable
  TypeScript only and `.ts` extensions in relative imports.
- `protocol`, `core` and `runtime-*` are environment-agnostic (they also run in
  browsers): Web APIs only. Their tsconfigs omit Node types and ESLint rejects
  `node:*` imports and Node globals there. Node-specific code goes in `packages/node`.
- Tests live in `packages/*/test/*.test.ts` with their own tsconfig (Node types enabled).
