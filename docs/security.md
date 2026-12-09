# Security & Privacy Architecture

Because TracerNest operates directly inside the host Node.js application and records request payloads, headers, and logs, **security is a first-class architectural requirement**.

---

## 1. Authentication & Session Security

- **Password Hashing:** Passwords are never stored in plaintext. They are hashed using Node.js native `crypto.scrypt` with a unique 16-byte cryptographically secure salt, producing a 64-byte derived key.
- **Timing-Safe Verification (SEC-01):** Password hash comparisons use `crypto.timingSafeEqual` to eliminate side-channel timing attack vectors.
- **Server-Side Sessions & `HttpOnly` Cookie Storage:** Authenticated sessions issue HMAC-SHA256 signed tokens carrying unique `sid`/`jti` claims backed by `<prefix>sessions` rows across SQLite, MySQL, and PostgreSQL. The embedded dashboard stores zero session tokens in `sessionStorage` and relies on `HttpOnly; SameSite=Lax` cookies (`; Secure` over HTTPS).
- **Explicit Logout, Idle & Absolute Timeouts:** Calling `POST /api/auth/logout` revokes the server-side session record immediately (`401` on replay). Sessions enforce both a sliding idle timeout (`sessionIdleTimeoutSeconds`, default `1800`s) and an absolute lifetime (`sessionDurationSeconds`, default `86400`s).
- **Instant Revocation on Password Change, Role Change, or Account Deactivation (SEC-02):** Changing passwords, deactivating an account (`POST /api/users/:id/deactivate`), deleting a user, or changing a user's role increments `token_version` and revokes all active server sessions and SSE tickets immediately.
- **HTTP Error Hygiene:** All API catch paths return safe generic errors (`ClientValidationError` static messages only), suppressing stack traces, SQL syntax details, and server file paths.

---

## 2. Role-Based Access Control (RBAC)

TracerNest provides four built-in privilege tiers enforced by [`RBACManager`](../src/security/rbac.ts):

| Role | Default Permissions | Typical Audience |
| :--- | :--- | :--- |
| `admin` | `logs:read`, `logs:stream`, `logs:clear`, `logs:export`, `users:manage`, `alerts:manage`, `ttl:manage`, `audit:read`, `system:manage` | Principal Engineers, DevOps Leads, Platform Admins |
| `operator` | `logs:read`, `logs:stream`, `logs:export`, `ttl:manage` | Backend Developers, SREs, Support Engineers |
| `auditor` | `logs:read`, `logs:export`, `audit:read` | Security & Compliance Auditors |
| `viewer` | `logs:read`, `logs:stream` | Read-only Observers, QA Engineers |

Operators can customize or extend default permissions by passing `rolePermissions` (`customRolePermissions`) in the configuration.

---

## 3. Reverse Proxy & Rate Limiting Hardening (SEC-10)

Exposing a login endpoint without defense against proxy header spoofing allows attackers to evade IP-based rate limiting by rotating fake `X-Forwarded-For` addresses.

### Direct Socket Peer Address by Default
When `trustProxy: false` (the default), TracerNest strictly extracts the client IP from the actual TCP socket connection (`req.socket.remoteAddress`). Headers like `X-Forwarded-For` or `CF-Connecting-IP` sent by attackers are completely ignored.

### Trusted-End Reverse Proxy Traversal
When `trustProxy` is configured (with specific IPs, CIDR blocks, or a predicate function), TracerNest parses `X-Forwarded-For` backwards from right to left (from the trusted proxy boundary toward the client). The first untrusted IP address encountered is resolved as the verified client IP, completely defusing attacker-injected header prefixes.

### Dual-Keyed Login Throttling
Login attempts on `/api/auth/login` consume rate-limit tokens from two independent buckets:
1. `login:ip:<clientIp>`: Throttles credential stuffing originating from a single IP.
2. `login:user:<normalizedUsername>`: Throttles distributed brute-force attacks against a single user account across multiple IPs.

### Memory-Bounded Rate Limiter Table
The rate limiter table enforces a hard capacity limit (`maxEntries: 10000`). If an attacker floods the system with unique synthetic IP keys to exhaust memory, expired entries are purged first. If the table remains at capacity under `'evict-lru'` (default), least-recently-used non-blocked entries are evicted before any actively blocked keys, preventing synthetic floods from displacing throttled IPs/accounts; under `'reject-new'`, unseen keys are rejected fail-closed while active entries remain protected.

