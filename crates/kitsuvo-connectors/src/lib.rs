//! MCP connectors with explicit process/tool consent and OS-keychain OAuth storage.
use anyhow::{Context, Result, bail};
use rmcp::{
    RoleClient, ServiceExt,
    model::{CallToolRequestParams, ClientConfig},
    service::RunningService,
    transport::{
        StreamableHttpClientTransport, TokioChildProcess,
        auth::{
            AuthClient, AuthError, AuthorizationManager, AuthorizationRequest,
            CredentialRefreshGuard, CredentialStore, OAuthState, StoredCredentials,
        },
        streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};
use url::Url;

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(tag = "transport", rename_all = "lowercase", deny_unknown_fields)]
pub enum Connector {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        pass_env: Vec<String>,
    },
    Http {
        url: String,
    },
}
#[derive(Default, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Registry {
    pub connectors: BTreeMap<String, Connector>,
}
impl Registry {
    pub fn load(path: &Path) -> Result<Self> {
        use std::io::Read;
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .context("Cannot read connector registry")?
            .take(256 * 1024 + 1)
            .read_to_end(&mut bytes)
            .context("Cannot read connector registry")?;
        if bytes.len() > 256 * 1024 {
            bail!("Connector registry exceeds 256 KiB");
        }
        let registry: Self =
            serde_json::from_slice(&bytes).context("Invalid connector registry")?;
        for (name, connector) in &registry.connectors {
            if name.is_empty()
                || name.len() > 64
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
            {
                bail!("Invalid connector name");
            }
            connector.validate()?;
        }
        Ok(registry)
    }
}
impl Connector {
    pub fn validate(&self) -> Result<()> {
        match self {
            Self::Stdio {
                command,
                args,
                pass_env,
            } => {
                if command.trim().is_empty() || command.contains(['\n', '\r']) || args.len() > 128 {
                    bail!("Invalid connector command");
                }
                if pass_env.iter().any(|key| {
                    key.is_empty() || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                }) {
                    bail!("Invalid environment variable name");
                }
            }
            Self::Http { url } => {
                validate_url(url)?;
            }
        }
        Ok(())
    }
}
fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.').to_ascii_lowercase();
            host == "localhost" || host.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v) => {
            let [a, b, _, _] = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_broadcast()
                && !v.is_documentation()
                && !v.is_unspecified()
                && !v.is_multicast()
                && a != 0
                && a < 240
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 198 && (b == 18 || b == 19))
        }
        std::net::IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return is_public_ip(std::net::IpAddr::V4(v4));
            }
            let segments = v.segments();
            // Global unicast only; exclude 6to4, Teredo, documentation and protocol ranges.
            (segments[0] & 0xe000) == 0x2000
                && segments[0] != 0x2002
                && !(segments[0] == 0x2001 && (segments[1] < 0x200 || segments[1] == 0xdb8))
                && !(segments[0] == 0x3fff && segments[1] < 0x1000)
                && v != std::net::Ipv6Addr::LOCALHOST
        }
    }
}

pub fn validate_url(input: &str) -> Result<Url> {
    if input.chars().any(char::is_control) {
        bail!("Invalid MCP URL");
    }
    let url = Url::parse(input).context("Invalid MCP URL")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || url.scheme() == "http" && local)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        bail!(
            "MCP URLs require HTTPS (or loopback HTTP), without embedded credentials, queries or fragments"
        );
    }
    Ok(url)
}

/// Validates an OAuth `authorization_endpoint` URL before handing it to the OS
/// browser (`webbrowser::open`). Requires HTTPS (allowing loopback HTTP only
/// when the configured connector URL itself is loopback) and refuses embedded
/// credentials, control characters and non-public IP literals.
pub fn validate_authorization_url(authorization: &str, connector_url: &Url) -> Result<Url> {
    if authorization.chars().any(char::is_control) {
        bail!("OAuth authorization URL contains control characters");
    }
    let url = Url::parse(authorization).context("Invalid OAuth authorization URL")?;
    if !url.username().is_empty() || url.password().is_some() {
        bail!("OAuth authorization URL must not contain embedded credentials");
    }
    let connector_loopback = is_loopback_host(connector_url);
    let auth_loopback = is_loopback_host(&url);
    let scheme_ok =
        url.scheme() == "https" || (url.scheme() == "http" && connector_loopback && auth_loopback);
    if !scheme_ok {
        bail!("OAuth authorization URL requires HTTPS (or loopback HTTP for a loopback connector)");
    }
    // The connector's own host was already accepted by `validate_url`, so a
    // self-hosted server at a private IP may also be its authorization server.
    let same_host = url.host().is_some() && url.host() == connector_url.host();
    match url.host() {
        _ if same_host => {}
        Some(url::Host::Ipv4(ip)) => {
            if !is_public_ip(std::net::IpAddr::V4(ip)) && !(connector_loopback && ip.is_loopback())
            {
                bail!("OAuth authorization URL cannot target a non-public IP address");
            }
        }
        Some(url::Host::Ipv6(ip)) => {
            if !is_public_ip(std::net::IpAddr::V6(ip)) && !(connector_loopback && ip.is_loopback())
            {
                bail!("OAuth authorization URL cannot target a non-public IP address");
            }
        }
        Some(url::Host::Domain(domain)) => {
            let host = domain.trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty()
                || (!connector_loopback && (host == "localhost" || host.ends_with(".localhost")))
            {
                bail!("OAuth authorization URL cannot target a local host for a public connector");
            }
        }
        None => bail!("OAuth authorization URL is missing a host"),
    }
    Ok(url)
}
pub fn require_approval(approvals: &[String], connector: &str, action: &str) -> Result<()> {
    if !approvals
        .iter()
        .any(|a| a == &format!("{connector}:{action}"))
    {
        bail!("Approval required: --approve {connector}:{action}");
    }
    Ok(())
}

