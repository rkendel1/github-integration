# Vendored, unpublished AppPort packages (temporary; development only)

`@appport/github` 2.0.0 needs `@appport/core` 1.14.0 (`appport.provider/2`, cursor pagination), `@appport/testing` 1.7.0
(`providerConformance`, with `toleranceMs: null` for body-only webhook signatures) and `@appport/server` 1.5.1 (a
dependency of testing). None is on npm yet. They are taken from here, and only as dev dependencies, so a clean checkout
installs and tests the same way everywhere, without access to any other repository or workspace:

| File | Built from (rkendel1/appport) | sha256 |
|---|---|---|
| `appport-core-1.14.0.tgz` | `main` 148fa52 + rkendel1/appport#304 (`claude/provider-pagination`) + rkendel1/appport#305 (`claude/provider-webhooks-untimestamped`) | `e467cc2a405a5b1130a6e50166389fec54cb43e5799a2127f70474daa4cd5d10` |
| `appport-testing-1.7.0.tgz` | same | `ef874fb6f52ed41e3901b4a93b19752f74820eeaea29f8aeff486e80ba7c6e79` |
| `appport-server-1.5.1.tgz` | `main` 148fa52 | `cb16bb6d26a6c0240d5a8b1fa7b6fe9974eb3ad0e09cf07a62daaf27ae6de2c8` |

`package-lock.json` pins their integrity. `overrides` in `package.json` makes testing and server use the same single
copy of core.

## Replacing it (once the packages are published)

1. In `package.json` `devDependencies`, set `@appport/core` to `1.14.0`, `@appport/testing` to `1.7.0` and
   `@appport/server` to `1.5.1`, or to whichever versions contain the two changes above.
2. Delete this folder.
3. Run `npm install` to rewrite `package-lock.json`, then `npm test`.

Nothing else changes: the source imports package names only, and the peer ranges (`@appport/core ^1.14.0`,
`@appport/schema ^1.2.2`) are what a consumer installs.
