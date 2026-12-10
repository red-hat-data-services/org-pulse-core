# LDAP reporting tree API

`GET /api/modules/team-tracker/ldap/reporting-tree?rootUid=<uid>` reads an
LDAP reporting tree directly, independent of Org Pulse's configured pillars and
people registry. The caller needs the `roster:read` API-token scope. The LDAP
service account must be configured; the endpoint is unavailable in demo mode.

A successful response contains `rootUid`, UTC `startedAt` and `completedAt`,
`total`, and `people`. The people array includes the root and each discovered
report, with `uid`, `name`, `title`, `managerUid`, and `hasMemberOf`. A true
`hasMemberOf` means LDAP returned at least one group membership; it is not a
guarantee of active employment. No component or Product Alignment assignments
are supplied. Consumers can join the people registry by UID to identify missing
entries and obtain person-level components.

The tree is read live over multiple LDAP queries and is not an atomic snapshot.
It reflects only entries and attributes visible to the LDAP service account,
and does not establish that LDAP itself is complete or current. It does not
certify who is eligible, classify workers, or exclude people by title. Review
eligibility independently before using it to update assignments.

The endpoint limits a traversal to 3,000 people and 105 seconds, and permits
only one in-flight traversal per server process. It fails rather than returning
partial people on an LDAP error, incomplete search, limit, or timeout. Invalid
UIDs return 400, unknown roots 404, unavailable/busy/failed requests 503, and
timeouts 504. Responses are marked `Cache-Control: no-store`. The operation
does not write to LDAP, Org Pulse, or GitLab.
