//! The child-process adapter: spawns an external implementation and speaks the adapter protocol
//! (one JSON object per line on its stdin/stdout) with a per-case timeout.
//!
//! * `argv` is executed directly (`Command::new(argv[0]).args(argv[1..])`); it never passes
//!   through a shell, so no quoting or expansion can occur.
//! * Reading and writing happen on helper threads, so a child that stops reading (a full pipe)
//!   or never answers cannot block the runner: the wait is a bounded channel receive.
//! * On timeout the child is killed and reaped; the next request starts a fresh child
//!   ([`MAX_SPAWNS`] bounds the restarts).
//! * Only the lines the child writes to stdout are protocol; stderr is inherited.

use crate::protocol::{Adapter, Answer, CallError, Request};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

/// Longest response line accepted (bytes); longer ones are a protocol error.
pub const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;
/// Most child processes started over the lifetime of one [`ProcessAdapter`].
pub const MAX_SPAWNS: u32 = 16;

enum Event {
    Line(Vec<u8>),
    TooLong,
    Eof,
    ReadError(String),
}

struct Live {
    child: Child,
    tx: Sender<Vec<u8>>,
    rx: Receiver<Event>,
}

/// An external implementation reached over stdio.
pub struct ProcessAdapter {
    argv: Vec<String>,
    timeout: Duration,
    live: Option<Live>,
    spawns: u32,
}

impl ProcessAdapter {
    /// `argv[0]` is the program, the rest its arguments. `timeout` bounds each request.
    pub fn new(argv: Vec<String>, timeout: Duration) -> Result<Self, String> {
        if argv.first().is_none_or(String::is_empty) {
            return Err("the adapter command is empty".into());
        }
        Ok(Self {
            argv,
            timeout,
            live: None,
            spawns: 0,
        })
    }

    /// How many child processes have been started so far.
    pub fn spawns(&self) -> u32 {
        self.spawns
    }

    fn spawn(&mut self) -> Result<(), CallError> {
        if self.spawns >= MAX_SPAWNS {
            return Err(CallError::Closed(format!(
                "adapter restarted {MAX_SPAWNS} times; giving up"
            )));
        }
        let (program, args) = self
            .argv
            .split_first()
            .ok_or_else(|| CallError::Spawn("empty command".into()))?;
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| CallError::Spawn(format!("{program}: {e}")))?;
        self.spawns += 1;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CallError::Spawn("child pipes unavailable".into()));
        };

        let (wtx, wrx) = channel::<Vec<u8>>();
        thread::spawn(move || {
            for line in wrx {
                if stdin.write_all(&line).and_then(|()| stdin.flush()).is_err() {
                    break;
                }
            }
            // dropping `stdin` closes the child's input
        });

        let (rtx, rrx) = channel::<Event>();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut buf = Vec::new();
                let limit = MAX_LINE_BYTES as u64 + 1;
                match reader.by_ref().take(limit).read_until(b'\n', &mut buf) {
                    Ok(0) => {
                        let _ = rtx.send(Event::Eof);
                        break;
                    }
                    Ok(_) => {
                        if buf.len() > MAX_LINE_BYTES {
                            let _ = rtx.send(Event::TooLong);
                            break;
                        }
                        while matches!(buf.last(), Some(b'\n' | b'\r')) {
                            buf.pop();
                        }
                        if buf.is_empty() {
                            continue; // blank lines are ignored
                        }
                        if rtx.send(Event::Line(buf)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = rtx.send(Event::ReadError(e.to_string()));
                        break;
                    }
                }
            }
        });

        self.live = Some(Live {
            child,
            tx: wtx,
            rx: rrx,
        });
        Ok(())
    }

    fn kill(&mut self) {
        if let Some(mut l) = self.live.take() {
            let _ = l.child.kill();
            let _ = l.child.wait();
        }
    }

    /// Ends the session politely: closes the child's stdin, waits up to `grace` for it to exit,
    /// then kills it.
    pub fn shutdown(&mut self, grace: Duration) {
        let Some(mut l) = self.live.take() else {
            return;
        };
        drop(l.tx);
        let deadline = Instant::now() + grace;
        loop {
            match l.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                _ => break,
            }
        }
        let _ = l.child.kill();
        let _ = l.child.wait();
    }
}

impl Drop for ProcessAdapter {
    fn drop(&mut self) {
        self.shutdown(Duration::from_millis(500));
    }
}

impl Adapter for ProcessAdapter {
    fn call(&mut self, request: &Request) -> Result<Answer, CallError> {
        if self.live.is_none() {
            self.spawn()?;
        }
        let mut line =
            serde_json::to_vec(&request.to_json()).map_err(|e| CallError::Io(e.to_string()))?;
        line.push(b'\n');
        let timeout = self.timeout;
        let event = {
            let Some(live) = self.live.as_mut() else {
                return Err(CallError::Closed("adapter not running".into()));
            };
            if live.tx.send(line).is_err() {
                None
            } else {
                Some(live.rx.recv_timeout(timeout))
            }
        };
        match event {
            None => {
                self.kill();
                Err(CallError::Closed("adapter input closed".into()))
            }
            Some(Ok(Event::Line(bytes))) => {
                let v: serde_json::Value = serde_json::from_slice(&bytes)
                    .map_err(|e| CallError::BadResponse(format!("not JSON: {e}")))?;
                Answer::from_response_json(&v, request.id).map_err(CallError::BadResponse)
            }
            Some(Ok(Event::Eof)) => {
                let status = self
                    .live
                    .take()
                    .and_then(|mut l| l.child.wait().ok())
                    .map_or_else(|| "unknown".to_owned(), |s| s.to_string());
                Err(CallError::Closed(format!("adapter exited ({status})")))
            }
            Some(Ok(Event::TooLong)) => {
                self.kill();
                Err(CallError::BadResponse(format!(
                    "response line exceeds {MAX_LINE_BYTES} bytes"
                )))
            }
            Some(Ok(Event::ReadError(m))) => {
                self.kill();
                Err(CallError::Io(m))
            }
            Some(Err(RecvTimeoutError::Timeout)) => {
                self.kill();
                Err(CallError::Timeout)
            }
            Some(Err(RecvTimeoutError::Disconnected)) => {
                self.kill();
                Err(CallError::Closed("adapter output closed".into()))
            }
        }
    }
}
