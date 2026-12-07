# Project Governance, Roles & Continuity Policy

**Project:** TracerNest Logger (`tracernest-logger` / `tracernest/tracernest-logger`)  
**Repository:** https://github.com/ankit-kumar-khandelwal/tracernest-logger  
**License:** [Apache License, Version 2.0](LICENSE)  
**Contributor Certification:** [Developer Certificate of Origin (DCO) v1.1](DCO)

This document formally establishes the governance model, key project roles and responsibilities, access continuity plan, and bus-factor resilience practices for TracerNest Logger in alignment with OpenSSF Best Practices.

---

## 1. Governance Model (`[governance]`)

TracerNest Logger operates under a **Maintainer Consensus Governance Model** led by the project Maintainers. All governance processes are public, version-controlled in this repository, and conducted openly through GitHub Issues, Pull Requests, and Security Advisories.

### Decision-Making Process

1. **Routine Bug Fixes, Tests & Documentation Updates:**
   - Submitted via Pull Request targeting `main` with [DCO v1.1](DCO) commit sign-offs (`Signed-off-by`) verified by [`.github/workflows/dco.yml`](.github/workflows/dco.yml).
   - Must pass automated build, security, and integration test gates ([`.github/workflows/pr-integeration.yml`](.github/workflows/pr-integeration.yml)).
   - Approved and merged by any authorized Maintainer after code review.

2. **New Features, Configuration Options & Public API Changes:**
   - Proposed via a GitHub Issue or Pull Request describing motivation, backward compatibility, security impact, and adherence to the project's **zero runtime dependency policy** (`dependencies: {}` in `package.json`).
   - Reviewed by active Maintainers seeking **lazy consensus**: proposals are approved when at least one Maintainer approves and no active Maintainer raises a blocking architectural, security, or supply-chain objection within the review window.
   - Breaking changes (major `SemVer` bumps) require explicit consensus among all active Maintainers and documented migration steps in [`CHANGELOG.md`](CHANGELOG.md).

3. **Security Advisories & Urgent Patches:**
   - Handled privately per [`SECURITY.md`](SECURITY.md) via GitHub Private Security Advisories or `security@tracernest.online`.
   - Expedited fixes may be merged directly into release branches after review by at least one Security Responder / Maintainer and released via CI/CD OIDC Trusted Publishing ([`.github/workflows/publish.yml`](.github/workflows/publish.yml)).

4. **Governance Updates & Conflict Resolution:**
   - Changes to this governance document, licensing, or repository-wide policies require consensus among active Maintainers via a Pull Request.
   - In the event of an unresolved tie or deadlock after good-faith discussion, the **Project Founder & Lead Maintainer** holds final tie-breaking authority, exercised transparently in the public discussion thread (except for confidential security/Code of Conduct matters).

---

## 2. Key Roles & Responsibilities (`[roles_responsibilities]`)