---

## 4. Request Body Stream Bounding (SEC-09)

Attackers targeting monitoring endpoints can attempt to send unbounded chunked streams to cause out-of-memory crashes.

TracerNest defends against this at the network socket layer:
1. **Upfront Content-Length Enforcement:** If `content-length` exceeds the configured threshold (1 MiB default for API routes, 512 KB for log interception), the request is rejected immediately.
2. **Byte Counting on Streams:** Tracks cumulative byte counts across stream chunks (`Buffer.byteLength`).
3. **Listener Detachment:** The instant the threshold is breached, all `data`, `end`, and `error` listeners are detached immediately.
4. **Memory Nullification:** Accumulator buffers are nullified (`body = ''`) to allow immediate garbage collection.
5. **Stream Drainage:** Invokes `req.resume()` to drain remaining incoming network bytes without stalling the socket, and returns HTTP `413 Payload Too Large`.

---

## 5. Storage Security & Encryption

- **Encrypted SQL Mirrors:** When running SQLite, TracerNest maintains an auto-synchronized `.sql` file encrypted with AES-256-GCM.
- **User-Defined Master Keys (SEC-08):** Teams can supply their own master encryption key via constructor options (`masterKey` / `secret`). The key is never written to the encrypted database tables.
- **CLI Recovery Utility:** If an administrator forgets their credentials, the embedded CLI tool (`npx tracernest-reset-admin`) allows resetting the root password directly from the host terminal.

---

## 6. End-to-End HTTP Request & Response Payload Encryption (AES-256-GCM)

In environments handling healthcare, financial, or confidential user data, retaining raw HTTP payloads in plaintext poses significant risk in core dumps, unauthenticated memory reads, or file audits.

TracerNest provides automated, hardware-accelerated **AES-256-GCM symmetric payload encryption**:

- **Hardware Acceleration:** Uses Node.js native `crypto.createCipheriv` and `crypto.createDecipheriv` with AES-256-GCM, utilizing CPU AES-NI instructions with near-zero latency impact (< 0.1ms overhead).
- **Initialization Parameter Integration:** Providing an `encryptionKey` (or reusing `masterKey` / `secret`) automatically activates payload encryption for all intercepted HTTP requests and responses.
- **Protected Telemetry Lifecycle:** Captured request and response bodies are immediately transformed into secure ciphertext envelopes (`{ __encrypted: true, algorithm: 'aes-256-gcm', ciphertext, iv, authTag, salt }`). Raw plaintext bodies are never stored in the circular ring buffer, never written to disk unencrypted, and never broadcast in plain text over Server-Sent Events (SSE).
- **On-Demand Operator Decryption:** Authorized operators viewing the dashboard (`logs:read` permission) can inspect request metadata normally and click **[🔓 Decrypt]** on individual cards or modals to decrypt payloads on-demand via `POST /api/logs/decrypt` or request decrypted logs via `?decrypt=true`.
- **Authenticated Integrity & Tamper Detection:** AES-256-GCM generates a 128-bit authentication tag for every payload. Any tampering or corrupted ciphertext is rejected immediately with HTTP 400.

---


## 7. Project Secrets & Credentials Management (OSPS-BR-07.02)

TracerNest follows a least-privilege credential management policy to protect its source repositories, CI/CD pipelines, package publishing infrastructure, telemetry services, and associated project resources.

### 7.1. Secure Credential Storage

- Secrets, API keys, access tokens, private keys, and passwords must never be committed to source control or included in public documentation, build artifacts, or application logs.
- CI/CD secrets must be stored using GitHub Actions Secrets or an approved secrets management service.
- Cloud infrastructure and telemetry credentials must be stored using the respective infrastructure provider's secure secret management mechanisms.
- Local development credentials must be excluded from version control.
- Short-lived credentials and OpenID Connect (OIDC) authentication are preferred over persistent access tokens wherever supported.

### 7.2. Credential Access Control

- Access to project credentials must follow the principle of least privilege.
- Only authorized maintainers and explicitly authorized automated workflows may access sensitive project resources.
- Credentials must be scoped to their intended service, environment, and operational purpose.
- Maintainer accounts with access to sensitive project resources must use multi-factor authentication (MFA).
- Credential access must be reviewed periodically and whenever maintainer responsibilities change.

### 7.3. Credential Rotation & Revocation

