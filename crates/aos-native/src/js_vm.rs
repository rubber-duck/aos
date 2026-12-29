//! Plain V8 execution. No Node, filesystem, network or process globals.
use crate::runtime::Result;
use std::ffi::c_void;
use std::sync::{
    Arc, Condvar, Mutex, Once,
    atomic::{AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};
static INITIALIZE: Once = Once::new();

pub fn initialize() {
    INITIALIZE.call_once(|| {
        // V8 152 removes the interrupt check of a short loop here. If a short
        // inner loop has none, as in `for (;;) new Array(1000).fill(0)`, the
        // endless outer loop loses its check, and nothing can stop it any more:
        // neither the deadline nor the heap limit.
        v8::V8::set_flags_from_string("--no-turboshaft-loop-unrolling");
        let platform = v8::new_default_platform(0, false).make_shared();
        v8::V8::initialize_platform(platform);
        v8::V8::initialize();
    });
}

pub struct Vm {
    context: v8::Global<v8::Context>,
    isolate: v8::OwnedIsolate,
    // V8 holds a pointer to it, so it is declared after the isolate and outlives it.
    heap: Box<Heap>,
    watchdog: Arc<Watchdog>,
}

/// V8 aborts the process when an allocation fails, and all actors share the
/// process. At the heap limit it asks this callback first. The isolate gets
/// room to finish the allocation and stops at its next interrupt check. It
/// never runs again.
struct Heap {
    isolate: v8::IsolateHandle,
    /// The limit that was reached, in bytes. Zero until then.
    exhausted: AtomicUsize,
}
impl Heap {
    // The failed allocation cannot be refused, so it has to fit. V8's largest
    // objects, an array of 128 Mi elements and a two-byte string of maximal
    // length, take 1 GiB. The rest holds what a collection moves out of the
    // young generation meanwhile. V8 commits only what it uses.
    const UNWIND: usize = (1 << 30) + (64 << 20);

    unsafe extern "C" fn near_limit(data: *mut c_void, current: usize, initial: usize) -> usize {
        // SAFETY: Vm passes its boxed Heap, which outlives the isolate.
        let heap = unsafe { &*data.cast::<Self>() };
        heap.exhausted.store(initial, Ordering::Relaxed);
        heap.isolate.terminate_execution();
        // A builtin can reach the raised limit too before it checks for the
        // interrupt. Keeping the limit would end the process.
        current + Self::UNWIND
    }
    fn check(&self) -> Result<()> {
        match self.exhausted.load(Ordering::Relaxed) {
            0 => Ok(()),
            limit => Err(format!(
                "JavaScript ran out of heap memory (limit {} MiB)",
                limit >> 20
            )),
        }
    }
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
        Self::with_params(Default::default())
    }
    fn with_params(params: v8::CreateParams) -> Self {
        initialize();
        let mut isolate = v8::Isolate::new(params);
        let heap = Box::new(Heap {
            isolate: isolate.thread_safe_handle(),
            exhausted: AtomicUsize::new(0),
        });
        isolate
            .add_near_heap_limit_callback(Heap::near_limit, (&raw const *heap).cast_mut().cast());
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
            heap,
            watchdog,
        }
    }
    pub fn eval(&mut self, source: &str) -> Result<String> {
        self.eval_with_timeout(source, Duration::from_secs(10))
    }
    pub fn eval_with_timeout(&mut self, source: &str, timeout: Duration) -> Result<String> {
        self.heap.check()?;
        self.watchdog.set(Watch::Running(Instant::now() + timeout));
        let result = self.evaluate(source);
        self.watchdog.set(Watch::Idle);
        // A promise callback that hits the limit leaves the result intact.
        self.heap.check()?;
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
    fn the_deadline_also_stops_an_optimized_loop_around_a_builtin() {
        let error = Vm::new()
            .eval_with_timeout("for(;;) new Array(1000).fill(0)", Duration::from_secs(2))
            .unwrap_err();
        assert_eq!(error, "JavaScript execution timed out");
    }

    // The callback does not depend on the size of the limit. A small one keeps
    // these tests fast. The runtime scenario fills an actor's real heap.
    fn small() -> Vm {
        Vm::with_params(v8::CreateParams::default().heap_limits(0, 64 << 20))
    }

    #[test]
    fn heap_exhaustion_ends_only_its_own_isolate() {
        let mut other = Vm::new();
        for source in [
            "const a=[]; for(;;) a.push({})",
            "const a=[]; for(;;) a.push(new Array(1000).fill(0))",
            // One allocation of 1 GiB, the largest V8 makes.
            "const a=new Array(2**25).fill(0); a.concat(a,a,a).length",
            // Reached inside a promise callback, after the script returned.
            "Promise.resolve().then(()=>{const a=[]; for(;;) a.push({})}); 'ok'",
            // JavaScript cannot catch it.
            "const a=[]; for(;;) try { for(;;) a.push({}) } catch {} finally {}",
        ] {
            // Like an actor, each isolate keeps to its own thread.
            std::thread::spawn(move || {
                let mut vm = small();
                let error = vm.eval(source).unwrap_err();
                assert!(
                    error.contains("ran out of heap memory"),
                    "{source}: {error}"
                );
                assert_eq!(vm.eval("1").unwrap_err(), error);
            })
            .join()
            .unwrap();
            assert_eq!(other.eval("6*7").unwrap(), "42");
        }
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