| Role | Responsibilities & Tasks | Current Role Holder(s) |
| :--- | :--- | :--- |
| **Lead Maintainer & Project Founder** | Strategic roadmap, final architectural and governance tie-breaking authority, repository administration, domain stewardship (`tracernest.info`, `tracernest.online`), Cloudflare telemetry Worker & Backblaze B2 operations, npm package ownership, release approval, PR review/merging, and community stewardship. | **Ankit Khandelwal** ([@ankit-kumar-khandelwal](https://github.com/ankit-kumar-khandelwal)) — `ankit@tracernest.online` |
| **Co-Maintainer & Release / Security Reviewer** | Pull Request code reviews, security remediation & CodeQL/Scorecard alert triage, storage & framework integration maintenance, issue triage, regression test verification, and collaborative release validation (`v2.0.1+`). | **Vishal Maheshwari** ([@vishalnawal](https://github.com/vishalnawal)) |
| **Security Response Team** | Monitoring [`security@tracernest.online`](mailto:security@tracernest.online) and GitHub Private Security Advisories; meeting target SLAs in [`SECURITY.md`](SECURITY.md) (24–48h acknowledgment, 3-day triage, 7-day fix target); issuing CVEs/advisories and verifying post-patch release integrity (`npm publish --provenance`). | **Ankit Khandelwal** (`security@tracernest.online`), **Vishal Maheshwari** |
| **Release & Supply-Chain Stewards** | Maintaining OIDC cryptographic provenance pipelines ([`.github/workflows/publish.yml`](.github/workflows/publish.yml), [`.github/workflows/sync-github-packages.yml`](.github/workflows/sync-github-packages.yml), [`.github/workflows/scorecard.yml`](.github/workflows/scorecard.yml)), reviewing `package.json` updates, and enforcing `dependencies: {}`. | **Ankit Khandelwal**, **Vishal Maheshwari** |
| **Contributors** | Filing reproducible bug reports, proposing enhancements, submitting [DCO v1.1](DCO)-signed commits with tests and documentation updates, and upholding the [Code of Conduct](CODE_OF_CONDUCT.md). | Public contributors listed in Git history & GitHub Contributors |

### Onboarding & Offboarding Maintainers

- **Advancement:** Contributors who consistently deliver high-quality, secure, [DCO](DCO)-compliant changes and demonstrate familiarity with TracerNest's zero-dependency architecture may be invited by existing Maintainers to become Co-Maintainers or Code Owners (documented by updating this file and [`.github/CODEOWNERS`](.github/CODEOWNERS)).
- **Stepping Down / Inactivity:** Any Maintainer may step down voluntarily at any time into Emeritus status via PR or email to `ankit@tracernest.online`. After 6 months of unannounced inactivity, a Maintainer's privileged repository/environment access may be moved to Emeritus status to preserve least-privilege hygiene, provided bus factor `>= 2` is maintained first.

---

## 3. Access Continuity Plan (`[access_continuity]`)

To ensure TracerNest Logger can continue operating with **minimal interruption**—and remains able to **create/close issues, review and accept changes, and publish software releases within 7 days** if any single individual dies, becomes incapacitated, or becomes unavailable or unwilling to continue supporting the project—the project maintains both automated CI continuity and an offline succession protocol:

### 3.1 Automated CI/CD Release Continuity (No Single-Developer Laptop Keys)
- Production releases to **npm** (`tracernest-logger`) and **GitHub Packages / Releases** (`@ankit-kumar-khandelwal/tracernest-logger`) run via **GitHub Actions OIDC Trusted Publishing** ([`.github/workflows/publish.yml`](.github/workflows/publish.yml) and [`.github/workflows/sync-github-packages.yml`](.github/workflows/sync-github-packages.yml)) without depending on long-lived personal npm tokens stored on any single maintainer's local machine.
- Any active Co-Maintainer / authorized environment reviewer with merge & release-environment approval rights can bump `package.json`, merge to `main`, and publish a signed, provenance-verified npm and GitHub release in under an hour.

### 3.2 Multi-Steward Access & 7-Day Recovery Window
- **GitHub Repository & Issues:** At least two active maintainers/collaborators (lead maintainer `@ankit-kumar-khandelwal` and co-maintainer `@vishalnawal`) maintain repository collaboration access and shared familiarity with the codebase so issue triage, PR review, branch protection adjustments, and code merges continue within **<= 7 days** if one maintainer becomes unavailable.
- **Registry, Domains & Infrastructure Lockbox (Succession Directive):**
  - Critical operational credentials, legal transfer rights, and recovery materials that are too sensitive for source control—including DNS registrar control (`tracernest.info`, `tracernest.online`), Cloudflare account / Telemetry Worker (`telemetry.tracernest.online`), Backblaze B2 telemetry bucket credentials, npm package admin access, and GitHub emergency 2FA recovery codes—are governed by an offline encrypted credential lockbox and succession instructions maintained by the Lead Maintainer (`Ankit Khandelwal`) for handoff to a designated trusted successor / Co-Maintainer upon confirmed incapacity or loss of support.
  - Because TracerNest telemetry (`cloudflare-telemetry/`) is strictly **optional and non-blocking** (all self-hosted applications continue functioning identically offline if `telemetry.tracernest.online` is unreachable), any temporary telemetry collector outage has zero impact on downstream production users while infrastructure stewardship is transferred within the 7-day continuity window.

---

## 4. Bus Factor Resilience (`[bus_factor]`)

TracerNest Logger actively targets and maintains a **bus factor of 2 or greater** through both personnel redundancy and architectural transparency:

1. **Multiple Active Committers & Maintainers (`>= 2`):**
   - Commit history, security remediations, storage engines, and release automation reflect shared stewardship between **@ankit-kumar-khandelwal** and **@vishalnawal** (see Git commit log, `v2.0.1+` release provenance history in [`CHANGELOG.md`](CHANGELOG.md), and [GitHub Contributors](https://github.com/ankit-kumar-khandelwal/tracernest-logger/graphs/contributors)).
   - The project's policy is that administrative continuity on GitHub, npm package maintainer access, and `NPM_PACKAGE_PUBLISH` deployment approvals must never rely solely on one unbacked individual.
2. **Elimination of Undocumented Knowledge:**
   - Every core subsystem—encryption, RBAC, PostgreSQL/TimescaleDB wire protocol, Laravel bridge, release automation, and the Cloudflare Worker + Backblaze B2 telemetry collector—is documented in [`docs/`](docs/), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`cloudflare-telemetry/README.md`](cloudflare-telemetry/README.md), and tested via self-contained automated suites (`npm test`).
3. **Periodic Continuity Review:**
   - At every major/minor release (or every 6 months), active Maintainers audit repository collaborators, [`.github/CODEOWNERS`](.github/CODEOWNERS), npm maintainers (`npm owner ls tracernest-logger`), and offline lockbox currency to confirm the project retains a bus factor of at least 2.

---

## Contact & Escalation

- **Project Governance & General Inquiries:** `info@tracernest.online`
- **Lead Maintainer:** `ankit@tracernest.online`
- **Technical Support:** `support@tracernest.online`
- **Security Disclosures:** `security@tracernest.online`
