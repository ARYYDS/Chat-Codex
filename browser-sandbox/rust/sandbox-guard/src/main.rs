mod acl_path;
mod cleaner;
mod job;
mod lock;
#[cfg(feature = "egress-proxy")]
mod proxy;

use std::io::{self, BufRead, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::acl_path::{apply_profile_acl, check_path_in_root};
use crate::cleaner::cleanup_dir;
use crate::job::{EventEmitter, SpawnRequest, SupervisedJob};

fn write_json_line(out: &Arc<Mutex<io::Stdout>>, val: &Value) {
    if let Ok(mut guard) = out.lock() {
        let _ = writeln!(guard, "{val}");
        let _ = guard.flush();
    }
}

fn attach_id(mut val: Value, id: Option<&Value>) -> Value {
    if let Some(req_id) = id
        && let Some(obj) = val.as_object_mut()
    {
        obj.insert("id".to_string(), req_id.clone());
    }
    val
}

fn run_supervise() -> ExitCode {
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let emitter_out = Arc::clone(&stdout);
    let emitter: EventEmitter = Arc::new(move |ev: Value| {
        write_json_line(&emitter_out, &ev);
    });

    let mut active_job: Option<SupervisedJob> = None;
    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                write_json_line(
                    &stdout,
                    &json!({"error": "INVALID_JSON", "message": e.to_string()}),
                );
                continue;
            }
        };
        let req_id = req.get("id");
        let Some(op) = req.get("op").and_then(|v| v.as_str()) else {
            write_json_line(
                &stdout,
                &attach_id(
                    json!({"error": "MISSING_OP", "message": "request must contain string 'op'"}),
                    req_id,
                ),
            );
            continue;
        };

        let reply = match op {
            "spawn" => {
                if active_job.is_some() {
                    json!({"error": "ALREADY_SPAWNED", "message": "a supervised job is already active"})
                } else {
                    match serde_json::from_value::<SpawnRequest>(req.clone()) {
                        Ok(spawn_req) => {
                            match SupervisedJob::spawn(&spawn_req, Arc::clone(&emitter)) {
                                Ok((sup, ev)) => {
                                    active_job = Some(sup);
                                    serde_json::to_value(ev).unwrap_or_else(|_| json!({"event": "spawned"}))
                                }
                                Err(err) => {
                                    let mut obj = json!({
                                        "error": err.code,
                                        "message": err.message
                                    });
                                    if let Some(p) = err.path
                                        && let Some(m) = obj.as_object_mut()
                                    {
                                        m.insert("path".to_string(), Value::String(p));
                                    }
                                    obj
                                }
                            }
                        }
                        Err(e) => json!({"error": "INVALID_SPAWN_REQUEST", "message": e.to_string()}),
                    }
                }
            }
            "stats" => match active_job.as_ref() {
                Some(job) => match job.stats() {
                    Ok(st) => serde_json::to_value(st).unwrap_or_else(|_| json!({})),
                    Err(e) => json!({"error": e.code, "message": e.message}),
                },
                None => json!({
                    "pids": [],
                    "activeProcesses": 0,
                    "totalWorkingSetBytes": 0,
                    "peakJobMemoryBytes": 0,
                    "perPid": []
                }),
            },
            "stop" => {
                let graceful_ms = req
                    .get("gracefulWaitMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(2000);
                match active_job.take() {
                    Some(mut job) => match job.stop(graceful_ms) {
                        Ok(ev) => serde_json::to_value(ev).unwrap_or_else(|_| json!({"event": "stopped"})),
                        Err(e) => json!({"error": e.code, "message": e.message}),
                    },
                    None => json!({
                        "event": "stopped",
                        "forced": false,
                        "elapsedMs": 0,
                        "remainingPids": 0
                    }),
                }
            }
            "cleanup" => {
                let root = req.get("root").and_then(|v| v.as_str()).unwrap_or("");
                let dir = req.get("dir").and_then(|v| v.as_str()).unwrap_or("");
                let res = cleanup_dir(root, dir);
                serde_json::to_value(res).unwrap_or_else(|_| json!({"event": "cleaned", "ok": false}))
            }
            "acl" => {
                let dir = req.get("dir").and_then(|v| v.as_str()).unwrap_or("");
                match apply_profile_acl(dir) {
                    Ok(res) => serde_json::to_value(res).unwrap_or_else(|_| json!({"ok": true})),
                    Err(e) => json!({"ok": false, "error": e.code, "message": e.message}),
                }
            }
            "path-check" | "pathCheck" => {
                let root = req.get("root").and_then(|v| v.as_str()).unwrap_or("");
                let target = req.get("target").and_then(|v| v.as_str()).unwrap_or("");
                match check_path_in_root(root, target) {
                    Ok(res) => serde_json::to_value(res).unwrap_or_else(|_| json!({"ok": true})),
                    Err(e) => json!({"ok": false, "error": e.code, "message": e.message}),
                }
            }
            "ping" => json!({"event": "pong"}),
            "exit" | "quit" => {
                if let Some(mut job) = active_job.take() {
                    let _ = job.stop(0);
                }
                write_json_line(&stdout, &attach_id(json!({"event": "exiting"}), req_id));
                break;
            }
            other => json!({"error": "UNKNOWN_OP", "message": format!("unknown op '{other}'")}),
        };

        write_json_line(&stdout, &attach_id(reply, req_id));
    }

    // Ensure Job Object & lock are cleanly torn down on stdin EOF.
    if let Some(mut job) = active_job.take() {
        let _ = job.stop(0);
    }
    ExitCode::SUCCESS
}