- Long-lived credentials must be reviewed at least every 90 days and rotated according to their expiration, provider requirements, and associated security risks.
- Compromised, exposed, or potentially compromised credentials must be revoked and replaced immediately.
- Credentials must be revoked when they are no longer required or when an authorized maintainer loses access.
- Credential rotation must include updating dependent services, validating functionality, and revoking superseded credentials.
- Persistent credentials should be replaced with short-lived authentication mechanisms wherever technically feasible.

### 7.4. CI/CD & Package Publishing Security

- GitHub Actions workflows must receive only the permissions and credentials necessary for their respective activities.
- Sensitive credentials must not be exposed to untrusted pull requests or unauthorized workflow executions.
- npm package publishing should use trusted publishing with OIDC and build provenance wherever supported.
- Publishing credentials must not be embedded in source code, workflow definitions, or distributed packages.
- Workflow logs and build artifacts must not expose sensitive credential values.

### 7.5. Infrastructure & Service Credential Management

Credentials associated with official TracerNest infrastructure, including domain management, telemetry collection, object storage, email services, and external integrations, must:

- Be stored using approved secure storage mechanisms.
- Have service-specific permissions and access restrictions.
- Be separated between development and production environments where applicable.
- Be rotated or revoked following the credential lifecycle requirements defined in this policy.

### 7.6. Credential Exposure & Incident Response

If a credential is suspected or confirmed to have been exposed, project maintainers must:

1. Immediately revoke or disable the affected credential.
2. Investigate unauthorized access and potentially affected resources.
3. Generate and securely deploy replacement credentials.
4. Remove exposed credential material from accessible project resources where feasible.
5. Document the incident and implement measures to prevent recurrence.
6. Notify affected parties when appropriate.

Suspected credential exposures must be reported through the project's established security vulnerability reporting process.

### 7.7. Policy Scope & Maintenance

This policy applies to all official TracerNest repositories, CI/CD workflows, package registries, project-managed infrastructure, and associated services.

Project maintainers are responsible for reviewing and maintaining this policy as the project's infrastructure, security requirements, and operational practices evolve.

---
## 8. Release Integrity & Authenticity Verification (OSPS-DO-03.01)

TracerNest-Logger provides release verification instructions to help users confirm the integrity and authenticity of distributed packages and protect against unauthorized modifications and software supply chain attacks.

### 8.1. Official Distribution Channels

TracerNest-Logger is distributed through the following official channels:

- npm Registry: https://www.npmjs.com/package/tracernest-logger
- GitHub Releases: https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases
- Source Repository: https://github.com/ankit-kumar-khandelwal/tracernest-logger
- Official Website: https://tracernest.info/

Users should obtain packages and source code exclusively through trusted distribution channels.

### 8.2. Verify npm Registry Signatures and Provenance

TracerNest-Logger uses npm publishing with build provenance to establish a verifiable relationship between the published package, its source repository, and its build environment.

Install the package in a temporary verification project:

```bash
mkdir tracernest-verification
cd tracernest-verification
npm init -y
npm install tracernest-logger --ignore-scripts
```

Verify registry signatures and available provenance attestations:

```bash
npm audit signatures
```

The verification command validates supported registry signatures and available provenance attestations for installed dependencies.

Users should investigate any signature or attestation verification failures before using the package in production.

### 8.3. Verify Package Integrity

Retrieve the published package integrity metadata:

```bash
npm view tracernest-logger@latest dist.integrity
```

Retrieve the package distribution metadata:

```bash
npm view tracernest-logger@latest dist --json
```

Download the package without installing it:

```bash
npm pack tracernest-logger@latest --ignore-scripts
```

Calculate the downloaded package's SHA-512 integrity value:

```bash
node -e "const fs=require('node:fs');const crypto=require('node:crypto');console.log('sha512-'+crypto.createHash('sha512').update(fs.readFileSync(process.argv[1])).digest('base64'))" tracernest-logger-VERSION.tgz
```

Replace `VERSION` with the downloaded package version.

The calculated integrity value must match the corresponding `dist.integrity` value published by the npm registry for that exact version.

### 8.4. Verify Build Provenance

Users can inspect the package's provenance information through its npm package page.

Where provenance is available, verify that:

- The source repository matches the official TracerNest-Logger repository.
- The source commit corresponds to the expected release.
- The build originates from the project's authorized CI/CD workflow.
- The provenance attestation passes signature verification.

### 8.5. Verify GitHub Release Assets

