---
paths:
  - "packages/server/src/egress.rs"
  - "packages/server/src/https.rs"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The server's way out

Part of [`nodes.md`](../nodes.md), the rule of its area: the egress proxy the API is given, the company's proxy, its login, the machine's PAC and WPAD.
Built: [`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.53.

## What the API is given

- `NODE_EXTRA_CA_CERTS`: the OS's trusted roots, exported at each start (`run/os-roots.pem`,
  rustls-native-certs), so a TLS-inspecting middlebox whose root came by GPO is trusted, plus the
  CA the service's `LGR_SERVER_EXTRA_CA` names: ⚠ the API calls global ITSELF (the feeds, the
  outbox, a move), so a root only the supervisor trusted left the API's calls failing.

CONNECT only: plain HTTP is a 501, never sent direct behind its back. The egress stops LAST, after
the API, which may still need it while it finishes. ⚠ Not yet: Negotiate (Kerberos/NTLM) proxy
authentication, and PAC off Windows.

## The company's proxy (#1848, #1849, #1850)

- ⚠ **A login goes only to a proxy an administrator named** (`NamedBy::gets_the_login`): `EGRESS_PROXY`, `EGRESS_PAC`, `netsh winhttp`, the
  machine's PAC. Never to one WPAD alone found, whoever answers there would be handed it. A new source of a proxy says there which it is.
- ⚠ **The login is never printed** (`Login`'s `Debug`): a `Route` or a `Way` may stand in a log line, a header may not. Any answer to a CONNECT
  but 200 is a refusal, a redirect too.
- ⚠ **A server that reached lgrai.app before a new source of a proxy was read still reaches it, by the same way.** The machine's PAC comes last, for
  global alone, and only where the way from before does not reach it. A new source comes with its row in the table test `the_way_out_is_the_one_from_before_…`.
- ⚠ **A tunnel that opens, and a TLS handshake that passes, prove nothing**: an inspecting proxy whose CA the machine trusts answers with its own page.
  A way is taken once global's `/api/health` has answered by it (`Rules::try_pac`), and left when a call's answer is not global's (`Rules::heard`: an object or
  a 204 is). ⚠ Never send the request again by another way: it may change something. Only the opening is tried twice.
- ⚠ **For another host nobody can tell**: the API's calls are encrypted to the site, so the supervisor sees bytes. That is why the machine's PAC does not
  count there, and `EGRESS_PAC` does.
- ⚠ **A way that is silent is waited for once**: the other one is tried beside it after 5 s (a call of the API may have only 10), and a proxy that failed is left alone for a minute.
- ⚠ **Every call goes through `Rules::carry`**, never through `Rules::way` and a connect of its own: that would have no way back.
- ⚠ **Windows' service `WinHttpAutoProxySvc` keeps a PAC's script by the text of its address, for every process**, a failure too: a restart, another session,
  `WinHttpResetAutoProxy` and its no-cache flags change nothing (measured). `spelled` gives the address another spelling at each reading, by the machine's clock.
  `EGRESS_PAC` is asked as it is written.
- ⚠ **Each spelling leaves a copy of the script in that service** (about 0.05 MB for one of 10 KB, 0.2 MB for 100 KB, let go of within ten minutes), so the PAC is read at most once in five
  minutes, and never while calls reach global.
- ⚠ WinHTTP sends a loopback host directly whatever the PAC says: a test of a PAC names another host.
- ⚠ A lookup that may hang runs on a thread of its own (`within`), not on a blocking thread of the runtime, which a stop would wait for.
- ⚠ **What the page is told is a cause, never the error** (`ProxyRefused::cause`, `server-status.ts#PROXY_CAUSES`): the error names the proxy's address.
  A new cause needs its words in four languages under `serverStatus.proxyCause`; the page says nothing for one it does not know.