fn parse_flag_value(args: &[String], flag: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            return args.get(i + 1).cloned();
        }
        if let Some(v) = args[i].strip_prefix(&format!("{flag}=")) {
            return Some(v.to_string());
        }
        i += 1;
    }
    None
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first().map(String::as_str) else {
        eprintln!("Usage: sandbox-guard <supervise|cleanup|acl|path-check|proxy> [options]");
        return ExitCode::from(2);
    };
    let rest = &args[1..];

    match cmd {
        "--version" | "-V" => {
            println!("sandbox-guard {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        "--help" | "-h" => {
            println!("sandbox-guard {}", env!("CARGO_PKG_VERSION"));
            println!("Subcommands:");
            println!("  supervise");
            println!("  cleanup --root <root> --dir <dir>");
            println!("  acl --dir <dir>");
            println!("  path-check --root <root> --target <target>");
            println!("  proxy --listen 127.0.0.1:0 [--allow-file <scope.json>] [--auth-token <token>]");
            ExitCode::SUCCESS
        }
        "supervise" => run_supervise(),
        "cleanup" => {
            let root = parse_flag_value(rest, "--root").unwrap_or_default();
            let dir = parse_flag_value(rest, "--dir").unwrap_or_default();
            let res = cleanup_dir(&root, &dir);
            println!("{}", serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()));
            if res.ok { ExitCode::SUCCESS } else { ExitCode::from(1) }
        }
        "acl" => {
            let dir = parse_flag_value(rest, "--dir").unwrap_or_default();
            match apply_profile_acl(&dir) {
                Ok(res) => {
                    println!("{}", serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()));
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    println!("{}", json!({"ok": false, "error": e.code, "message": e.message}));
                    ExitCode::from(1)
                }
            }
        }
        "path-check" => {
            let root = parse_flag_value(rest, "--root").unwrap_or_default();
            let target = parse_flag_value(rest, "--target").unwrap_or_default();
            match check_path_in_root(&root, &target) {
                Ok(res) => {
                    println!("{}", serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()));
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    println!("{}", json!({"ok": false, "error": e.code, "message": e.message}));
                    ExitCode::from(1)
                }
            }
        }
        #[cfg(feature = "egress-proxy")]
        "proxy" => {
            let listen_str = parse_flag_value(rest, "--listen")
                .unwrap_or_else(|| "127.0.0.1:0".to_string());
            let listen: SocketAddr = match listen_str.parse() {
                Ok(a) => a,
                Err(e) => {
                    println!("{}", json!({"error": "INVALID_LISTEN_ADDR", "message": e.to_string()}));
                    return ExitCode::from(2);
                }
            };
            let policy = match parse_flag_value(rest, "--allow-file") {
                Some(path_s) => match proxy::AllowPolicy::from_file(&PathBuf::from(&path_s)) {
                    Ok(p) => p,
                    Err(e) => {
                        println!("{}", json!({"error": "INVALID_ALLOW_FILE", "message": e}));
                        return ExitCode::from(2);
                    }
                },
                None => proxy::AllowPolicy::default(),
            };
            let auth_token = parse_flag_value(rest, "--auth-token");
            let cfg = proxy::ProxyConfig {
                listen,
                policy,
                auth_token,
            };
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(r) => r,
                Err(e) => {
                    println!("{}", json!({"error": "RUNTIME_INIT_FAILED", "message": e.to_string()}));
                    return ExitCode::from(1);
                }
            };
            match rt.block_on(proxy::run_proxy(cfg)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    println!("{}", json!({"error": "PROXY_FAILED", "message": e}));
                    ExitCode::from(1)
                }
            }
        }
        other => {
            println!("{}", json!({"error": "UNKNOWN_SUBCOMMAND", "message": format!("unknown subcommand '{other}'")}));
            ExitCode::from(2)
        }
    }
}
