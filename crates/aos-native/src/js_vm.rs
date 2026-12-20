//! Plain V8 execution. No Node, filesystem, network or process globals.
use crate::runtime::Result;
use std::sync::{Arc, Condvar, Mutex, Once};
use std::time::{Duration, Instant};
static INITIALIZE: Once = Once::new();

pub fn initialize() {
    INITIALIZE.call_once(|| {
        let platform = v8::new_default_platform(0, false).make_shared();
        v8::V8::initialize_platform(platform);
        v8::V8::initialize();
    });
}

pub struct Vm {
    context: v8::Global<v8::Context>,
    isolate: v8::OwnedIsolate,
    watchdog: Arc<Watchdog>,
}

#[derive(Default)]
struct Watchdog {
    state: Mutex<Watch>,
    changed: Condvar,
}
#[derive(Default)]
enum Watch {
    #[default]
    Idle,
    Running(Instant),
    Closed,
}
impl Watchdog {
    fn run(&self, interrupt: impl Fn()) {
        let mut state = self.state.lock().unwrap();
        loop {
            match *state {
                Watch::Closed => break,
                Watch::Idle => state = self.changed.wait(state).unwrap(),
                Watch::Running(end) => {
                    if let Some(left) = end.checked_duration_since(Instant::now()) {
                        state = self.changed.wait_timeout(state, left).unwrap().0;
                    } else {
                        // Serialize expiry with disarming so an old deadline
                        // cannot interrupt a later evaluation.
                        interrupt();
                        *state = Watch::Idle;
                    }
                }
            }
        }
    }
    fn set(&self, state: Watch) {
        *self.state.lock().unwrap() = state;
        self.changed.notify_one();
    }
}
impl Vm {
    pub fn new() -> Self {
        initialize();
        let mut isolate = v8::Isolate::new(Default::default());
        let context = {
            v8::scope!(let scope, &mut isolate);
            let context = v8::Context::new(scope, Default::default());
            v8::Global::new(scope, context)
        };
        let watchdog = Arc::new(Watchdog::default());
        let handle = isolate.thread_safe_handle();
        let watch = watchdog.clone();
        std::thread::spawn(move || {
            watch.run(|| {
                handle.terminate_execution();
            });
        });
        Self {
            context,
            isolate,
            watchdog,
        }
    }
    pub fn eval(&mut self, source: &str) -> Result<String> {
        self.eval_with_timeout(source, Duration::from_secs(10))
    }
    pub fn eval_with_timeout(&mut self, source: &str, timeout: Duration) -> Result<String> {
        self.watchdog.set(Watch::Running(Instant::now() + timeout));
        let result = self.evaluate(source);
        self.watchdog.set(Watch::Idle);
        result
    }
    fn evaluate(&mut self, source: &str) -> Result<String> {
        v8::scope!(let scope, &mut self.isolate);
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        v8::tc_scope!(let scope, scope);
        let code = v8::String::new(scope, source).ok_or("JavaScript source too large")?;
        let result = v8::Script::compile(scope, code, None).and_then(|script| script.run(scope));
        match result {
            Some(result) => {
                let text = result
                    .to_string(scope)
                    .ok_or("JavaScript result conversion failed")?
                    .to_rust_string_lossy(scope);
                scope.perform_microtask_checkpoint();
                Ok(text)
            }
            None if scope.has_terminated() => Err("JavaScript execution timed out".into()),
            None => Err(scope
                .exception()
                .map(|e| e.to_rust_string_lossy(scope))
                .unwrap_or_else(|| "JavaScript execution terminated".into())),
        }
    }
}
impl Drop for Vm {
    fn drop(&mut self) {
        self.watchdog.set(Watch::Closed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reports_deadline_instead_of_a_null_exception() {
        let mut vm = Vm::new();
        let error = vm
            .eval_with_timeout("while(true) {}", Duration::from_millis(50))
            .unwrap_err();
        assert_eq!(error, "JavaScript execution timed out");
    }

    #[test]
    fn watchdog_can_be_rearmed_and_closed_while_idle() {
        let watch = Arc::new(Watchdog::default());
        let worker = watch.clone();
        let (send, receive) = std::sync::mpsc::channel();
        let monitor = std::thread::spawn(move || worker.run(|| send.send(()).unwrap()));
        for _ in 0..2 {
            watch.set(Watch::Running(Instant::now() + Duration::from_secs(60)));
            watch.set(Watch::Idle);
            watch.set(Watch::Running(Instant::now() + Duration::from_millis(5)));
            receive.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        watch.set(Watch::Closed);
        monitor.join().unwrap();
        assert!(receive.try_recv().is_err());
    }
}
