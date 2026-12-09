//! Embedded OpenHorn API server lifecycle manager for standalone desktop bundles.
//!
//! When the desktop app starts:
//! 1. If `OPENHORN_EXTERNAL_SERVER=1` is set, or if `127.0.0.1:3002` is already
//!    listening (e.g., `pnpm dev:server` or a user-managed Docker container), we
//!    reuse the existing server and never spawn a duplicate.
//! 2. Otherwise we spawn the bundled `openhorn-server` sidecar binary, store its
//!    SQLite database + attachments inside the OS app data directory, and generate
//!    persistent 32-byte random secrets (`ENCRYPTION_KEY`, `JWT_SECRET`) on first
//!    launch.
//! 3. On window close / app exit we cleanly terminate only the server child we
//!    spawned (never an external server).

use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

const DEFAULT_SERVER_PORT: u16 = 3002;
const SERVER_READY_TIMEOUT: Duration = Duration::from_secs(5);
const SERVER_READY_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Default)]
pub struct ManagedServerState {
    child: Mutex<Option<CommandChild>>,
}

#[derive(Serialize, Deserialize)]
struct PersistedSecrets {
    encryption_key: String,
    jwt_secret: String,
}

fn random_hex(bytes_len: usize) -> String {
    let mut bytes = vec![0u8; bytes_len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn is_port_listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok()
}

fn load_or_create_secrets(app_data_dir: &Path) -> Result<PersistedSecrets, String> {
    let secrets_path = app_data_dir.join("server-secrets.json");
    if let Ok(raw) = fs::read_to_string(&secrets_path) {
        if let Ok(parsed) = serde_json::from_str::<PersistedSecrets>(&raw) {
            if !parsed.encryption_key.is_empty() && !parsed.jwt_secret.is_empty() {
                return Ok(parsed);
            }
        }
    }

    fs::create_dir_all(app_data_dir).map_err(|e| e.to_string())?;
    let secrets = PersistedSecrets {
        encryption_key: random_hex(32),
        jwt_secret: random_hex(32),
    };
    let body = serde_json::to_string_pretty(&secrets).map_err(|e| e.to_string())?;

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&secrets_path)
            .map_err(|e| e.to_string())?;
        file.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&secrets_path, body).map_err(|e| e.to_string())?;
    }

    Ok(secrets)
}

fn resolve_server_data_dir(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("unable to resolve app_data_dir: {e}"))?;
    let server_data_dir = app_data_dir.join("server-data");
    fs::create_dir_all(&server_data_dir).map_err(|e| e.to_string())?;
    Ok((app_data_dir, server_data_dir))
}

