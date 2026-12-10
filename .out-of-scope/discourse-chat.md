# Discourse chat platform

Sockethub does not have a platform for Discourse's built-in chat, and there are
no plans to add one.

## Why this is out of scope

No client or user of Sockethub has asked for it. The idea came up in 2022, when
Discourse added chat, and it has had no demand since. Each platform carries a
permanent cost: a schema, a JSON-LD context, tests, docs, a package to version
and release, and upkeep as the upstream API changes. A platform needs a real
consumer to justify that cost.

A Discourse platform would not be a small addition either. Discourse chat has
no open protocol. A platform would use a per-user API key for each forum, and a
long-polled MessageBus connection per user to receive messages. That is the
same persistent-connection model as IRC and XMPP, built against one product's
web API.

If a concrete consumer turns up, open a new issue that names it. That changes
the reasoning here.

## Prior requests

- #780: "Platform Idea: Discourse Chat"