Official GitHub release information is available at:

https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases

For independently distributed release assets, users must verify the associated cryptographic checksums and signatures or attestations provided with the release.

Users should not consider an independently distributed asset cryptographically verified unless its integrity and authenticity have been successfully established.

### 8.6. Verification Failure

If package integrity, registry signature, release signature, or provenance verification fails:

1. Do not install or execute the affected package or release asset.
2. Confirm that the package was obtained from an official distribution channel.
3. Verify the expected package version and release metadata.
4. Report suspected package tampering through the project's security reporting process.

Official npm verification documentation:

- https://docs.npmjs.com/cli/commands/npm-audit
- https://docs.npmjs.com/generating-provenance-statements

### 8.7. Release Author & Publisher Identity Verification (OSPS-DO-03.02)

TracerNest-Logger releases are published through authorized project release processes. Users can verify the expected identity of the release publisher through npm provenance attestations and the associated GitHub Actions workflow.

#### Expected Release Identity

- **GitHub repository:** `ankit-kumar-khandelwal/tracernest-logger`
- **npm package:** `tracernest-logger`
- **Authorized build platform:** GitHub Actions
- **Publishing authentication:** npm Trusted Publishing using OpenID Connect (OIDC)
- **Provenance verification:** npm registry signatures and Sigstore-backed provenance attestations

#### Verify the Release Publisher

1. Visit the official npm package page:

   https://www.npmjs.com/package/tracernest-logger

2. Select the package version being verified.

3. Inspect its published provenance information.

4. Confirm that the provenance identifies the official TracerNest-Logger source repository, the authorized GitHub Actions workflow, and the expected source commit.

5. Cross-reference the identified workflow with the official repository's workflow definitions:

   https://github.com/ankit-kumar-khandelwal/tracernest-logger/tree/main/.github/workflows

6. Verify the registry signatures and available provenance attestations using:

```bash
npm audit signatures
```

This command must be executed from a project where the relevant package version is installed.

Users should also inspect the published attestation metadata for the exact release version:

```bash
npm view tracernest-logger@latest dist.attestations --json
```

Replace `latest` with the exact version being verified.

A release must not be considered identity-verified if its provenance is missing, invalid, or identifies an unexpected repository, workflow, or build process.

For independently distributed GitHub release assets, users must verify the corresponding signature or attestation against the documented authorized release identity.

Any unexpected release identity or suspected unauthorized publication must be reported through the project's security reporting process.

---

## 9. Release Support & Maintenance Policy (OSPS-DO-04.01)

TracerNest-Logger follows Semantic Versioning (SemVer) and maintains a defined release support policy to ensure transparency regarding software maintenance, security updates, compatibility, and release lifecycles.

### 9.1. Supported Releases

| Release Category | Support Status | Support Duration |
| --- | --- | --- |
| Latest stable release | Fully supported | Until superseded by a newer stable release |
| Previous stable releases | Limited support for critical security vulnerabilities | 90 days after being superseded |
| Older unsupported releases | End of life (EOL) | No guaranteed support |
| Pre-release and experimental versions | Best-effort support | Until superseded, withdrawn, or promoted to stable |

### 9.2. Scope of Support

Fully supported releases are eligible for:

- Security vulnerability remediation.
- Bug fixes and stability improvements.
- Performance improvements.
- Compatibility fixes for supported runtime environments.
- Documentation corrections.
- Investigation of reproducible issues.
- Dependency security updates.

Limited-support releases are eligible for critical security fixes where technically feasible. Users may be required to upgrade to the latest stable release to receive remediation.

### 9.3. Release Lifecycle

Each stable release remains fully supported until a newer stable release becomes available.

Once superseded, the release enters a 90-day limited security support period. After this period, the release is considered end of life and no longer receives guaranteed maintenance or security updates.

Users are strongly encouraged to upgrade to the latest stable release to benefit from current security protections, bug fixes, and compatibility improvements.

### 9.4. Security Updates

Confirmed security vulnerabilities are prioritized according to their severity, exploitability, and potential impact.

Security fixes may be delivered through patch, minor, or major releases, depending on the technical requirements of the remediation.

Security advisories and affected version information are published through the project's established vulnerability disclosure process.

### 9.5. Release Information

Release versions, changes, security fixes, and compatibility information are communicated through the following official resources:

- GitHub Releases: https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases
- npm Registry: https://www.npmjs.com/package/tracernest-logger
- Official Documentation: https://tracernest.info/

