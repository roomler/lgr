//! The supervisor's own calls to global (FR-20.53, plan step P2-1b): HTTPS/1.1 with JSON, routed by
//! the machine's proxy rules (`egress::Rules`, the same ones the API's egress uses) and verified
//! against the OS's trust store, so a TLS-inspecting middlebox whose CA the machine trusts works and
//! nothing else does. The uplink (P2-2) grows from this.

use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use std::sync::Arc;
use std::time::Duration;

use crate::egress::{Route, Rules, Way};

/// A CA the OS store does not hold, as a PEM file: a TLS-inspecting middlebox's that was never
/// deployed to the machine, or a test global's. Named in the SERVICE's own environment, which only an
/// administrator sets; never read from a file under the data directory. The API trusts it too: it
/// joins the roots the supervisor exports for the API's own calls (`egress::export_os_roots`), which
/// go out through the same middlebox.
pub const EXTRA_CA_ENV: &str = "LGR_SERVER_EXTRA_CA";

/// The file `LGR_SERVER_EXTRA_CA` names, when it names one.
pub fn extra_ca_file() -> Option<std::path::PathBuf> {
    std::env::var_os(EXTRA_CA_ENV).filter(|p| !p.is_empty()).map(std::path::PathBuf::from)
}

/// A CA file trusted beside the OS store, and what named it: the log says which.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtraCa {
    pub file: std::path::PathBuf,
    pub named_by: String,
}

/// The CA this process's own environment names (`LGR_SERVER_EXTRA_CA`), if it names one.
pub fn own_extra_ca() -> Option<ExtraCa> {
    extra_ca_file().map(|file| ExtraCa { file, named_by: EXTRA_CA_ENV.to_string() })
}

/// Every certificate in `path`, and at least one: a file that holds none is an error, never "no
/// extra CA".
pub fn extra_ca_certs(path: &std::path::Path) -> Result<Vec<rustls::pki_types::CertificateDer<'static>>> {
    use rustls::pki_types::{pem::PemObject, CertificateDer};
    let bytes = std::fs::read(path).with_context(|| format!("reading {} ({EXTRA_CA_ENV})", path.display()))?;
    let mut certs = Vec::new();
    for cert in CertificateDer::pem_slice_iter(&bytes) {
        certs.push(cert.with_context(|| format!("a certificate in {}", path.display()))?);
    }
    if certs.is_empty() {
        bail!("{} ({EXTRA_CA_ENV}) holds no certificate", path.display());
    }
    Ok(certs)
}

/// No answer from global is this large; one that is, is not global.
const MAX_BODY: usize = 1 << 20;
const TIMEOUT: Duration = Duration::from_secs(30);

pub struct Https {
    tls: tokio_rustls::TlsConnector,
    rules: Arc<Rules>,
}

/// `https://host[:port]` and the path, split. Plain `http://` is refused: these calls carry a code
/// and a key's assertions.
pub fn split_url(url: &str) -> Result<(String, u16, String)> {
    let rest = url.strip_prefix("https://").ok_or_else(|| anyhow!("{url} is not an https:// URL"))?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().with_context(|| format!("{url}: {p} is not a port"))?),
        None => (authority, 443),
    };
    if host.is_empty() {
        bail!("{url} names no host");
    }
    Ok((host.to_ascii_lowercase(), port, path.to_string()))
}

/// Every certificate of a PEM file, added to `roots`. A file that holds none is an error: a wrong
/// path would otherwise trust nothing new, silently, and the failure would show up as global's.
fn add_pem(roots: &mut rustls::RootCertStore, path: &std::path::Path) -> Result<usize> {
    let certs = extra_ca_certs(path)?;
    let n = certs.len();
    for cert in certs {
        roots.add(cert).with_context(|| format!("a certificate in {} is not a CA rustls takes", path.display()))?;
    }
    Ok(n)
}

type Tls = tokio_rustls::client::TlsStream<tokio::net::TcpStream>;

/// A TLS stream to `host:port` by `way`.
async fn open(tls: &tokio_rustls::TlsConnector, way: &Way, host: &str, port: u16) -> Result<Tls> {
    let name = rustls::pki_types::ServerName::try_from(host.to_string()).with_context(|| format!("{host} is not a server name"))?;
    let tcp = match &way.route {
        Route::Direct => tokio::net::TcpStream::connect((host, port)).await.with_context(|| format!("connecting to {host}:{port}"))?,
        Route::Proxy { host: ph, port: pp, basic } => crate::egress::connect_via(ph, *pp, basic.as_ref(), way.by, host, port).await?,
    };
    tls.connect(name, tcp).await.with_context(|| format!("the TLS handshake with {host}"))
}

