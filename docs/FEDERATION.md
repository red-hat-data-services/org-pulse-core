# OrgPulse Dashboard Federation

Team Tracker can be rendered as a complete federated dashboard by OrgPulse.
OrgPulse proxies the frontend through its federation gateway and supplies two
credentials on every upstream request:

- `Authorization: Bearer <service token>`
- `X-OrgPulse-Delegation: <signed JWT>`

The backend accepts federation requests only when both credentials validate.
It validates the JWT signature against `ORGPULSE_FEDERATION_JWKS_URL` and
requires the configured issuer, audience, unexpired `exp`, and
`dashboard:view` scope. The audience must be configured; an empty audience
rejects every federation delegation.

Federation sessions are read-only. `dashboard:view` permits API scopes ending
in `:read`; any mutation is rejected. Role checks still apply to the delegated
identity.

## Deployment

Create a `team-tracker-secrets` entry:

```text
ORGPULSE_FEDERATION_SERVICE_TOKEN=<shared random value>
```

Set these backend ConfigMap values:

```text
ORGPULSE_FEDERATION_JWKS_URL=https://<orgpulse-federation-host>/federation/.well-known/jwks.json
ORGPULSE_FEDERATION_AUDIENCE=team-tracker
ORGPULSE_FEDERATION_ISSUER=orgpulse
```

`ORGPULSE_FEDERATION_SERVICE_TOKEN` is a deployment-level backend credential,
not a module secret. It must be configured together with a non-empty JWKS URL
and audience before federation is enabled.

Expose `team-tracker-federation` only inside the cluster. It targets the
frontend nginx federation port directly, bypassing Team Tracker's browser OAuth proxy.
The Service exposes port 8080 and maps it to the container's federation-only port 8081.
For example, in the same namespace, use
`http://team-tracker-federation:8080` as OrgPulse's federation target
`upstream_url`. Enable OrgPulse private federation targets for this
cluster-internal Service.

The JWKS URL must be reachable by the Team Tracker backend without a browser
session. Do not use a user API token as the service credential.

The federation frontend needs relative asset URLs. Build it with
`VITE_FEDERATION_BUILD=true npm run build` (the core frontend Dockerfile does
this automatically).

## Selecting a view

Set the OrgPulse federated dashboard configuration to select a content-only
Team Tracker dashboard:

```json
{
  "target_id": "team-tracker",
  "view": "team-tracker::dashboard::organization"
}
```

OrgPulse sends the configured view as `federation_view` on the initial request.
The frontend removes the Team Tracker sidebar and shell chrome for a valid
federation view. It validates the requested
`<module-slug>::<group>::<view>` selector against module manifests. Team
Tracker provides these selectors:

| View value | Content |
|------------|---------|
| `team-tracker::people::teamdirectory` | Team Directory |
| `team-tracker::people::peopledirectory` | People Directory |
| `team-tracker::dashboard::organization` | Org Dashboard |
| `team-tracker::dashboard::manager` | My Teams dashboard (requires manager access) |
| `team-tracker::reports::overview` | Reports hub |

The legacy `<module-slug>::<view-id>` form remains supported. Invalid requests
fall back to the default view with an in-app notice.

The backend retains Team Tracker's normal role checks, so a delegated user
without manager access cannot view manager-only data.