fn store_error(message: &str) -> AuthError {
    AuthError::CredentialStoreError(message.into())
}
fn os_entry(account: &str) -> Result<keyring::Entry, AuthError> {
    keyring::Entry::new("app.kitsuvo.connectors.oauth", account)
        .map_err(|_| store_error("Cannot access OS credential store"))
}

/// OAuth credentials split across numbered OS credential entries.
///
/// Windows Credential Manager rejects a credential over 2560 bytes, and JWT
/// access tokens, refresh tokens and ID tokens routinely exceed that. On
/// Windows, `<account>` holds a short header naming the current set and its
/// chunk count, and `<account>#<set>.<index>` hold the UTF-8 chunks. Saves
/// write the set the header does not name and switch the header last, so an
/// interrupted save leaves the previous credentials readable. A header that
/// is not a chunk header is a whole value, as saved on macOS and by earlier
/// releases.
mod chunked {
    use super::{AuthError, store_error};
    use keyring::Entry;

    /// `CRED_MAX_CREDENTIAL_BLOB_SIZE` on Windows.
    pub(super) const CHUNK_BYTES: usize = 2560;
    const MAX_CHUNKS: usize = 64;
    const HEADER: &str = "kitsuvo-chunks:";

    fn chunk(account: &str, set: u8, index: usize) -> String {
        format!("{account}#{set}.{index}")
    }
    fn parse_header(value: &str) -> Option<(u8, usize)> {
        let (set, count) = value.strip_prefix(HEADER)?.split_once(':')?;
        let set = set.parse().ok().filter(|set| *set < 2)?;
        let count = count
            .parse()
            .ok()
            .filter(|count| (1..=MAX_CHUNKS).contains(count))?;
        Some((set, count))
    }
    fn read_header(
        entry: &impl Fn(&str) -> Result<Entry, AuthError>,
        account: &str,
    ) -> Result<Option<String>, AuthError> {
        match entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(store_error("Cannot read OS credential store")),
        }
    }
    /// Deletes the set's chunks from `from` on. Every index is tried: a
    /// deletion that failed partway leaves gaps, and the chunks after a gap
    /// still hold token fragments.
    fn delete_from(
        entry: &impl Fn(&str) -> Result<Entry, AuthError>,
        account: &str,
        set: u8,
        from: usize,
    ) -> Result<(), AuthError> {
        for index in from..MAX_CHUNKS {
            match entry(&chunk(account, set, index))?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(_) => return Err(store_error("Cannot clear OS credentials")),
            }
        }
        Ok(())
    }

    /// Reads the set's chunks, or `None` when one of them is missing.
    fn read_set(
        entry: &impl Fn(&str) -> Result<Entry, AuthError>,
        account: &str,
        set: u8,
        count: usize,
    ) -> Result<Option<Vec<u8>>, AuthError> {
        let mut bytes = Vec::new();
        for index in 0..count {
            match entry(&chunk(account, set, index))?.get_secret() {
                Ok(part) => bytes.extend(part),
                Err(keyring::Error::NoEntry) => return Ok(None),
                Err(_) => return Err(store_error("Cannot read OS credential store")),
            }
        }
        Ok(Some(bytes))
    }

    pub(super) fn load(
        entry: &impl Fn(&str) -> Result<Entry, AuthError>,
        account: &str,
    ) -> Result<Option<String>, AuthError> {
        // Another process's save switches the header to the other set and
        // then deletes this one, so a chunk can vanish between reading the
        // header and reading the chunks. Reading the header again finds it.
        for _ in 0..3 {
            let Some(header) = read_header(entry, account)? else {
                return Ok(None);
            };
            let Some((set, count)) = parse_header(&header) else {
                return Ok(Some(header));
            };
            if let Some(bytes) = read_set(entry, account, set, count)? {
                return String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|_| store_error("Invalid stored OAuth credentials"));
            }
        }
        Err(store_error("Invalid stored OAuth credentials"))
    }

    pub(super) fn save(
        entry: &impl Fn(&str) -> Result<Entry, AuthError>,
        account: &str,
        value: &str,
    ) -> Result<(), AuthError> {
        let parts: Vec<&[u8]> = value.as_bytes().chunks(CHUNK_BYTES).collect();
        if parts.is_empty() || parts.len() > MAX_CHUNKS {
            return Err(store_error("Cannot save OS credentials"));
        }
        let current = read_header(entry, account)?
            .as_deref()
            .and_then(parse_header)
            .map(|(set, _)| set);
        let set = if current == Some(0) { 1 } else { 0 };
        for (index, part) in parts.iter().enumerate() {
            entry(&chunk(account, set, index))?
                .set_secret(part)
                .map_err(|_| store_error("Cannot save OS credentials"))?;
        }
        // Chunks a longer, interrupted save left in this set.
        delete_from(entry, account, set, parts.len())?;
        entry(account)?
            .set_password(&format!("{HEADER}{set}:{}", parts.len()))
            .map_err(|_| store_error("Cannot save OS credentials"))?;
        // The new credentials are saved; a later save or clear retries this.
        let _ = delete_from(entry, account, 1 - set, 0);
        Ok(())
    }

    pub(super) fn clear(
        entry: &impl Fn(&str) -> Result<Entry, AuthError>,
        account: &str,
    ) -> Result<(), AuthError> {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err(store_error("Cannot clear OS credentials")),
        }
        for set in 0..2 {
            delete_from(entry, account, set, 0)?;
        }
        Ok(())
    }
}