/// Whether global is at the other end of `tls`: its public `/api/health` says `{ "ok": true }`. ⚠ An inspecting proxy whose
/// CA the machine trusts passes the handshake and answers with a page of its own.
async fn global_answers(tls: Tls, host: &str, port: u16) -> Result<()> {
    let (status, body) = exchange(tls, "GET", host, port, "/api/health", None, None).await?;
    if status != 200 || body["ok"] != true {
        bail!("what answers there ({status}) is not {host}");
    }
    Ok(())
}

/// One request on `tls`, and the status with the body as JSON (`Null` when it is not JSON).
async fn exchange(tls: Tls, method: &str, host: &str, port: u16, path: &str, bearer: Option<&str>, body: Option<&serde_json::Value>) -> Result<(u16, serde_json::Value)> {
    let (mut sender, conn) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(tls)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let bytes = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header(hyper::header::HOST, if port == 443 { host.to_string() } else { format!("{host}:{port}") })
        .header(hyper::header::ACCEPT, "application/json")
        .header(hyper::header::USER_AGENT, concat!("lgr-server/", env!("CARGO_PKG_VERSION")));
    if body.is_some() {
        req = req.header(hyper::header::CONTENT_TYPE, "application/json");
    }
    if let Some(token) = bearer {
        req = req.header(hyper::header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let what = || format!("{method} https://{host}{path}");
    let res = sender.send_request(req.body(Full::new(Bytes::from(bytes)))?).await.with_context(what)?;
    let status = res.status().as_u16();
    let collected = Limited::new(res.into_body(), MAX_BODY).collect().await.map_err(|e| anyhow!("reading the answer of {}: {e}", what()))?;
    Ok((status, serde_json::from_slice(&collected.to_bytes()).unwrap_or(serde_json::Value::Null)))
}

impl Https {
    /// Verified against the OS's trusted roots, and the CA `LGR_SERVER_EXTRA_CA` names, if any.
    pub fn with_os_roots(rules: Arc<Rules>) -> Result<Self> {
        Self::with_os_roots_and(rules, own_extra_ca().as_slice())
    }

    /// Verified against the OS's trusted roots and every CA in `extra`: the update helper's own and
    /// the one the server's service is configured with (#965). A file that holds no certificate is
    /// an error, whoever named it.
    pub fn with_os_roots_and(rules: Arc<Rules>, extra: &[ExtraCa]) -> Result<Self> {
        let mut roots = rustls::RootCertStore::empty();
        let found = rustls_native_certs::load_native_certs();
        for cert in found.certs {
            let _ = roots.add(cert);
        }
        for ca in extra {
            let n = add_pem(&mut roots, &ca.file).with_context(|| format!("the CA {} names", ca.named_by))?;
            tracing::info!(certificates = n, file = %ca.file.display(), "trusting the CA {} names, beside the OS store", ca.named_by);
        }
        if roots.is_empty() {
            bail!("the OS trusts no root certificate this process can read");
        }
        Self::with_roots(roots, rules)
    }

    pub fn with_roots(roots: rustls::RootCertStore, rules: Arc<Rules>) -> Result<Self> {
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(Self { tls: tokio_rustls::TlsConnector::from(Arc::new(config)), rules })
    }

    /// One request, and the status with the body as JSON (`Null` when it is not JSON).
    pub async fn json(&self, method: &str, url: &str, bearer: Option<&str>, body: Option<&serde_json::Value>) -> Result<(u16, serde_json::Value)> {
        let answer = tokio::time::timeout(TIMEOUT, self.json_now(method, url, bearer, body)).await.unwrap_or_else(|_| Err(anyhow!("{url} did not answer within {} s", TIMEOUT.as_secs())));
        // Global answers with an object, or with 204. A page is somebody else's: a proxy's, or that of a server before global.
        self.heard(url, matches!(&answer, Ok((status, v)) if v.is_object() || *status == 204));
        answer
    }

    /// Whether what answered a call to `url` was global itself (`Rules::heard`).
    pub fn heard(&self, url: &str, global: bool) {
        if let Ok((host, ..)) = split_url(url) {
            self.rules.heard(&host, global);
        }
    }

    /// A TLS stream to `host:port`, through the machine's proxy when its rules say so: what a request
    /// and the uplink's WebSocket (P2-2b) both ride on.
    pub async fn connect(&self, host: &str, port: u16) -> Result<Tls> {
        self.rules.global_is(host, || {
            let (tls, host) = (self.tls.clone(), host.to_string());
            Arc::new(move |way| {
                let (tls, host) = (tls.clone(), host.clone());
                Box::pin(async move { global_answers(open(&tls, &way, &host, port).await?, &host, port).await })
            })
        });
        self.rules.carry(host, |way| async move { open(&self.tls, &way, host, port).await }).await
    }

    /// The way calls to `host` took last, for the log and the status.
    pub fn last_way(&self, host: &str) -> Option<crate::egress::Way> {
        self.rules.last_way(host)
    }

    /// Download `url` into `dest`: through `dest.part`, renamed only once whole, never more than `max`
    /// bytes, within `timeout`, sending `bearer` when one is given. Returns the size.
    ///
    /// ⚠ Every route under global's `/api/node/v1` refuses a call without the node's token
    /// (`NodeAuth`), the update bundle's included.
    pub async fn download(&self, url: &str, bearer: Option<&str>, dest: &std::path::Path, max: u64, timeout: Duration) -> Result<u64> {
        let part = dest.with_extension(format!("{}part", dest.extension().map(|e| format!("{}.", e.to_string_lossy())).unwrap_or_default()));
        let result = tokio::time::timeout(timeout, self.download_now(url, bearer, &part, max)).await;
        match result {
            Ok(Ok(size)) => {
                tokio::fs::rename(&part, dest).await.with_context(|| format!("moving {} into place", dest.display()))?;
                Ok(size)
            }
            Ok(Err(e)) => {
                let _ = tokio::fs::remove_file(&part).await;
                Err(e)
            }
            Err(_) => {
                let _ = tokio::fs::remove_file(&part).await;
                bail!("{url} did not finish within {} s", timeout.as_secs())
            }
        }
    }

    async fn download_now(&self, url: &str, bearer: Option<&str>, part: &std::path::Path, max: u64) -> Result<u64> {
        use tokio::io::AsyncWriteExt;
        let (host, port, path) = split_url(url)?;
        let tls = self.connect(&host, port).await?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(tls)).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let mut req = hyper::Request::builder()
            .method("GET")
            .uri(path.as_str())
            .header(hyper::header::HOST, if port == 443 { host.clone() } else { format!("{host}:{port}") })
            .header(hyper::header::USER_AGENT, concat!("lgr-server/", env!("CARGO_PKG_VERSION")));
        if let Some(token) = bearer {
            req = req.header(hyper::header::AUTHORIZATION, format!("Bearer {token}"));
        }
        let res = sender.send_request(req.body(Full::new(Bytes::new()))?).await.with_context(|| format!("GET {url}"))?;
        if res.status() != hyper::StatusCode::OK {
            bail!("GET {url} answered {}", res.status());
        }
        let mut body = res.into_body();
        let mut file = tokio::fs::File::create(part).await.with_context(|| format!("creating {}", part.display()))?;
        let mut size: u64 = 0;
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|e| anyhow!("reading {url}: {e}"))?;
            if let Some(data) = frame.data_ref() {
                size += data.len() as u64;
                if size > max {
                    bail!("{url} is larger than {max} bytes");
                }
                file.write_all(data).await?;
            }
        }
        file.flush().await?;
        file.sync_all().await?;
        Ok(size)
    }

    async fn json_now(&self, method: &str, url: &str, bearer: Option<&str>, body: Option<&serde_json::Value>) -> Result<(u16, serde_json::Value)> {
        let (host, port, path) = split_url(url)?;
        exchange(self.connect(&host, port).await?, method, &host, port, &path, bearer, body).await
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn urls_are_https_only_and_split_into_host_port_path() {
        assert_eq!(split_url("https://lgrai.app/api/node/v1/token").unwrap(), ("lgrai.app".into(), 443, "/api/node/v1/token".into()));
        assert_eq!(split_url("https://Global.Test:8443").unwrap(), ("global.test".into(), 8443, "/".into()));
        assert!(split_url("http://lgrai.app/api").is_err());
        assert!(split_url("https://:443/x").is_err());
    }

    /// A TLS server answering every request with `{"seen": <method path, the auth header>}`, on a
    /// CA the test trusts: as roots, and as the PEM an administrator would name.
    async fn fake_global() -> (u16, rustls::RootCertStore, String) {
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let issuer = rcgen::Issuer::new(ca_params, &ca_key);
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let leaf = rcgen::CertificateParams::new(vec!["global.test".to_string()]).unwrap().signed_by(&leaf_key, &issuer).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca.der().clone()).unwrap();
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![leaf.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into()))
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (tcp, _) = listener.accept().await.unwrap();
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(tcp).await else { return };
                    let mut buf = vec![0u8; 8192];
                    let n = tls.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let line = head.lines().next().unwrap_or("").to_string();
                    let auth = head.lines().find(|l| l.to_ascii_lowercase().starts_with("authorization:")).unwrap_or("").to_string();
                    let body = serde_json::json!({ "seen": line, "auth": auth }).to_string();
                    let _ = tls.write_all(format!("HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                    let _ = tls.shutdown().await;
                });
            }
        });
        (port, roots, ca.pem())
    }

    /// An upstream proxy that carries CONNECTs, counting them.
    async fn fake_proxy(count: Arc<std::sync::atomic::AtomicUsize>) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (mut client, _) = listener.accept().await.unwrap();
                let count = count.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = client.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                    let port: u16 = target.rsplit(':').next().unwrap().parse().unwrap();
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let mut upstream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.unwrap();
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
                });
            }
        });
        port
    }

    #[test]
    fn an_extra_ca_file_is_read_whole_and_one_that_holds_none_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let ca = |cn: &str| {
            let mut p = rcgen::CertificateParams::new(vec![]).unwrap();
            p.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
            p.distinguished_name.push(rcgen::DnType::CommonName, cn);
            p.self_signed(&rcgen::KeyPair::generate().unwrap()).unwrap().pem()
        };
        let two = dir.path().join("two.pem");
        std::fs::write(&two, format!("{}{}", ca("one"), ca("two"))).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        assert_eq!(add_pem(&mut roots, &two).unwrap(), 2);
        assert_eq!(roots.len(), 2);
        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, "not a certificate\n").unwrap();
        assert!(format!("{:#}", add_pem(&mut roots, &empty).unwrap_err()).contains("holds no certificate"));
        assert!(add_pem(&mut roots, &dir.path().join("missing.pem")).is_err());
    }

    #[tokio::test]
    async fn a_call_is_verified_against_the_given_roots_and_carries_the_bearer() {
        let (port, roots, _) = fake_global().await;
        // `global.test` is not resolvable: an explicit route to 127.0.0.1 stands in for DNS here.
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let proxy = fake_proxy(count.clone()).await;
        let rules = Arc::new(Rules::from_operator(&BTreeMap::from([("EGRESS_PROXY".to_string(), format!("127.0.0.1:{proxy}"))])).unwrap());
        let client = Https::with_roots(roots, rules.clone()).unwrap();
        let (status, body) = client
            .json("POST", &format!("https://global.test:{port}/api/node/v1/token"), Some("tok"), Some(&serde_json::json!({ "a": 1 })))
            .await
            .unwrap();
        assert_eq!(status, 201);
        assert_eq!(body["seen"], "POST /api/node/v1/token HTTP/1.1");
        assert_eq!(body["auth"].as_str().unwrap().to_ascii_lowercase(), "authorization: bearer tok");
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1, "it went through the machine's proxy");

        // A server whose CA the client does not trust is refused at the handshake.
        let stranger = Https::with_roots(fake_global().await.1, rules).unwrap();
        assert!(stranger.json("GET", &format!("https://global.test:{port}/"), None, None).await.is_err());
    }

    // ── The machine's PAC, and a proxy that answers in global's place (#1848) ─────────────────────

    /// What a company's proxy does with a CONNECT.
    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Does {
        Carries,
        /// Opens the way, and answers every request itself, on a certificate the machine trusts.
        Blocks,
        /// Opens the way, and closes it.
        Closes,
        Silent,
        Refuses(&'static str),
    }

    /// A proxy that can change what it does, and what it was asked: the CONNECTs, and the requests it answered itself.
    #[derive(Clone)]
    struct Proxy {
        at: String,
        does: Arc<Mutex<Does>>,
        connects: Arc<AtomicUsize>,
        answered: Arc<Mutex<Vec<String>>>,
    }

    impl Proxy {
        fn now(&self, does: Does) {
            *self.does.lock().unwrap() = does;
        }
        fn connects(&self) -> usize {
            self.connects.load(SeqCst)
        }
    }

    /// `global.test`, two proxies before it (WPAD names one, the machine's PAC the other), and the server's client.
    pub(crate) struct Company {
        pub url: String,
        wpad: Proxy,
        pac: Proxy,
        rules: Arc<Rules>,
        pub client: Https,
        /// Global's answer to all but `/api/health`, and the requests it had.
        pub says: Arc<Mutex<(u16, &'static str)>>,
        heard: Arc<Mutex<Vec<String>>>,
    }

    async fn tls_answers(tcp: tokio::net::TcpStream, tls: tokio_rustls::TlsAcceptor, answer: impl Fn(&str) -> (u16, &'static str)) {
        let Ok(mut s) = tls.accept(tcp).await else { return };
        let mut buf = vec![0u8; 8192];
        let n = s.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            return;
        }
        let head = String::from_utf8_lossy(&buf[..n]).to_string();
        let mut words = head.split_whitespace();
        let (status, body) = answer(&format!("{} {}", words.next().unwrap_or(""), words.next().unwrap_or("")));
        let _ = s.write_all(format!("HTTP/1.1 {status} x\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
        let _ = s.shutdown().await;
    }

    /// A company whose way from before is closed, and whose PAC's proxy carries requests.
    pub(crate) async fn company_with_a_pac() -> Company {
        company(Does::Closes, Does::Carries).await
    }

    async fn company(wpad: Does, pac: Does) -> Company {
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let leaf = rcgen::CertificateParams::new(vec!["global.test".to_string()]).unwrap().signed_by(&leaf_key, &rcgen::Issuer::new(ca_params, &ca_key)).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca.der().clone()).unwrap();
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![leaf.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into()))
            .unwrap();
        let tls = tokio_rustls::TlsAcceptor::from(Arc::new(config));

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let global = l.local_addr().unwrap().port();
        let (says, heard) = (Arc::new(Mutex::new((201, "{\"a\":1}"))), Arc::new(Mutex::new(vec![])));
        let (says2, heard2, tls2) = (says.clone(), heard.clone(), tls.clone());
        tokio::spawn(async move {
            while let Ok((tcp, _)) = l.accept().await {
                let (says, heard) = (says2.clone(), heard2.clone());
                tokio::spawn(tls_answers(tcp, tls2.clone(), move |asked| {
                    heard.lock().unwrap().push(asked.to_string());
                    if asked == "GET /api/health" { (200, "{\"ok\":true}") } else { *says.lock().unwrap() }
                }));
            }
        });
        let proxy = |does: Does| {
            let tls = tls.clone();
            async move {
                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let p = Proxy { at: format!("127.0.0.1:{}", l.local_addr().unwrap().port()), does: Arc::new(Mutex::new(does)), connects: Arc::default(), answered: Arc::default() };
                let me = p.clone();
                tokio::spawn(async move {
                    while let Ok((mut client, _)) = l.accept().await {
                        let (me, tls) = (me.clone(), tls.clone());
                        tokio::spawn(async move {
                            let _ = client.read(&mut [0u8; 4096]).await;
                            me.connects.fetch_add(1, SeqCst);
                            let does = *me.does.lock().unwrap();
                            let _ = match does {
                                Does::Silent => return tokio::time::sleep(Duration::from_secs(60)).await,
                                Does::Refuses(status) => client.write_all(format!("HTTP/1.1 {status}\r\n\r\n").as_bytes()).await,
                                _ => client.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await,
                            };
                            match does {
                                Does::Carries => {
                                    let mut upstream = tokio::net::TcpStream::connect(("127.0.0.1", global)).await.unwrap();
                                    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
                                }
                                Does::Blocks => {
                                    tls_answers(client, tls, |asked| {
                                        me.answered.lock().unwrap().push(asked.to_string());
                                        (403, "<html>blocked by the company</html>")
                                    })
                                    .await
                                }
                                _ => {}
                            }
                        });
                    }
                });
                p
            }
        };
        let (wpad, pac) = (proxy(wpad).await, proxy(pac).await);
        let rules = crate::egress::tests::pac_and_wpad(&pac.at, &wpad.at);
        Company { url: format!("https://global.test:{global}/x"), client: Https::with_roots(roots, rules.clone()).unwrap(), wpad, pac, rules, says, heard }
    }

    impl Company {
        async fn post(&self) -> Result<u16> {
            self.client.json("POST", &self.url, None, Some(&serde_json::json!({}))).await.map(|(status, _)| status)
        }
        /// How often global had a request that may change something.
        fn posts(&self) -> usize {
            self.heard.lock().unwrap().iter().filter(|r| r.starts_with("POST")).count()
        }
        /// A call of the API's to global: a TLS handshake through the supervisor's egress, and a request in it.
        async fn api(&self) -> Result<u16> {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let port = l.local_addr()?.port();
            let egress = tokio::spawn(crate::egress::serve(l, "s".into(), self.rules.clone()));
            let basic = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, "lgr:s");
            let api = Https { tls: self.client.tls.clone(), rules: Arc::new(Rules::through("127.0.0.1", port, Some(basic))) };
            let got = api.json("GET", &self.url, None, None).await;
            egress.abort();
            got.map(|(status, _)| status)
        }
        fn by(&self) -> &'static str {
            self.client.last_way("global.test").unwrap().by.code()
        }
    }

    const BAD: [Does; 5] = [Does::Blocks, Does::Closes, Does::Silent, Does::Refuses("403 Forbidden"), Does::Refuses("407 x")];

    /// ⚠ A server that reached global before the machine's PAC was read: nothing of its is sent through that PAC's proxy.
    #[tokio::test]
    async fn a_server_that_works_goes_the_way_it_went_whatever_the_pac_s_proxy_does() {
        for does in BAD.into_iter().chain([Does::Carries]) {
            let c = company(Does::Carries, does).await;
            for _ in 0..2 {
                assert_eq!((c.post().await.ok(), c.api().await.ok()), (Some(201), Some(201)), "{does:?}");
            }
            assert_eq!((c.pac.connects(), c.by()), (0, "network"), "{does:?}");
        }
    }

    /// #1848: where the way from before does not reach global, the PAC's proxy does, for the supervisor and the API.
    #[tokio::test]
    async fn a_server_that_does_not_get_through_takes_the_pac_s_proxy_once_global_answers_by_it() {
        for before in [Does::Closes, Does::Silent, Does::Refuses("403 Forbidden")] {
            let c = company(before, Does::Carries).await;
            assert_eq!((c.post().await.ok(), c.posts(), c.by()), (Some(201), 1, "machine_pac"), "{before:?}");
            let tries = c.wpad.connects();
            assert_eq!((c.api().await.ok(), c.post().await.ok()), (Some(201), Some(201)), "{before:?}");
            assert_eq!(c.wpad.connects(), tries, "{before:?}: the way that does not open costs the next calls nothing");
        }
        // The other way opens, and answers in global's place: that call is lost, and is not sent again. The next one goes.
        let c = company(Does::Blocks, Does::Carries).await;
        assert_eq!((c.post().await.ok(), c.posts()), (Some(403), 0));
        for _ in 0..200 {
            if c.by() == "machine_pac" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!((c.post().await.ok(), c.api().await.ok(), c.posts()), (Some(201), Some(201), 1));
        assert_eq!(c.wpad.answered.lock().unwrap().iter().filter(|r| r.starts_with("POST")).count(), 1);
    }

    /// ⚠ A proxy that opens the way and answers in global's place is no way out: it gets no request but the question.
    #[tokio::test]
    async fn a_pac_s_proxy_by_which_global_does_not_answer_is_not_taken_and_the_server_goes_on_as_before() {
        for does in BAD {
            let c = company(Does::Closes, does).await;
            assert!(c.post().await.is_err(), "{does:?}");
            let started = std::time::Instant::now();
            assert!(c.api().await.is_err() && c.api().await.is_err() && c.api().await.is_err(), "{does:?}");
            assert!(started.elapsed() < Duration::from_secs(1), "{does:?}: it is waited for once, not by every call: {:?}", started.elapsed());
            assert_eq!((c.pac.connects(), c.by()), (1, "network"), "{does:?}");
            assert!(c.pac.answered.lock().unwrap().iter().all(|r| r == "GET /api/health"), "{does:?}");
            c.wpad.now(Does::Carries);
            assert_eq!((c.post().await.ok(), c.api().await.ok(), c.posts()), (Some(201), Some(201), 1), "{does:?}");
        }
    }

    #[tokio::test]
    async fn a_pac_s_proxy_that_no_longer_carries_is_left_for_the_way_from_before() {
        for does in BAD {
            let c = company(Does::Closes, Does::Carries).await;
            assert!(c.post().await.is_ok());
            c.wpad.now(Does::Carries);
            c.pac.now(does);
            // A call that is answered in global's place is lost; one that does not open goes the other way at once.
            assert_eq!(c.post().await.ok(), Some(if does == Does::Blocks { 403 } else { 201 }), "{does:?}");
            let (posts, tries) = (c.posts(), c.pac.connects());
            assert_eq!((c.api().await.ok(), c.post().await.ok(), c.by()), (Some(201), Some(201), "network"), "{does:?}");
            assert_eq!((c.posts(), c.pac.connects()), (posts + 1, tries), "{does:?}");
        }
        // By a call of the API's, whose answer the supervisor cannot read: it sees that the way does not open.
        let c = company(Does::Closes, Does::Carries).await;
        assert!(c.post().await.is_ok());
        c.wpad.now(Does::Carries);
        c.pac.now(Does::Silent);
        assert_eq!((c.api().await.ok(), c.by()), (Some(201), "network"));
    }

    #[tokio::test]
    async fn the_way_from_before_is_tried_again_beside_a_call_and_taken_back_once_global_answers_by_it() {
        let c = company(Does::Closes, Does::Carries).await;
        assert!(c.post().await.is_ok());
        for (before, by) in [(Does::Blocks, "machine_pac"), (Does::Silent, "machine_pac"), (Does::Carries, "network")] {
            c.wpad.now(before);
            assert!(c.api().await.is_ok());
            assert_eq!(c.by(), "machine_pac", "not before it is due");
            let tries = c.wpad.connects();
            crate::egress::tests::ten_minutes_later(&c.rules).await;
            assert!(c.api().await.is_ok(), "{before:?}");
            tokio::time::sleep(Duration::from_millis(900)).await;
            assert_eq!((c.wpad.connects() - tries, c.by()), (1, by), "{before:?}");
        }
    }

    /// Global's own server may be down behind a front that answers with a page: that is no reason to leave the way.
    #[tokio::test]
    async fn an_answer_that_is_not_global_s_changes_no_way_by_which_global_answers() {
        let c = company(Does::Carries, Does::Carries).await;
        for (status, body) in [(502, "<html>bad gateway</html>"), (204, ""), (403, "{\"message\":\"revoked\"}")] {
            *c.says.lock().unwrap() = (status, body);
            assert_eq!(c.post().await.ok(), Some(status));
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!((c.by(), c.pac.connects()), ("network", 0), "{status}");
        }
        assert!(crate::egress::tests::pac_unread(&c.rules).await);
        c.wpad.now(Does::Closes);
        crate::egress::tests::ten_minutes_later(&c.rules).await;
        for (status, body) in [(204, ""), (403, "{\"message\":\"revoked\"}")] {
            *c.says.lock().unwrap() = (status, body);
            assert_eq!((c.post().await.ok(), c.by()), (Some(status), "machine_pac"));
        }
    }

    /// #1850: a proxy's refusal is the cause only where the server never got through without that proxy.
    #[tokio::test]
    async fn the_page_is_told_of_a_refusal_only_where_the_proxy_is_what_stands_in_the_way() {
        let cause = |e: &anyhow::Error| crate::egress::ProxyRefused::cause_of(e);
        for (does, said) in [(Does::Refuses("407 x"), Some("proxy_login")), (Does::Refuses("403 x"), Some("proxy_refused")), (Does::Blocks, None), (Does::Closes, None)] {
            let c = company(Does::Closes, does).await;
            for _ in 0..2 {
                let e = c.post().await.unwrap_err();
                assert_eq!(cause(&e), said, "{e:#}");
                assert!(format!("{e:#}").contains(&c.pac.at) && format!("{e:#}").contains("the TLS handshake"), "both ways are said: {e:#}");
            }
            // It got through before: now the line is down.
            c.wpad.now(Does::Carries);
            assert!(c.post().await.is_ok());
            c.wpad.now(Does::Closes);
            assert_eq!(cause(&c.post().await.unwrap_err()), None, "{does:?}");
        }
        // The refusal of the proxy that was always the way stays the cause.
        let c = company(Does::Refuses("407 x"), Does::Silent).await;
        assert_eq!(cause(&c.post().await.unwrap_err()), Some("proxy_login_network"));
    }

    #[tokio::test]
    async fn a_named_ca_file_is_trusted_beside_the_os_store_and_a_bad_one_says_who_named_it() {
        // #965: the update helper's client, on the CA files it is given. The test CA is no root this
        // machine trusts, so only the file makes the server reachable.
        let (port, _, ca_pem) = fake_global().await;
        let proxy = fake_proxy(Arc::new(std::sync::atomic::AtomicUsize::new(0))).await;
        let rules = Arc::new(Rules::from_operator(&BTreeMap::from([("EGRESS_PROXY".to_string(), format!("127.0.0.1:{proxy}"))])).unwrap());
        let url = format!("https://global.test:{port}/api/node/v1/server-release");
        let os_only = Https::with_os_roots_and(rules.clone(), &[]).unwrap();
        assert!(os_only.json("GET", &url, None, None).await.is_err(), "the OS store alone does not hold the test CA");

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("corp-ca.pem");
        std::fs::write(&file, ca_pem).unwrap();
        let named = Https::with_os_roots_and(rules.clone(), &[ExtraCa { file, named_by: "lgr-server.service's Environment=".into() }]).unwrap();
        assert_eq!(named.json("GET", &url, None, None).await.unwrap().0, 201);

        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, "not a certificate\n").unwrap();
        let Err(err) = Https::with_os_roots_and(rules, &[ExtraCa { file: empty, named_by: "the LGRServer service's Environment value".into() }]) else {
            panic!("a CA file that holds no certificate was taken");
        };
        let err = format!("{err:#}");
        assert!(err.contains("the CA the LGRServer service's Environment value names") && err.contains("holds no certificate"), "{err}");
    }

    #[tokio::test]
    async fn a_download_carries_the_bearer_it_is_given() {
        // As global's node routes do (`NodeAuth`): the update bundle only with the node's token. The
        // update helper downloaded it with none, so no master could take global's offer.
        let server = super::testkit::global_with_head(|_, path, head| {
            let bearer = head.lines().any(|l| l.trim().eq_ignore_ascii_case("authorization: bearer tok"));
            match (path, bearer) {
                ("/bundle", true) => (200, b"0123456789".to_vec()),
                ("/bundle", false) => (401, vec![]),
                _ => (404, vec![]),
            }
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let url = format!("{}/bundle", server.url);
        let dest = dir.path().join("bundle.tar.gz");
        assert_eq!(server.client.download(&url, Some("tok"), &dest, 100, Duration::from_secs(30)).await.unwrap(), 10);
        assert_eq!(std::fs::read(&dest).unwrap(), b"0123456789");

        let refused = dir.path().join("refused.tar.gz");
        let err = server.client.download(&url, None, &refused, 100, Duration::from_secs(30)).await.unwrap_err();
        assert!(format!("{err:#}").contains("answered 401"), "{err:#}");
        assert!(!refused.exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "nothing but the first download is left");
    }
}

/// A fake global for tests elsewhere in the crate: a TLS server for `global.test` on a test CA, one
/// request per connection, answered by `handler(method, path)`, and a client that reaches it through
/// a CONNECT proxy (the name resolves nowhere, as a test's should).
#[cfg(test)]
pub(crate) mod testkit {
    use super::*;
    use std::collections::BTreeMap;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    pub struct Server {
        pub url: String,
        pub client: Https,
    }

    pub async fn global<F>(handler: F) -> Server
    where
        F: Fn(&str, &str) -> (u16, Vec<u8>) + Send + Sync + 'static,
    {
        global_with_head(move |method, path, _head| handler(method, path)).await
    }

    /// As `global`, with the request's head (its request line and headers) for the handler to read.
    pub async fn global_with_head<F>(handler: F) -> Server
    where
        F: Fn(&str, &str, &str) -> (u16, Vec<u8>) + Send + Sync + 'static,
    {
        let handler = Arc::new(handler);
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let issuer = rcgen::Issuer::new(ca_params, &ca_key);
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let leaf = rcgen::CertificateParams::new(vec!["global.test".to_string()]).unwrap().signed_by(&leaf_key, &issuer).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca.der().clone()).unwrap();
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![leaf.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into()))
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else { return };
                let (acceptor, handler) = (acceptor.clone(), handler.clone());
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(tcp).await else { return };
                    let mut head = Vec::new();
                    let mut buf = [0u8; 4096];
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match tls.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => head.extend_from_slice(&buf[..n]),
                        }
                    }
                    let text = String::from_utf8_lossy(&head).to_string();
                    let mut first = text.lines().next().unwrap_or("").split_whitespace();
                    let (method, path) = (first.next().unwrap_or("").to_string(), first.next().unwrap_or("").to_string());
                    let (status, body) = handler(&method, &path, &text);
                    let reason = if status == 200 { "OK" } else { "X" };
                    let _ = tls.write_all(format!("HTTP/1.1 {status} {reason}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len()).as_bytes()).await;
                    let _ = tls.write_all(&body).await;
                    let _ = tls.shutdown().await;
                });
            }
        });
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut client, _)) = proxy.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = client.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                    let port: u16 = target.rsplit(':').next().and_then(|p| p.parse().ok()).unwrap_or(0);
                    let Ok(mut upstream) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else { return };
                    let _ = client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await;
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
                });
            }
        });
        let rules = Arc::new(Rules::from_operator(&BTreeMap::from([("EGRESS_PROXY".to_string(), format!("127.0.0.1:{proxy_port}"))])).unwrap());
        Server { url: format!("https://global.test:{port}"), client: Https::with_roots(roots, rules).unwrap() }
    }
}
