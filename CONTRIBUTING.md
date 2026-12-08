# Contributing to TracerNest Logger

Thank you for your interest in contributing to **TracerNest Logger**! Open-source contributions from the community help make TracerNest faster, more secure, and more reliable for everyone.

By contributing to this repository, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md) and our project [Governance & Continuity Policy](GOVERNANCE.md).

---

## Non-Negotiable Core Principle: Zero Runtime Dependencies

`tracernest-logger` has an absolute constraint: **`dependencies: {}`**.

- **No external runtime dependencies** may be added to `package.json`.
- All features must rely exclusively on native Node.js built-in modules (`node:crypto`, `node:fs`, `node:http`, `node:path`, `node:sqlite`, `node:events`, `node:os`, `node:stream`, etc.).
- Dev dependencies (such as `@types/*`, `typescript`, and `express` for tests) are permitted for compilation and testing only.
- Pull requests introducing third-party runtime dependencies will not be accepted.

---

## Development Setup

### Prerequisites

- **Node.js**: Version `22.5.0` or higher (Node 22 LTS or Node 24 recommended for native `node:sqlite`).
- **npm**: Version `9.0.0` or higher.
- **Git**

### Clone & Install

1. Fork the repository on GitHub and clone your fork locally:
   ```bash
   git clone https://github.com/<your-username>/tracernest-logger.git
   cd tracernest-logger
   ```

2. Install dev dependencies:
   ```bash
   npm install
   ```

3. Build the TypeScript source:
   ```bash
   npm run build
   ```

4. Run the test suite:
   ```bash
   npm test
   ```

---

## Available Scripts

| Script | Purpose |
| :----- | :------ |
| `npm run build` | Compiles TypeScript source from `src/` to `dist/`. |
| `npm run watch` | Runs `tsc -w` to automatically compile changes on file save. |
| `npm test` | Runs the automated test suite via native `node --test`. |
| `npm run prepublishOnly` | Full build and test verification pipeline executed prior to publishing. |
| `npm run demo` | Compiles and starts the interactive demo application (`dist/demo.js`). |

---

## Development Workflow & Coding Standards

### 1. Branching
- Create a feature or bugfix branch branching off `main`:
  ```bash
  git checkout -b fix/issue-description
  # or
  git checkout -b feat/new-feature
  ```

### 2. Code Quality & Security Guidelines
- **Type Safety:** Always enable strict TypeScript typing (`strict: true`). Avoid using `any` unless interacting with dynamic framework payloads.
- **Stream Safety:** When consuming incoming HTTP streams, always enforce size bounds, error listeners, and proper listener cleanup to avoid memory leaks.
- **Sensitive Data Handling:** Never log raw passwords, authorization tokens, or encryption keys. Route payloads through `Sanitizer.redactSensitive()`.
- **Resource Cleanup:** Background timers, rate limiter cleanup intervals, and file watchers must implement `.unref()` and a `.destroy()` lifecycle method to allow Node processes to exit gracefully.

### 3. Writing Tests
Every feature addition or bug fix **must** be accompanied by automated tests:
- **Unit tests:** Placed in `src/tests/logvault.test.ts` for standalone modules (sanitizer, crypto, rate limiter, TTL, ring buffer).
- **Integration tests:** Placed in `src/tests/integration.test.ts` for end-to-end HTTP request interception, authentication, RBAC, and storage tests.
- Run tests locally with `npm test` before pushing.

---

## Developer Certificate of Origin (DCO)