/// Per-user directory for refresh lock files, as `dirs::data_local_dir` lays it out.
fn refresh_lock_dir() -> Option<PathBuf> {
    let var = |key: &str| {
        std::env::var_os(key)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    let base = if cfg!(target_os = "windows") {
        var("LOCALAPPDATA")
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|home| home.join("Library/Application Support"))
    } else {
        var("XDG_DATA_HOME").or_else(|| var("HOME").map(|home| home.join(".local/share")))
    };
    Some(base?.join("kitsuvo/connectors/locks"))
}
/// A stable file name for the account (FNV-1a, unlike `DefaultHasher`).
fn refresh_lock_name(account: &str) -> String {
    let hash = account
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    format!("{hash:016x}.lock")
}

#[derive(Clone)]
struct KeychainStore {
    account: String,
    locks: Option<PathBuf>,
}
impl KeychainStore {
    fn new(name: &str, url: &str) -> Self {
        Self {
            account: format!("{name}:{url}"),
            locks: refresh_lock_dir(),
        }
    }
}
#[async_trait::async_trait]
impl CredentialStore for KeychainStore {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        chunked::load(&os_entry, &self.account)?
            .map(|value| {
                serde_json::from_str(&value)
                    .map_err(|_| store_error("Invalid stored OAuth credentials"))
            })
            .transpose()
    }
    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        if !cfg!(any(target_os = "macos", target_os = "windows")) {
            return Err(store_error(
                "Persistent OAuth storage currently requires macOS or Windows",
            ));
        }
        let value = serde_json::to_string(&credentials)
            .map_err(|_| store_error("Cannot encode credentials"))?;
        if cfg!(target_os = "windows") {
            return chunked::save(&os_entry, &self.account, &value);
        }
        os_entry(&self.account)?
            .set_password(&value)
            .map_err(|_| store_error("Cannot save OS credentials"))
    }
    async fn clear(&self) -> Result<(), AuthError> {
        chunked::clear(&os_entry, &self.account)
    }
    /// Every `kitsuvo connect` process shares these credentials. Without one
    /// lock across processes, two refreshes near expiry present the same
    /// rotating refresh token, and providers that detect reuse revoke the grant.
    async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
        let Some(locks) = self.locks.as_ref() else {
            // A service or scheduled task can run without LOCALAPPDATA or
            // HOME. Refresh still works there, only without coordination.
            eprintln!(
                "No folder for OAuth refresh locks; refreshing without coordinating with other kitsuvo connect processes."
            );
            return Ok(None);
        };
        let path = locks.join(refresh_lock_name(&self.account));
        let file = tokio::task::spawn_blocking(move || lock_file(&path, REFRESH_LOCK_WAIT))
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| store_error("Cannot lock OAuth credentials for refresh"))?;
        Ok(Some(CredentialRefreshGuard::new(file)))
    }
}
/// A little longer than rmcp's 30-second OAuth request timeout. A holder that
/// is suspended or hung must not keep other processes waiting past their own
/// time limits: the runtime waits for this blocking thread before it exits.
const REFRESH_LOCK_WAIT: Duration = Duration::from_secs(35);
/// Opens and exclusively locks `path`, trying until `wait` has passed. The lock
/// is released when the file closes, after rmcp's save.
fn lock_file(path: &Path, wait: Duration) -> std::io::Result<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    let deadline = std::time::Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(std::fs::TryLockError::WouldBlock) => {
                return Err(std::io::ErrorKind::TimedOut.into());
            }
            Err(std::fs::TryLockError::Error(error)) => return Err(error),
        }
    }
}
/// The MCP transport's client. OAuth requests must not use it; see `oauth_manager`.
fn http_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .build()?)
}
/// OAuth discovery, registration and token requests use the SDK's filtered
/// client. It refuses names and redirects that resolve to private, loopback or
/// link-local addresses unless the MCP URL itself names one, so a hostile
/// server cannot point OAuth requests at the user's network. Passing a custom
/// reqwest client (`with_client`) would turn that filtering off.
async fn oauth_manager(url: &str) -> Result<AuthorizationManager, AuthError> {
    AuthorizationManager::new(url).await
}
pub struct Session {
    service: RunningService<RoleClient, ClientConfig>,
}
impl Session {
    pub async fn connect(name: &str, config: &Connector, approvals: &[String]) -> Result<Self> {
        config.validate()?;
        require_approval(approvals, name, "connect")?;
        let service = match config {
            Connector::Stdio {
                command,
                args,
                pass_env,
            } => {
                let mut child = Command::new(command);
                child.args(args).env_clear().kill_on_drop(true);
                for key in [
                    "PATH",
                    "SystemRoot",
                    "WINDIR",
                    "HOME",
                    "TMPDIR",
                    "TEMP",
                    "TMP",
                ]
                .iter()
                .copied()
                .chain(pass_env.iter().map(String::as_str))
                {
                    if let Some(value) = std::env::var_os(key) {
                        child.env(key, value);
                    }
                }
                ClientConfig::default()
                    .serve(TokioChildProcess::new(child)?)
                    .await?
            }
            Connector::Http { url } => {
                let mut manager = oauth_manager(url).await?;
                manager.set_credential_store(KeychainStore::new(name, url));
                if manager.initialize_from_store().await? {
                    ClientConfig::default()
                        .serve(StreamableHttpClientTransport::with_client(
                            AuthClient::new(http_client()?, manager),
                            StreamableHttpClientTransportConfig::with_uri(url.clone()),
                        ))
                        .await?
                } else {
                    ClientConfig::default()
                        .serve(StreamableHttpClientTransport::with_client(
                            http_client()?,
                            StreamableHttpClientTransportConfig::with_uri(url.clone()),
                        ))
                        .await
                        .map_err(|_| {
                            anyhow::anyhow!(
                                "Cannot connect; an authenticated server may require `login` first"
                            )
                        })?
                }
            }
        };
        Ok(Self { service })
    }
    pub async fn tools(&self) -> Result<Value> {
        Ok(serde_json::to_value(self.service.list_all_tools().await?)?)
    }
    pub async fn call(
        &self,
        name: &str,
        tool: &str,
        args: Value,
        approvals: &[String],
    ) -> Result<Value> {
        // Tool names cannot reuse connection or login consent.
        require_approval(approvals, name, &format!("tool:{tool}"))?;
        let arguments = args
            .as_object()
            .cloned()
            .context("Tool arguments must be a JSON object")?;
        // Always refresh the catalog; don't trust persisted server tool descriptions.
        if !self
            .service
            .list_all_tools()
            .await?
            .iter()
            .any(|t| t.name == tool)
        {
            bail!("Tool is not in this server's current catalog");
        }
        Ok(serde_json::to_value(
            self.service
                .call_tool(CallToolRequestParams::new(tool.to_owned()).with_arguments(arguments))
                .await?,
        )?)
    }
    pub async fn close(self) -> Result<()> {
        self.service.cancel().await?;
        Ok(())
    }
}