### 9.6. Support Limitations

TracerNest-Logger is maintained as an open-source project. Support is provided on a best-effort basis without a guaranteed service-level agreement (SLA).

The project does not guarantee maintenance for unsupported runtime environments, modified third-party distributions, or end-of-life releases.

Project maintainers may revise this policy as the project, contributor community, and operational requirements evolve.

### 9.7. End-of-Life & Security Update Policy (OSPS-DO-05.01)

TracerNest-Logger maintains a defined end-of-life (EOL) policy to ensure users understand when software releases will no longer receive security updates.

- The latest stable release remains eligible for security updates until superseded by a newer stable release.
- Superseded stable releases remain eligible for limited critical security updates for 90 days following the publication of their successor.
- After the 90-day limited support period expires, the release is considered end of life and will no longer receive security patches, dependency security updates, bug fixes, or maintenance updates.
- Pre-release and experimental versions cease receiving security updates when superseded, withdrawn, or promoted to a stable release.
- Users running end-of-life versions must upgrade to a supported release to receive security remediation.

End-of-life releases may remain available through npm and GitHub for historical and compatibility purposes. Continued availability does not indicate active security support.

Release lifecycle information, security updates, and vulnerability disclosures are communicated through the project's official resources:

- GitHub Releases: https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases
- GitHub Security Advisories: https://github.com/ankit-kumar-khandelwal/tracernest-logger/security/advisories
- npm Registry: https://www.npmjs.com/package/tracernest-logger

Users are strongly encouraged to maintain the latest stable version of TracerNest-Logger.

## 10. Software Bill of Materials (SBOM) — OSPS-QA-02.02

TracerNest-Logger provides a Software Bill of Materials (SBOM) alongside compiled software release assets to improve dependency transparency, vulnerability management, and software supply chain security.

### 10.1. SBOM Generation

A machine-readable SBOM is generated and maintained in standard formats ([`sbom.spdx.json`](../sbom.spdx.json) in `SPDX-2.3` via npm CLI, or CycloneDX during release automation).

The SBOM identifies applicable software components, package identifiers (`pkg:npm/tracernest-logger@...`), declared license (`Apache-2.0`), and dependency relationships associated with the distributed release.

### 10.2. SBOM Distribution

Each applicable compiled software release must be accompanied by a corresponding version-specific SBOM.

The SBOM is distributed through the published npm package and alongside independently distributed compiled GitHub release assets, where applicable.

### 10.3. SBOM Maintenance

The SBOM must be regenerated for every applicable release to reflect the components included in that release.

Project maintainers are responsible for ensuring that SBOM information accurately represents the distributed software, including bundled third-party components.

### 10.4. SBOM Availability

Users can obtain release-specific SBOM information through the project's official distribution channels:

- npm Registry: https://www.npmjs.com/package/tracernest-logger
- GitHub Releases: https://github.com/ankit-kumar-khandelwal/tracernest-logger/releases

## 11. Software Composition Analysis & Remediation Policy (OSPS-VM-05.01)

TracerNest-Logger maintains a Software Composition Analysis (SCA) policy to identify, evaluate, and remediate security vulnerabilities, licensing risks, and software supply chain threats associated with direct and transitive dependencies.

### 11.1. Software Composition Analysis

Project dependencies are evaluated using applicable automated security and dependency analysis tools, including:

- Socket.dev
- npm audit
- GitHub dependency analysis and Dependabot, where configured

Dependency assessments must consider vulnerability severity, exploitability, dependency usage, licensing compatibility, and potential impact on distributed software.

### 11.2. Vulnerability Remediation Thresholds

| Severity | CVSS Score | Target Remediation Period | Required Action |
|---|---|---|---|
| Critical | 9.0–10.0 | Within 72 hours | Immediate investigation and prioritized remediation |
| High | 7.0–8.9 | Within 7 days | Prioritized remediation |
| Medium | 4.0–6.9 | Within 30 days | Scheduled remediation |
| Low | 0.1–3.9 | Within 90 days | Routine maintenance or documented risk acceptance |

Remediation periods begin upon confirmation that a vulnerability affects the project.

Actively exploited vulnerabilities must receive immediate attention regardless of their assigned severity.

New dependencies or dependency updates introducing unresolved critical or high-severity vulnerabilities affecting the project must not be approved without documented mitigation or an authorized security exception.

