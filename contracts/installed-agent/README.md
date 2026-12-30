# Installed agents v1

A Cockpit package pairs SKILL.md and a stdio MCP server with agent-manifest.json.
Registry 1.1 may carry an optional installedAgent object on both assets with
manifest, packageDigest (sha256), skillId and serverId. Older readers may ignore it.
Only attach an enabled pair at matching pins in a disposable run profile.
Intent tags are whole words or phrases. A miss leaves normal composition alone.
A tag holds a-z, 0-9 and the Hebrew letters U+05D0 to U+05EA, with single spaces or
hyphens between words. Every other field keeps its ASCII pattern or free text as before.
Vowel points in a request are ignored, and tags are written without them. Hebrew is not
stemmed: "הוצאות" does not match "ההוצאות", so list each form, prefixed ones included.
Where Hebrew meets Latin letters or digits a new word starts ("הDIY" reads as "ה DIY").
Widened within v1: every older manifest stays valid, but a reader that vendors the older
schema refuses Hebrew tags until it takes this one.

Tool names are unique and prefixed by the package id and a dot. askFirst adds tool
names to the mandatory needs-you set (spend, send, external_write). Never dispatch
a gated call without a kernel approval bound to that call. Reject unsupported handlers.
Settings are public scalar defaults. Supply credentials by reference only.
Cockpit owns one private SQLite file per id. Migrations are ordered, append-only
host migration identifiers, never paths or package SQL. Validate cron with the
plane scheduler. A manifest's cron is read in the workspace's own time zone,
`scheduling.timezone` on the Plane (Asia/Jerusalem by default in the personal
workspace), and keeps its local time across clock changes. A schedule keeps the zone
it was created in. Surfaces are card identifiers, never HTML or executable UI.