/// Provider-controlled OAuth with PKCE/state validation in the official MCP SDK.
/// No credential, authorization code or callback URL is written to logs.
pub async fn login(name: &str, config: &Connector, approvals: &[String]) -> Result<()> {
    require_approval(approvals, name, "login")?;
    if !cfg!(any(target_os = "macos", target_os = "windows")) {
        bail!("Persistent OAuth storage currently requires macOS or Windows");
    }
    let Connector::Http { url } = config else {
        bail!("Stdio servers use their configured environment; OAuth requires HTTP");
    };
    let connector_url = validate_url(url)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr()?.port()
    );
    let mut manager = oauth_manager(url).await?;
    manager.set_credential_store(KeychainStore::new(name, url));
    let mut state = OAuthState::Unauthorized(manager);
    state
        .start_authorization(AuthorizationRequest::new(&redirect).with_client_name("Kitsuvo"))
        .await?;
    let authorization = state.get_authorization_url().await?;
    let authorization = validate_authorization_url(&authorization, &connector_url)?;
    // Intentional browser handoff: provider scope consent must remain visible.
    webbrowser::open(authorization.as_str()).context("Cannot open the provider's consent page")?;
    let (mut stream, path) =
        tokio::time::timeout(Duration::from_secs(300), accept_callback(&listener))
            .await
            .context("Authorization timed out")??;
    let callback = format!("http://127.0.0.1:{}{path}", listener.local_addr()?.port());
    let success = state.handle_callback_url(&callback).await.is_ok();
    let body = if success {
        "Connected to Kitsuvo. You can close this tab."
    } else {
        "Authorization failed. Return to Kitsuvo and try again."
    };
    let response = format!(
        "HTTP/1.1 {}\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        if success { "200 OK" } else { "400 Bad Request" },
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    if !success {
        bail!("OAuth callback rejected");
    }
    Ok(())
}
/// Reads one request and returns it with its path when it is the provider's
/// redirect. Any other request is answered 404; a silent connection is dropped.
async fn read_callback(
    mut stream: tokio::net::TcpStream,
) -> Option<(tokio::net::TcpStream, String)> {
    // TCP reads may split the request line and headers across packets.
    let bytes = tokio::time::timeout(Duration::from_secs(10), async {
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            let size = stream.read(&mut buffer).await.ok()?;
            if size == 0 {
                return None;
            }
            bytes.extend_from_slice(&buffer[..size]);
            if bytes.len() > 8192 {
                return None;
            }
            if bytes.windows(4).any(|part| part == b"\r\n\r\n") {
                return Some(bytes);
            }
        }
    })
    .await
    .ok()??;
    let path = std::str::from_utf8(&bytes)
        .ok()?
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("GET "))
        .and_then(|line| line.split(' ').next())
        .filter(|path| path.starts_with("/callback?"))
        .map(str::to_owned);
    match path {
        Some(path) => Some((stream, path)),
        None => {
            let _ = stream
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            None
        }
    }
}

/// Waits for the provider's redirect to `/callback?…`.
///
/// A browser may first open a connection it never uses, or ask for
/// `/favicon.ico`. Taking only the first connection made such a sign-in fail,
/// so connections are read side by side and only the redirect ends the wait.
/// The caller bounds the total time; the SDK still validates state and code.
async fn accept_callback(
    listener: &tokio::net::TcpListener,
) -> Result<(tokio::net::TcpStream, String)> {
    let mut readers = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            // Bounded: further connections wait in the listen queue.
            accepted = listener.accept(), if readers.len() < 8 => {
                let (stream, _) = accepted?;
                readers.spawn(read_callback(stream));
            }
            Some(finished) = readers.join_next() => {
                if let Ok(Some(callback)) = finished {
                    return Ok(callback);
                }
            }
        }
    }
}

pub async fn disconnect(name: &str, config: &Connector) -> Result<()> {
    let Connector::Http { url } = config else {
        bail!("No OAuth credentials for a stdio connector");
    };
    KeychainStore::new(name, url).clear().await?;
    Ok(())
}

