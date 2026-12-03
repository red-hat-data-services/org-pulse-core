# OrgPulse Dashboard Federation

Team Tracker can be rendered as a complete federated dashboard by OrgPulse.
OrgPulse proxies the frontend through its federation gateway and supplies two
credentials on every upstream request:

- `Authorization: Bearer <service token>`
- `X-OrgPulse-Delegation: <signed JWT>`

The backend accepts federation requests only when both credentials validate.
It validates the JWT signature against `ORGPULSE_FEDERATION_JWKS_URL` and
requires the configured issuer, audience, unexpired `exp`, and
`dashboard:view` scope.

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

Expose `team-tracker-federation` only inside the cluster. It targets the
frontend nginx federation port directly, bypassing Team Tracker's browser OAuth proxy.
The Service exposes port 8080 and maps it to the container's federation-only port 8081.
For example, in the same namespace, use
`http://team-tracker-federation:8080` as OrgPulse's federation target
`upstream_url`. Enable OrgPulse private federation targets for this
cluster-internal Service.

The JWKS URL must be reachable by the Team Tracker backend without a browser
session. Do not use a user API token as the service credential.

## Selecting a view

Set the OrgPulse federated dashboard configuration to select one Team Tracker
view:

```json
{
  "target_id": "team-tracker",
  "view": "team-tracker::org-dashboard"
}
```

OrgPulse sends the configured view as `federation_view` on the initial request.
The frontend accepts these Team Tracker views: `home`, `people`, `reports`,
`org-dashboard`, and `manager-dashboard`.

The backend retains Team Tracker's normal role checks, so a delegated user
without manager access cannot view manager-only data.
