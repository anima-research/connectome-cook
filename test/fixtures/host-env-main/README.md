# Main CLI equivalence snapshots

Captured offline from `d72244ecf3968c37fefaa0c9a0e50b578ab8eecd` using
the real `bin/cook install` CLI and
`src/test-support/host-env-equivalence.ts` (Git and build executables are doubles;
no remote or package-manager access). All tokens are synthetic.

The fixtures contain the exact `.env` bytes and permission mode, lowered recipe
bytes, and v2 lock bytes. Only scratch-root paths become `<ROOT>` and
the `createdAt` line is omitted from the lock. Resolved requirements stay in
`.env`; the lock records only metadata, including for an `authSecret` requirement.

To regenerate, archive that commit to `.cache/main-v2`, symlink its
`node_modules` to this checkout's installed dependencies, then run:

```sh
bun -e 'import { cases, materialize } from "./src/test-support/host-env-equivalence.ts";
for (const name of cases) await Bun.write(`test/fixtures/host-env-main/${name}.json`,
  JSON.stringify(materialize(`${process.cwd()}/.cache/main-v2/bin/cook`, name), null, 2) + "\n");'
```
