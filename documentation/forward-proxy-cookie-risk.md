# Forward-proxy response cookie provenance

For plain HTTP through a forward proxy, the Node transport cannot reliably tell a proxy-generated response from an origin response: either can return the same 407 status, headers (including `Proxy-Authenticate` and `Set-Cookie`), and body. The cookie jar therefore may store a proxy-generated cookie against the target origin; this is a residual cookie-poisoning risk when using an untrusted proxy.

The explicit compatibility decision retains the existing Axios-equivalent handling. Suppressing cookies merely because the status is 407 would also discard legitimate origin cookies, including those forwarded through a proxy, and is not a provenance fix. The origin 407 cookie tests remain in `src/platform/spec/nodeProxyCookiesAndIpv6.http.spec.ts`; HTTPS CONNECT responses are a separate, distinguishable case tested there as well. Do not treat the removed skipped forward-proxy cookie expectation as passing coverage.
