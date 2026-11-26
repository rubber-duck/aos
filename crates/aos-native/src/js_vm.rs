//! Plain V8 execution. No Node, filesystem, network or process globals.
use crate::runtime::Result;
use std::sync::{
    Arc, Once,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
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
    stop: Arc<AtomicBool>,
    deadline: Arc<AtomicU64>,
    clock: Instant,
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
        let stop = Arc::new(AtomicBool::new(false));
        let deadline = Arc::new(AtomicU64::new(0));
        let clock = Instant::now();
        let handle = isolate.thread_safe_handle();
        let stopping = stop.clone();
        let limit = deadline.clone();
        std::thread::spawn(move || {
            while !stopping.load(Ordering::Relaxed) {
                let end = limit.load(Ordering::Relaxed);
                if end != 0 && clock.elapsed().as_millis() as u64 >= end {
                    handle.terminate_execution();
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        Self {
            context,
            isolate,
            stop,
            deadline,
            clock,
        }
    }
    pub fn eval(&mut self, source: &str) -> Result<String> {
        self.deadline.store(
            self.clock.elapsed().as_millis() as u64 + 10_000,
            Ordering::Relaxed,
        );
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
                self.deadline.store(0, Ordering::Relaxed);
                Ok(text)
            }
            None => Err(scope
                .exception()
                .map(|e| e.to_rust_string_lossy(scope))
                .unwrap_or_else(|| "JavaScript execution terminated".into())),
        }
    }
}
impl Drop for Vm {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.deadline.store(0, Ordering::Relaxed);
    }
}