When an upstream fix is unavailable, maintainers must evaluate alternative dependencies, compensating security controls, temporary mitigations, or removal of the affected functionality.

### 11.3. License Remediation Thresholds

All direct and transitive dependencies included in distributed software must be evaluated for compatibility with the project's declared software license and distribution obligations.

| License Finding | Risk Level | Required Action |
|---|---|---|
| Confirmed incompatible license | Critical | Block affected release until resolved |
| Dependency without a valid or identifiable license | High | Block introduction until reviewed and resolved |
| Unfulfilled license or attribution obligations | High | Resolve before distributing the affected release |
| Restrictive or copyleft license requiring additional obligations | Review required | Evaluate compatibility and obtain maintainer approval before adoption |
| Ambiguous or conflicting license metadata | Medium | Investigate and resolve before distribution |
| Compatible license with fulfilled obligations | Acceptable | No remediation required |

License-related findings must be resolved through dependency replacement, removal, clarification, fulfillment of applicable license obligations, or documented compatibility assessment.

### 11.4. Software Supply Chain Findings

Dependencies identified as malicious, compromised, or containing confirmed harmful behavior must be immediately investigated.

Confirmed malicious dependencies must be removed, replaced, or effectively isolated before an affected release is distributed.

Other supply chain findings, including suspicious installation scripts, unexpected network activity, and excessive permissions, must be evaluated according to their actual security impact.

### 11.5. Vulnerability Exceptions and VEX

Vulnerabilities determined not to affect TracerNest-Logger must be documented in the project's VEX document with appropriate technical justification.

Security exceptions must include:

- Finding identifier and affected component.
- Risk and exploitability assessment.
- Justification for the exception.
- Applicable compensating controls.
- Approving maintainer.
- Expiration date and reassessment requirements.

Security exceptions must not be used to waive legally binding license obligations.

### 11.6. Release Security Requirements

Before publishing a stable release, project maintainers must review applicable SCA findings.

Releases must not introduce unresolved critical or high-severity exploitable vulnerabilities, confirmed malicious dependencies, or incompatible licensing conditions without appropriate resolution. Any permitted security exception must be documented and approved before release.

### 11.7. Continuous Monitoring

Dependency security and licensing findings must be reviewed during:

- Pull requests introducing or modifying dependencies.
- Automated dependency security scans.
- Stable release preparation.
- Newly disclosed vulnerability assessments.
- Significant changes to dependency licensing.

Project maintainers are responsible for enforcing remediation thresholds, reviewing exceptions, and maintaining the security and licensing integrity of distributed software.

### 11.8. Related Documentation

- Vulnerability Exploitability eXchange (VEX): [`vex.json`](../vex.json)
- Software Bill of Materials (SBOM): [`sbom.spdx.json`](../sbom.spdx.json)
- Threat Modeling (STRIDE): [`THREAT_MODEL.md`](../THREAT_MODEL.md)
- Root Security Policy: [`SECURITY.md`](../SECURITY.md)
- ClusterFuzzLite Continuous Fuzzing: [`.clusterfuzzlite/README.md`](../.clusterfuzzlite/README.md)
- Security Advisories: https://github.com/ankit-kumar-khandelwal/tracernest-logger/security/advisories
- CI/CD Workflows: https://github.com/ankit-kumar-khandelwal/tracernest-logger/tree/main/.github/workflows

### 11.9. Pre-Release SCA Violation Remediation Policy (OSPS-VM-05.02)

TracerNest-Logger requires all applicable Software Composition Analysis (SCA) findings to be reviewed and addressed before publishing any software release.

#### Pre-Release Assessment

Before publishing a release, project maintainers must:

- Perform SCA against the dependencies associated with the release.
- Review direct, transitive, and bundled dependency findings.
- Evaluate newly introduced and previously unresolved vulnerabilities.
- Review dependency license compatibility and distribution obligations.
- Assess findings against the remediation thresholds defined in Section 11.2 and Section 11.3.
- Document the resolution or approved disposition of identified violations.

#### Release-Blocking Conditions

A release must be blocked when any of the following conditions exist:

- Unresolved critical or high-severity exploitable vulnerabilities without an approved security exception.
- Confirmed malicious or compromised dependencies.
- Incompatible dependency licenses.
- Unfulfilled mandatory license or attribution obligations.
- Unreviewed SCA findings that exceed the project's remediation thresholds.
- Expired security exceptions associated with unresolved violations.

