# Secrets Reference

All secrets used by Org Pulse, organized by platform group and module.

## Platform Secret Groups

These secrets are shared across multiple modules. Modules declare which groups they need in `module.json > secrets.platform`.

### Jira (`jira`)

Used by: team-tracker

| Env Var | Required | Description |
|---------|----------|-------------|
| `JIRA_EMAIL` | Yes | Jira account email (@redhat.com) |
| `JIRA_TOKEN` | Yes | Jira Cloud API token |

### GitHub (`github`)

Used by: team-tracker

GitHub features require an installed GitHub App in every environment, including local development. The backend exchanges the App's signed JWT for a short-lived installation token and refreshes it automatically.

| Setting | Source |
|---------|--------|
| `GITHUB_APP_ID` | App ID in the backend ConfigMap or local environment |
| `GITHUB_APP_INSTALLATION_ID` | Target organization's installation ID in the same ConfigMap or environment |
| `GITHUB_APP_PRIVATE_KEY` | RSA private key PEM in `team-tracker-secrets` |
| `GITHUB_APP_PRIVATE_KEY_FILE` | Alternative path to a readable PEM file. When set, this takes precedence over inline PEM. |

Restart the backend after changing these settings. While an installation token is unavailable, GitHub authentication is unavailable. The GitHub credential test in Settings verifies access to the installation's repositories.

### GitLab (`gitlab`)

Used by: team-tracker

| Env Var | Required | Description |
|---------|----------|-------------|
| `GITLAB_TOKEN` | No | GitLab PAT with `read_api` scope |

### IPA LDAP (`ipa`)

Used by: team-tracker

| Env Var | Required | Description |
|---------|----------|-------------|
| `IPA_BIND_DN` | No | LDAP bind DN for IPA roster sync |
| `IPA_BIND_PASSWORD` | No | LDAP bind password |

### Google (`google`)

Used by: team-tracker

| Env Var | Required | Description |
|---------|----------|-------------|
| `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | No | Path to Google SA JSON key (volume-mounted) |

## Module-Specific Secrets

### team-tracker

| Env Var | Required | Description |
|---------|----------|-------------|
| `GITLAB_CEE_REDHAT_DOCS_TOKEN` | No | GitLab PAT for internal documentation instance |

Dynamic secrets: `GITLAB_*_TOKEN` — per-instance GitLab tokens configured via Settings UI.

## Deployment-Level Secrets

| Env Var | Required | Description |
|---------|----------|-------------|
| `ORGPULSE_FEDERATION_SERVICE_TOKEN` | No | Backend service bearer credential required with a valid OrgPulse federation delegation. Required only when federation is enabled; see [Federation](../docs/FEDERATION.md). |

## OpenShift Deployment

All secrets are stored in a single `team-tracker-secrets` Secret object. See `deploy/OPENSHIFT.md` for creation commands.

```bash
# Include --from-file=GITHUB_APP_PRIVATE_KEY=/path/to/app.pem for GitHub features.
# Set the two App IDs in team-tracker-config.
oc create secret generic team-tracker-secrets \
  -n team-tracker \
  --from-literal=JIRA_EMAIL=you@redhat.com \
  --from-literal=JIRA_TOKEN=your-jira-api-token
```

The backend deployment (`deploy/openshift/base/backend-deployment.yaml`) maps each secret key to an env var via `secretKeyRef` with `optional: true` for non-required secrets.

### Volume-Mounted Secrets

| Secret | Mount Path | Description |
|--------|-----------|-------------|
| `google-sa-key` | `/etc/secrets/google-sa-key.json` | Google service account key |

## Configuration Variables (Not Secrets)

These are non-sensitive configuration values that remain as plain env vars (in ConfigMap or `.env`). They are **not** managed by the secrets system:

`DEMO_MODE`, `NODE_ENV`, `API_PORT`, `JIRA_HOST`, `GITLAB_BASE_URL`, `JIRA_STORY_POINTS_FIELD`, `AUTH_EMAIL_DOMAIN`, `ADMIN_EMAILS`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`

## Diagnostics

- **Startup**: The SecretRegistry logs warnings for missing required secrets at startup
- **Admin API**: `GET /api/admin/secrets/status` returns configured/missing status (never actual values)
- **Validation**: `POST /api/admin/secrets/validate` runs registered connectivity validators
- **Must-gather**: The diagnostic bundle includes `bundle.secrets` with full status
