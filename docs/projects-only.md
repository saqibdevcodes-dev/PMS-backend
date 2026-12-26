# Project-only operation

The application now uses projects directly. Settings edits the selected project's details, contact address/phone/email, logo and payment/clearance rules. Project access remains controlled by existing permissions and UserProjectAccess assignments. Removing company membership does not grant access to another project.

Migration `202612050001_projects_only` adds Project.address, Project.phone and Project.email, preserves inherited contacts and fills only missing project logos, converts existing image purpose values to PROJECT_LOGO, then removes the former company tables/type and Project.companyId. Historical migrations remain unchanged. Existing project logos take precedence; existing location, business/financial/audit records, users, assignments and upload keys/bytes remain unchanged.

The migration runs transactionally. It refuses to discard non-empty contact/logo values that have no linked project destination. Resolve that diagnostic by preserving those values explicitly before retrying; do not create dummy projects or a hidden organization table.

## Coordinated local upgrade

Build and test the new frontend, backend and worker together. Old API/worker binaries reference the removed schema and cannot run after migration.

For this local workspace, stop API and worker writers, create a custom-format pg_dump inside the PostgreSQL container, and copy the archive to `BE/.runtime/pms-before-projects-only-20261205.dump`. Check neither destination already exists before using that filename, verify pg_restore can list it, and record its SHA-256. Preserve the uploads mount. Use Compose project `pms`, file `BE/compose.yaml`, environment file `BE/.env`, and profile `app` for the local API and worker.

Apply the forward migration using the new backend image, recreate API and worker together, and serve the matching frontend. Verify API readiness, worker startup/errors, removed tables/type/companyId, preserved row counts/canonical hashes and exact project-access pairs. Project/ImageAsset hashes should normalize only the planned contact/logo/purpose changes.

Smoke-test sign-in, assigned project selection, project Settings, inherited/own logos, denied unassigned access and generated document branding. Existing immutable audit events and already-issued documents may retain historical organization wording; live responses and new documents use project identity.

After migration, recovery requires the matching database backup and prior images as a coordinated operation. Do not restart old images against the new schema or automatically restore over active financial data. Never use db push, migrate reset or volume deletion to perform this upgrade.