/// Starts the bundled `openhorn-server` binary if no local server is already
/// listening on port 3002. Non-blocking: logs failures instead of crashing the
/// window so dev setups or custom remote backends continue working.
pub fn ensure_embedded_server(app: &AppHandle) {
    if std::env::var("OPENHORN_EXTERNAL_SERVER")
        .map(|v| v.trim() == "1")
        .unwrap_or(false)
    {
        return;
    }

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_SERVER_PORT);

    if is_port_listening(port) {
        log::info!("[embedded-server] port {} already listening; reusing external server", port);
        return;
    }

    let (app_data_dir, server_data_dir) = match resolve_server_data_dir(app) {
        Ok(dirs) => dirs,
        Err(err) => {
            log::warn!("[embedded-server] failed to prepare data dir: {}", err);
            return;
        }
    };

    let secrets = match load_or_create_secrets(&app_data_dir) {
        Ok(s) => s,
        Err(err) => {
            log::warn!("[embedded-server] failed to initialize secrets: {}", err);
            return;
        }
    };

    let db_path = server_data_dir.join("openhorn.db");
    let db_url = format!("file:{}", db_path.to_string_lossy());
    let data_dir_str = server_data_dir.to_string_lossy().into_owned();

    let cmd = match app.shell().sidecar("openhorn-server") {
        Ok(c) => c,
        Err(err) => {
            log::warn!("[embedded-server] sidecar binary unavailable: {}", err);
            return;
        }
    };

    let spawned = cmd
        .current_dir(&server_data_dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("NODE_ENV", "production")
        .env("OPENHORN_PARENT_WATCH", "1")
        .env("OPENHORN_DATA_DIR", &data_dir_str)
        .env("DATABASE_URL", &db_url)
        .env("ENCRYPTION_KEY", &secrets.encryption_key)
        .env("JWT_SECRET", &secrets.jwt_secret)
        .spawn();

    match spawned {
        Ok((mut rx, child)) => {
            let state = app.state::<ManagedServerState>();
            if let Ok(mut guard) = state.child.lock() {
                *guard = Some(child);
            }
            let exited = Arc::new(AtomicBool::new(false));
            let exited_watcher = Arc::clone(&exited);
            // Drain stdout/stderr asynchronously so pipes never fill up and stall the child.
            tauri::async_runtime::spawn(async move {
                use tauri_plugin_shell::process::CommandEvent;
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stderr(line) => {
                            let msg = String::from_utf8_lossy(&line);
                            let trimmed = msg.trim();
                            if !trimmed.is_empty() {
                                log::warn!("[embedded-server][stderr] {}", trimmed);
                            }
                        }
                        CommandEvent::Terminated(payload) => {
                            exited_watcher.store(true, Ordering::SeqCst);
                            log::info!("[embedded-server] exited with code {:?}", payload.code);
                            break;
                        }
                        _ => {}
                    }
                }
            });
            let ready = wait_for_port_ready(
                port,
                &exited,
                SERVER_READY_TIMEOUT,
                SERVER_READY_POLL_INTERVAL,
            );
            if ready {
                log::info!(
                    "[embedded-server] bundled server ready on 127.0.0.1:{}",
                    port
                );
            } else {
                log::warn!(
                    "[embedded-server] bundled server did not become ready on 127.0.0.1:{} within {:?}",
                    port,
                    SERVER_READY_TIMEOUT
                );
            }
        }
        Err(err) => {
            log::warn!("[embedded-server] failed to spawn bundled server: {}", err);
        }
    }
}

/// Polls until `127.0.0.1:<port>` accepts a TCP connection, `exited` becomes
/// true, or `timeout` elapses. Waiting briefly before the main webview loads
/// avoids flashing a transient "backend disconnected" banner during cold start.
fn wait_for_port_ready(
    port: u16,
    exited: &AtomicBool,
    timeout: Duration,
    poll_interval: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if is_port_listening(port) {
            return true;
        }
        if exited.load(Ordering::SeqCst) || Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(poll_interval);
    }
}

/// Terminates the managed embedded server if this desktop instance spawned one.
pub fn shutdown_embedded_server(app: &AppHandle) {
    let state = app.state::<ManagedServerState>();
    let child = state.child.lock().ok().and_then(|mut guard| guard.take());
    if let Some(child) = child {
        let _ = child.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn load_or_create_secrets_persists_valid_hex_keys() {
        let dir = std::env::temp_dir().join(format!(
            "openhorn-server-secrets-test-{}-{}",
            std::process::id(),
            random_hex(4)
        ));
        let first = load_or_create_secrets(&dir).expect("should create secrets");
        assert_eq!(first.encryption_key.len(), 64);
        assert_eq!(first.jwt_secret.len(), 64);
        assert_ne!(first.encryption_key, first.jwt_secret);

        let second = load_or_create_secrets(&dir).expect("should reload persisted secrets");
        assert_eq!(second.encryption_key, first.encryption_key);
        assert_eq!(second.jwt_secret, first.jwt_secret);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = fs::metadata(dir.join("server-secrets.json")).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wait_for_port_ready_detects_listening_socket_and_early_exit() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        let exited = AtomicBool::new(false);

        assert!(wait_for_port_ready(
            port,
            &exited,
            Duration::from_millis(300),
            Duration::from_millis(10)
        ));

        drop(listener);
        exited.store(true, Ordering::SeqCst);
        let started = Instant::now();
        assert!(!wait_for_port_ready(
            port,
            &exited,
            Duration::from_secs(2),
            Duration::from_millis(10)
        ));
        assert!(started.elapsed() < Duration::from_millis(500));
    }
}