By contributing to TracerNest Logger, you certify that you agree to the terms of the **[Developer Certificate of Origin (DCO) v1.1](DCO)** ([developercertificate.org](https://developercertificate.org/)).

Every commit in a pull request **must** include a `Signed-off-by` line using your real name and email address:

```text
Signed-off-by: Your Name <your.email@example.com>
```

Git can append this automatically when committing using the `-s` / `--signoff` flag:

```bash
git commit -s -m "feat: describe your change"
```

If you already committed changes without signing off, you can retroactively add the DCO trailer before pushing:

```bash
# Enable local DCO & squash-safe merge configuration once per clone:
git config core.hooksPath .githooks
git config pull.rebase false
git config rerere.enabled true
git config rerere.autoupdate true
git config merge.squash-safe.name "Squash-merge safe 3-way merge driver"
git config merge.squash-safe.driver "node scripts/git-merge-driver.js %O %A %B %P"
git config alias.sync "!node scripts/git-sync-main.js"

# Standard conflict-free developer workflow (fast-forward push, zero rebase rewrites):
git add .
git commit -s -m "feat: describe your change"
git pull origin main
git pull origin developer
git push origin developer

# Single most recent commit:
git commit --amend --no-edit -s

# Multiple commits in your branch (replace N with commit count):
git rebase --signoff HEAD~N
```

Pull requests and pushes are automatically verified against [`.github/workflows/dco.yml`](.github/workflows/dco.yml). Older commits recorded prior to `2026-12-07T14:58:00Z` (`1796655480`) are grandfathered even if unsigned; every new commit from that point forward strictly requires a `Signed-off-by` trailer.

---

## Submitting a Pull Request (PR)

1. **Keep PRs Focused:** Submit one PR per logical bug fix or feature. Avoid bundling unrelated refactorings or cosmetic changes into a single PR.
2. **Sign Off Your Commits (DCO):** Ensure every commit includes a valid `Signed-off-by` line (`git commit -s`).
3. **Verify Pre-Publish Checks:** Ensure the full pipeline passes:
   ```bash
   npm run prepublishOnly
   ```
4. **Commit Messages:** Write clear, concise commit messages following standard conventions:
   - `fix: prevent memory leak in request body streaming`
   - `feat: add custom regex exclusion rule support`
   - `docs: update trusted proxy configuration examples`
5. **Open Pull Request:** Push your branch to GitHub and open a PR against `main`. Provide a descriptive summary of your changes, referencing any relevant issue numbers.

---

## Coding Standards & Style Guidelines

TracerNest-Logger maintains consistent coding standards to ensure source code readability, maintainability, reliability, and security.

### Language-Specific Style Guides

The project adopts the following coding style guides as baseline standards:

| Language | Coding Style Guide |
| --- | --- |
| TypeScript | [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html) |
| JavaScript | [Google JavaScript Style Guide](https://google.github.io/styleguide/jsguide.html) |

Repository-specific formatting, linting, and architectural conventions take precedence where they differ from the referenced style guides.

### General Coding Standards

All contributions must generally comply with the following requirements:

- Use meaningful and descriptive variable, function, and class names.
- Use camelCase for variables and functions, PascalCase for classes and types, and UPPER_SNAKE_CASE for appropriate constants.
- Prefer `const` over `let` where reassignment is unnecessary.
- Avoid unnecessary use of the TypeScript `any` type.
- Prefer explicit typing for public APIs and security-sensitive interfaces.
- Maintain consistent formatting, indentation, and import organization.
- Write modular, reusable, and maintainable code.
- Avoid unnecessary dependencies and duplicated functionality.
- Implement appropriate error handling and input validation.
- Document public APIs and complex implementation logic.
- Include applicable tests for new functionality and bug fixes.
- Avoid unrelated formatting changes in existing source files.

### Secure Coding Requirements

Contributors must also follow the project's security requirements, including:

- Never hardcode credentials, secrets, or encryption keys.
- Validate and sanitize untrusted inputs.
- Use parameterized database queries.
- Avoid exposing sensitive information through logs or error messages.
- Maintain authentication and authorization controls.
- Use established cryptographic implementations.
- Avoid introducing known vulnerable or malicious dependencies.

### Compliance and Code Review

All contributors and maintainers are expected to generally comply with the applicable coding style guides and repository-specific standards.

Compliance is evaluated through pull request reviews, TypeScript compilation, applicable linting and formatting checks, automated tests, and security analysis.

Maintainers may request changes to contributions that do not meet the project's coding standards before approving them for merging.

Reasonable deviations may be accepted when technically justified and approved during code review.

## Community & Questions

If you have questions, encounter a bug, or want to propose a new feature, feel free to open a [GitHub Issue](https://github.com/ankit-kumar-khandelwal/tracernest-logger/issues), email our support team at `support@tracernest.online`, send general inquiries to `info@tracernest.online`, or contact the maintainer at `ankit@tracernest.online`.

