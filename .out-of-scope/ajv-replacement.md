# Replacing Ajv with a CSP-safe validator

`@sockethub/schemas` keeps using Ajv. It will not be replaced with an
interpreting validator such as `@cfworker/json-schema`.

## Why this is out of scope

Ajv compiles each schema to JavaScript with `new Function`. As a result:

- It is fast, and that matters on the server, which validates every inbound
  message.
- It is mature, and the package is built around it: the custom formats
  (`iri`, `jwk`, `nat`, `port`, …) and the error parser that turns Ajv errors
  into readable messages.

Ajv can't run where a Content Security Policy forbids eval, such as Manifest V3
browser-extension pages. #1336 already handles that case. The schemas package
detects whether code generation is available. Where it isn't, it skips
client-side validation and logs a one-time warning, and the server still
validates every message.

An interpreting validator would only add local validation errors for
extension clients before they send, instead of an error returned by the server.
In return it costs speed on the server path, means porting the custom formats
and rewriting the error parser, and produces less detailed errors.

## Prior requests

- #1340: "Consider replacing Ajv with a CSP-safe validator such as
  @cfworker/json-schema"
- #1336: approach 2 of "Client cannot run in CSP-restricted environments
  (browser extensions)"