#### Violation Resolution

SCA violations must be addressed through one or more of the following actions before release:

- Upgrade the affected dependency to a secure version.
- Replace or remove the affected dependency before publishing the release.
- Apply documented compensating security controls or temporary mitigations, and record non-exploitability assessments in [`vex.json`](../vex.json).

### 11.10. Automated Dependency Security Enforcement (OSPS-VM-05.03)

TracerNest-Logger enforces automated Software Composition Analysis (SCA) to prevent malicious dependencies and known exploitable vulnerabilities from being introduced into the project's codebase.

#### Automated Security Evaluation

All proposed code changes must undergo automated dependency security analysis before merging into the primary branch.

The automated assessment must evaluate applicable direct and transitive dependencies for:

- Known security vulnerabilities.
- Malicious or compromised packages.
- Dependency supply chain attacks.
- Suspicious package behavior.
- Unauthorized dependency modifications.
- Violations of the project's documented vulnerability remediation thresholds.

#### Mandatory Enforcement

Dependency security checks must be configured as required status checks within the project's branch protection rulesets.

Changes violating the documented dependency security policy must be blocked from merging until the violations are resolved.

Failed, missing, or incomplete required security checks must prevent merge authorization.

Contributors and maintainers must not bypass mandatory dependency security checks.

#### Non-Exploitability and Suppression

A vulnerability finding may be suppressed only after a documented technical assessment establishes that the vulnerability does not affect TracerNest-Logger.

Each suppression must include:

- Vulnerability identifier.
- Affected dependency and version.
- Technical justification for non-exploitability.
- Applicable product versions.
- Supporting assessment evidence.
- Approving maintainer.
- Reassessment conditions.

Non-exploitability assessments must be recorded in [`vex.json`](../vex.json) and reflected in the applicable SCA tool's suppression configuration.

Confirmed malicious dependencies must not be suppressed merely through risk acceptance or maintainer approval.

#### Continuous Enforcement

Automated dependency security evaluation must apply to all proposed code changes, including changes that do not directly modify dependency manifests.

Project maintainers must periodically review security scanning configurations, enforcement thresholds, and existing suppressions to ensure their continued effectiveness.

#### Security Tooling

TracerNest-Logger enforces `dependencies: {}` and uses Socket.dev, CodeQL, OpenSSF Scorecard, and dependency-free ClusterFuzzLite continuous fuzzing integrated with GitHub repository rulesets to support continuous software supply chain security enforcement.

---

## 12. Security Researcher Recognition & Attribution

TracerNest-Logger recognizes and appreciates security researchers, contributors, and community members who responsibly report security vulnerabilities.

The project commits to:

- Crediting all vulnerability reporters whose reports result in confirmed vulnerability remediation.
- Providing attribution through published security advisories, release notes, or other appropriate public security documentation.
- Respecting requests for anonymity or alternative attribution.
- Obtaining reporter consent before disclosing personal information.
- Providing appropriate recognition when multiple reporters independently identify the same vulnerability.

Reporter attribution must be included when the corresponding vulnerability resolution is publicly disclosed, unless the reporter requests anonymity.

Published security advisories are available at:

https://github.com/ankit-kumar-khandelwal/tracernest-logger/security/advisories

---

## 13. Production Security Checklist

Before deploying TracerNest to a production environment, complete this checklist:

- [ ] **Configure a Master Encryption Key:** Set `masterKey` to a random 32+ character passphrase stored securely in your secret manager (e.g., AWS Secrets Manager, Vault).
- [ ] **Configure `trustProxy` Correctly:** If running behind Nginx, Cloudflare, or an AWS ALB, supply your proxy CIDR or IP range to `trustProxy`. If connecting directly, leave it `false`.
- [ ] **Change the Default Base Path:** Consider changing `path` from `/tracernest` to an internal or obfuscated path (e.g., `/ops-telemetry-portal`).
- [ ] **Restrict Network Access:** Use reverse proxy rules or firewall policies to restrict access to the dashboard path to internal VPN or corporate IP ranges where possible.
- [ ] **Audit Sensitive Route Exclusions:** Exclude authentication routes (`/api/auth/login`, `/api/auth/reset-password`) or payment gateway webhooks from request body capture using `excludeRoutes`.
- [ ] **Enable TLS / HTTPS:** Always terminate HTTPS at your load balancer or reverse proxy so dashboard sessions are encrypted in transit.

