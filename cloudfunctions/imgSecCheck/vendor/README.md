# CloudBase dependency compatibility

`wx-server-sdk@4.0.2` pins CloudBase, which still references Axios 0.27.2 and the
unmaintained standalone `lodash.set` / `lodash.unset` packages.

The root package overrides Axios with the maintained 0.x release 0.33.0.
The two small local packages delegate to `lodash@4.18.1`'s `set` and `unset`.
They preserve callable CommonJS imports and `.default` imports used by CloudBase.
They do not copy or retain the vulnerable standalone implementations.
The `-lightpic.1` versions identify private local adapters, not upstream releases.

Keep `vendor/`, `.npmrc`, `package.json` and `package-lock.json` together when
deploying. npm 9 or newer is required to apply overrides. `install-links=true`
packs the local packages into `node_modules` instead of leaving symlinks in a
cloud deployment. `engine-strict=true` rejects unsupported installers.

From the repository root:

```sh
npm --prefix cloudfunctions/imgSecCheck ci --omit=dev --ignore-scripts --install-links
npm --prefix cloudfunctions/imgSecCheck audit --omit=dev --registry=https://registry.npmjs.org
npm run test:server-deps
```

The compatibility checks exercise actual SDK imports, Lodash path semantics,
prototype pollution prevention, loopback HTTP requests and timeout behavior,
and WeChat database transaction serialization. They do not contact a cloud
environment; real upload, callback and storage integration remains required.

Remove these adapters only after the upstream SDK removes the vulnerable
dependencies and the same checks pass without the overrides.
