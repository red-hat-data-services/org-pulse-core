# Agent conventions

Org Pulse Core is an extensible engineering dashboard. The frontend is Vue and
Vite; the backend is Express. See `package.json` for dependencies and scripts.

## Hard constraints

- **Module boundaries:** Do not import from another module. Use shared APIs for
  common functionality. For cross-module file reads, use `readFromStorage()`
  only on files declared in the owner's `export.files`; route cross-module
  writes through the owning module's internal API. Declare dependencies in
  `requires`. See `shared/API.md` for the contract and `docs/MODULES.md` for
  cross-module references and lint exceptions.
- **Storage:** Use the async storage abstraction for data files rather than
  constructing filesystem paths. MongoDB migration code remains from an
  abandoned effort; do not extend it without an explicit request. See
  `shared/API.md` and `docs/MODULES.md` for storage APIs.
- **Computation:** Keep the app a display layer: put significant aggregation,
  scoring, enrichment, and bulk cross-referencing in an external process that
  supplies pre-computed results.
- **Feature placement:** Add views to an existing module when the domain
  overlaps; create a module for a distinct domain. Deployment-specific platform
  extensions are separate from feature modules; see `docs/PLATFORM.md`.
- **Language:** Use JavaScript, with CommonJS on the server and ES modules on
  the frontend. Use Vue `<script setup>` for components.
- **API documentation:** Add or update `@openapi` JSDoc annotations for every
  new or modified Express route handler. `npm run validate:openapi` validates
  the spec and checks operation counts; it does not prove every handler is
  annotated.
- **Secrets:** Module server code declares secrets in `module.json` and reads
  them through `context.secrets` or `context.resolveSecret()`, not directly
  from `process.env`. Use shared client factories with those credentials. See
  the secrets guide in `docs/MODULES.md` for dynamic secrets and non-secret
  configuration.
- **Documentation:** Update documentation in the same PR as the behavior it
  describes: data formats and fixtures in `docs/DATA-FORMATS.md` and
  `fixtures/`; shared exports in `shared/API.md`; module system changes in
  `docs/MODULES.md`; Node version in `README.md` and `CONTRIBUTING.md`; npm
  scripts and Makefile commands in the README Commands section; testing stack
  and test command changes in README Tech Stack, `docs/MODULES.md` Testing, and
  `CONTRIBUTING.md` Testing.

## Working references

- **Modules:** Read `docs/MODULES.md` when changing modules, including manifests,
  exports, secrets, search, and tests. Modules that persist with
  `writeToStorage` need an export hook and `export.files` as described there.
- **Shared APIs:** Read `shared/API.md` when using or changing shared exports,
  storage, or cross-module access.
- **Platform extensions:** Read `docs/PLATFORM.md` when changing deployment
  customizations, contributions, views, or routes. `platform/` may be absent
  in core checkouts.
- **Data:** Read `docs/DATA-FORMATS.md` when changing stored formats or fixtures.
- **Deployment:** Read `docs/DEPLOYMENT.md` and `deploy/OPENSHIFT.md` when
  changing deployment or consumer integration.
- **Review and integration tests:** Read
  `.github/instructions/review.instructions.md` when reviewing or changing
  module views, components, routes, or server logic. It describes integration
  test triggers and exceptions. Add or update appropriate Playwright coverage
  for qualifying changes; existing integration test names and tags need not
  match the module slug.
- **Development and testing:** Use `CONTRIBUTING.md`, `package.json`, and
  `Makefile` for setup and commands. Run `npm run lint` and `npm test` before
  committing, plus the relevant validation and integration checks for the
  change. Container-based test targets install dependencies in the mounted
  workspace; inspect the Makefile before running them.
