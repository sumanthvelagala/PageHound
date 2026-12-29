use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;

const HTTP_PORT: u16 = 47473;

struct DaemonState {
    child: Option<std::process::Child>,
    socket_path: PathBuf,
    data_dir: PathBuf,
    http_port: u16,
    ui_dir: PathBuf,
}

impl DaemonState {
    fn is_running(&self) -> bool {
        let ready = self.socket_path.with_extension("sock.ready");
        if !ready.exists() {
            return false;
        }
        #[cfg(unix)]
        { std::os::unix::net::UnixStream::connect(&self.socket_path).is_ok() }
        #[cfg(not(unix))]
        { ready.exists() }
    }

    fn start(&mut self, daemon_bin: &PathBuf) -> Result<(), String> {
        if self.is_running() {
            return Ok(());
        }
        // Remove stale ready file if present
        let ready = self.socket_path.with_extension("sock.ready");
        let _ = std::fs::remove_file(&ready);

        let child = std::process::Command::new(daemon_bin)
            .env("PAGEHOUND_SOCKET",   &self.socket_path)
            .env("PAGEHOUND_DATA_DIR", &self.data_dir)
            .env("PAGEHOUND_PORT",     &self.http_port.to_string())
            .env("PAGEHOUND_UI_DIR",   &self.ui_dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to start daemon: {e}"))?;

        self.child = Some(child);

        // Wait up to 5s for .ready file
        for _ in 0..50 {
            if ready.exists() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err("daemon did not become ready in time".into())
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(&self.socket_path);
        let ready = self.socket_path.with_extension("sock.ready");
        let _ = std::fs::remove_file(&ready);
    }
}

type SharedState = Arc<Mutex<DaemonState>>;

fn daemon_bin_path(app: &AppHandle) -> PathBuf {
    let bin = app.path()
        .resource_dir()
        .unwrap()
        .join("bin")
        .join("pagehound-daemon");
    if cfg!(windows) { bin.with_extension("exe") } else { bin }
}

fn ui_dir_path(app: &AppHandle) -> PathBuf {
    app.path()
        .resource_dir()
        .unwrap()
        .join("ui")
}

fn pagehound_dir() -> PathBuf {
    dirs::home_dir().unwrap().join(".pagehound")
}

fn open_or_focus_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    } else {
        // Use Tauri's built-in asset serving (frontendDist = ../ui).
        // Intercept close → hide so the tray icon stays alive.
        let _ = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("app.html".into()))
            .title("PageHound")
            .inner_size(1280.0, 860.0)
            .build();
    }
}

fn update_tray(app: &AppHandle, running: bool) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_menu(Some(build_menu(app, running)));
        let _ = tray.set_tooltip(Some(if running { "PageHound — running" } else { "PageHound — stopped" }));
    }
}

