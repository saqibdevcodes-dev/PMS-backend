# Security review — 12 December 2026

The security branch removes confirmed remote-code execution payloads and automatic execution hooks identified in the repository snapshot. The main branch remains affected until the reviewed changes are merged.

## Dependency status

2 flagged packages remain: ExcelJS and its vulnerable unzipper dependency. npm suggests an obsolete ExcelJS downgrade; that is not adopted. A tested archive-reader override or library migration is required.

The update candidate was resolved on an isolated Node.js 24 GitHub runner without installing packages or executing lifecycle scripts. Registry URLs and manifest changes were reviewed. An audit report is a list of affected dependency packages, not proof of exploitability and not a malware scanner.

Use npm and the checked-in package-lock.json. Where duplicate package-manager lockfiles existed, they have been removed to prevent installs from restoring an old dependency graph. Validate the application on its production Node.js runtime before deployment; new dependency releases may require newer Node.js versions.

## Recurrence and local work

PMS-frontend's merge commit 34361e513ae4c6c7f819276fe3b156e7ff300404 restored deleted execution payloads on 6 December 2026. Never merge an older infected working copy wholesale into cleaned history.

A targeted read-only check of local project copies and selected previously affected editor/npm startup files found no known incident markers. This does not establish complete Windows trust. A prior local cleanup record reported editor and npm infections and browser-key stealing scripts. Investigate persistence and revoke compromised credentials from a clean device.

The local PMS working copies contain uncommitted application work. They were not modified, reset, staged, stashed, or pulled during this review. Reconcile that work explicitly before bringing in the security branch. Merging main in the PMS repositories can deploy production.

## Required follow-up

- Rotate repository/cloud tokens, SSH keys and service credentials that were accessible to the affected machine; revoke active account sessions where needed.
- Rotate exposed SMTP/database credentials and hardcoded JWT signing secrets in the public legacy backend. Source deletion does not revoke credentials or remove history.
- Check deployed hosts and rebuild releases from reviewed source. GitHub cleanup does not stop previously started processes.
- Require the static-security and dependency-audit checks through branch protection, and review Dependabot pull requests. This connection cannot configure repository administration or read Dependabot alert state.
- Complete a current antivirus/offline scan and verify browser extensions, editor extensions, startup entries and scheduled tasks. This review does not certify that the machine is clean.

## Validation limits

The default-branch text snapshot was scanned for known incident indicators; identified appended payloads were removed while preserving legitimate source. A CI static guard additionally found and prompted removal of the injected generated Prisma client entry in Assessly backend. Static checks do not cover unknown malware variants, binary payloads or all dependency contents.

PMS frontend's existing CI passed on the cleanup branch before dependency lock updates. PMS backend's existing CI reached type and lint validation but failed formatting checks; complete application tests were not established for every project. Inspect the latest CI results on this branch.
