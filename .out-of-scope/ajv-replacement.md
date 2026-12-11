# Replacing Ajv with a CSP-safe validator

`@sockethub/schemas` keeps using Ajv. It will not be replaced with an
interpreting validator such as `@cfworker/json-schema`.

## Why this is out of scope

Ajv compiles each schema to JavaScript with `new Function`. As a result:

- It is fast, and that matters on the server, which validates every inbound
  message.
- It is mature, and the package is built around it: the formats it registers
  from `ajv-formats` and `ajv-formats-draft2019` (the schemas use `iri`, `uri`
  and `date-time`), and the error parser that turns Ajv errors into readable
  messages.

Ajv can't run where a Content Security Policy forbids eval, such as Manifest V3
browser-extension pages. #1336 already handles that case. The schemas package
detects whether code generation is available. Where it isn't, it skips
client-side validation of activities and logs a one-time warning, and the
server still validates every message. Service-descriptor validation during
discovery falls back to a structural check that is looser than the schema.

An interpreting validator would add local validation errors for extension
clients before they send, and full schema validation of the service descriptor
under CSP. The second can be had by tightening the structural check, without
replacing Ajv. In return a replacement costs speed on the server path, means
porting the formats and rewriting the error parser, and produces less detailed
errors.

## Prior requests

- #1340: "Consider replacing Ajv with a CSP-safe validator such as
  @cfworker/json-schema"
- #1336: approach 2 of "Client cannot run in CSP-restricted environments
  (browser extensions)"