pub fn run(args: &[String]) -> Result<()> {
    let mut config = None;
    let mut approvals = Vec::new();
    let mut positional = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--config" => config = Some(iter.next().context("--config requires a path")?),
            "--approve" => approvals.push(
                iter.next()
                    .context("--approve requires connector:action")?
                    .clone(),
            ),
            _ if arg.starts_with("--") => bail!("Unknown connector option"),
            _ => positional.push(arg.as_str()),
        }
    }
    let registry = Registry::load(Path::new(config.context("Use --config <registry.json>")?))?;
    if positional.as_slice() == ["list"] {
        println!(
            "{}",
            serde_json::to_string_pretty(&registry.connectors.keys().collect::<Vec<_>>())?
        );
        return Ok(());
    }
    let [operation, name, rest @ ..] = positional.as_slice() else {
        bail!(
            "Use list, tools <name>, login <name>, disconnect <name>, or call <name> <tool> <json>"
        );
    };
    let connector = registry
        .connectors
        .get(*name)
        .context("Unknown connector")?;
    let runtime = tokio::runtime::Runtime::new()?;
    runtime.block_on(async {
        match (*operation, rest) {
            ("login", []) => login(name, connector, &approvals).await,
            ("disconnect", []) => disconnect(name, connector).await,
            ("tools", []) | ("call", [_, _]) => {
                let session = tokio::time::timeout(
                    Duration::from_secs(30),
                    Session::connect(name, connector, &approvals),
                )
                .await??;
                let result = tokio::time::timeout(Duration::from_secs(60), async {
                    if *operation == "tools" {
                        session.tools().await
                    } else {
                        let [tool, json] = rest else { unreachable!() };
                        session
                            .call(name, tool, serde_json::from_str(json)?, &approvals)
                            .await
                    }
                })
                .await
                .context("Connector operation timed out")?;
                let closed = session.close().await;
                println!("{}", serde_json::to_string_pretty(&result?)?);
                closed
            }
            _ => bail!("Invalid connector operation or arguments"),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remote_urls_cannot_downgrade_or_embed_secrets() {
        for value in [
            "http://example.com/mcp",
            "https://user:secret@example.com/mcp",
            "https://example.com/mcp?token=secret",
            "https://example.com/mcp#secret",
            "file:///tmp/server",
        ] {
            assert!(validate_url(value).is_err(), "{value}");
        }
        for value in [
            "https://example.com/mcp",
            "http://127.0.0.1:8787/mcp",
            "http://[::1]:8787/mcp",
        ] {
            assert!(validate_url(value).is_ok(), "{value}");
        }
    }
    #[test]
    fn authorization_urls_reject_unsafe_schemes_credentials_and_non_public_targets() {
        let public = validate_url("https://mcp.example.com/mcp").unwrap();
        let loopback = validate_url("http://127.0.0.1:8787/mcp").unwrap();
        assert!(validate_authorization_url(
            "https://auth.example.com/authorize?response_type=code&client_id=abc",
            &public
        )
        .is_ok());
        assert!(validate_authorization_url("https://8.8.8.8/authorize?state=1", &public).is_ok());
        let private = Url::parse("https://10.0.0.5/mcp").unwrap();
        assert!(validate_authorization_url("https://10.0.0.5/authorize?state=1", &private).is_ok());
        assert!(validate_authorization_url("https://10.0.0.6/authorize?state=1", &private).is_err());
        // Loopback HTTP is allowed only when the connector itself is loopback.
        assert!(validate_authorization_url("http://127.0.0.1:9000/authorize?state=1", &loopback).is_ok());
        assert!(validate_authorization_url("http://localhost:9000/authorize?state=1", &loopback).is_ok());
        assert!(validate_authorization_url("http://[::1]:9000/authorize?state=1", &loopback).is_ok());
        for bad in [
            "file:///Applications/Calculator.app",
            "javascript:alert(1)",
            "ms-msdt:/id",
            "http://auth.example.com/authorize",
            "http://127.0.0.1:9000/authorize",
            "https://127.0.0.1/authorize",
            "https://localhost/authorize",
            "https://sub.localhost/authorize",
            "https://192.168.1.1/authorize",
            "https://10.0.0.1/authorize",
            "https://169.254.169.254/latest/meta-data/",
            "https://100.64.0.1/authorize",
            "https://[::1]/authorize",
            "https://[::ffff:127.0.0.1]/authorize",
            "https://[fe80::1]/authorize",
            "https://[fc00::1]/authorize",
            "https://user:pass@auth.example.com/authorize",
            "https://user@auth.example.com/authorize",
            "https://auth.example.com/authorize?x=1\r\n",
        ] {
            assert!(validate_authorization_url(bad, &public).is_err(), "{bad}");
        }
        // Even for a loopback connector, private LAN IPs, non-loopback HTTP, and credentials fail.
        for bad in [
            "http://auth.example.com/authorize",
            "https://192.168.1.1/authorize",
            "https://user:pass@localhost/authorize",
            "file:///tmp/auth",
        ] {
            assert!(validate_authorization_url(bad, &loopback).is_err(), "{bad}");
        }
    }
    #[tokio::test]
    async fn oauth_callback_survives_idle_and_unrelated_browser_connections() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let started = std::time::Instant::now();
        let client = tokio::spawn(async move {
            // A speculative connection that never sends anything, kept open.
            let idle = tokio::net::TcpStream::connect(address).await.unwrap();
            let mut favicon = tokio::net::TcpStream::connect(address).await.unwrap();
            favicon
                .write_all(b"GET /favicon.ico HTTP/1.1\r\nHost: x\r\n\r\n")
                .await
                .unwrap();
            let mut reply = Vec::new();
            favicon.read_to_end(&mut reply).await.unwrap();
            assert!(reply.starts_with(b"HTTP/1.1 404 "));
            // The redirect itself, split across two packets.
            let mut callback = tokio::net::TcpStream::connect(address).await.unwrap();
            callback
                .write_all(b"GET /callback?code=abc&st")
                .await
                .unwrap();
            callback.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            callback
                .write_all(b"ate=xyz HTTP/1.1\r\nHost: x\r\n\r\n")
                .await
                .unwrap();
            (idle, callback)
        });
        let (_, path) = tokio::time::timeout(Duration::from_secs(5), accept_callback(&listener))
            .await
            .expect("an idle first connection must not block the redirect")
            .unwrap();
        assert_eq!(path, "/callback?code=abc&state=xyz");
        assert!(started.elapsed() < Duration::from_secs(5));
        drop(client.await.unwrap());
    }
    #[test]
    fn approvals_are_exact_and_do_not_cross_connectors() {
        let approvals = vec!["drive:connect".into(), "drive:search".into()];
        assert!(require_approval(&approvals, "drive", "search").is_ok());
        assert!(require_approval(&approvals, "slack", "search").is_err());
        assert!(require_approval(&approvals, "drive", "delete").is_err());
        assert!(require_approval(&["*".into()], "drive", "search").is_err());
        assert!(require_approval(&["drive:connect".into()], "drive", "tool:connect").is_err());
    }
    use rmcp::transport::auth::{
        AuthorizationMetadata, InMemoryCredentialStore, OAuthClientConfig,
    };
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }
    fn credentials(token: Value) -> StoredCredentials {
        StoredCredentials::new(
            "kitsuvo-test".into(),
            Some(serde_json::from_value(token).unwrap()),
            vec![],
            Some(now()),
        )
    }
    fn tokens(access: &str, refresh: &str) -> StoredCredentials {
        credentials(serde_json::json!({
            "access_token": access, "token_type": "Bearer",
            "expires_in": 3600, "refresh_token": refresh,
        }))
    }
    fn large_credentials(seed: char) -> String {
        // JWT access, refresh and ID tokens, as OIDC providers issue them.
        let token = |size| seed.to_string().repeat(size);
        serde_json::to_string(&credentials(serde_json::json!({
            "access_token": token(1800), "token_type": "Bearer", "expires_in": 3600,
            "refresh_token": token(900), "id_token": token(1300),
        })))
        .unwrap()
    }
    fn scratch_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "kitsuvo-connectors-{name}-{}-{nanos}",
            std::process::id()
        ))
    }
    fn metadata(origin: &str) -> AuthorizationMetadata {
        serde_json::from_value(serde_json::json!({
            "authorization_endpoint": format!("{origin}/authorize"),
            "token_endpoint": format!("{origin}/token"),
        }))
        .unwrap()
    }
    fn test_client() -> OAuthClientConfig {
        OAuthClientConfig::new("kitsuvo-test", "http://127.0.0.1/callback")
    }

    type Hook = Box<dyn FnOnce() + Send>;
    /// Windows Credential Manager's rules: one blob per name of at most 2560
    /// bytes, with passwords stored as UTF-16. `writes_left` fails later writes,
    /// and `before_chunk_read` runs once before the next chunk is read.
    #[derive(Clone, Default)]
    struct WindowsLikeStore {
        blobs: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
        writes_left: Arc<Mutex<Option<usize>>>,
        before_chunk_read: Arc<Mutex<Option<Hook>>>,
    }
    struct WindowsLikeCredential {
        store: WindowsLikeStore,
        name: String,
    }
    impl keyring::credential::CredentialApi for WindowsLikeCredential {
        fn set_password(&self, password: &str) -> keyring::Result<()> {
            let blob: Vec<u8> = password.encode_utf16().flat_map(u16::to_le_bytes).collect();
            self.set_secret(&blob)
        }
        fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
            if secret.len() > chunked::CHUNK_BYTES {
                return Err(keyring::Error::TooLong("secret".into(), 2560));
            }
            if let Some(left) = self.store.writes_left.lock().unwrap().as_mut() {
                if *left == 0 {
                    return Err(keyring::Error::NoStorageAccess("write failed".into()));
                }
                *left -= 1;
            }
            let mut blobs = self.store.blobs.lock().unwrap();
            blobs.insert(self.name.clone(), secret.to_vec());
            Ok(())
        }
        fn get_password(&self) -> keyring::Result<String> {
            let blob = self.get_secret()?;
            let units: Vec<u16> = blob
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16(&units).map_err(|_| keyring::Error::BadEncoding(blob))
        }
        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            if self.name.contains('#') {
                let hook = self.store.before_chunk_read.lock().unwrap().take();
                if let Some(hook) = hook {
                    hook();
                }
            }
            let blobs = self.store.blobs.lock().unwrap();
            blobs
                .get(&self.name)
                .cloned()
                .ok_or(keyring::Error::NoEntry)
        }
        fn delete_credential(&self) -> keyring::Result<()> {
            let mut blobs = self.store.blobs.lock().unwrap();
            blobs
                .remove(&self.name)
                .map(drop)
                .ok_or(keyring::Error::NoEntry)
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }
    impl WindowsLikeStore {
        fn entry(&self) -> impl Fn(&str) -> Result<keyring::Entry, AuthError> + '_ {
            |name| {
                Ok(keyring::Entry::new_with_credential(Box::new(
                    WindowsLikeCredential {
                        store: self.clone(),
                        name: name.to_owned(),
                    },
                )))
            }
        }
        fn names(&self) -> Vec<String> {
            self.blobs.lock().unwrap().keys().cloned().collect()
        }
    }

    #[test]
    fn windows_sized_credentials_round_trip_in_chunks() {
        let store = WindowsLikeStore::default();
        let entry = store.entry();
        let account = "svc:https://mcp.example.com/mcp";
        let large = large_credentials('a');
        assert!(large.len() > 3 * 1024);
        // The single entry earlier releases wrote cannot hold these credentials.
        assert!(entry(account).unwrap().set_password(&large).is_err());

        chunked::save(&entry, account, &large).unwrap();
        let loaded = chunked::load(&entry, account).unwrap().unwrap();
        assert_eq!(loaded, large);
        assert!(serde_json::from_str::<StoredCredentials>(&loaded).is_ok());
        assert!(store.names().len() > 2);

        // A smaller refresh response replaces them and removes every old chunk.
        let small = serde_json::to_string(&tokens("access", "refresh")).unwrap();
        chunked::save(&entry, account, &small).unwrap();
        assert_eq!(chunked::load(&entry, account).unwrap(), Some(small.clone()));
        assert_eq!(store.names().len(), 2);

        chunked::save(&entry, account, &large).unwrap();
        assert_eq!(chunked::load(&entry, account).unwrap(), Some(large));
        chunked::clear(&entry, account).unwrap();
        assert!(store.names().is_empty());
        assert_eq!(chunked::load(&entry, account).unwrap(), None);

        // Credentials saved whole, before chunking, still load and clear.
        entry(account).unwrap().set_password(&small).unwrap();
        assert_eq!(chunked::load(&entry, account).unwrap(), Some(small));
        chunked::clear(&entry, account).unwrap();
        assert!(store.names().is_empty());
    }

    #[test]
    fn interrupted_windows_save_keeps_the_previous_credentials() {
        let store = WindowsLikeStore::default();
        let entry = store.entry();
        let account = "svc:https://mcp.example.com/mcp";
        let first = large_credentials('a');
        chunked::save(&entry, account, &first).unwrap();

        // The write of a rotated token fails after two of its chunks.
        *store.writes_left.lock().unwrap() = Some(2);
        assert!(chunked::save(&entry, account, &large_credentials('b')).is_err());
        assert_eq!(chunked::load(&entry, account).unwrap(), Some(first));

        *store.writes_left.lock().unwrap() = None;
        let next = serde_json::to_string(&tokens("access", "refresh")).unwrap();
        chunked::save(&entry, account, &next).unwrap();
        assert_eq!(chunked::load(&entry, account).unwrap(), Some(next));
        // Neither the earlier set nor the partial write is left behind.
        assert_eq!(store.names().len(), 2);
    }

    #[test]
    fn windows_load_survives_a_concurrent_save_switching_sets() {
        let store = WindowsLikeStore::default();
        let account = "svc:https://mcp.example.com/mcp";
        let rotated = large_credentials('b');
        chunked::save(&store.entry(), account, &large_credentials('a')).unwrap();
        // Another process saves rotated credentials, and deletes the set this
        // load found in the header, before this load reads the chunks.
        let (other, saved) = (store.clone(), rotated.clone());
        *store.before_chunk_read.lock().unwrap() = Some(Box::new(move || {
            chunked::save(&other.entry(), account, &saved).unwrap();
        }));
        assert_eq!(
            chunked::load(&store.entry(), account).unwrap(),
            Some(rotated)
        );
        assert!(store.before_chunk_read.lock().unwrap().is_none());
    }

    #[test]
    fn disconnect_removes_chunks_after_a_gap_left_by_a_failed_deletion() {
        let store = WindowsLikeStore::default();
        let entry = store.entry();
        let account = "svc:https://mcp.example.com/mcp";
        chunked::save(&entry, account, &large_credentials('a')).unwrap();
        assert!(store.names().len() >= 3, "a header and at least two chunks");
        // An earlier deletion removed the first chunk, then failed.
        entry(&format!("{account}#0.0"))
            .unwrap()
            .delete_credential()
            .unwrap();
        chunked::clear(&entry, account).unwrap();
        assert!(store.names().is_empty(), "left behind: {:?}", store.names());
    }

    #[test]
    fn a_held_refresh_lock_times_out_instead_of_waiting_forever() {
        let dir = scratch_dir("lock-wait");
        let path = dir.join("held.lock");
        let held = lock_file(&path, Duration::ZERO).unwrap();
        let started = std::time::Instant::now();
        let error = lock_file(&path, Duration::from_millis(200)).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
        drop(held);
        assert!(lock_file(&path, Duration::from_millis(200)).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn refresh_without_a_lock_folder_proceeds_uncoordinated() {
        let store = KeychainStore {
            account: "svc:https://mcp.example.com/mcp".into(),
            locks: None,
        };
        assert!(store.acquire_refresh_guard().await.unwrap().is_none());
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_credential_manager_keeps_large_oauth_credentials() {
        let store = KeychainStore::new(
            &format!("kitsuvo-test-{}", std::process::id()),
            "https://mcp.example.com/mcp",
        );
        let large = large_credentials('w');
        store
            .save(serde_json::from_str(&large).unwrap())
            .await
            .unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(serde_json::to_string(&loaded).unwrap(), large);
        store.clear().await.unwrap();
        assert!(store.load().await.unwrap().is_none());
    }

    /// Answers each request, on its own connection, with `respond(body)`
    /// after a delay that leaves room for a competing request.
    async fn serve_oauth(
        listener: tokio::net::TcpListener,
        respond: impl Fn(&str) -> (u16, Value) + Send + Sync + 'static,
    ) {
        let respond = Arc::new(respond);
        while let Ok((mut stream, _)) = listener.accept().await {
            let respond = respond.clone();
            tokio::spawn(async move {
                let mut bytes = Vec::new();
                let mut buffer = [0u8; 4096];
                let body = loop {
                    let size = stream.read(&mut buffer).await.ok()?;
                    if size == 0 {
                        return None;
                    }
                    bytes.extend_from_slice(&buffer[..size]);
                    let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
                    let length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if bytes.len() >= end + 4 + length {
                        break String::from_utf8_lossy(&bytes[end + 4..end + 4 + length])
                            .into_owned();
                    }
                };
                let (status, json) = respond(&body);
                tokio::time::sleep(Duration::from_millis(150)).await;
                let payload = json.to_string();
                let response = format!(
                    "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                stream.write_all(response.as_bytes()).await.ok()
            });
        }
    }

    /// One credential entry shared by several processes, which coordinate
    /// through `KeychainStore`'s refresh lock.
    struct SharedEntry {
        credentials: Arc<Mutex<Option<StoredCredentials>>>,
        keychain: KeychainStore,
    }
    #[async_trait::async_trait]
    impl CredentialStore for SharedEntry {
        async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
            Ok(self.credentials.lock().unwrap().clone())
        }
        async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
            *self.credentials.lock().unwrap() = Some(credentials);
            Ok(())
        }
        async fn clear(&self) -> Result<(), AuthError> {
            *self.credentials.lock().unwrap() = None;
            Ok(())
        }
        async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
            self.keychain.acquire_refresh_guard().await
        }
    }

    #[tokio::test]
    async fn concurrent_refreshes_never_present_a_rotated_refresh_token_twice() {
        // The provider rotates refresh tokens and rejects any reuse (RFC 9700).
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let presented = Arc::new(Mutex::new(Vec::<String>::new()));
        let current = Arc::new(Mutex::new(String::from("refresh-0")));
        let (seen, valid) = (presented.clone(), current.clone());
        tokio::spawn(serve_oauth(listener, move |body| {
            let token = body
                .split('&')
                .find_map(|pair| pair.strip_prefix("refresh_token="))
                .unwrap_or_default()
                .to_owned();
            let mut seen = seen.lock().unwrap();
            seen.push(token.clone());
            let mut valid = valid.lock().unwrap();
            if token != *valid {
                return (400, serde_json::json!({"error": "invalid_grant"}));
            }
            *valid = format!("refresh-{}", seen.len());
            (
                200,
                serde_json::json!({
                    "access_token": format!("access-{}", seen.len()), "token_type": "Bearer",
                    "expires_in": 3600, "refresh_token": valid.as_str(),
                }),
            )
        }));
        let locks = scratch_dir("refresh-locks");
        let shared = Arc::new(Mutex::new(Some(tokens("access-0", "refresh-0"))));
        let mut processes = Vec::new();
        for _ in 0..2 {
            let mut manager = oauth_manager(&format!("{origin}/mcp")).await.unwrap();
            manager.set_metadata(metadata(&origin));
            manager.configure_client(test_client()).unwrap();
            manager.set_credential_store(SharedEntry {
                credentials: shared.clone(),
                keychain: KeychainStore {
                    account: format!("svc:{origin}/mcp"),
                    locks: Some(locks.clone()),
                },
            });
            processes.push(manager);
        }
        let (first, second) = tokio::time::timeout(Duration::from_secs(20), async {
            tokio::join!(processes[0].refresh_token(), processes[1].refresh_token())
        })
        .await
        .unwrap();
        let _ = std::fs::remove_dir_all(&locks);
        let presented = presented.lock().unwrap().clone();
        assert!(first.is_ok() && second.is_ok(), "presented {presented:?}");
        assert_eq!(presented, ["refresh-0", "refresh-1"]);
    }

    #[tokio::test]
    async fn oauth_requests_refuse_names_resolving_to_internal_addresses() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let reached = Arc::new(AtomicUsize::new(0));
        let connections = reached.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                connections.fetch_add(1, Ordering::SeqCst);
                drop(stream);
            }
        });
        // A public MCP server names a token endpoint whose host resolves to
        // the user's machine. `localhost` stands in for a rebinding or
        // internal DNS name, which no check of the host string catches.
        for filtered in [true, false] {
            let mut manager = oauth_manager("https://mcp.example.com/mcp").await.unwrap();
            if !filtered {
                // The custom client earlier releases passed does reach it.
                manager.with_client(http_client().unwrap()).unwrap();
            }
            manager.set_metadata(metadata(&format!("http://localhost:{port}")));
            manager.configure_client(test_client()).unwrap();
            let store = InMemoryCredentialStore::new();
            store.save(tokens("access", "refresh")).await.unwrap();
            manager.set_credential_store(store);
            let refreshed = tokio::time::timeout(Duration::from_secs(20), manager.refresh_token())
                .await
                .unwrap();
            assert!(refreshed.is_err());
            assert_eq!(reached.load(Ordering::SeqCst) > 0, !filtered, "{filtered}");
        }
    }
    #[test]
    fn malformed_process_configs_are_rejected() {
        assert!(
            Connector::Stdio {
                command: "\n".into(),
                args: vec![],
                pass_env: vec![]
            }
            .validate()
            .is_err()
        );
        assert!(
            Connector::Stdio {
                command: "node".into(),
                args: vec![],
                pass_env: vec!["KEY=secret".into()]
            }
            .validate()
            .is_err()
        );
    }
}
