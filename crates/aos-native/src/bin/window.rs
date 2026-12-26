//! Present a bounded stream of complete IPP RGBA captures in an OS window.
//! The window thread accepts one complete frame at a time. With `--shell` it
//! reports all pointer and keyboard input, and only its frame closes it.
use minifb::{InputCallback, Key, KeyRepeat, MouseButton, MouseMode, Window, WindowOptions};
use serde_json::{Value, json};
use std::io::{self, Read};
use std::sync::mpsc::{self, Sender, TryRecvError};

type Frame = (usize, usize, Vec<u32>);

fn read_frame(input: &mut impl Read) -> io::Result<Frame> {
    let mut header = [0; 8];
    input.read_exact(&mut header)?;
    let width = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    let height = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
    if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
        return Err(io::Error::other("Invalid display dimensions"));
    }
    let mut bytes = vec![0; width * height * 4];
    input.read_exact(&mut bytes)?;
    let pixels = bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|p| u32::from_be_bytes([0, p[0], p[1], p[2]]))
        .collect();
    Ok((width, height, pixels))
}

struct Typed(Sender<char>);
impl InputCallback for Typed {
    fn add_char(&mut self, code: u32) {
        if let Some(c) = char::from_u32(code).filter(|c| !c.is_control()) {
            let _ = self.0.send(c);
        }
    }
}

/// Keys that are not text, by their web names.
const NAMED: [(Key, &str); 12] = [
    (Key::Escape, "Escape"),
    (Key::Enter, "Enter"),
    (Key::NumPadEnter, "Enter"),
    (Key::Tab, "Tab"),
    (Key::Backspace, "Backspace"),
    (Key::Delete, "Delete"),
    (Key::Left, "ArrowLeft"),
    (Key::Right, "ArrowRight"),
    (Key::Up, "ArrowUp"),
    (Key::Down, "ArrowDown"),
    (Key::Home, "Home"),
    (Key::End, "End"),
];
/// Pixels for one step of a mouse wheel, as browsers report it.
const WHEEL: f32 = 100.0;

/// Turns the state of the window into events, in the order they matter.
struct Input {
    typed: mpsc::Receiver<char>,
    pointer: Option<(f32, f32)>,
    down: [bool; 3],
    active: bool,
}
impl Input {
    fn new(window: &mut Window) -> Self {
        let (send, typed) = mpsc::channel();
        window.set_input_callback(Box::new(Typed(send)));
        Self {
            typed,
            pointer: None,
            down: [false; 3],
            active: true,
        }
    }
    fn read(&mut self, window: &mut Window) -> Vec<Value> {
        let mut events = Vec::new();
        let held = |a, b| window.is_key_down(a) || window.is_key_down(b);
        let shift = held(Key::LeftShift, Key::RightShift);
        let ctrl = held(Key::LeftCtrl, Key::RightCtrl);
        let alt = held(Key::LeftAlt, Key::RightAlt);
        let meta = held(Key::LeftSuper, Key::RightSuper);
        // A drag can leave the window and still belongs to it.
        let pointer = if self.down.contains(&true) {
            window.get_mouse_pos(MouseMode::Pass)
        } else {
            window.get_mouse_pos(MouseMode::Discard)
        };
        if pointer != self.pointer {
            events.push(match pointer {
                Some((x, y)) => json!({"type":"move","x":x,"y":y,"shift":shift}),
                None => json!({"type":"leave","x":-1,"y":-1}),
            });
            self.pointer = pointer;
        }
        if let Some((x, y)) = pointer {
            let buttons = [MouseButton::Left, MouseButton::Middle, MouseButton::Right];
            for (button, name) in buttons.into_iter().enumerate() {
                let down = window.get_mouse_down(name);
                if down != self.down[button] {
                    self.down[button] = down;
                    let kind = if down { "down" } else { "up" };
                    events.push(json!({"type":kind,"x":x,"y":y,"button":button,"shift":shift}));
                }
            }
            if let Some((dx, dy)) = window.get_scroll_wheel() {
                events.push(json!({
                    "type":"wheel","x":x,"y":y,"dx":-dx * WHEEL,"dy":-dy * WHEEL,"ctrl":ctrl,"shift":shift
                }));
            }
        }
        let pressed = window.get_keys_pressed(KeyRepeat::Yes);
        for (key, name) in NAMED {
            if pressed.contains(&key) {
                events.push(json!({
                    "type":"key","key":name,"shift":shift,"ctrl":ctrl,"alt":alt,"meta":meta
                }));
            }
        }
        let typed: String = self.typed.try_iter().collect();
        if ctrl || meta {
            // Shortcuts use the key, not the control character it types.
            for key in window.get_keys_pressed(KeyRepeat::No) {
                let name = match key {
                    Key::Period => ".".into(),
                    _ => format!("{key:?}").to_lowercase(),
                };
                if name.len() == 1 {
                    events.push(json!({
                        "type":"key","key":name,"shift":shift,"ctrl":ctrl,"alt":alt,"meta":meta
                    }));
                }
            }
        } else if !typed.is_empty() {
            events.push(json!({"type":"text","text":typed}));
        }
        let active = window.is_active();
        if self.active && !active {
            self.down = [false; 3];
            events.push(json!({"type":"blur"}));
        }
        self.active = active;
        events
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let shell = std::env::args().any(|arg| arg == "--shell");
    let mut window = Window::new(
        "AOS",
        960,
        680,
        WindowOptions {
            resize: true,
            ..WindowOptions::default()
        },
    )?;
    window.set_target_fps(60);
    let (send, receive) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Ok(frame) = read_frame(&mut input) {
            if send.send(frame).is_err() {
                break;
            }
        }
    });
    let mut input = shell.then(|| Input::new(&mut window));
    let mut last_size = (0, 0);
    let mut pressed = false;
    let mut image = None;
    while window.is_open() && (shell || !window.is_key_down(Key::Escape)) {
        let size = window.get_size();
        if size != last_size && size.0 > 0 && size.1 > 0 {
            last_size = size;
            println!(
                "{}",
                json!({"type":"resize","width":size.0,"height":size.1})
            );
        }
        if let Some(input) = &mut input {
            for event in input.read(&mut window) {
                println!("{event}");
            }
        } else {
            let down = window.get_mouse_down(MouseButton::Left);
            if down
                && !pressed
                && let Some((x, y)) = window.get_mouse_pos(MouseMode::Discard)
            {
                println!("{}", json!({"type":"press","x":x,"y":y}));
            }
            pressed = down;
            if window.is_key_pressed(Key::N, KeyRepeat::No) {
                println!("{}", json!({"type":"open"}));
            }
        }
        let mut changed = false;
        match receive.try_recv() {
            Ok(frame) => {
                image = Some(frame);
                changed = true;
            }
            Err(TryRecvError::Disconnected) => break,
            Err(TryRecvError::Empty) => (),
        }
        if let Some((width, height, pixels)) = &image {
            window.update_with_buffer(pixels, *width, *height)?;
            if changed && !shell {
                println!("{}", json!({"type":"presented"}));
            }
        } else {
            window.update();
        }
    }
    Ok(())
}