fn build_menu(app: &AppHandle, running: bool) -> Menu<tauri::Wry> {
    let status_text = if running { "● PageHound — running" } else { "○ PageHound — stopped" };
    let status = MenuItem::with_id(app, "status", status_text, false, None::<&str>).unwrap();
    let sep1 = PredefinedMenuItem::separator(app).unwrap();
    let open = MenuItem::with_id(app, "open", "Open App →", true, None::<&str>).unwrap();
    let sep2 = PredefinedMenuItem::separator(app).unwrap();
    let toggle = if running {
        MenuItem::with_id(app, "toggle", "Stop Daemon", true, None::<&str>).unwrap()
    } else {
        MenuItem::with_id(app, "toggle", "Start Daemon", true, None::<&str>).unwrap()
    };
    let restart = MenuItem::with_id(app, "restart", "Restart Daemon", running, None::<&str>).unwrap();
    let sep3 = PredefinedMenuItem::separator(app).unwrap();
    let show_dir = MenuItem::with_id(app, "show_dir", "Show Data Folder", true, None::<&str>).unwrap();
    let sep4 = PredefinedMenuItem::separator(app).unwrap();
    let quit = MenuItem::with_id(app, "quit", "Quit PageHound", true, None::<&str>).unwrap();

    Menu::with_items(app, &[&status, &sep1, &open, &sep2, &toggle, &restart, &sep3, &show_dir, &sep4, &quit]).unwrap()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let ph_dir = pagehound_dir();
    std::fs::create_dir_all(&ph_dir).ok();

    let socket_path = ph_dir.join("bridge.sock");
    let data_dir    = ph_dir.clone();

    // State is initialized with placeholder ui_dir; real path is set in setup
    // once AppHandle is available.
    let state: SharedState = Arc::new(Mutex::new(DaemonState {
        child: None,
        socket_path,
        data_dir,
        http_port: HTTP_PORT,
        ui_dir: PathBuf::new(), // filled in setup() when AppHandle is ready
    }));

    tauri::Builder::default()
        // Hide window instead of quitting when the user clicks the close button,
        // so the tray icon stays alive.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                window.hide().ok();
                api.prevent_close();
            }
        })
        .plugin(tauri_plugin_log::Builder::default().level(log::LevelFilter::Info).build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_opener::init())
        .setup({
            let state = Arc::clone(&state);
            move |app| {
                // macOS: run as an accessory (no dock icon) so windows/menus
                // always appear in front of whatever app the user is in.
                #[cfg(target_os = "macos")]
                let _ = app.handle().set_activation_policy(tauri::ActivationPolicy::Accessory);

                let app_handle = app.handle().clone();
                let daemon_bin = daemon_bin_path(&app_handle);
                // Set ui_dir now that AppHandle is available
                state.lock().unwrap().ui_dir = ui_dir_path(&app_handle);

                // Build initial tray (stopped state)
                let menu = build_menu(&app_handle, false);
                TrayIconBuilder::with_id("main")
                    .icon(app.default_window_icon().unwrap().clone())
                    .menu(&menu)
                    .tooltip("PageHound — stopped")
                    .on_menu_event({
                        let state = Arc::clone(&state);
                        let app_handle = app_handle.clone();
                        let daemon_bin = daemon_bin.clone();
                        move |_tray, event: MenuEvent| {
                            handle_menu(&app_handle, &state, &daemon_bin, &event.id.0);
                        }
                    })
                    .on_tray_icon_event(|_tray, _event| {})
                    .build(app)?;

                // Auto-start the daemon
                {
                    let mut s = state.lock().unwrap();
                    if s.start(&daemon_bin).is_ok() {
                        drop(s);
                        update_tray(&app_handle, true);
                    }
                }

                Ok(())
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running PageHound");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn make_state(dir: &TempDir) -> DaemonState {
        let socket = dir.path().join("bridge.sock");
        DaemonState {
            child: None,
            socket_path: socket,
            data_dir: dir.path().to_path_buf(),
            http_port: HTTP_PORT,
            ui_dir: dir.path().join("ui"),
        }
    }

    #[test]
    fn is_running_false_when_no_ready_file() {
        let dir = TempDir::new().unwrap();
        let s = make_state(&dir);
        assert!(!s.is_running());
    }

    #[test]
    fn is_running_false_when_ready_exists_but_no_socket() {
        let dir = TempDir::new().unwrap();
        let s = make_state(&dir);
        // Write .ready file but no actual socket
        let ready = s.socket_path.with_extension("sock.ready");
        fs::write(&ready, "12345").unwrap();
        // No real socket listener → connect fails → is_running = false
        assert!(!s.is_running());
    }

    #[test]
    fn stop_cleans_up_files() {
        let dir = TempDir::new().unwrap();
        let mut s = make_state(&dir);
        // Create fake socket + ready files
        fs::write(&s.socket_path, "").unwrap();
        let ready = s.socket_path.with_extension("sock.ready");
        fs::write(&ready, "99999").unwrap();

        s.stop();

        assert!(!s.socket_path.exists(), "socket file should be removed");
        assert!(!ready.exists(), "ready file should be removed");
    }

    #[test]
    fn stop_is_idempotent_with_no_child() {
        let dir = TempDir::new().unwrap();
        let mut s = make_state(&dir);
        // No child process, no files — should not panic
        s.stop();
        s.stop();
    }

    #[test]
    fn start_fails_gracefully_with_missing_binary() {
        let dir = TempDir::new().unwrap();
        let mut s = make_state(&dir);
        let missing = dir.path().join("nonexistent-binary");
        let err = s.start(&missing).unwrap_err();
        assert!(err.contains("failed to start daemon"), "got: {err}");
    }

    #[test]
    fn pagehound_dir_contains_pagehound() {
        let dir = pagehound_dir();
        assert!(dir.to_string_lossy().contains(".pagehound"));
    }
}

fn handle_menu(app: &AppHandle, state: &SharedState, daemon_bin: &PathBuf, id: &str) {
    match id {
        "open" => {
            open_or_focus_window(app);
        }
        "toggle" => {
            let mut s = state.lock().unwrap();
            let running = s.is_running();
            if running {
                s.stop();
                drop(s);
                update_tray(app, false);
            } else {
                match s.start(daemon_bin) {
                    Ok(_) => { drop(s); update_tray(app, true); }
                    Err(e) => { log::error!("start failed: {e}"); }
                }
            }
        }
        "restart" => {
            let mut s = state.lock().unwrap();
            s.stop();
            match s.start(daemon_bin) {
                Ok(_) => { drop(s); update_tray(app, true); }
                Err(e) => { log::error!("restart failed: {e}"); drop(s); update_tray(app, false); }
            }
        }
        "show_dir" => {
            let dir = pagehound_dir();
            app.opener().reveal_item_in_dir(&dir).ok();
        }
        "quit" => {
            state.lock().unwrap().stop();
            app.exit(0);
        }
        _ => {}
    }
}
